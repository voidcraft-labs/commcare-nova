import type { BlueprintDoc } from "@/lib/domain";
import { iconRefSchema } from "@/lib/domain/builtinIcons";
import {
	type CaseImageOverride,
	caseImageOverride,
	caseImageView,
} from "@/lib/domain/caseImageFiles";
import { caseMappingRowUuid } from "@/lib/domain/caseMappingRows";
import { type MediaAssetId, mediaAssetIdSchema } from "@/lib/domain/multimedia";
import { recordWithValue } from "@/lib/domain/records";
import { keyAsVariable } from "../../suite/case-list/keyVariable";
import type { CaseImageLocale } from "../../suite/case-list/types";
import { uploadedLogoPaths } from "../../targetLogoRefs";
import type { HeldTranslationKey } from "../appShell";
import { withCandidate } from "../candidate";
import { defineClaims, take } from "../claims";
import type { ReadContext } from "../context";
import { isJsonObject } from "../jsonCursor";
import { recordMediaPlacementCandidate } from "../mediaPlacementCandidates";
import {
	installedAndroidMediaPath,
	separateInstallationPaths,
	sourceBuildCarriesPath,
	withSeparateMediaPaths,
} from "../menus/navMedia";

const C = defineClaims("caseList.imageOverrides", {
	image: take(
		"application-and-settings/translations-generated-case-image",
		"schema:Application.translations",
	),
});

interface HeldImageFile {
	readonly locale: CaseImageLocale;
	readonly code: string;
	readonly file: CaseImageOverride;
	readonly path: string;
	readonly requiresTargetLogo?: true;
}

const filesByRead = new WeakMap<ReadContext, HeldImageFile[]>();

