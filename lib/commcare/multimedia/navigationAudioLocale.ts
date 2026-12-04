import type { EffectiveAppLocalization } from "@/lib/domain/localization";
import {
	effectiveNavigationMediaLanguage,
	type NavigationMedia,
	navigationAudioAddress,
	navigationMediaOverride,
	ordinaryNavigationAudioAddress,
	storedNavigationFile,
} from "@/lib/domain/navigationMedia";
import { defaultTableText } from "../appStringKeys";
import { readLocaleValueAsCore } from "../localeFile";
import type { NavigationAudioReference } from "./navMenuMedia";

/** The named table overlays the strict file with the saved translation.
 * The default table merges the installations' loose reads after HQ's
 * translation loader, and only then does Core read the resulting record. */
export function navigationAudioLocale(
	carrier: NavigationMedia,
	app: EffectiveAppLocalization,
	language: string,
	profileLanguages?: readonly string[],
	forDefault = false,
	selected?: (wireCode: string, layer: "ordinary" | "override") => void,
): NavigationAudioReference | undefined {
	const installed = profileLanguages ?? app.languageOrder;
	const physical = (tag: string) => {
		const address = ordinaryNavigationAudioAddress(carrier, tag);
		return address === undefined
			? storedNavigationFile(carrier, "audioLabel", tag)
			: { address };
	};
	const ordinaryTag = (tag: string) =>
		effectiveNavigationMediaLanguage(carrier, "audioLabel", tag, app);
	const ordinary = (tag: string) => physical(ordinaryTag(tag));
	const codeOf = (tag: string) => app.wireCodes[tag] ?? tag;
	const exists = (
		value: ReturnType<typeof physical>,
	): value is NavigationAudioReference => value !== "blank" && value != null;
	if (!installed.some((tag) => exists(ordinary(tag)))) return undefined;

	const translated = (tag: string): NavigationAudioReference | undefined => {
		const address = navigationAudioAddress(carrier, tag);
		return address !== undefined
			? { address }
			: navigationMediaOverride(carrier, "audioLabel", tag);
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
		for (const [code, slots] of Object.entries(carrier.mediaByFormerCode ?? {}))
			choices.set(
				code,
				slots.ordinaryAudioAddress === undefined
					? (slots.audioLabel ?? undefined)
					: { address: slots.ordinaryAudioAddress },
			);
	for (const tag of installed) {
		const source = physical(tag);
		const code = app.wireCodes[tag] ?? tag;
		if (source == null) choices.delete(code);
		else choices.set(code, source);
	}
	const earliest = [...choices.keys()].sort()[0];
	const loose = earliest === undefined ? undefined : choices.get(earliest);
	let blank: NavigationAudioReference | undefined;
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
		const address = defaultTableText(value.address);
		if (address !== "") return { address };
		blank = { address };
	}
	return blank;
}

/** Only the app strings' decoded value reaches the player. Keep the saved
 * translation separately for editing and for the HQ publisher. */
export function workerNavigationAudio(
	carrier: NavigationMedia,
	app: EffectiveAppLocalization,
	language: string,
	profileLanguages?: readonly string[],
	selected?: (wireCode: string, layer: "ordinary" | "override") => void,
): { audioLabel?: NavigationMedia["audioLabel"]; audioAddress?: string } {
	const named = navigationAudioLocale(
		carrier,
		app,
		language,
		profileLanguages,
		false,
		selected,
	);
	const workerValue = (value: typeof named) =>
		typeof value === "string" || value === undefined
			? value
			: { address: readLocaleValueAsCore("audio", value.address) };
	const direct = workerValue(named);
	const value =
		typeof direct === "string" || direct?.address !== undefined
			? direct
			: workerValue(
					navigationAudioLocale(
						carrier,
						app,
						language,
						profileLanguages,
						true,
						selected,
					),
				);
	return typeof value === "string"
		? { audioLabel: value }
		: { audioAddress: value?.address };
}
