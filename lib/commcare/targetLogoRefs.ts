/**
 * The `logo_refs` an update sends to an app a CommCare HQ target holds.
 *
 * An update that names `logo_refs` replaces HQ's whole dict, and one that
 * names none keeps it (`models/applications.py::_merge_source_into_app`).
 * Publish writes no logo of its own, so the key is sent only to take out
 * path-only entries: an entry whose only key is `path`. HQ's linked-app
 * pull reads `m_id` from every entry and fails on one without it
 * (`models/applications.py::LinkedApplication.reapply_overrides`), and
 * HQ's own uploader never writes one without it
 * (`hqmedia/views.py::ProcessLogoFileUploadView`).
 *
 * Built from the publish's last read of the app's source before the
 * import, like the overlays of `targetOverlay.ts`, so a logo uploaded in
 * HQ before that read is kept. Pure: no I/O.
 */

import { type BlueprintDoc, effectiveAppLocalization } from "@/lib/domain";
import { caseMappingRowUuid } from "@/lib/domain/caseMappingRows";
import {
	activeRetainedMediaPlacements,
	mediaSiteKey,
	retainedMediaAvailability,
} from "@/lib/domain/mediaPlacement";
import { describeCarrier, walkAssetRefs } from "@/lib/domain/mediaRefs";
import { navigationAssetPackaged } from "@/lib/domain/navigationPackaging";
import type { HqAppSource } from "./hq/appSource";
import { type AssetManifest, jrFileRef } from "./multimedia/assetWirePath";
import { placedMediaRef } from "./multimedia/placedFiles";

/** A completed logo upload keeps its slot's exact path and its media ID. */
export function isUploadedLogoReference(
	slot: string,
	ref: unknown,
): ref is { path: string; m_id: string } {
	if (typeof ref !== "object" || ref === null || Array.isArray(ref))
		return false;
	const { path, m_id: mediaId } = ref as { path?: unknown; m_id?: unknown };
	if (typeof mediaId !== "string" || mediaId === "") return false;
	const prefix = `jr://file/commcare/logo/data/${slot}`;
	if (typeof path !== "string" || !path.startsWith(prefix)) return false;
	const extension = path.slice(prefix.length);
	return (
		extension === "" || (extension.startsWith(".") && !extension.includes("/"))
	);
}

export function uploadedLogoPaths(
	logoRefs: Readonly<Record<string, unknown>>,
): Set<string> {
	const paths = new Set<string>();
	for (const [slot, reference] of Object.entries(logoRefs))
		if (isUploadedLogoReference(slot, reference)) paths.add(reference.path);
	return paths;
}

