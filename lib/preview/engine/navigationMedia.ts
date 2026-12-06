import { readLocaleValueAsCore } from "@/lib/commcare/localeFile";
import { workerNavigationAudio } from "@/lib/commcare/multimedia/navigationAudioLocale";
import {
	type BlueprintDoc,
	effectiveAppLocalization,
	type LanguageTag,
	type Platform,
	type Uuid,
} from "@/lib/domain";
import { installationLanguages } from "@/lib/domain/installationProfiles";
import {
	activeRetainedMediaPlacements,
	mediaSiteKey,
	type NavigationMediaSite,
	navigationMediaSiteOwners,
	retainedMediaAvailability,
} from "@/lib/domain/mediaPlacement";
import {
	androidNavigationMediaPath,
	isNavigationIconAddress,
	isRelativeNavigationIconAddress,
	type NavigationMedia,
	navigationFilesInLanguage,
} from "@/lib/domain/navigationMedia";
import { ordinaryAssetInInstallation } from "@/lib/domain/navigationPackaging";

export function previewNavigationMedia(
	doc: BlueprintDoc,
	language?: LanguageTag,
	profileUuid?: Uuid,
	platform?: Platform,
) {
	const app = effectiveAppLocalization(doc.localization);
	const order =
		profileUuid && doc.appSettings.installationProfiles?.[profileUuid]
			? installationLanguages(doc, profileUuid)
			: undefined;
	const placements = activeRetainedMediaPlacements(doc);
	const owners = navigationMediaSiteOwners(doc);
	const codes = order && new Set(order.map((tag) => app.wireCodes[tag]));
	const isRetainedFileInstalled = retainedMediaAvailability(
		doc,
		placements.values(),
		codes,
	);
	const placementsByPath = Map.groupBy(
		placements.values(),
		(file) => file.sourcePath,
	);
	const androidAssetAt = (address: string | undefined) => {
		if (platform !== "android" || address === undefined) return undefined;
		const path = androidNavigationMediaPath(address);
		return path === undefined || path === address
			? undefined
			: placementsByPath
					.get(path)
					?.find((file) => isRetainedFileInstalled(file.asset, path) === true)
					?.asset;
	};
	const isPlacedFileInstalled = (
		carrier: NavigationMedia,
		role: NavigationMediaSite["role"],
		wireCode: string,
		layer: NavigationMediaSite["layer"],
	) => {
		const owner = owners.get(carrier);
		if (!owner) return undefined;
		const placement = placements.get(
			mediaSiteKey({ ...owner, role, language: wireCode, layer }),
		);
		return (
			placement &&
			isRetainedFileInstalled(placement.asset, placement.sourcePath)
		);
	};
	const audioAt = (carrier: NavigationMedia | undefined) => {
		if (!carrier || !language) return { audioLabel: carrier?.audioLabel };
		let placementAvailable: boolean | undefined;
		const audio = workerNavigationAudio(
			carrier,
			app,
			language,
			order,
			(code, layer) => {
				placementAvailable = isPlacedFileInstalled(
					carrier,
					"audio",
					code,
					layer,
				);
			},
		);
		const installed = androidAssetAt(audio.audioAddress);
		if (installed !== undefined) return { audioLabel: installed };
		if (placementAvailable !== undefined)
			return placementAvailable ? audio : { audioAddress: "" };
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
			if (
				!language ||
				(!carrier.mediaByLanguage &&
					!carrier.mediaByFormerCode &&
					!owners.has(carrier))
			)
				return carrier;
			let placementAvailable: boolean | undefined;
			const { icon, iconAddress } = navigationFilesInLanguage(
				carrier,
				language,
				app,
				order,
				({ role, wireCode, layer }) => {
					if (role === "icon")
						placementAvailable = isPlacedFileInstalled(
							carrier,
							"icon",
							wireCode,
							layer,
						);
				},
			);
			const translatedIcon = androidAssetAt(
				iconAddress === undefined
					? undefined
					: readLocaleValueAsCore("icon", iconAddress),
			);
			return {
				...carrier,
				icon:
					translatedIcon !== undefined
						? translatedIcon
						: placementAvailable === false
							? undefined
							: placementAvailable === true
								? icon
								: icon !== undefined &&
										order !== undefined &&
										icon !== doc.logo &&
										!ordinaryAssetInInstallation(
											doc,
											app,
											"icon",
											icon,
											order,
										) &&
										!Object.values(carrier.mediaByLanguage ?? {}).some(
											(slots) =>
												slots.iconOverride === icon && slots.iconPackagedByLogo,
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
			return selected !== undefined &&
				(isNavigationIconAddress(selected) ||
					(platform === "android" && isRelativeNavigationIconAddress(selected)))
				? selected
				: undefined;
		},
		audioAt,
	};
}
