// lib/preview/engine/viewerLocation.ts
//
// The rule a running list follows for `here()` while the viewer's position
// moves. The display query and Android's Results fields share the same
// position. This decides when the list reads again and when the browser
// may stop watching. CommCare Android's
// handler is the one CommCare rule for a moving position (Formplayer reads
// whatever the browser sent with each request and watches nothing), so
// Preview follows it, read at the android pin:
//
//   - Refresh: the first position re-reads the list; a later one re-reads
//     it only when it is more than 30 metres from the position the list last
//     showed (`app/src/org/commcare/utils/AndroidHereFunctionHandler.java::
//     REFRESH_METER_DELTA`, `::shouldRefreshEntityList`).
//   - Stop: the watch stops once a position of 1,600 metres accuracy or
//     better is in hand (`::onLocationChanged`, and
//     `app/src/org/commcare/utils/GeoUtils.java::DEFAULT_ACCEPTABLE_ACCURACY`).
//
// The move is measured with Core's spherical haversine
// (`javaRosaPointDistance`). Android's `Location.distanceTo` is ellipsoidal,
// which at 30 metres differs by a fraction of a metre.
//
// Pure: no I/O, no React, no browser API, so the server action, the hooks
// and the tests share one definition.

import {
	type CaseListConfig,
	type CaseListOrderPlan,
	type Column,
	columnOnList,
} from "@/lib/domain";
import { caseContextLine } from "@/lib/domain/caseFormContext";
import type { Expression } from "@/lib/domain/expression";
import { walkExpressionNodes } from "@/lib/domain/expression/walk";
import { searchResultCaseValue } from "@/lib/domain/searchResultCaseValue";
import { javaRosaPointDistance } from "@/lib/preview/xpath/javaRosaGeo";

/** The viewer's position as the browser reported it: latitude and longitude
 *  in decimal degrees, altitude in metres (`null` when the browser gives
 *  none) and the accuracy radius in metres (`0` when it gives none, as
 *  Android's `Location.getAccuracy` does). Android's `here()` reads all four;
 *  the move rule reads latitude and longitude. */
export interface ViewerLocation {
	readonly latitude: number;
	readonly longitude: number;
	readonly altitude: number | null;
	readonly accuracy: number;
}

/** A move strictly greater than this re-reads the list. */
export const VIEWER_LOCATION_REFRESH_METRES = 30;

/** A position at this accuracy or better stops the watch. */
export const VIEWER_LOCATION_ACCEPTABLE_ACCURACY_METRES = 1600;

/**
 * Whether a newly reported position makes the list read again: always when
 * the list has shown no position yet, otherwise only past 30 metres from the
 * one it last showed.
 */
export function shouldReReadForPosition(
	lastShown: ViewerLocation | undefined,
	next: ViewerLocation,
): boolean {
	if (lastShown === undefined) return true;
	return (
		javaRosaPointDistance(lastShown, next) > VIEWER_LOCATION_REFRESH_METRES
	);
}

/**
 * Whether a position is accurate enough for the watch to stop. An accuracy
 * the browser did not report, or one that is not a number, never settles, so
 * the watch keeps running until a position it can trust arrives.
 */
export function positionSettles(accuracy: number | undefined): boolean {
	return (
		accuracy !== undefined &&
		Number.isFinite(accuracy) &&
		accuracy <= VIEWER_LOCATION_ACCEPTABLE_ACCURACY_METRES
	);
}

/**
 * Whether a screen of this case list shows a calculated column whose tree
 * holds `here()`. `"list"` is Results: every column on the list of a list
 * without a tile, and the columns shown in Results for a tile list. `"detail"` is the
 * case's Details. A local row also counts as a root in a roster test.
 * A column the screen never shows asks for no position,
 * as Android turns its location on only when a list evaluates `here()`.
 */
export function columnsReadHere(
	config: CaseListConfig | undefined,
	screen: "list" | "detail" | "line",
	order?: CaseListOrderPlan,
	completedSearch = false,
	inlineSearch = false,
): boolean {
	if (config === undefined) return false;
	if (screen === "line") {
		const line = caseContextLine(config.contextAboveForm);
		return line !== undefined && expressionReadsHere(line);
	}
	const calculations =
		order?.calculations.map(({ sort }) => sort) ?? config.calculatedSorts;
	if (
		screen === "list" &&
		(calculations?.some((rule) => expressionReadsHere(rule.expression)) ||
			[...(order?.fields ?? []), ...(order?.carriers ?? [])].some(
				({ key }) =>
					key?.kind === "distance-property" ||
					key?.kind === "distance-calculated",
			))
	)
		return true;
	return config.columns.some(
		(column) =>
			(screen === "list" &&
				order === undefined &&
				column.sort?.comparator === "distance" &&
				columnSortRuns(column)) ||
			(column.kind === "worker-distance" &&
				columnShowsOn(column, config, screen, order) &&
				(screen === "detail" ||
					column.visibleInList !== false ||
					columnSortRuns(column, order))) ||
			(column.kind === "calculated" &&
				columnShowsOn(column, config, screen, order) &&
				expressionReadsHere(
					completedSearch
						? (column.searchResultCalculation?.expression ?? column.expression)
						: (searchResultCaseValue(column, inlineSearch) ??
								column.expression),
				)),
	);
}

function columnShowsOn(
	column: Column,
	config: CaseListConfig,
	screen: "list" | "detail",
	order?: CaseListOrderPlan,
): boolean {
	if (screen === "detail") return column.visibleInDetail !== false;
	// A column that is not on the list is no field of it in either layout.
	if (!columnOnList(column)) return false;
	const namedSlots = config.tile?.namedSlots;
	if (namedSlots) {
		if (Object.values(namedSlots).includes(column.uuid)) return true;
		return columnSortRuns(column, order);
	}
	return config.tile === undefined || column.visibleInList !== false;
}

function columnSortRuns(column: Column, order?: CaseListOrderPlan): boolean {
	if (order === undefined)
		return columnOnList(column) && column.sort !== undefined;
	return (
		order.fields.some(
			(field) => field.column.uuid === column.uuid && field.rule !== undefined,
		) || order.carriers.some((carrier) => carrier.column === column.uuid)
	);
}

function expressionReadsHere(expression: Expression): boolean {
	let found = false;
	walkExpressionNodes(expression, (node) => {
		if (node.kind === "here") found = true;
	});
	return found;
}
