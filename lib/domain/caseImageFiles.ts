import { z } from "zod";
import { languageWireCodeSchema } from "./localization";
import { type MediaAssetId, mediaAssetIdSchema } from "./multimedia";
import { ownRecordSchema, ownRecordValue } from "./records";

export const CASE_IMAGE_VIEWS = [
	"caseRows",
	"caseDetails",
	"searchRows",
	"searchDetails",
] as const;
export type CaseImageView = (typeof CASE_IMAGE_VIEWS)[number];

export function caseImageView(search: boolean, detail: boolean): CaseImageView {
	return search
		? detail
			? "searchDetails"
			: "searchRows"
		: detail
			? "caseDetails"
			: "caseRows";
}

const caseImageOverrideSchema = z.union([
	mediaAssetIdSchema,
	z.strictObject({
		address: z
			.string()
			.min(1)
			.refine((value) => !value.includes("\u0000")),
	}),
]);
export type CaseImageOverride = z.infer<typeof caseImageOverrideSchema>;

export const caseImageOverridesSchema = z.partialRecord(
	z.enum(CASE_IMAGE_VIEWS),
	ownRecordSchema(languageWireCodeSchema, caseImageOverrideSchema),
);

interface CaseImageFiles {
	readonly assetId?: MediaAssetId;
	readonly filesByCode?: Readonly<Record<string, MediaAssetId | "blank">>;
	readonly imageOverrides?: z.infer<typeof caseImageOverridesSchema>;
}

/** Project files referenced by the image's saved maps. Display overrides
 * do not in themselves cause HQ to include those files in a build. */
export function caseImageMapAssets(entry: CaseImageFiles): MediaAssetId[] {
	const ordinary =
		entry.filesByCode === undefined
			? [entry.assetId]
			: Object.values(entry.filesByCode);
	const overrides = Object.values(entry.imageOverrides ?? {}).flatMap((files) =>
		Object.values(files),
	);
	return [
		...new Set(
			[...ordinary, ...overrides].filter(
				(file): file is MediaAssetId =>
					typeof file === "string" && file !== "blank",
			),
		),
	];
}

export function caseImageOverride(
	entry: CaseImageFiles,
	view: CaseImageView,
	code: string,
): CaseImageOverride | undefined {
	return ownRecordValue(entry.imageOverrides?.[view], code);
}

/** HQ reads the requested code first, then the installation's language order
 * and then the earliest former code. A present blank stops this lookup. */
export function caseImageMapFile(
	entry: CaseImageFiles,
	code: string | undefined,
	languages: readonly string[],
): MediaAssetId | "blank" | undefined {
	const files = entry.filesByCode;
	if (files === undefined) return entry.assetId;
	const codes = code === undefined ? languages : [code, ...languages];
	for (const pick of codes) {
		const file = ownRecordValue(files, pick);
		if (file !== undefined) return file;
	}
	const former = Object.keys(files).sort()[0];
	return former === undefined ? undefined : ownRecordValue(files, former);
}

/** The default Core locale takes the first nonblank value in build language order. */
export function defaultCaseImageMapFile(
	entry: CaseImageFiles,
	languages: readonly string[],
): MediaAssetId | undefined {
	return languages
		.map((code) => caseImageMapFile(entry, code, languages))
		.find(
			(file): file is MediaAssetId => file !== undefined && file !== "blank",
		);
}
