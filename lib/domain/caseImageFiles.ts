import type { MediaAssetId } from "./multimedia";
import { ownRecordValue } from "./records";

interface CaseImageFiles {
	readonly assetId?: MediaAssetId;
	readonly filesByCode?: Readonly<Record<string, MediaAssetId | "blank">>;
}

/** The ordinary files a mapped case image can use. */
export function caseImageMapAssets(entry: CaseImageFiles): MediaAssetId[] {
	return [
		...new Set(
			(entry.filesByCode === undefined
				? [entry.assetId]
				: Object.values(entry.filesByCode)
			).filter(
				(file): file is MediaAssetId => file !== undefined && file !== "blank",
			),
		),
	];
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
