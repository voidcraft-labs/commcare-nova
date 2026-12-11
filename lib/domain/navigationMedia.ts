import { z } from "zod";
import { type IconRef, iconRefSchema } from "./builtinIcons";
import {
	type EffectiveAppLocalization,
	languageTagSchema,
	languageWireCodeSchema,
} from "./localization";
import { type MediaAssetId, mediaAssetIdSchema } from "./multimedia";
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
 * Known Android mounts have their own media adoption and packaging rules. */
export function isRetainedNavigationAudioAddress(address: string): boolean {
	return (
		address.length > 0 &&
		!address.includes("\u0000") &&
		!address.startsWith("./") &&
		!isMountedNavigationAddress(address) &&
		!isUnmappedNavigationRecording(address)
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

export function isRelativeNavigationIconAddress(address: string): boolean {
	return address.startsWith("./") && !/[\0\r]/.test(address);
}

/** A literal outside the media routes a device can resolve. HQ keeps it as
 * an app string and the worker falls back when no media-map entry names it. */
export function isUnresolvedNavigationIconAddress(address: string): boolean {
	return (
		address.length > 0 &&
		!/[\0\r]/.test(address) &&
		!isRelativeNavigationIconAddress(address) &&
		!/^https?:\/\//i.test(address) &&
		!isMountedNavigationAddress(address) &&
		!isUnmappedNavigationRecording(address)
	);
}

export function isUnmappedNavigationRecording(address: string): boolean {
	return (
		/^jr:\/\/file\//i.test(address) &&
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

/** A saved App Strings icon keeps its original spelling. The first physical
 * line supplies the address when the locale file is loaded. A first line
 * holding nothing defines no string in that language, whether or not it
 * holds spaces, so the language reads the default table's icon, which is
 * none where HQ's default table keeps this same value. */
export function isRetainedNavigationIconAddress(address: string): boolean {
	if (address.includes("\u0000")) return false;
	const first = address.split("\r", 1)[0];
	return (
		(first === "" && address.length > 0) ||
		isNavigationIconAddress(first) ||
		isRelativeNavigationIconAddress(first) ||
		isUnmappedNavigationRecording(first) ||
		isMountedNavigationAddress(first) ||
		isUnresolvedNavigationIconAddress(first)
	);
}

/** Android's media mount is case-sensitive. Its file factory accepts a
 * mixed-case prefix, and the filesystem resolves embedded path segments. */
export function androidNavigationMediaPath(
	address: string,
): string | undefined {
	const mount = "jr://media/";
	const file = "jr://file/";
	const path = address.startsWith(mount)
		? `commcare/media/${address.slice(mount.length)}`
		: isUnmappedNavigationRecording(address)
			? address.slice(file.length)
			: undefined;
	if (!path || /[\0\r\n]/.test(path) || path.endsWith("/")) return undefined;
	const segments: string[] = [];
	for (const segment of path.split("/")) {
		if (!segment || segment === ".") continue;
		if (segment === "..") {
			if (segments.length === 0) return undefined;
			segments.pop();
		} else {
			segments.push(segment);
		}
	}
	return segments.length ? file + segments.join("/") : undefined;
}

export function navigationLanguageEntrySchema<T extends IconRef>(
	icon: z.ZodType<T>,
) {
	return z.strictObject({
		// An HQ App Strings override can select any installed image file.
		iconOverride: iconRefSchema.optional(),
		iconAddressOverride: z
			.string()
			.refine(isRetainedNavigationIconAddress)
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
					isRetainedNavigationIconAddress(address) ||
					isUnmappedNavigationRecording(address) ||
					isMountedNavigationAddress(address),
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
