import type {
	CaseListOrderPlan,
	CaseMapLayerKind,
	Column,
	Platform,
	Uuid,
} from "@/lib/domain";
import { caseMapColumnSources } from "@/lib/domain/caseMap";
import { namedTileHeading } from "./caseTileRendering";
import { type ColumnDisplayContext, columnRawText } from "./columnDisplay";
import type { CaseRowWithCalculated } from "./engine/caseDataBindingTypes";
import { previewPlatformRules } from "./platform";
import { parsePoint, parsePointList, parsePolygon } from "./xpath/javaRosaGeo";
import { javaTrim } from "./xpath/javaString";

/** Both native table views use these inputs for their map rather than drawing
 * them as ordinary cells. Tile cells have their own platform presentation. */
export function ordinaryCaseResultCell(column: Column) {
	return column.kind !== "map-location" && column.kind !== "map-layer";
}

type Sources = ReturnType<typeof caseMapColumnSources> & {
	readonly headings?: ReadonlyMap<Uuid, string>;
};
export interface CaseMapPoint {
	lat: number;
	lng: number;
}
interface CaseMapGeometry {
	location?: CaseMapPoint;
	boundary: CaseMapPoint[];
	boundaryColor: string;
	points: CaseMapPoint[];
	pointColors: string[];
	invalid: boolean;
}

/** Whether the list offers its map (`PreviewPlatformRules.caseMap`):
 * `confirmed` is the project's CASE_LIST_MAP switch, which only Web Apps
 * reads. */
export function workerMapOffered(
	platform: Platform,
	hasLocation: boolean,
	hasCases: boolean,
	confirmed: boolean | null | undefined,
) {
	return (
		hasLocation &&
		hasCases &&
		(previewPlatformRules(platform).caseMap === "address-and-layers" ||
			confirmed === true)
	);
}

/** The map reads the built fields in the order in which the worker gets
 * them. A named tile puts its own slots first and can append sort fields.
 * Raw slots and sort-only carriers have no map format. */
export function workerMapFields(
	listOrderedColumns: readonly Column[],
	plan: CaseListOrderPlan | undefined,
) {
	const columns = new Map(
		listOrderedColumns.map((column) => [column.uuid, column]),
	);
	if (!plan?.workerSortFields)
		return { ...caseMapColumnSources(listOrderedColumns, "list"), columns };
	const visible = new Set(
		plan.fields
			.filter((field) => !field.hidden)
			.map((field) => field.column.uuid),
	);
	const inputs: Column[] = [];
	const headings = new Map<Uuid, string>();
	for (const slot of plan.workerSortFields) {
		const column = columns.get(slot.column);
		if (!column || !visible.has(column.uuid) || ordinaryCaseResultCell(column))
			continue;
		// Named slots carry the editor's layer format unchanged. Android
		// recognizes only the ordinary template forms (EntityMapUtils).
		// A field appended after the slots keeps its ordinary template.
		if (column.kind === "map-layer" && slot.id !== slot.column) continue;
		inputs.push(column);
		const heading = namedTileHeading(slot, columns);
		if (heading !== undefined) headings.set(column.uuid, heading);
	}
	return { ...caseMapColumnSources(inputs, "list"), columns, headings };
}

/** Resolve each location and layer through the same case-row reading used by
 * the list's other columns. Browser and app-test workers see the same map. */
export function caseMapRows(
	platform: Platform,
	fields: ReturnType<typeof workerMapFields>,
	rows: readonly CaseRowWithCalculated[],
	reading: ColumnDisplayContext["reading"],
) {
	return rows.map((row) => ({
		row,
		geometry: projectCaseMap(platform, fields, (id) => {
			const column = fields.columns.get(id);
			return column &&
				(column.kind === "map-location" || column.kind === "map-layer")
				? columnRawText(column, row, reading)
				: "";
		}),
	}));
}

