import { z } from "zod";
import type { BlueprintDoc, PersistableDoc } from "./blueprint";
import { CASE_IMAGE_VIEWS, caseImageMapSelection } from "./caseImageFiles";
import { caseMappingRowUuid } from "./caseMappingRows";
import { formMediaPackagingBundle } from "./formMediaPackaging";
import {
	effectiveAppLocalization,
	languageWireCodeSchema,
} from "./localization";
import { caseListColumnTextShows, dormantRegistrationMedia } from "./modules";
import {
	MEDIA_ROLES,
	mediaAssetIdSchema,
	retainedFormMediaRoleSchema,
	storedFormMedia,
} from "./multimedia";
import {
	type NavigationMedia,
	navigationMediaOverride,
	ordinaryNavigationAudioAddress,
	ordinaryNavigationIconAddress,
	storedNavigationFile,
} from "./navigationMedia";
import type { NavigationMediaProblem } from "./navigationPackaging";
import { ownRecordValue } from "./records";
import { uuidSchema } from "./uuid";

const navigationMediaSiteSchema = z.strictObject({
	kind: z.enum(["module", "form", "case-list", "register", "register-package"]),
	owner: uuidSchema,
	role: z.enum(["icon", "audio"]),
	language: languageWireCodeSchema,
	layer: z.enum(["ordinary", "override"]),
});

export type NavigationMediaSite = z.infer<typeof navigationMediaSiteSchema>;

const questionMediaSiteSchema = z.strictObject({
	kind: z.literal("question"),
	owner: uuidSchema,
	role: z.enum(MEDIA_ROLES),
	slot: retainedFormMediaRoleSchema,
	language: languageWireCodeSchema,
});

const choiceMediaSiteSchema = z.strictObject({
	kind: z.literal("choice"),
	owner: uuidSchema,
	role: z.enum(MEDIA_ROLES),
	language: languageWireCodeSchema,
});

const caseImageMediaSiteSchema = z.strictObject({
	kind: z.literal("case-image"),
	owner: uuidSchema,
	row: uuidSchema,
	view: z.enum(CASE_IMAGE_VIEWS).optional(),
	language: languageWireCodeSchema.optional(),
});

export const mediaSiteSchema = z.union([
	navigationMediaSiteSchema,
	questionMediaSiteSchema,
	choiceMediaSiteSchema,
	caseImageMediaSiteSchema,
	z.strictObject({ kind: z.literal("lookup"), owner: uuidSchema }),
	z.strictObject({ kind: z.literal("logo") }),
]);
export type MediaSite = z.infer<typeof mediaSiteSchema>;

/** A source file used by one particular slot. The media asset still owns the
 * bytes. Several saved paths to those bytes can have different installation
 * availability, so the path belongs where the worker selects the file. */
export const retainedMediaPlacementSchema = z.strictObject({
	site: mediaSiteSchema,
	asset: mediaAssetIdSchema,
	sourcePath: z.string().min(1),
	/** The source installation can supply this file from a target-uploaded logo. */
	requiresTargetLogo: z.literal(true).optional(),
});
export type RetainedMediaPlacement = z.infer<
	typeof retainedMediaPlacementSchema
>;

export function mediaSiteKey(site: MediaSite): string {
	switch (site.kind) {
		case "module":
		case "form":
		case "case-list":
		case "register":
		case "register-package":
			return JSON.stringify([
				site.kind,
				site.owner,
				site.role,
				site.language,
				site.layer,
			]);
		case "question":
			return JSON.stringify([
				site.kind,
				site.owner,
				site.role,
				site.slot,
				site.language,
			]);
		case "choice":
			return JSON.stringify([site.kind, site.owner, site.role, site.language]);
		case "case-image":
			return JSON.stringify([
				site.kind,
				site.owner,
				site.row,
				site.view,
				site.language,
			]);
		case "lookup":
			return JSON.stringify([site.kind, site.owner]);
		case "logo":
			return JSON.stringify([site.kind]);
	}
}

function navigationCarrier(
	doc: PersistableDoc,
	site: NavigationMediaSite,
): NavigationMedia | undefined {
	if (site.kind === "module") return doc.modules[site.owner];
	if (site.kind === "form") return doc.forms[site.owner];
	if (site.kind === "case-list")
		return doc.modules[site.owner]?.caseListMenuItem;
	return doc.modules[site.owner]?.caseListRegistrationForm;
}

/** Only a placement whose carrier still refers to the imported asset can
 * add a file to the build. Replacing or deleting the attachment stops its
 * former path from taking part. Undo can restore the same attachment. */
