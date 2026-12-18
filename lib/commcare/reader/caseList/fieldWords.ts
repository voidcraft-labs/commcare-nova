/**
 * The word each case list column's source keeps its property under, where CommCare HQ names the
 * property by two (`suite/wire.ts::columnFieldWordOf`: the case's name, its opening date and its
 * external id). Both words read as one property, so the reading's document holds the property
 * alone; the word is where HQ keeps the column, which names the column's app strings
 * (`id_strings.py::detail_column_header_locale`), so the reading carries it beside the document
 * (`ReadMenuAndFormIdentities.columnFieldWords`) as it carries a form's id.
 */

import type { BlueprintDoc, TranslationUnitId, Uuid } from "@/lib/domain";
import type { TranslationUnit } from "@/lib/domain/translationUnits";
import { storedColumnLocaleBase } from "../../suite/case-list/columns";
import { keyAsVariable } from "../../suite/case-list/keyVariable";
import { enumLocaleStem } from "../../suite/case-list/wording";
import { columnFieldWordOf } from "../../suite/wire";
import type { ColumnFieldWordRow, ColumnScreen } from "../../wireIdentity";
import type { ReadContext } from "../context";
import { isJsonObject } from "../jsonCursor";
import type { AppStringTable } from "../types";
import { caseListReadings } from "./details";

/**
 * Every column `doc` holds that a menu's stored details keep over one of the three properties,
 * with the word each detail's column stores, by screen, in menu and join order. A field written
 * as an expression (`useXpathExpression`) names no word.
 */
export function columnFieldWordsRead(
	ctx: ReadContext,
	doc: BlueprintDoc,
): readonly ColumnFieldWordRow[] {
	const rows: ColumnFieldWordRow[] = [];
	for (const reading of caseListReadings(ctx).values()) {
		const held = new Set(
			(doc.modules[reading.module.uuid]?.caseListConfig?.columns ?? []).map(
				(column) => column.uuid,
			),
		);
		const stored = {
			short: reading.short.peek("columns"),
			long: reading.long.peek("columns"),
		};
		const wordAt = (screen: ColumnScreen, index: number | undefined) => {
			if (index === undefined) return undefined;
			const columns = stored[screen];
			const column = Array.isArray(columns) ? columns[index] : undefined;
			if (
				!isJsonObject(column) ||
				column.useXpathExpression === true ||
				typeof column.field !== "string"
			)
				return undefined;
			return columnFieldWordOf(column.field)?.word;
		};
		reading.joined.columns.forEach((column, index) => {
			const uuid = reading.uuids[index];
			if (uuid === undefined || !held.has(uuid)) return;
			if (column.carrier === true) return;
			for (const screen of ["short", "long"] as const) {
				const word = wordAt(screen, column[screen]);
				if (word !== undefined) rows.push({ columnUuid: uuid, screen, word });
			}
		});
	}
	return rows;
}

/**
 * HQ builds a translatable enum's locale names from the stored expression.
 * Two expressions the reader accepts as the same calculation can still name
 * different strings. Join each output to its own physical screen and position.
 * Index whole stems once, never the long expression repeated per choice.
 */
export function sourceChoiceWordings(
	ctx: ReadContext,
	table: AppStringTable,
	units: ReadonlyMap<TranslationUnitId, TranslationUnit>,
	positions: ReadonlyMap<Uuid, number>,
) {
	type Stored = Record<
		ColumnScreen,
		| {
				field: string;
				position: number;
				owner: string;
		  }
		| undefined
	>;
	const stored = new Map<Uuid, Stored>();
	const readings = caseListReadings(ctx);
	for (const reading of readings.values()) {
		for (const screen of ["short", "long"] as const) {
			const detail = reading[screen];
			const columns = detail.peek("columns");
			if (!Array.isArray(columns)) continue;
			reading.joined.columns.forEach((column, index) => {
				const uuid = reading.uuids[index];
				const at = column[screen];
				if (uuid === undefined || column.carrier || at === undefined) return;
				const kind = column.proposal.column.kind;
				if (kind !== "plain" && kind !== "interval" && kind !== "calculated")
					return;
				const raw = columns[at];
				if (
					!isJsonObject(raw) ||
					raw.format !== "translatable-enum" ||
					typeof raw.field !== "string"
				)
					return;
				const pair = stored.get(uuid) ?? { short: undefined, long: undefined };
				pair[screen] = {
					field: raw.field,
					position: at + 1,
					owner: `${detail.pointer}/columns/${at}/field`,
				};
				stored.set(uuid, pair);
			});
		}
	}
	if (!stored.size) return () => undefined;
	const sources = new Map<
		string,
		{
			local: string;
			destination: string;
			owner: string;
		}
	>();
	const destinations = new Set<string>();
	const suffixes = new Map<string, Map<string, string>>();
	const seen = new Set<string>();
	for (const [key, id] of Object.entries(table.wordingUnits ?? {})) {
		const local = enumLocaleStem(key);
		if (!local) continue;
		const unit = units.get(id);
		if (unit?.owner.kind !== "case-list-column") continue;
		const { moduleUuid, columnUuid } = unit.owner;
		// A calculated choice retains its text identity, even though the
		// next publish can assign a different variable to it.
		const base = unit.generated?.base;
		const saved =
			base === undefined
				? undefined
				: readings.get(moduleUuid)?.calculationTextKeys.get(base);
		if (saved !== undefined) {
			const names = suffixes.get(local) ?? new Map<string, string>();
			names.set(`.enum.${keyAsVariable(saved)}`, key.slice(local.length));
			suffixes.set(local, names);
		}
		if (seen.has(local)) continue;
		seen.add(local);
		const menu = positions.get(moduleUuid);
		const role = unit.generated?.role;
		const screen =
			role === "caseRows" || role === "searchRows" ? "short" : "long";
		const target =
			role === "searchRows" || role === "searchDetails" ? "search" : "case";
		const source = stored.get(columnUuid)?.[screen];
		if (menu === undefined || !source) continue;
		const destination = table.optionLocaleStems?.get(local) ?? local;
		const stem = storedColumnLocaleBase(
			target,
			screen,
			menu,
			source.field,
			source.position,
		);
		sources.set(stem, { local, destination, owner: source.owner });
		destinations.add(destination);
	}
	return (id: string) => {
		const stem = enumLocaleStem(id);
		if (!stem) return;
		const source = sources.get(stem);
		if (!source) return destinations.has(stem) ? ("inert" as const) : undefined;
		const names = suffixes.get(source.local);
		const saved = id.slice(stem.length);
		const suffix = names ? names.get(saved) : saved;
		if (!suffix) return "inert" as const;
		const unit = table.wordingUnits?.[source.local + suffix];
		if (!unit) return "inert" as const;
		return {
			unit,
			destination: source.destination + suffix,
			owner: source.owner,
		};
	};
}
