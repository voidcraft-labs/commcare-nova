import { z } from "zod";
import { type IconRef, iconRefSchema } from "./builtinIcons";
import { languageWireCodeSchema } from "./localization";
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
	iconRefSchema,
	z.strictObject({
		address: z
			.string()
			.min(1)
			.refine((value) => !value.includes("\u0000")),
	}),
]);
export type CaseImageOverride = z.infer<typeof caseImageOverrideSchema>;

export const caseImageOverridesSchema = z.partialRecord(
	z
		.enum(CASE_IMAGE_VIEWS)
		.describe(
			"Where the worker sees the image: caseRows on the case list, caseDetails on a case's details, searchRows on Search results, searchDetails on a Search result's details.",
		),
	ownRecordSchema(languageWireCodeSchema, caseImageOverrideSchema),
);

export const caseImageFileSlotSchema = z.union([
	caseImageOverrideSchema,
	z.literal("blank"),
]);
type CaseImageFileSlot = z.infer<typeof caseImageFileSlotSchema>;

interface CaseImageFiles {
	readonly assetId?: IconRef;
	readonly filesByCode?: Readonly<Record<string, CaseImageFileSlot>>;
	readonly imageOverrides?: z.infer<typeof caseImageOverridesSchema>;
}

/** Project files referenced by the image's saved maps. Display overrides
 * do not in themselves cause HQ to include those files in a build. */
export function caseImageMapAssets(entry: CaseImageFiles): IconRef[] {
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
				(file): file is IconRef => typeof file === "string" && file !== "blank",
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
): CaseImageFileSlot | undefined {
	return caseImageMapSelection(entry, code, languages)?.file;
}

export function caseImageMapSelection(
	entry: CaseImageFiles,
	code: string | undefined,
	languages: readonly string[],
): { file: CaseImageFileSlot; language?: string } | undefined {
	const files = entry.filesByCode;
	if (files === undefined) return entry.assetId && { file: entry.assetId };
	const codes = code === undefined ? languages : [code, ...languages];
	for (const language of [...codes, ...Object.keys(files).sort().slice(0, 1)]) {
		const file = ownRecordValue(files, language);
		if (file !== undefined) return { file, language };
	}
}

export function caseImageSelection(
	entry: CaseImageFiles,
	view: CaseImageView,
	code: string,
	languages: readonly string[],
):
	| { file: CaseImageFileSlot; language?: string; view?: CaseImageView }
	| undefined {
	const override = caseImageOverride(entry, view, code);
	return override === undefined
		? caseImageMapSelection(entry, code, languages)
		: { file: override, language: code, view };
}

/** The default Core locale takes the first nonblank value in build language order. */
export function defaultCaseImageMapFile(
	entry: CaseImageFiles,
	languages: readonly string[],
): CaseImageOverride | undefined {
	return languages
		.map((code) => caseImageMapFile(entry, code, languages))
		.find(
			(file): file is CaseImageOverride =>
				file !== undefined && file !== "blank",
		);
}