export function activeRetainedMediaPlacements(
	doc: PersistableDoc,
): ReadonlyMap<string, RetainedMediaPlacement> {
	const retained = doc.appSettings.retainedMediaPlacements;
	const active = new Map<string, RetainedMediaPlacement>();
	if (!retained?.length) return active;
	const app = effectiveAppLocalization(doc.localization);
	const tagOf = new Map(
		app.languageOrder.map((tag) => [app.wireCodes[tag], tag]),
	);

	const choices = new Map(
		Object.values(doc.fields).flatMap((field) =>
			(field.kind === "single_select" || field.kind === "multi_select") &&
			field.optionsSource.kind === "inline"
				? field.optionsSource.options.map(
						({ uuid, media }) => [uuid, media] as const,
					)
				: [],
		),
	);
	const imageMaps = new Map(
		Object.values(doc.modules).flatMap((module) =>
			(module.caseListConfig?.columns ?? []).flatMap((column) =>
				column.kind === "image-map" && caseListColumnTextShows(column)
					? [[column.uuid, column] as const]
					: [],
			),
		),
	);
	function at(site: MediaSite) {
		switch (site.kind) {
			case "logo":
				return doc.logo;
			case "lookup":
				return doc.modules[site.owner]?.caseListConfig?.deviceLookup?.icon;
			case "choice": {
				const tag = tagOf.get(site.language);
				return (
					tag &&
					storedFormMedia(choices.get(site.owner), tag, app.defaultLanguage)?.[
						site.role
					]
				);
			}
			case "question": {
				const tag = tagOf.get(site.language);
				const question = doc.fields[site.owner];
				if (!question || !tag) return undefined;
				const bundle =
					question.retainedMedia?.[site.slot] ??
					(site.slot === "label" && "label_media" in question
						? question.label_media
						: site.slot === "help" && "help_media" in question
							? question.help_media
							: undefined);
				return storedFormMedia(bundle, tag, app.defaultLanguage)?.[site.role];
			}
			case "case-image": {
				const column = imageMaps.get(site.owner);
				const row = column?.mapping.find(
					(entry) => caseMappingRowUuid(site.owner, entry) === site.row,
				);
				if (!row) return undefined;
				if (site.language === undefined)
					return site.view === undefined ? row.assetId : undefined;
				const files =
					site.view === undefined
						? row.filesByCode
						: row.imageOverrides?.[site.view];
				return ownRecordValue(files, site.language);
			}
			case "register-package": {
				if (site.layer !== "ordinary") return undefined;
				const carrier = dormantRegistrationMedia(
					doc.modules[site.owner],
					doc.forms,
				);
				return ownRecordValue(carrier?.filesByCode, site.language)?.[
					site.role === "icon" ? "icon" : "audioLabel"
				];
			}
			default: {
				const carrier = navigationCarrier(doc, site);
				if (!carrier) return undefined;
				const tag = tagOf.get(site.language);
				const role = site.role === "icon" ? "icon" : "audioLabel";
				if (site.layer === "override")
					return tag && navigationMediaOverride(carrier, role, tag);
				if (tag === undefined)
					return ownRecordValue(carrier.mediaByFormerCode, site.language)?.[
						role
					];
				const missing =
					role === "icon"
						? ordinaryNavigationIconAddress(carrier, tag)
						: ordinaryNavigationAudioAddress(carrier, tag);
				return missing === undefined
					? storedNavigationFile(carrier, role, tag)
					: undefined;
			}
		}
	}

	for (const placement of retained) {
		if (at(placement.site) === placement.asset)
			active.set(mediaSiteKey(placement.site), placement);
	}
	return active;
}

export function navigationMediaSiteOwners(doc: PersistableDoc) {
	const owners = new Map<
		NavigationMedia,
		Pick<NavigationMediaSite, "kind" | "owner">
	>();
	if (!doc.appSettings.retainedMediaPlacements?.length) return owners;
	for (const module of Object.values(doc.modules)) {
		owners.set(module, { kind: "module", owner: module.uuid });
		if (module.caseListMenuItem)
			owners.set(module.caseListMenuItem, {
				kind: "case-list",
				owner: module.uuid,
			});
		if (module.caseListRegistrationForm)
			owners.set(module.caseListRegistrationForm, {
				kind: "register",
				owner: module.uuid,
			});
	}
	for (const form of Object.values(doc.forms))
		owners.set(form, { kind: "form", owner: form.uuid });
	return owners;
}

/** Resolve a released file at the exact address held by the media map. */
export function installedMediaAtPath(
	placements: Iterable<RetainedMediaPlacement>,
	available: (asset: string, path: string) => boolean | undefined,
) {
	const byPath = Map.groupBy(placements, (file) => file.sourcePath);
	return (path: string | undefined) => {
		if (path === undefined) return;
		const file = byPath
			.get(path)
			?.find((one) => available(one.asset, path) === true);
		return file && { asset: file.asset, path };
	};
}

/** An app-string substitution does not install bytes. The full build keeps
 * files requested by ordinary carriers, then the language build picks from
 * those files. Undefined means this path has no retained placements. */
