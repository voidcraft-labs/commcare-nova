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
import { recordFromEntries } from "@/lib/domain/records";
import { lookupSessionBuild } from "../../lookupSessionBuild";
import {
	isLookupSessionColumnShape,
	lookupSessionColumnModules,
} from "../../suite/case-list/lookupSessionColumn";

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
	const modules = { ...doc.modules };
	for (const [moduleUuid, columnUuid] of columns) {
		const mod = modules[moduleUuid];
		const config = mod?.caseListConfig;
		if (mod === undefined || config === undefined) continue;
		modules[moduleUuid] = {
			...mod,
			caseListConfig: {
				...config,
				columns: config.columns.filter((one) => one.uuid !== columnUuid),
				listColumnOrder: config.listColumnOrder.filter(
					(one) => one !== columnUuid,
				),
				detailColumnOrder: config.detailColumnOrder.filter(
					(one) => one !== columnUuid,
				),
			},
		};
	}
	const localization = doc.localization;
	// A translation unit of a dropped column names the column's uuid among
	// its segments (`makeTranslationUnitId("column", uuid, …)`).
	const dropped = [...columns.values()];
	const ofDropped = (unit: string) =>
		dropped.some((uuid) => unit.includes(uuid));
	if (
		localization === undefined ||
		!Object.values(localization.translations).some((units) =>
			Object.keys(units).some(ofDropped),
		)
	)
		return { ...doc, modules };
	const translations = recordFromEntries(
		Object.entries(localization.translations).map(
			([language, units]) =>
				[
					language,
					recordFromEntries(
						Object.entries(units).filter(([unit]) => !ofDropped(unit)),
					),
				] as const,
		),
	) as typeof localization.translations;
	return { ...doc, modules, localization: { ...localization, translations } };
}

/**
 * `doc` without each generated column Nova's emission of the result writes
 * again, and the uuids of the columns dropped. Dropping one list's column can
 * leave another list's lookup loaded by a column kept, so the set is settled
 * by keeping each column the emission would not write until none is left.
 */
export function withoutGeneratedLookupSessionColumns(doc: BlueprintDoc): {
	readonly doc: BlueprintDoc;
	readonly dropped: ReadonlySet<Uuid>;
} {
	let dropping = candidates(doc);
	for (;;) {
		if (dropping.size === 0) return { doc, dropped: new Set() };
		const without = withoutColumns(doc, dropping);
		const written = lookupSessionColumnModules(without, lookupSessionBuild);
		const kept = new Map(
			[...dropping].filter(([moduleUuid]) => written.has(moduleUuid)),
		);
		if (kept.size === dropping.size)
			return { doc: without, dropped: new Set(dropping.values()) };
		dropping = kept;
	}
}