export function missingTargetLogoCarriers(
	doc: BlueprintDoc,
	assets: AssetManifest,
	source: Pick<HqAppSource, "logoRefs" | "multimediaMap"> | null,
	unverified?: ReadonlySet<string>,
): string[] {
	const paths = new Set(
		source?.multimediaMap?.flatMap((entry) =>
			entry.mediaType === "CommCareImage" && entry.multimediaId
				? [entry.path]
				: [],
		),
	);
	const logoPaths = uploadedLogoPaths(source?.logoRefs ?? {});
	const verifiedLogo = (path: string | undefined) =>
		path !== undefined &&
		logoPaths.has(path) &&
		paths.has(path) &&
		!unverified?.has(path);
	const languages = effectiveAppLocalization(doc.localization);
	const placements = activeRetainedMediaPlacements(doc);
	const ordinary = [...placements.values()].filter(
		({ site, requiresTargetLogo }) =>
			!requiresTargetLogo &&
			site.kind !== "logo" &&
			!(site.kind === "case-image" && site.view !== undefined) &&
			!("layer" in site && site.layer === "override"),
	);
	const isOrdinaryFileInstalled = retainedMediaAvailability(
		doc,
		ordinary,
		undefined,
	);
	const profileAvailability = Object.values(
		doc.appSettings.installationProfiles ?? {},
	).map((profile) => ({
		languages: new Set(profile.languages),
		carries: retainedMediaAvailability(
			doc,
			ordinary,
			new Set(profile.languages.map((tag) => languages.wireCodes[tag])),
		),
	}));
	const retainedOrdinaryInEveryInstallation = (
		assetId: string,
		sourcePath: string,
		language: string,
	) =>
		isOrdinaryFileInstalled(assetId, sourcePath) &&
		profileAvailability.every(
			({ languages, carries }) =>
				!languages.has(language) || carries(assetId, sourcePath),
		);
	const caseImagesByRow = new Map<string, string[]>();
	for (const {
		asset,
		sourcePath,
		site,
		requiresTargetLogo,
	} of placements.values()) {
		if (!requiresTargetLogo || site.kind !== "case-image") continue;
		const language = languages.languageOrder.find(
			(tag) => languages.wireCodes[tag] === site.language,
		);
		if (
			language === undefined ||
			retainedOrdinaryInEveryInstallation(asset, sourcePath, language)
		)
			continue;
		if (verifiedLogo(placedMediaRef(asset, sourcePath, assets))) continue;
		const paths = caseImagesByRow.get(site.row) ?? [];
		paths.push(asset);
		caseImagesByRow.set(site.row, paths);
	}
	return [...walkAssetRefs(doc)].flatMap((reference) => {
		const { location, assetId } = reference;
		if (location.kind === "image_map_mapping") {
			const column = doc.modules[
				location.moduleUuid
			]?.caseListConfig?.columns.find(
				(one) => one.uuid === location.columnUuid,
			);
			if (column?.kind !== "image-map") return [];
			const row = column.mapping[location.rowIndex];
			return row &&
				caseImagesByRow
					.get(caseMappingRowUuid(column.uuid, row))
					?.includes(assetId)
				? [describeCarrier(reference)]
				: [];
		}
		const { language } = location;
		if (!location.iconPackagedByLogo || !language) return [];
		const base =
			location.kind === "module_icon"
				? { kind: "module" as const, owner: location.moduleUuid }
				: location.kind === "form_icon"
					? { kind: "form" as const, owner: location.formUuid }
					: location.kind === "case_list_icon"
						? { kind: "case-list" as const, owner: location.moduleUuid }
						: location.kind === "case_list_registration_icon"
							? { kind: "register" as const, owner: location.moduleUuid }
							: undefined;
		const code = languages.wireCodes[language];
		const retained =
			base &&
			code &&
			placements.get(
				mediaSiteKey({
					...base,
					role: "icon",
					language: code,
					layer: "override",
				}),
			);
		if (
			retained
				? retainedOrdinaryInEveryInstallation(
						assetId,
						retained.sourcePath,
						language,
					)
				: navigationAssetPackaged(doc, languages, "icon", language, assetId)
		)
			return [];
		const asset = assets.get(assetId);
		const path = retained
			? placedMediaRef(assetId, retained.sourcePath, assets)
			: asset && jrFileRef(asset.wirePath);
		return verifiedLogo(path) ? [] : [describeCarrier(reference)];
	});
}

function isPathOnlyEntry(entry: unknown): boolean {
	if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
		return false;
	}
	const keys = Object.keys(entry);
	return keys.length === 1 && keys[0] === "path";
}

/**
 * The target's `logo_refs` without its path-only entries, every other
 * entry kept as HQ holds it; `null` when it holds no path-only entry, so
 * the update leaves the key out and HQ keeps the dict.
 */
export function withoutPathOnlyLogoRefs(
	logoRefs: Readonly<Record<string, unknown>>,
): Record<string, unknown> | null {
	const kept = Object.entries(logoRefs).filter(
		([, entry]) => !isPathOnlyEntry(entry),
	);
	if (kept.length === Object.keys(logoRefs).length) return null;
	return Object.fromEntries(kept);
}
