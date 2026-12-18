import { type Element, isTag } from "domhandler";
import {
	NAMED_TILE_SLOTS,
	type NamedTileSlot,
	namedTileCell,
	type Uuid,
} from "@/lib/domain";
import { el, text } from "../../elementBuilders";
import { buildTileStyleBlock } from "./tileStyle";

const WIRE: Record<NamedTileSlot, string> = {
	topLeftImage: "top_left_image",
	topLeftText: "top_left_text",
	topRightImage: "top_right_image",
	topRightText: "top_right_text",
	middleLeftImage: "middle_left_image",
	middleLeftText: "middle_left_text",
	middleRightImage: "middle_right_image",
	middleRightText: "middle_right_text",
	bottomLeftImage: "bottom_left_image",
	bottomLeftText: "bottom_left_text",
};
export function readNamedTileSlot(value: unknown): NamedTileSlot | undefined {
	return NAMED_TILE_SLOTS.find((slot) => WIRE[slot] === value);
}
export function namedTileWireSlot(
	assignments: Record<NamedTileSlot, Uuid>,
	uuid: Uuid,
): string | undefined {
	const slot = NAMED_TILE_SLOTS.find((slot) => assignments[slot] === uuid);
	return slot && WIRE[slot];
}

export interface NamedTileOrderField {
	readonly slot?: NamedTileSlot;
	readonly column: Uuid;
	readonly ruleColumn?: Uuid;
	readonly rank?: number;
	readonly hasHeading: boolean;
	readonly hasSort: boolean;
}

export interface NamedTileField {
	readonly uuid: Uuid;
	readonly element: Element;
	/** Only a stored detail column can fill a position on the tile. */
	readonly template?: {
		readonly format: string;
		readonly headerLocaleId?: string;
	};
	readonly sortKey?: string;
}

/** A named template has its own field order and headers. Its sort lookup
 * uses the displayed XPath of each source column, even if a different slot
 * displays the same value first (CaseTileHelper._populate_sort_elements_in_detail). */
export function buildNamedTileFields(
	slots: Record<NamedTileSlot, Uuid>,
	fields: readonly NamedTileField[],
): {
	readonly elements: Element[];
	readonly workerFields: NamedTileOrderField[];
} {
	function child(node: Element | undefined, tag: string) {
		return node?.children.find(
			(item): item is Element => isTag(item) && item.name === tag,
		);
	}
	function expression(field: Element) {
		const value = child(child(child(field, "template"), "text"), "xpath");
		if (value?.attribs.function !== "$calculated_property") return value;
		const variable = value.children.find(
			(item): item is Element =>
				isTag(item) &&
				item.name === "variable" &&
				item.attribs.name === "calculated_property",
		);
		return child(variable, "xpath") ?? value;
	}
	const byUuid = new Map<Uuid, NamedTileField>();
	const sorted = new Map<
		string,
		{ field: Element; sort: Element; column: Uuid }
	>();
	for (const field of fields) {
		const { element, sortKey, uuid } = field;
		// CaseTileHelper selects from detail.columns. A generated sort
		// field can share a link's UUID, but contributes only to sorting.
		if (field.template) byUuid.set(uuid, field);
		const sort = child(element, "sort");
		const key = sortKey ?? expression(element)?.attribs.function;
		if (!sort || key === undefined) continue;
		const previous = sorted.get(key)?.sort;
		if (
			!previous ||
			(sort.attribs.order !== undefined &&
				(previous.attribs.order === undefined ||
					sort.attribs.order < previous.attribs.order))
		)
			sorted.set(key, { field: element, sort, column: uuid });
	}
	const result = [el("variables", {})];
	const workerFields: NamedTileOrderField[] = [];
	const rank = (field: Element | undefined) =>
		field?.attribs.order === undefined
			? undefined
			: Number(field.attribs.order);
	for (const slot of NAMED_TILE_SLOTS) {
		const source = byUuid.get(slots[slot]);
		const value = source && expression(source.element);
		if (!source?.template || !value)
			throw new Error(
				"Each position on the case tile needs a field with a value.",
			);
		const image = slot.endsWith("Image");
		const { headerLocaleId, format } = source.template;
		const label = () => {
			if (!headerLocaleId)
				throw new Error("Each text position on the case tile needs a header.");
			return el("locale", { id: headerLocaleId });
		};
		const style = buildTileStyleBlock(namedTileCell(slot));
		if (image) style.attribs["vert-align"] = "top";
		const children = [
			style,
			el("header", {}, [el("text", {}, image ? [] : [label()])]),
			el("template", { form: format }, [
				el("text", {}, [
					...(image ? [] : [label(), text("\u2005")]),
					value.cloneNode(true),
				]),
			]),
		];
		// HQ's template follows a cell's template with its column's
		// `endpoint_action` (`case_tile_templates/icon_text_grid.xml`), and
		// the sort it adds after comes last (`xml_models.py::Field.ORDER`).
		const endpoint = child(source.element, "endpoint_action");
		if (endpoint) children.push(endpoint.cloneNode(true));
		const key = source.sortKey ?? value.attribs.function;
		const sort = sorted.get(key);
		if (sort) {
			children.push(sort.sort.cloneNode(true));
			sorted.delete(key);
		}
		result.push(el("field", {}, children));
		workerFields.push({
			slot,
			column: source.uuid,
			ruleColumn: sort?.column,
			rank: rank(sort?.sort),
			hasHeading: !image,
			hasSort: sort !== undefined,
		});
	}
	for (const { field, column, sort } of sorted.values()) {
		result.push(field);
		workerFields.push({
			column,
			ruleColumn: column,
			rank: rank(sort),
			hasSort: true,
			hasHeading:
				child(child(child(field, "header"), "text"), "locale") !== undefined,
		});
	}
	return { elements: result, workerFields };
}
