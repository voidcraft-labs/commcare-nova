import { findAll, textContent } from "domutils";
import { parseDocument } from "htmlparser2";
import { cleanTrans } from "../reader/hqText";
import { isJsonObject } from "../reader/jsonCursor";
import type { HqApplication } from "../types";

/** The saved carriers HQ's bulk uploader can match. A generated App Strings
 * entry can select another path, but cannot by itself attach a file there. */
export function hqFileReferences(
	app: HqApplication,
	languages?: ReadonlySet<string>,
): ReadonlySet<string> {
	const paths = new Set<string>();
	const add = (address: string | undefined | null) => {
		if (address?.startsWith("jr://file/")) paths.add(address.slice(10));
	};
	for (const module of app.modules) {
		for (const carrier of [
			module,
			...(module.case_list.show ? [module.case_list] : []),
			...(module.case_list_form.form_id ? [module.case_list_form] : []),
			...module.forms,
		]) {
			for (const files of [carrier.media_image, carrier.media_audio])
				for (const [language, path] of Object.entries(files ?? {}))
					if (languages === undefined || languages.has(language)) add(path);
		}
		addCaseDetailFiles(module.case_details, app.langs, languages, add);
	}
	for (const xml of Object.values(app._attachments)) {
		const document = parseDocument(xml, { xmlMode: true });
		const translations = findAll(
			(node) =>
				node.name === "translation" &&
				node.attribs.lang !== undefined &&
				(languages === undefined || languages.has(node.attribs.lang)),
			document.children,
		);
		for (const translation of translations) {
			const values = findAll(
				(node) =>
					node.name === "value" &&
					!!node.attribs.form &&
					["image", "audio", "video", "video-inline"].includes(
						node.attribs.form,
					),
				translation.children,
			);
			for (const value of values) add(textContent(value));
		}
	}
	return paths;
}

/** HQ's ModuleMediaMixin collects image enum paths from both details,
 * including undisplayed columns. A lookup icon needs an enabled short list. */
export function addCaseDetailFiles(
	pair: unknown,
	appLanguages: readonly string[],
	languages: ReadonlySet<string> | undefined,
	add: (path: string) => void,
	lookupDisplayed = true,
): void {
	if (!isJsonObject(pair)) return;
	const orders =
		languages === undefined
			? [appLanguages]
			: [...languages].map((language) => [language, ...appLanguages]);
	for (const side of ["short", "long"] as const) {
		const detail = pair[side];
		if (!isJsonObject(detail)) continue;
		if (
			lookupDisplayed &&
			side === "short" &&
			detail.lookup_enabled === true &&
			typeof detail.lookup_image === "string" &&
			detail.lookup_image
		)
			add(detail.lookup_image);
		if (!Array.isArray(detail.columns)) continue;
		for (const column of detail.columns) {
			if (
				!isJsonObject(column) ||
				(column.format !== "enum-image" &&
					column.format !== "clickable-icon") ||
				!Array.isArray(column.enum)
			)
				continue;
			for (const row of column.enum) {
				if (!isJsonObject(row)) continue;
				for (const order of orders) {
					const image = cleanTrans(row.value, order);
					if (image.ok && image.text) add(image.text);
				}
			}
		}
	}
}
