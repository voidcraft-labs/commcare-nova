import type { BlueprintDoc } from "@/lib/domain";
import {
	type CaseImageOverride,
	caseImageOverride,
	caseImageView,
} from "@/lib/domain/caseImageFiles";
import { caseMappingRowUuid } from "@/lib/domain/caseMappingRows";
import { mediaAssetIdSchema } from "@/lib/domain/multimedia";
import { recordWithValue } from "@/lib/domain/records";
import { keyAsVariable } from "../../suite/case-list/keyVariable";
import type { CaseImageLocale } from "../../suite/case-list/types";
import type { HeldTranslationKey } from "../appShell";
import { withCandidate } from "../candidate";
import { defineClaims, take } from "../claims";
import type { ReadContext } from "../context";
import { isJsonObject } from "../jsonCursor";
import { sourceBuildCarriesPath } from "../menus/navMedia";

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
}

const filesByRead = new WeakMap<ReadContext, HeldImageFile[]>();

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
	const modules = ctx.input.source.raw.modules;
	if (!Array.isArray(modules)) return found;
	const projection = new Map(
		[...emitted.values()].map((locale) => [
			[locale.columnUuid, locale.rowUuid, locale.view].join("/"),
			locale,
		]),
	);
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
				for (const search of [false, true]) {
					const view = caseImageView(search, side === "long");
					const locale = projection.get([column.uuid, row, view].join("/"));
					if (locale !== undefined)
						found.set(
							`m${moduleIndex}.${search ? "search" : "case"}_${side}.case_${field}_${Number(position) + 1}.enum.${keyAsVariable(item.key)}`,
							locale,
						);
				}
			}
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
			? mediaAssetIdSchema.parse(source.assetId)
			: undefined;
	if (asset !== undefined)
		ctx.facts.mediaReferences.push({ ...ref, assetId: asset });
	const files = filesByRead.get(ctx) ?? [];
	files.push({ locale, code: held.language, file: asset ?? { address: path } });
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
	return withCandidate(doc, (draft) => {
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
}
