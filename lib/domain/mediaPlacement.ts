import { z } from "zod";
import type { PersistableDoc } from "./blueprint";
import { CASE_IMAGE_VIEWS, caseImageMapSelection } from "./caseImageFiles";
import { caseMappingRowUuid } from "./caseMappingRows";
import {
	effectiveAppLocalization,
	languageWireCodeSchema,
} from "./localization";
import { caseListColumnTextShows } from "./modules";
import { MEDIA_ROLES, mediaAssetIdSchema, storedFormMedia } from "./multimedia";
import {
	type NavigationMedia,
	navigationMediaOverride,
	ordinaryNavigationAudioAddress,
	ordinaryNavigationIconAddress,
	storedNavigationFile,
} from "./navigationMedia";
import { ownRecordValue } from "./records";
import { uuidSchema } from "./uuid";

const navigationMediaSiteSchema = z.strictObject({
	kind: z.enum(["module", "form", "case-list", "register"]),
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
	slot: z.enum(["label", "help"]),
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
	const register = doc.modules[site.owner]?.caseListRegistrationForm;
	return register?.kind === "always" ? register : undefined;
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
					site.slot === "label"
						? "label_media" in question
							? question.label_media
							: undefined
						: "help_media" in question
							? question.help_media
							: undefined;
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
		if (module.caseListRegistrationForm?.kind === "always")
			owners.set(module.caseListRegistrationForm, {
				kind: "register",
				owner: module.uuid,
			});
	}
	for (const form of Object.values(doc.forms))
		owners.set(form, { kind: "form", owner: form.uuid });
	return owners;
}

/** An app-string substitution does not install bytes. Ordinary uses of
 * that exact saved path determine which language builds include the file. */
export function retainedMediaFileIsInstalled(
	files: readonly RetainedMediaPlacement[],
	asset: string,
	sourcePath: string,
	codes: ReadonlySet<string> | undefined,
	doc: PersistableDoc,
): boolean {
	const available = (codes: ReadonlySet<string> | undefined) =>
		files.some(({ asset: owner, sourcePath: path, site }) => {
			if (owner !== asset || path !== sourcePath) return false;
			if (site.kind === "logo" || site.kind === "lookup") return true;
			if ("layer" in site && site.layer === "override") {
				if (site.role !== "icon") return false;
				const app = effectiveAppLocalization(doc.localization);
				const language = app.languageOrder.find(
					(tag) => app.wireCodes[tag] === site.language,
				);
				const carrier = navigationCarrier(doc, site);
				return (
					language !== undefined &&
					ownRecordValue(carrier?.mediaByLanguage, language)
						?.iconPackagedByLogo === true
				);
			}
			if (site.kind === "case-image") {
				if (site.view !== undefined) return false;
				const app = effectiveAppLocalization(doc.localization);
				const appCodes = app.languageOrder.map((tag) => app.wireCodes[tag]);
				const column = Object.values(doc.modules)
					.flatMap((module) => module.caseListConfig?.columns ?? [])
					.find((column) => column.uuid === site.owner);
				if (column?.kind !== "image-map") return false;
				const row = column.mapping.find(
					(row) => caseMappingRowUuid(column.uuid, row) === site.row,
				);
				return (
					row !== undefined &&
					[...(codes ?? [undefined])].some((code) => {
						const selected = caseImageMapSelection(row, code, appCodes);
						return (
							selected?.file === asset && selected.language === site.language
						);
					})
				);
			}
			return (
				codes === undefined ||
				site.language === undefined ||
				codes.has(site.language)
			);
		});
	return available(undefined) && (codes === undefined || available(codes));
}

export function formMediaSiteOwners(doc: PersistableDoc) {
	type Owner =
		| Pick<z.infer<typeof questionMediaSiteSchema>, "kind" | "owner" | "slot">
		| Pick<z.infer<typeof choiceMediaSiteSchema>, "kind" | "owner">;
	const owners = new Map<import("./multimedia").Media, Owner>();
	if (!doc.appSettings.retainedMediaPlacements?.length) return owners;
	for (const field of Object.values(doc.fields)) {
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
