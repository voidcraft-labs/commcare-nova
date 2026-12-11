"use client";

import { useFileLanguageLens } from "@/components/builder/localization/BuilderLocalizationProvider";
import { useAppLocalization } from "@/lib/doc/hooks/useLocalization";
import type { IconRef } from "@/lib/domain/builtinIcons";
import { effectiveAppLocalization } from "@/lib/domain/localization";
import {
	type NavigationMedia,
	navigationAudioAddress,
	navigationFilesInLanguage,
	navigationIconAddress,
	navigationMediaOverride,
	ordinaryNavigationAudioAddress,
} from "@/lib/domain/navigationMedia";

export function useNavigationFileLens<T extends IconRef>(
	carrier: NavigationMedia<T> | undefined,
) {
	const { language, isSource } = useFileLanguageLens();
	const app = effectiveAppLocalization(useAppLocalization());
	const override = (role: "icon" | "audioLabel") =>
		carrier === undefined
			? undefined
			: navigationMediaOverride(carrier, role, language);
	const projected = navigationFilesInLanguage(
		{ ...carrier, sharedMediaInAllLanguages: undefined },
		language,
		app,
	);
	return {
		language,
		showDefaultFileSwitch: isSource && app.languageOrder.length > 1,
		usesDefaultFile: (role: "icon" | "audioLabel") =>
			carrier?.sharedMediaInAllLanguages?.[role] === true,
		reading: (role: "icon" | "audioLabel") => {
			if (isSource || override(role) !== undefined) return undefined;
			if (carrier?.sharedMediaInAllLanguages?.[role] === true)
				return "Workers use the default language’s file";
			const own = carrier?.mediaByLanguage?.[language]?.[role];
			if (own === undefined) return "Shared file";
			return own === null || own === "blank"
				? "From this installation’s default"
				: undefined;
		},
		removalLabel: (role: "icon" | "audioLabel") =>
			isSource
				? undefined
				: carrier?.mediaByLanguage?.[language]?.[role] === undefined &&
						override(role) === undefined
					? null
					: role === "icon"
						? "Use shared icon"
						: "Use shared spoken label",
		clearIconAddressLabel:
			carrier && navigationIconAddress(carrier, language) !== undefined
				? "Use shared icon"
				: undefined,
		emptyIconReading:
			projected.iconAddress === undefined
				? undefined
				: "This language uses an icon address from CommCare HQ.",
		clearAudioAddressLabel:
			carrier !== undefined &&
			(navigationAudioAddress(carrier, language) !== undefined ||
				ordinaryNavigationAudioAddress(carrier, language) !== undefined)
				? "Use shared spoken label"
				: undefined,
		emptyAudioReading:
			projected.audioAddress === undefined
				? undefined
				: "This language uses a recording address from CommCare HQ.",
		...projected,
	};
}
