/**
 * The reading of the hidden column Nova writes so CommCare HQ's build loads
 * the session a list's Android lookup sends
 * (`suite/case-list/lookupSessionColumn.ts`).
 *
 * The column is read as any hidden calculated column is, then dropped where
 * Nova's emission of what remains writes it again, at the same place: the
 * last stored column of a list with no tile layout whose lookup sends a
 * session read nothing else loads. What Nova wrote reads back as the
 * document it wrote, and a column CommCare HQ holds that Nova would not write
 * there stays a column of the list, as it read before. A dropped column
 * prints back byte for byte, so the publish changes nothing in HQ.
 */
import {
	type BlueprintDoc,
	columnOnList,
	orderedColumns,
	type Uuid,
} from "@/lib/domain";
import { translationUnitIdSegments } from "@/lib/domain/localization";
import { settledEditOf } from "@/lib/domain/settled";
// Loads the expander, which provides the build the column is decided by.
import "../../lookupSessionBuild";
import {
	isLookupSessionColumnShape,
	lookupMayReadSession,
	lookupSessionColumnModules,
	unloadedLookupLists,
} from "../../suite/case-list/lookupSessionColumn";
import type { ReadContext } from "../context";
import { caseListReadings, DETAIL_CLAIMS } from "./details";

/** The source and the app Nova will publish must both work on Android.
 * A custom tile cannot keep the generated column. A missing observation
 * of HQ's suite need not hide a blocker in Nova's own build. */
export function lookupListsOffAndroid(ctx: ReadContext, doc: BlueprintDoc) {
	const tiled = [...caseListReadings(ctx).values()].filter(({ module }) => {
		const mod = doc.modules[module.uuid];
		return mod?.caseListConfig?.tile !== undefined && lookupMayReadSession(mod);
	});
	if (!tiled.length) return [];
	const built = unloadedLookupLists(doc, true);
	return tiled.flatMap(({ module, short, lookupExtrasClaim }) =>
		lookupExtrasClaim === DETAIL_CLAIMS.lookupUnloadedSession ||
		(built.kind === "built" && built.unloaded.has(module.uuid))
			? [short.place]
			: [],
	);
}

/** The lists whose last column on the list has the generated column's
 *  shape: the last stored column of the short detail. A column only the
 *  case's detail holds is no field of it, and a reading puts such a column
 *  after the list's own (`details.ts::columnsOffAScreenLast`). */
function candidates(doc: BlueprintDoc): Map<Uuid, Uuid> {
	const found = new Map<Uuid, Uuid>();
	for (const [moduleUuid, mod] of Object.entries(doc.modules)) {
		const config = mod.caseListConfig;
		if (config?.deviceLookup === undefined || config.tile !== undefined)
			continue;
		const column = orderedColumns(config, "list").filter(columnOnList).at(-1);
		if (column !== undefined && isLookupSessionColumnShape(column))
			found.set(moduleUuid as Uuid, column.uuid);
	}
	return found;
}

function withoutColumns(
	doc: BlueprintDoc,
	columns: ReadonlyMap<Uuid, Uuid>,
): BlueprintDoc {
	// A translation unit of a dropped column names the column's uuid among
	// its segments (`makeTranslationUnitId("column", uuid, …)`).
	const dropped = new Set<string>(columns.values());
	const ofDropped = (unit: string) => {
		const parts = translationUnitIdSegments(unit);
		return (
			parts !== undefined &&
			(parts[0] === "column" || parts[0] === "generated") &&
			dropped.has(parts[1])
		);
	};
	return settledEditOf(doc, (draft) => {
		for (const [moduleUuid, columnUuid] of columns) {
			const config = draft.modules[moduleUuid]?.caseListConfig;
			if (config === undefined) continue;
			config.columns = config.columns.filter((one) => one.uuid !== columnUuid);
			config.listColumnOrder = config.listColumnOrder.filter(
				(one) => one !== columnUuid,
			);
			config.detailColumnOrder = config.detailColumnOrder.filter(
				(one) => one !== columnUuid,
			);
		}
		for (const units of [
			draft.localization?.generatedSourceWording,
			...Object.values(draft.localization?.translations ?? {}),
		]) {
			if (!units) continue;
			for (const unit of Object.keys(units))
				if (ofDropped(unit)) delete units[unit as keyof typeof units];
		}
	});
}

/**
 * `doc` without each generated column Nova's emission of the result writes
 * again, and the uuids of the columns dropped. Dropping one list's column can
 * leave another list's lookup loaded by a column kept, so the set is settled
 * by keeping each column the emission would not write until none is left.
 * A column the same emission adds to a list that lacked it is a publish
 * change, including when HQ removed a column Nova previously published.
 */
export function withoutGeneratedLookupSessionColumns(
	ctx: ReadContext,
	doc: BlueprintDoc,
): {
	readonly doc: BlueprintDoc;
	readonly dropped: ReadonlySet<Uuid>;
} {
	const dropping = candidates(doc);
	for (;;) {
		const without = dropping.size ? withoutColumns(doc, dropping) : doc;
		const written = lookupSessionColumnModules(without);
		const count = dropping.size;
		for (const uuid of dropping.keys())
			if (!written.has(uuid)) dropping.delete(uuid);
		if (dropping.size !== count) continue;
		const authored = unloadedLookupLists(without, false);
		for (const [uuid, list] of caseListReadings(ctx)) {
			const { short, lookupExtrasClaim, lookupReadsOtherSessionData } = list;
			if (!lookupExtrasClaim || dropping.has(uuid)) continue;
			// The source suite may be unavailable. A build needing a new
			// column or a Web Apps restriction has the same limits on which
			// worker details the lookup may send as an observed missing session.
			if (
				lookupReadsOtherSessionData &&
				authored.kind === "built" &&
				authored.unloaded.has(uuid)
			) {
				ctx.accounting.findingAt(
					DETAIL_CLAIMS.lookupUnresolvedSession,
					short.place,
					`${short.pointer}/lookup_extras`,
				);
				continue;
			}
			if (!written.has(uuid)) {
				// A missing session on a plain list can come in only with
				// the column. Web Apps ignores the lookup on a custom tile.
				if (
					lookupExtrasClaim === DETAIL_CLAIMS.lookupUnloadedSession &&
					without.modules[uuid]?.caseListConfig?.tile === undefined
				)
					ctx.accounting.findingAt(
						DETAIL_CLAIMS.lookupUnresolvedSession,
						short.place,
						`${short.pointer}/lookup_extras`,
					);
				continue;
			}
			ctx.facts.sameStateRewrites.push({
				entry: lookupExtrasClaim.entry,
				path: `${short.pointer}/lookup_extras`,
				register: "lookup-session-column-added",
				alsoAt: [
					`${short.pointer}/lookup_action`,
					`${short.pointer}/lookup_autolaunch`,
				],
			});
		}
		return { doc: without, dropped: new Set(dropping.values()) };
	}
}
