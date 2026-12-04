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
	return {
		projected<T extends NavigationMedia>(carrier: T): T {
			if (!language || (!carrier.mediaByLanguage && !carrier.mediaByFormerCode))
				return carrier;
			return {
				...carrier,
				icon: navigationFilesInLanguage(carrier, language, app, order).icon,
				audioLabel: workerNavigationAudio(carrier, app, language, order)
					.audioLabel,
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
		audioAt(carrier: NavigationMedia | undefined) {
			if (!carrier || !language) return { audioLabel: carrier?.audioLabel };
			return workerNavigationAudio(carrier, app, language, order);
		},
	};
}