export function retainedMediaAvailability(
	doc: BlueprintDoc,
	files: Iterable<RetainedMediaPlacement>,
	codes: ReadonlySet<string> | undefined,
): (asset: string, sourcePath: string) => boolean | undefined {
	const key = (asset: string, path: string) => JSON.stringify([asset, path]);
	const byPath = Map.groupBy(files, ({ asset, sourcePath }) =>
		key(asset, sourcePath),
	);
	if (!byPath.size) return () => undefined;
	const app = effectiveAppLocalization(doc.localization);
	const tags = new Map(
		app.languageOrder.map((tag) => [app.wireCodes[tag], tag]),
	);
	const appCodes = [...tags.keys()];
	const imageRows = new Map(
		Object.values(doc.modules).flatMap((module) =>
			(module.caseListConfig?.columns ?? []).flatMap((column) =>
				column.kind === "image-map"
					? column.mapping.map(
							(row) =>
								[
									key(column.uuid, caseMappingRowUuid(column.uuid, row)),
									row,
								] as const,
						)
					: [],
			),
		),
	);
	const cache = new Map<string, boolean>();
	function available(
		placements: readonly RetainedMediaPlacement[],
		languages: ReadonlySet<string> | undefined,
	) {
		return placements.some(({ asset, site, requiresTargetLogo }) => {
			if (requiresTargetLogo) return true;
			if (site.kind === "logo" || site.kind === "lookup") return true;
			if (site.kind === "question") {
				const field = doc.fields[site.owner];
				const language = tags.get(site.language);
				return (
					field !== undefined &&
					language !== undefined &&
					(languages === undefined || languages.has(site.language)) &&
					storedFormMedia(
						formMediaPackagingBundle(doc, field, site.slot),
						language,
						app.defaultLanguage,
					)?.[site.role] === asset
				);
			}
			if ("layer" in site && site.layer === "override") {
				if (site.role !== "icon") return false;
				const language = tags.get(site.language);
				const carrier = navigationCarrier(doc, site);
				return (
					language !== undefined &&
					ownRecordValue(carrier?.mediaByLanguage, language)
						?.iconPackagedByLogo === true
				);
			}
			if (site.kind === "case-image") {
				if (site.view !== undefined) return false;
				const row = imageRows.get(key(site.owner, site.row));
				if (!row) return false;
				for (const code of languages ?? [undefined]) {
					const selected = caseImageMapSelection(row, code, appCodes);
					if (selected?.file === asset && selected.language === site.language)
						return true;
				}
				return false;
			}
			return (
				languages === undefined ||
				site.language === undefined ||
				languages.has(site.language)
			);
		});
	}
	return (asset, sourcePath) => {
		const file = key(asset, sourcePath);
		const placements = byPath.get(file);
		if (placements === undefined) return undefined;
		const cached = cache.get(file);
		if (cached !== undefined) return cached;
		const carried =
			available(placements, undefined) &&
			(codes === undefined || available(placements, codes));
		cache.set(file, carried);
		return carried;
	};
}

/** An adopted override must keep a carrier of its saved file path. A
 * different path to the same bytes does not supply that override on HQ. */
export function retainedNavigationPackageProblem(
	doc: BlueprintDoc,
	carrier: NavigationMedia | undefined,
): NavigationMediaProblem | undefined {
	if (
		!carrier?.mediaByLanguage ||
		!doc.appSettings.retainedMediaPlacements?.length
	)
		return undefined;
	const owners = navigationMediaSiteOwners(doc);
	const owner = owners.get(carrier);
	if (!owner) return undefined;
	const active = activeRetainedMediaPlacements(doc);
	const available = retainedMediaAvailability(doc, active.values(), undefined);
	const app = effectiveAppLocalization(doc.localization);
	for (const [language, slots] of Object.entries(carrier.mediaByLanguage)) {
		const code = app.wireCodes[language];
		if (!code) continue;
		for (const role of ["icon", "audio"] as const) {
			const asset =
				role === "icon" ? slots.iconOverride : slots.audioLabelOverride;
			if (!asset) continue;
			const held = active.get(
				mediaSiteKey({ ...owner, role, language: code, layer: "override" }),
			);
			if (held && available(asset, held.sourcePath) === false)
				return {
					kind: "override-needs-package",
					role: role === "icon" ? "icon" : "audioLabel",
				};
		}
	}
	return undefined;
}

export function formMediaSiteOwners(doc: PersistableDoc) {
	type Owner =
		| Pick<z.infer<typeof questionMediaSiteSchema>, "kind" | "owner" | "slot">
		| Pick<z.infer<typeof choiceMediaSiteSchema>, "kind" | "owner">;
	const owners = new Map<import("./multimedia").Media, Owner>();
	if (!doc.appSettings.retainedMediaPlacements?.length) return owners;
	for (const field of Object.values(doc.fields)) {
		for (const slot of retainedFormMediaRoleSchema.options) {
			const media = field.retainedMedia?.[slot];
			if (media)
				owners.set(media, { kind: "question", owner: field.uuid, slot });
		}
		if ("label_media" in field && field.label_media)
			owners.set(field.label_media, {
				kind: "question",
				owner: field.uuid,
				slot: "label",
			});
		if ("help_media" in field && field.help_media)
			owners.set(field.help_media, {
				kind: "question",
				owner: field.uuid,
				slot: "help",
			});
		if (
			(field.kind === "single_select" || field.kind === "multi_select") &&
			field.optionsSource.kind === "inline"
		) {
			for (const option of field.optionsSource.options)
				if (option.media)
					owners.set(option.media, { kind: "choice", owner: option.uuid });
		}
	}
	return owners;
}
