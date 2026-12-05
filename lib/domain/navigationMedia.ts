import { z } from "zod";
import type { BlueprintDoc } from "./blueprint";
import { type IconRef, iconRefSchema } from "./builtinIcons";
import { caseImageMapFile } from "./caseImageFiles";
import { caseScalarTextGuards } from "./caseScalarTextGuard";
import { fieldHasWorkerControl, formOfField } from "./fieldForm";
import { fieldKindCarriesValidation } from "./fields";
import {
	type EffectiveAppLocalization,
	languageTagSchema,
	languageWireCodeSchema,
} from "./localization";
import {
	type Media,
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

/** The saved address of a navigation recording that has no Nova asset.
 * Local references have their own media adoption and packaging rules. */
export function isRetainedNavigationAudioAddress(address: string): boolean {
	return (
		address.length > 0 &&
		!address.includes("\u0000") &&
		!address.startsWith("./") &&
		!/^jr:\/\//i.test(address)
	);
}

export function isNavigationIconAddress(address: string): boolean {
	return (
		/^https?:\/\//i.test(address) &&
		!address.includes("\u0000") &&
		!address.includes("\r") &&
		!address.includes("\n") &&
		URL.canParse(address)
	);
}

/** A literal outside the media routes a device can resolve. HQ keeps it as
 * an app string and the worker falls back when no media-map entry names it. */
export function isUnresolvedNavigationIconAddress(address: string): boolean {
	return (
		address.length > 0 &&
		!/[\0\r]/.test(address) &&
		!/^https?:\/\//i.test(address) &&
		!/^jr:\/\/(?:asset|archive|file|media)\//i.test(address)
	);
}

export function isUnmappedNavigationRecording(address: string): boolean {
	return (
		address.startsWith("jr://file/") &&
		address.length > "jr://file/".length &&
		!/[\0\r\n]/.test(address)
	);
}

export function isMountedNavigationAddress(address: string): boolean {
	return (
		/^jr:\/\/(?:archive|asset|media)\/.+/.test(address) &&
		!/[\0\r\n]/.test(address)
	);
}

/** Android translates the media mount before looking at the installed files. */
export function androidNavigationMediaPath(
	address: string,
): string | undefined {
	const mount = "jr://media/";
	return address.startsWith(mount) && address.length > mount.length
		? `jr://file/commcare/media/${address.slice(mount.length)}`
		: undefined;
}

export function navigationLanguageEntrySchema<T extends IconRef>(
	icon: z.ZodType<T>,
) {
	return z.strictObject({
		// An HQ App Strings override can select any installed image file.
		iconOverride: iconRefSchema.optional(),
		iconAddressOverride: z
			.string()
			.refine(
				(address) =>
					isNavigationIconAddress(address) ||
					isUnmappedNavigationRecording(address) ||
					isMountedNavigationAddress(address) ||
					isUnresolvedNavigationIconAddress(address),
			)
			.optional(),
		ordinaryIconAddress: z
			.string()
			.refine(isUnmappedNavigationRecording)
			.optional(),
		iconPackagedByLogo: z.literal(true).optional(),
		audioLabelOverride: mediaAssetIdSchema.optional(),
		ordinaryAudioAddress: z
			.string()
			.refine(isUnmappedNavigationRecording)
			.optional(),
		audioAddressOverride: z
			.string()
			.refine(
				(address) =>
					isRetainedNavigationAudioAddress(address) ||
					isUnmappedNavigationRecording(address),
			)
			.optional(),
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
		navigationLanguageEntrySchema(icon).omit({
			iconAddressOverride: true,
			audioAddressOverride: true,
		}),
	);
}

export const navigationDefaultFileEditSchema = z.strictObject({
	icon: z.boolean().optional(),
	audioLabel: z.boolean().optional(),
});

export const sharedNavigationMediaSchema = z.strictObject({
	icon: z.literal(true).optional(),
	audioLabel: z.literal(true).optional(),
});

export interface NavigationMedia<T extends IconRef = IconRef> {
	/** A shared file may be shown while the carrier still holds other installations’ files. */
	sharedMediaInAllLanguages?: z.infer<typeof sharedNavigationMediaSchema>;
	icon?: T;
	audioLabel?: MediaAssetId;
	mediaByLanguage?: Record<
		string,
		{
			icon?: T | "blank" | null;
			audioLabel?: MediaAssetId | "blank" | null;
			iconOverride?: IconRef;
			iconAddressOverride?: string;
			ordinaryIconAddress?: string;
			iconPackagedByLogo?: true;
			audioLabelOverride?: MediaAssetId;
			audioAddressOverride?: string;
			ordinaryAudioAddress?: string;
		}
	>;
	mediaByFormerCode?: Record<
		string,
		{
			icon?: T | "blank" | null;
			audioLabel?: MediaAssetId | "blank" | null;
			ordinaryIconAddress?: string;
			ordinaryAudioAddress?: string;
		}
	>;
}

/** Which saved ordinary language slot supplies a worker's locale. */
export function effectiveNavigationMediaLanguage(
	carrier: NavigationMedia,
	role: "icon" | "audioLabel",
	language: string,
	app: EffectiveAppLocalization,
): string {
	return carrier.sharedMediaInAllLanguages?.[role]
		? app.defaultLanguage
		: language;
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

export function navigationIconAddress(
	carrier: NavigationMedia,
	language: string,
): string | undefined {
	return ownRecordValue(carrier.mediaByLanguage, language)?.iconAddressOverride;
}

export function navigationAudioAddress(
	carrier: NavigationMedia,
	language: string,
): string | undefined {
	return ownRecordValue(carrier.mediaByLanguage, language)
		?.audioAddressOverride;
}

/** An ordinary HQ recording whose file was unavailable during adoption. */
export function ordinaryNavigationIconAddress(
	carrier: NavigationMedia,
	language: string,
): string | undefined {
	return ownRecordValue(carrier.mediaByLanguage, language)?.ordinaryIconAddress;
}

export function ordinaryNavigationAudioAddress(
	carrier: NavigationMedia,
	language: string,
): string | undefined {
	return ownRecordValue(carrier.mediaByLanguage, language)
		?.ordinaryAudioAddress;
}

export type NavigationMediaSelection = {
	readonly role: "icon" | "audioLabel";
	readonly asset: IconRef;
	readonly wireCode: string;
	readonly layer: "ordinary" | "override";
};

/** Choose the files a worker sees for one installation. An explicitly empty
 * entry can be first in the ordered fallback candidates and contribute no file.
 * The first language with a usable loose reading supplies the default table. */
export function navigationFilesInLanguage<T extends IconRef>(
	carrier: NavigationMedia<T>,
	language: string,
	app: EffectiveAppLocalization,
	profileLanguages?: readonly string[],
	selected?: (file: NavigationMediaSelection) => void,
): Pick<NavigationMedia<T>, "icon" | "audioLabel"> & {
	iconAddress?: string;
	audioAddress?: string;
} {
	const codeOf = (tag: string) => app.wireCodes[tag] ?? tag;
	if (!carrier.mediaByLanguage && !carrier.mediaByFormerCode) {
		for (const role of ["icon", "audioLabel"] as const) {
			const asset = carrier[role];
			if (asset !== undefined)
				selected?.({
					role,
					asset,
					wireCode: codeOf(
						effectiveNavigationMediaLanguage(carrier, role, language, app),
					),
					layer: "ordinary",
				});
		}
		return { icon: carrier.icon, audioLabel: carrier.audioLabel };
	}
	const installed = profileLanguages ?? app.languageOrder;
	const addresses: { iconAddress?: string; audioAddress?: string } = {};
	function shown<K extends "icon" | "audioLabel">(
		key: K,
	): NavigationMedia<T>[K] {
		const fileLanguage = (tag: string) =>
			effectiveNavigationMediaLanguage(carrier, key, tag, app);
		const read = (tag: string) =>
			storedNavigationFile(carrier, key, fileLanguage(tag));
		const file = (raw: IconRef | "blank" | null | undefined) =>
			raw == null || raw === "blank" ? undefined : raw;
		const ordinaryAddress = (tag: string) =>
			key === "audioLabel"
				? ordinaryNavigationAudioAddress(carrier, fileLanguage(tag))
				: ordinaryNavigationIconAddress(carrier, fileLanguage(tag));
		const pick = (tag: string) => {
			const override = navigationMediaOverride(carrier, key, tag);
			const address =
				key === "audioLabel"
					? navigationAudioAddress(carrier, tag)
					: navigationIconAddress(carrier, tag);
			if (address !== undefined) return { address };
			if (override !== undefined)
				return {
					file: override,
					code: codeOf(tag),
					layer: "override" as const,
				};
			const ordinary = ordinaryAddress(tag);
			return ordinary !== undefined
				? { address: ordinary }
				: {
						file: file(read(tag)),
						code: codeOf(fileLanguage(tag)),
						layer: "ordinary" as const,
					};
		};
		if (!installed.some((tag) => file(read(tag)) || ordinaryAddress(tag)))
			return undefined;
		const direct = pick(language);
		if (direct.address !== undefined) {
			addresses[key === "icon" ? "iconAddress" : "audioAddress"] =
				direct.address;
			return undefined;
		}
		if (direct.file) {
			selected?.({
				role: key,
				asset: direct.file,
				wireCode: direct.code,
				layer: direct.layer,
			});
			return direct.file as NavigationMedia<T>[K];
		}
		const choices = new Map<
			string,
			{
				file: IconRef | "blank" | null | undefined;
				address?: string;
			}
		>();
		if (!profileLanguages)
			for (const [code, slots] of Object.entries(
				carrier.mediaByFormerCode ?? {},
			)) {
				const raw = slots[key];
				const address =
					key === "audioLabel"
						? slots.ordinaryAudioAddress
						: slots.ordinaryIconAddress;
				if (raw != null || address !== undefined)
					choices.set(code, { file: raw, address });
			}
		for (const tag of installed) {
			const raw = storedNavigationFile(carrier, key, tag);
			const code = app.wireCodes[tag] ?? tag;
			const address =
				key === "audioLabel"
					? ordinaryNavigationAudioAddress(carrier, tag)
					: ordinaryNavigationIconAddress(carrier, tag);
			if (raw != null || address !== undefined)
				choices.set(code, { file: raw, address });
			else choices.delete(code);
		}
		const firstCode = [...choices.keys()].sort()[0];
		const loose = firstCode === undefined ? undefined : choices.get(firstCode);
		for (const tag of installed) {
			const next = pick(tag);
			if (next.address !== undefined) {
				addresses[key === "icon" ? "iconAddress" : "audioAddress"] =
					next.address;
				return undefined;
			}
			if (next.file) {
				selected?.({
					role: key,
					asset: next.file,
					wireCode: next.code,
					layer: next.layer,
				});
				return next.file as NavigationMedia<T>[K];
			}
			if (loose?.address !== undefined) {
				addresses[key === "icon" ? "iconAddress" : "audioAddress"] =
					loose.address;
				return undefined;
			}
			const fileFromDefault = file(loose?.file);
			if (fileFromDefault && firstCode !== undefined) {
				selected?.({
					role: key,
					asset: fileFromDefault,
					wireCode: firstCode,
					layer: "ordinary",
				});
				return fileFromDefault as NavigationMedia<T>[K];
			}
		}
		return undefined;
	}
	const icon = shown("icon");
	const audioLabel = shown("audioLabel");
	return {
		icon,
		audioLabel,
		...addresses,
	};
}

/** Changing which file is shown leaves every saved language slot in place. */
export function editNavigationDefaultFiles(
	carrier: NavigationMedia,
	changes: z.infer<typeof navigationDefaultFileEditSchema>,
): void {
	const current = { ...carrier.sharedMediaInAllLanguages };
	for (const role of ["icon", "audioLabel"] as const) {
		if (changes[role] === true) current[role] = true;
		else if (changes[role] === false) delete current[role];
	}
	if (Object.keys(current).length > 0)
		carrier.sharedMediaInAllLanguages = current;
	else delete carrier.sharedMediaInAllLanguages;
}

/** Apply a scoped edit to the current carrier so concurrent edits to other
 * languages survive. A clear in a translation restores the shared file. */
export function editNavigationInLanguage<T extends IconRef>(
	carrier: NavigationMedia<T>,
	files: { icon?: T | null; audioLabel?: MediaAssetId | null },
	language: string,
	app: EffectiveAppLocalization,
): void {
	const sourceLanguage = app.sourceLanguage;
	const previous = navigationFilesInLanguage(
		{ ...carrier, sharedMediaInAllLanguages: undefined },
		language,
		app,
	);
	const translated = { ...ownRecordValue(carrier.mediaByLanguage, language) };
	for (const role of ["icon", "audioLabel"] as const) {
		const file = files[role];
		if (file === undefined || (file !== null && file === previous[role]))
			continue;
		if (
			role === "audioLabel" &&
			file === null &&
			translated.audioAddressOverride !== undefined
		) {
			delete translated.audioAddressOverride;
			continue;
		}
		if (
			role === "audioLabel" &&
			file === null &&
			translated.audioLabelOverride === undefined &&
			translated.ordinaryAudioAddress !== undefined
		) {
			delete translated.ordinaryAudioAddress;
			continue;
		}
		if (
			role === "icon" &&
			file === null &&
			translated.iconAddressOverride !== undefined
		) {
			delete translated.iconAddressOverride;
			continue;
		}
		delete translated[`${role}Override`];
		if (role === "icon") {
			delete translated.iconPackagedByLogo;
			delete translated.iconAddressOverride;
			delete translated.ordinaryIconAddress;
		} else {
			delete translated.audioAddressOverride;
			delete translated.ordinaryAudioAddress;
		}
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
		if (!fieldHasWorkerControl(field.kind)) continue;
		if (
			suppliesFile(
				field.retainedMedia?.label ??
					("label_media" in field ? field.label_media : undefined),
			) ||
			suppliesFile(field.retainedMedia?.hint) ||
			suppliesFile(
				field.retainedMedia?.help ??
					("help_media" in field ? field.help_media : undefined),
			)
		)
			return true;
		if (
			suppliesFile(field.retainedMedia?.constraintMsg) &&
			fieldKindCarriesValidation(field.kind)
		) {
			const form = formOfField(doc, field.uuid);
			if (
				("validate" in field && field.validate !== undefined) ||
				(form !== undefined && caseScalarTextGuards(doc, form).has(field.uuid))
			)
				return true;
		}
		if (
			field.kind === "repeat" &&
			(suppliesFile(field.retainedMedia?.["add-caption"]) ||
				suppliesFile(field.retainedMedia?.["add-empty-caption"]))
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
