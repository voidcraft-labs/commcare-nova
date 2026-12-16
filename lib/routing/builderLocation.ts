/** Shared semantic snapshots of the URL against each live document store.
 * A location is a function of the path and the store's document, and many
 * projections share one parse of each. */

import type { BlueprintDocStore } from "@/lib/doc/provider";
import type { BlueprintDoc, Uuid } from "@/lib/doc/types";
import { deepEqual } from "@/lib/domain/deepEqual";
import type { LookupTableId } from "@/lib/domain/lookupIds";
import { parsePathToLocation } from "./location";
import type { Location } from "./types";

export function createBuilderLocationSource(path: {
	getSegments(): string[];
	subscribe(callback: () => void): () => void;
}) {
	interface CachedBuilderLocation {
		readonly pathKey: string;
		readonly doc: BlueprintDoc;
		readonly location: Location;
	}

	/** One parsed location per Builder store, path and document. Route
	 * projections are numerous; without this shared cache every subscriber
	 * would parse the same path again, scanning `fieldOrder` to resolve the
	 * same selected field. */
	const builderLocationCache = new WeakMap<
		BlueprintDocStore,
		CachedBuilderLocation
	>();

	/** The location of the current path in the store's current document. A
	 * parse that comes out equal to the location held before returns that same
	 * object, so an edit that moves nothing the location reads (a label, a
	 * value, a case write) changes no snapshot. */
	function getSnapshot(docApi: BlueprintDocStore): Location {
		const segments = path.getSegments();
		const pathKey = segments.join("/");
		const doc = docApi.getState().doc;
		const cached = builderLocationCache.get(docApi);
		if (
			cached !== undefined &&
			cached.pathKey === pathKey &&
			cached.doc === doc
		) {
			return cached.location;
		}
		const parsed = parsePathToLocation(segments, doc);
		const location =
			cached !== undefined && deepEqual(cached.location, parsed)
				? cached.location
				: parsed;
		builderLocationCache.set(docApi, { pathKey, doc, location });
		return location;
	}

	/** Notify on every path change, and on a document change only where the
	 * location it leaves differs from the last one this subscriber saw. Every
	 * part of the document the parse reads can move it: the three orders, an
	 * entity's presence, and which forms a menu lists from another
	 * (`formsFromMenu`, the source menu's `caseListRegistrationForm`). */
	function subscribe(
		docApi: BlueprintDocStore,
		onStoreChange: () => void,
	): () => void {
		let seen = getSnapshot(docApi);
		const unsubscribePath = path.subscribe(() => {
			seen = getSnapshot(docApi);
			onStoreChange();
		});
		const unsubscribeDoc = docApi.subscribe(
			(state) => state.doc,
			() => {
				const location = getSnapshot(docApi);
				if (location === seen) return;
				seen = location;
				onStoreChange();
			},
		);
		return () => {
			unsubscribePath();
			unsubscribeDoc();
		};
	}

	return { getSnapshot, subscribe };
}

export function selectedModuleUuid(location: Location): Uuid | undefined {
	return "moduleUuid" in location ? location.moduleUuid : undefined;
}

export function selectedFormUuid(location: Location): Uuid | undefined {
	return location.kind === "form" ||
		location.kind === "form-condition" ||
		location.kind === "form-operations" ||
		location.kind === "form-links"
		? location.formUuid
		: undefined;
}

export function selectedFieldUuid(location: Location): Uuid | undefined {
	return location.kind === "form" ? location.selectedUuid : undefined;
}

export function locationKind(location: Location): Location["kind"] {
	return location.kind;
}

export function selectedProjectDataTableId(
	location: Location,
): LookupTableId | undefined {
	return location.kind === "project-data" ? location.tableId : undefined;
}

export function hasSelectedField(location: Location): boolean {
	return location.kind === "form" && location.selectedUuid !== undefined;
}

export function selectedFormOperationUuid(
	location: Location,
): Uuid | undefined {
	return location.kind === "form-operations"
		? location.operationUuid
		: undefined;
}

export function selectedFormLinkUuid(location: Location): Uuid | undefined {
	return location.kind === "form-links" ? location.linkUuid : undefined;
}