function coordinate(p: { latitude: number; longitude: number }): CaseMapPoint {
	if (!Number.isFinite(p.latitude) || !Number.isFinite(p.longitude))
		throw new Error("Non-finite coordinate");
	return { lat: p.latitude, lng: p.longitude };
}

// android.graphics.Color.parseColor accepts color names, #RRGGBB and #AARRGGBB.
const namedColors: Record<string, string> = {
	black: "000000",
	darkgray: "444444",
	gray: "888888",
	lightgray: "cccccc",
	white: "ffffff",
	red: "ff0000",
	green: "00ff00",
	blue: "0000ff",
	yellow: "ffff00",
	cyan: "00ffff",
	magenta: "ff00ff",
	aqua: "00ffff",
	fuchsia: "ff00ff",
	darkgrey: "444444",
	grey: "888888",
	lightgrey: "cccccc",
	lime: "00ff00",
	maroon: "800000",
	navy: "000080",
	olive: "808000",
	purple: "800080",
	silver: "c0c0c0",
	teal: "008080",
};
function androidColor(text: string): string {
	const hex = namedColors[text.toLowerCase()];
	if (typeof hex === "string") return `#${hex}`;
	if (/^#[\da-f]{6}$/i.test(text)) return text;
	if (/^#[\da-f]{8}$/i.test(text))
		return `#${text.slice(3)}${text.slice(1, 3)}`;
	throw new Error("Invalid map color");
}

export function projectCaseMap(
	platform: Platform,
	sources: Sources,
	read: (id: Uuid) => string,
): CaseMapGeometry {
	const result: CaseMapGeometry = {
		boundary: [],
		boundaryColor: "#ffffff",
		points: [],
		pointColors: [],
		invalid: false,
	};
	// The text slot's heading and separator are part of the coordinate
	// string itself. Image slots supply just the value.
	const address = (id: Uuid) => {
		const heading = sources.headings?.get(id);
		return heading === undefined ? read(id) : `${heading}\u2005${read(id)}`;
	};
	if (previewPlatformRules(platform).caseMap === "switched-first-address") {
		const first = sources.locations[0];
		if (!first) return result;
		const value = address(first);
		if (!value) return result;
		const [lat, lng] = value.split(" ");
		if (
			lng !== undefined &&
			Number.isFinite(Number(lat)) &&
			Number.isFinite(Number(lng))
		)
			result.location = { lat: Number(lat), lng: Number(lng) };
		else result.invalid = true;
		return result;
	}
	const attempt = <T>(
		value: string,
		parse: (s: string) => T,
	): T | undefined => {
		// Android trims only ASCII controls and spaces. In particular it
		// keeps a blank named heading (NBSP) and its U+2005 separator.
		const text = sources.headings ? javaTrim(value) : value.trim();
		if (!text) return undefined;
		try {
			return parse(text);
		} catch {
			result.invalid = true;
			return undefined;
		}
	};
	for (const id of sources.locations) {
		result.location = attempt(address(id), (text) =>
			coordinate(parsePoint(text)),
		);
		if (result.location) break;
	}
	const layer = (role: CaseMapLayerKind) => {
		const id = sources.layers[role]?.[0];
		return id ? read(id) : "";
	};
	result.boundary =
		attempt(layer("boundary"), (s) => parsePolygon(s).map(coordinate)) ?? [];
	const boundaryColor = attempt(layer("boundary-color"), androidColor);
	if (boundaryColor) result.boundaryColor = boundaryColor.slice(0, 7);
	result.points =
		attempt(layer("points"), (s) => parsePointList(s).map(coordinate)) ?? [];
	result.pointColors =
		attempt(layer("point-colors"), (s) =>
			s
				.split(/[\s,]+/)
				.filter(Boolean)
				.map(androidColor),
		) ?? [];
	if (
		result.points.length &&
		result.pointColors.length &&
		result.points.length !== result.pointColors.length
	) {
		result.pointColors = [];
		result.invalid = true;
	}
	return result;
}
