import {
	workerNavigationAudio,
	workerNavigationFile,
} from "@/lib/commcare/multimedia/navigationMediaLocale";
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
	installedMediaAtPath,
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
} from "@/lib/domain/navigationMedia";
import { ordinaryAssetInInstallation } from "@/lib/domain/navigationPackaging";
import { previewPlatformRules } from "../platform";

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
	const resolvedMedia = installedMediaAtPath(
		placements.values(),
		isRetainedFileInstalled,
	);
	const installedAssetAt = (address: string | undefined) => {
		if (address === undefined || platform === undefined) return undefined;
		const path =
			previewPlatformRules(platform).addressedMedia === "media-mount"
				? androidNavigationMediaPath(address)
				: address;
		return resolvedMedia(path)?.asset;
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
		const installed = installedAssetAt(audio.audioAddress);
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
			const file = workerNavigationFile(
				"icon",
				carrier,
				app,
				language,
				order,
				(code, layer) => {
					placementAvailable = isPlacedFileInstalled(
						carrier,
						"icon",
						code,
						layer,
					);
				},
			);
			const icon = typeof file === "string" ? file : undefined;
			const translatedIcon = installedAssetAt(
				typeof file === "object" ? file.address : undefined,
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
			const file =
				carrier && language
					? workerNavigationFile("icon", carrier, app, language, order)
					: undefined;
			const selected = typeof file === "object" ? file.address : undefined;
			return selected !== undefined &&
				(isNavigationIconAddress(selected) ||
					(platform !== undefined &&
						previewPlatformRules(platform).addressedMedia === "media-mount" &&
						isRelativeNavigationIconAddress(selected)))
				? selected
				: undefined;
		},
		audioAt,
	};
}