function* sourceImageRows(ctx: ReadContext, doc: BlueprintDoc) {
	const modules = ctx.input.source.raw.modules;
	if (!Array.isArray(modules)) return;
	const columns = new Map(
		Object.values(doc.modules).flatMap((module) =>
			(module.caseListConfig?.columns ?? []).flatMap((column) =>
				column.kind === "image-map" ? [[column.uuid, column] as const] : [],
			),
		),
	);
	for (const owner of ctx.facts.detailColumnOwners) {
		const column = columns.get(owner.uuid);
		if (column === undefined) continue;
		for (const side of ["short", "long"] as const) {
			const location = owner[side]?.match(
				/^\/modules\/(\d+)\/case_details\/(short|long)\/columns\/(\d+)$/,
			);
			if (location === undefined || location === null) continue;
			const [, moduleIndex, , position] = location;
			const module = modules[Number(moduleIndex)];
			const details = isJsonObject(module) && module.case_details;
			const detail = isJsonObject(details) && details[side];
			const rows = isJsonObject(detail) && detail.columns;
			const raw = Array.isArray(rows) && rows[Number(position)];
			if (
				!isJsonObject(raw) ||
				!Array.isArray(raw.enum) ||
				typeof raw.field !== "string" ||
				(raw.format !== "enum-image" && raw.format !== "clickable-icon")
			)
				continue;
			const field = raw.field.replace(/[#=]/g, "");
			for (const [index, item] of raw.enum.entries()) {
				const entry = column.mapping[index];
				if (
					!isJsonObject(item) ||
					typeof item.key !== "string" ||
					entry === undefined
				)
					continue;
				const row = caseMappingRowUuid(column.uuid, entry);
				yield {
					column: column.uuid,
					row,
					entry,
					side,
					moduleIndex,
					position,
					field,
					key: item.key,
					files: item.value,
				};
			}
		}
	}
}

export function recordOrdinaryCaseImagePaths(
	ctx: ReadContext,
	doc: BlueprintDoc,
): void {
	for (const { column, row, entry, files } of sourceImageRows(ctx, doc)) {
		if (!isJsonObject(files)) continue;
		for (const [language, path] of Object.entries(files)) {
			const asset = entry.filesByCode?.[language] ?? entry.assetId;
			const uploaded = mediaAssetIdSchema.safeParse(asset);
			if (typeof path !== "string" || !path || !uploaded.success) continue;
			recordMediaPlacementCandidate(ctx, {
				asset: uploaded.data,
				sourcePath: path,
				site: {
					kind: "case-image",
					owner: column,
					row,
					language: entry.filesByCode === undefined ? undefined : language,
				},
			});
			if (entry.filesByCode === undefined) break;
		}
	}
}

/** The raw detail position names HQ's locale. Join it to the emitted row
 * by column and mapping identities so a canonical rebuild cannot mistake
 * the next column's generated string for this one. */
export function sourceImageLocales(
	ctx: ReadContext,
	doc: BlueprintDoc,
	emitted: ReadonlyMap<string, CaseImageLocale> | undefined,
): ReadonlyMap<string, CaseImageLocale> {
	const found = new Map<string, CaseImageLocale>();
	if (emitted === undefined || emitted.size === 0) return found;
	const projection = new Map(
		[...emitted.values()].map((locale) => [
			[locale.columnUuid, locale.rowUuid, locale.view].join("/"),
			locale,
		]),
	);
	for (const {
		column,
		row,
		side,
		moduleIndex,
		position,
		field,
		key,
	} of sourceImageRows(ctx, doc)) {
		for (const search of [false, true]) {
			const view = caseImageView(search, side === "long");
			const locale = projection.get([column, row, view].join("/"));
			if (locale !== undefined)
				found.set(
					`m${moduleIndex}.${search ? "search" : "case"}_${side}.case_${field}_${Number(position) + 1}.enum.${keyAsVariable(key)}`,
					locale,
				);
		}
	}
	return found;
}

export function accountCaseImageOverride(
	ctx: ReadContext,
	held: HeldTranslationKey,
	locale: CaseImageLocale | undefined,
): boolean {
	const path = held.value;
	if (
		locale === undefined ||
		typeof path !== "string" ||
		path === "" ||
		path.includes("\u0000")
	)
		return false;
	const packaged = sourceBuildCarriesPath(ctx, path);
	const source = packaged ? ctx.input.media.resolve(path) : undefined;
	const ref = {
		path,
		pointer: `${held.json.pointer}/${held.key.replaceAll("~", "~0").replaceAll("/", "~1")}`,
		place: held.json.place,
		mediaKind: "image" as const,
		slot: "image_map_mapping" as const,
	};
	if (source?.kind === "unreadable") {
		ctx.accounting.handOffAt(held, "media-reference", path);
		ctx.facts.pendingMedia.push({ ...ref, resolution: source.kind });
		return true;
	}
	const asset =
		source?.kind === "asset" && source.mediaKind === "image"
			? iconRefSchema.parse(source.assetId)
			: undefined;
	if (asset !== undefined)
		ctx.facts.mediaReferences.push({ ...ref, assetId: asset });
	const files = filesByRead.get(ctx) ?? [];
	files.push({
		locale,
		code: held.language,
		file: asset ?? { address: path },
		path,
		...(asset !== undefined &&
			uploadedLogoPaths(ctx.input.source.logoRefs).has(path) && {
				requiresTargetLogo: true,
			}),
	});
	filesByRead.set(ctx, files);
	held.json.take(held.key, C.image, () => path).value;
	return true;
}

export function withReadCaseImageFiles(
	ctx: ReadContext,
	doc: BlueprintDoc,
): BlueprintDoc {
	const files = filesByRead.get(ctx);
	if (!files?.length) return doc;
	const separate = new Set<MediaAssetId>();
	for (const { locale, code, file, path, requiresTargetLogo } of files) {
		const uploaded = mediaAssetIdSchema.safeParse(file);
		if (!uploaded.success) {
			const installed = installedAndroidMediaPath(ctx, path);
			if (installed) {
				const physical = ctx.input.media.resolve(installed);
				if (physical.kind === "asset" && physical.mediaKind === "image") {
					const id = mediaAssetIdSchema.safeParse(physical.assetId);
					if (id.success) separate.add(id.data);
				}
			}
			continue;
		}
		if (
			requiresTargetLogo ||
			separateInstallationPaths(ctx, uploaded.data, path)
		)
			separate.add(uploaded.data);
		recordMediaPlacementCandidate(ctx, {
			asset: uploaded.data,
			sourcePath: path,
			...(requiresTargetLogo && { requiresTargetLogo }),
			site: {
				kind: "case-image",
				owner: locale.columnUuid,
				row: locale.rowUuid,
				view: locale.view,
				language: code,
			},
		});
	}
	const carried = withCandidate(doc, (draft) => {
		const columns = new Map(
			Object.values(draft.modules).flatMap((module) =>
				(module.caseListConfig?.columns ?? []).flatMap((column) =>
					column.kind === "image-map" ? [[column.uuid, column] as const] : [],
				),
			),
		);
		for (const { locale, code, file } of files) {
			const column = columns.get(locale.columnUuid);
			const row = column?.mapping.find(
				(entry) =>
					caseMappingRowUuid(locale.columnUuid, entry) === locale.rowUuid,
			);
			if (!row || caseImageOverride(row, locale.view, code) === file) continue;
			row.imageOverrides = recordWithValue(
				row.imageOverrides,
				locale.view,
				recordWithValue(row.imageOverrides?.[locale.view], code, file),
			);
		}
	});
	return withSeparateMediaPaths(ctx, carried, separate);
}
