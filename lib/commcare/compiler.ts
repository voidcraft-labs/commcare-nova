import type { BlueprintDoc } from "@/lib/domain";
import { appStringsMemberPath } from "./cczMembers";
import { type CompileOptions, compileCczParts } from "./compileParts";
import type { HqApplication } from "./index";
import { localeFileText } from "./localeFile";
import { zipMembers } from "./zipMembers";

export type {
	CczParts,
	CompileOptions,
	CompilePartsOptions,
} from "./compileParts";
export { compileCczParts, compileSuiteNavigation } from "./compileParts";

/**
 * Compile an HQ application JSON (already expanded from a domain doc)
 * into a .ccz archive `Buffer`.
 *
 * `doc` is the source `BlueprintDoc` — its `moduleOrder` / `formOrder`
 * walk mirrors `hqJson.modules` / `hqJson.modules[m].forms` exactly,
 * which lets us resolve the form-type metadata (absent from the HQ
 * wire shape) while producing the session entry for each form.
 *
 * `opts.assets` is the resolved media manifest. It MUST be built from
 * the SAME manifest passed to `expandDoc` (so the jr:// references the
 * XForms + shells carry resolve to bundled files); the route that loads
 * assets passes one manifest to both. Absent = media-free archive.
 *
 * `compileCczParts` is the same walk up to each language's app-string
 * table and before any is serialized, and
 * `lib/commcare/appStrings.ts::localAppStringTable` reads a document's app
 * strings from it. This function writes each `<dir>/app_strings.txt` from
 * those tables, every value spelled as HQ's build spells it
 * (`hqLocaleFileValue`), and packages the archive.
 */
export function compileCcz(
	hqJson: HqApplication,
	appName: string,
	authoredDoc: BlueprintDoc,
	opts: CompileOptions,
): Buffer {
	const { lookup, ...rest } = opts;
	const parts = compileCczParts(hqJson, appName, authoredDoc, {
		...rest,
		...(lookup !== undefined && {
			lookupNaming: lookup.naming,
			lookupFixtures: lookup.fixtures,
		}),
	});
	const files: Record<string, string> = { ...parts.files };
	for (const [dir, table] of Object.entries(parts.tables)) {
		files[appStringsMemberPath(dir)] = localeFileText(
			table,
			parts.retainedMediaAddressLocales,
		);
	}
	return packageCcz(files, parts.mediaEntries);
}

/**
 * Pack the collected files into a ZIP archive and return the in-memory
 * buffer. Text files (`files`) are UTF-8 encoded; media files
 * (`mediaEntries`) are added as their raw bytes, since routing binary media
 * through the UTF-8 text map would corrupt it. Every member is written once
 * (`zipMembers.ts::zipMembers`): a media file never takes a name the
 * compiler gives its own files (`cczMembers.ts::isGeneratedMemberPath`,
 * which the rule for a held path applies), so two members meeting in one
 * name is a compiler defect and throws, in the standing of the suite oracle.
 */
function packageCcz(
	files: Record<string, string>,
	mediaEntries: readonly { path: string; bytes: Buffer }[] = [],
): Buffer {
	return zipMembers(
		[
			...Object.entries(files).map(([path, content]) => ({
				path,
				bytes: Buffer.from(content, "utf-8"),
			})),
			...mediaEntries,
		],
		"compileCcz",
	);
}
