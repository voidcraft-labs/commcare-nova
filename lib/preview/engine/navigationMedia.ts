import { readLocaleValueAsCore } from "@/lib/commcare/localeFile";
import { workerNavigationAudio } from "@/lib/commcare/multimedia/navigationAudioLocale";
import {
	type BlueprintDoc,
	effectiveAppLocalization,
	type LanguageTag,
	type Uuid,
} from "@/lib/domain";
import { installationLanguages } from "@/lib/domain/installationProfiles";
import {
	isNavigationIconAddress,
	type NavigationMedia,
	navigationFilesInLanguage,
	ordinaryAssetInInstallation,
} from "@/lib/domain/navigationMedia";

export function previewNavigationMedia(
	doc: BlueprintDoc,
	language?: LanguageTag,
	profileUuid?: Uuid,
) {
	const app = effectiveAppLocalization(doc.localization);
	const order =
		profileUuid && doc.appSettings.installationProfiles?.[profileUuid]
			? installationLanguages(doc, profileUuid)
			: undefined;
	const audioAt = (carrier: NavigationMedia | undefined) => {
		if (!carrier || !language) return { audioLabel: carrier?.audioLabel };
		const audio = workerNavigationAudio(carrier, app, language, order);
		return audio.audioLabel !== undefined &&
			order !== undefined &&
			!ordinaryAssetInInstallation(
				doc,
				app,
				"audioLabel",
				audio.audioLabel,
				order,
			)
			? { audioAddress: "" }
			: audio;
	};
	return {
		projected<T extends NavigationMedia>(carrier: T): T {
			if (!language || (!carrier.mediaByLanguage && !carrier.mediaByFormerCode))
				return carrier;
			const { icon } = navigationFilesInLanguage(carrier, language, app, order);
			return {
				...carrier,
				icon:
					icon !== undefined &&
					order !== undefined &&
					icon !== doc.logo &&
					!ordinaryAssetInInstallation(doc, app, "icon", icon, order) &&
					!Object.values(carrier.mediaByLanguage ?? {}).some(
						(slots) => slots.iconOverride === icon && slots.iconPackagedByLogo,
					)
						? undefined
						: icon,
				audioLabel: audioAt(carrier).audioLabel,
			};
		},
		iconAddressAt(carrier: NavigationMedia | undefined) {
			const stored =
				carrier && language
					? navigationFilesInLanguage(carrier, language, app, order).iconAddress
					: undefined;
			const selected =
				stored === undefined
					? undefined
					: readLocaleValueAsCore("icon", stored);
			return selected !== undefined && isNavigationIconAddress(selected)
				? selected
				: undefined;
		},
		audioAt,
	};
}
