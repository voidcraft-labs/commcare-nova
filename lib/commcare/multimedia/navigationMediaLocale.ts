import { type IconRef, isBuiltinIconRef } from "@/lib/domain/builtinIcons";
import type { EffectiveAppLocalization } from "@/lib/domain/localization";
import {
	effectiveNavigationMediaLanguage,
	type NavigationMedia,
	navigationAudioAddress,
	navigationIconAddress,
	navigationMediaOverride,
	ordinaryNavigationAudioAddress,
	ordinaryNavigationIconAddress,
	storedNavigationFile,
} from "@/lib/domain/navigationMedia";
import { defaultTableText } from "../appStringKeys";
import { readLocaleValueAsCore } from "../localeFile";
export type NavigationLocaleRole = "icon" | "audioLabel";
export type NavigationLocaleFile = IconRef | { readonly address: string };

/** The named table overlays the strict file with the saved translation.
 * The default table merges the installations' loose reads after HQ's
 * translation loader, and only then does Core read the resulting record. */
export function navigationMediaLocale(
	role: NavigationLocaleRole,
	carrier: NavigationMedia,
	app: EffectiveAppLocalization,
	language: string,
	profileLanguages?: readonly string[],
	forDefault = false,
	selected?: (wireCode: string, layer: "ordinary" | "override") => void,
): NavigationLocaleFile | undefined {
	const installed = profileLanguages ?? app.languageOrder;
	const ordinaryAddress =
		role === "icon"
			? ordinaryNavigationIconAddress
			: ordinaryNavigationAudioAddress;
	const translatedAddress =
		role === "icon" ? navigationIconAddress : navigationAudioAddress;
	const physical = (
		tag: string,
	): NavigationLocaleFile | "blank" | null | undefined => {
		const address = ordinaryAddress(carrier, tag);
		return address === undefined
			? storedNavigationFile(carrier, role, tag)
			: { address };
	};
	const ordinaryTag = (tag: string) =>
		effectiveNavigationMediaLanguage(carrier, role, tag, app);
	const ordinary = (tag: string) => physical(ordinaryTag(tag));
	const codeOf = (tag: string) => app.wireCodes[tag] ?? tag;
	const exists = (
		value: ReturnType<typeof physical>,
	): value is NavigationLocaleFile => value !== "blank" && value != null;
	if (!installed.some((tag) => exists(ordinary(tag)))) return undefined;

	const translated = (tag: string): NavigationLocaleFile | undefined => {
		const address = translatedAddress(carrier, tag);
		return address !== undefined
			? { address }
			: navigationMediaOverride(carrier, role, tag);
	};
	if (!forDefault) {
		const override = translated(language);
		const value = override ?? ordinary(language);
		if (exists(value) && typeof value === "string") {
			if (override === undefined)
				selected?.(codeOf(ordinaryTag(language)), "ordinary");
			else selected?.(codeOf(language), "override");
		}
		return exists(value) ? value : undefined;
	}

	const choices = new Map<string, ReturnType<typeof physical>>();
	if (profileLanguages === undefined)
		for (const [code, slots] of Object.entries(
			carrier.mediaByFormerCode ?? {},
		)) {
			const address =
				role === "icon"
					? slots.ordinaryIconAddress
					: slots.ordinaryAudioAddress;
			choices.set(
				code,
				address === undefined ? (slots[role] ?? undefined) : { address },
			);
		}
	for (const tag of installed) {
		const source = physical(tag);
		const code = app.wireCodes[tag] ?? tag;
		if (source == null) choices.delete(code);
		else choices.set(code, source);
	}
	const earliest = [...choices.keys()].sort()[0];
	const loose = earliest === undefined ? undefined : choices.get(earliest);
	let blank: NavigationLocaleFile | undefined;
	for (const tag of installed) {
		const strict = ordinary(tag);
		const override = translated(tag);
		const value = override ?? (exists(strict) ? strict : loose);
		if (!exists(value)) continue;
		if (typeof value === "string") {
			if (override !== undefined) selected?.(codeOf(tag), "override");
			else if (exists(strict)) selected?.(codeOf(ordinaryTag(tag)), "ordinary");
			else if (earliest !== undefined) selected?.(earliest, "ordinary");
			return value;
		}
		// HQ's loader splits lines on line feeds alone, so a carriage return
		// and what follows it stay in the merged value
		// (`commcare_translations.py::load`); Core then reads only its first
		// line (`proof/hq/test_generated_navigation_media.py`).
		const address = defaultTableText(value.address);
		if (address !== "") return { address };
		blank = { address };
	}
	return blank;
}

/** A worker tries the named table before falling back to the default table. */
export function workerNavigationFile(
	role: NavigationLocaleRole,
	carrier: NavigationMedia,
	app: EffectiveAppLocalization,
	language: string,
	profileLanguages?: readonly string[],
	selected?: (wireCode: string, layer: "ordinary" | "override") => void,
): NavigationLocaleFile | undefined {
	const decode = (
		value: NavigationLocaleFile | undefined,
	): NavigationLocaleFile | undefined => {
		if (typeof value === "string" || value === undefined) return value;
		const address = readLocaleValueAsCore(role, value.address);
		return address === undefined ? undefined : { address };
	};
	return (
		decode(
			navigationMediaLocale(
				role,
				carrier,
				app,
				language,
				profileLanguages,
				false,
				selected,
			),
		) ??
		decode(
			navigationMediaLocale(
				role,
				carrier,
				app,
				language,
				profileLanguages,
				true,
				selected,
			),
		)
	);
}

export function workerNavigationAudio(
	carrier: NavigationMedia,
	app: EffectiveAppLocalization,
	language: string,
	profileLanguages?: readonly string[],
	selected?: (wireCode: string, layer: "ordinary" | "override") => void,
): { audioLabel?: NavigationMedia["audioLabel"]; audioAddress?: string } {
	const value = workerNavigationFile(
		"audioLabel",
		carrier,
		app,
		language,
		profileLanguages,
		selected,
	);
	if (typeof value === "string")
		return isBuiltinIconRef(value) ? {} : { audioLabel: value };
	return { audioAddress: value?.address };
}
