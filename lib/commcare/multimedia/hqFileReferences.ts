import { findAll, textContent } from "domutils";
import { parseDocument } from "htmlparser2";
import { cleanTrans } from "../reader/hqText";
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
			module.case_list,
			module.case_list_form,
			...module.forms,
		]) {
			for (const files of [carrier.media_image, carrier.media_audio])
				for (const [language, path] of Object.entries(files ?? {}))
					if (languages === undefined || languages.has(language)) add(path);
		}
		for (const detail of [
			module.case_details.short,
			module.case_details.long,
		]) {
			add(detail.lookup_image);
			for (const column of detail.columns) {
				if (
					column.format !== "enum-image" &&
					column.format !== "clickable-icon"
				)
					continue;
				for (const row of column.enum ?? []) {
					const orders =
						languages === undefined
							? [app.langs]
							: [...languages].map((language) => [language, ...app.langs]);
					for (const order of orders) {
						const image = cleanTrans(row.value, order);
						if (image.ok) add(image.text);
					}
				}
			}
		}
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
