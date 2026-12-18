/** Pair Results and Details before assigning identities. A later case-list
 * reading and the identities it matches must agree on the first unused field,
 * including a hidden Results field that takes its partner's display. */
import type { Draft } from "immer";
import {
	type BlueprintDoc,
	type BlueprintDocShape,
	type CaseListConfig,
	type Column,
	columnFieldText,
	plainColumn,
	type TranslationEntry,
	type Uuid,
} from "@/lib/domain";
import { caseListOrderPlan } from "@/lib/domain/caseListOrder";
import { effectiveCaseTypes } from "@/lib/domain/effectiveCaseTypes";
import {
	columnDisplayCaseType,
	detailColumnCaseType,
} from "@/lib/domain/expression/detailRowScope";
import { menuWithInheritedCaseSettings } from "@/lib/domain/listedForms";
import {
	makeTranslationUnitId,
	translationUnitIdSegments,
} from "@/lib/domain/localization";
import { recordFromEntries } from "@/lib/domain/records";
import { chargeWork } from "../../workMeter";
import { externalKey } from "../identity";
import { isJsonObject } from "../jsonCursor";
import {
	calculatedAttributeField,
	splitAttributeOnResults,
} from "./attributeColumns";
import { storedColumnIdentity, storedColumnKind } from "./columnIdentity";

export type ColumnMatch = "visible" | "hidden" | "named";

/** Each bucket keeps Details order. Different spellings of a formula and
 * the two hidden-field rules may point at the same column. Take the first
 * free index across all matching buckets, advancing past each use once. */
export function detailPartners<T>(
	short: readonly (T | undefined)[],
	long: readonly (T | undefined)[],
	modeOf: (item: T, index: number) => ColumnMatch,
	sourceKeys: (item: T, modes: ReadonlySet<ColumnMatch>) => string[],
	printKeys: (item: T, modes: ReadonlySet<ColumnMatch>) => string[],
) {
	const modes = new Set<ColumnMatch>();
	const requests = short.map((item, index) => {
		if (item === undefined || !long.length) return [];
		const mode = modeOf(item, index);
		modes.add(mode);
		return sourceKeys(item, new Set([mode]));
	});
	const buckets = new Map<string, { indexes: number[]; next: number }>();
	long.forEach((item, index) => {
		if (item === undefined || !modes.size) return;
		const keys = printKeys(item, modes);
		chargeWork("visit", 1 + keys.length);
		for (const key of keys) {
			const bucket = buckets.get(key);
			if (bucket) bucket.indexes.push(index);
			else buckets.set(key, { indexes: [index], next: 0 });
		}
	});
	const taken = new Set<number>();
	return requests.map((keys) => {
		chargeWork("visit", 1 + keys.length);
		let first: number | undefined;
		for (const key of keys) {
			const bucket = buckets.get(key);
			if (!bucket) continue;
			const { indexes } = bucket;
			while (bucket.next < indexes.length && taken.has(indexes[bucket.next])) {
				chargeWork("visit", 1);
				bucket.next++;
			}
			const index = indexes[bucket.next];
			if (index !== undefined && (first === undefined || index < first))
				first = index;
		}
		if (first !== undefined) taken.add(first);
		return first;
	});
}

/** Same equality as sameJson for the proposal's JSON slots. Charge the
 * nodes once while sorting object keys instead of at every candidate. */
export function columnKey(value: unknown): string {
	return JSON.stringify(value, (_key, item) => {
		chargeWork("compare", 1);
		return isJsonObject(item)
			? recordFromEntries(
					Object.keys(item)
						.sort()
						.map((key) => [key, item[key]]),
				)
			: item;
	});
}

/** The prefix of every translation unit a column owns, including its Sort by name. */
function columnUnitPrefix(uuid: Uuid): string {
	return makeTranslationUnitId("column", uuid);
}

/** A column less what its print on the detail does not read: its identity, its order rule, its
 *  tile cell and its place on each screen. */
function columnContent(column: Column): Record<string, unknown> {
	const {
		uuid: _uuid,
		sort: _sort,
		tile: _tile,
		visibleInList: _visibleInList,
		visibleInDetail: _visibleInDetail,
		notOnList: _notOnList,
		...rest
	} = column as Column & Record<string, unknown>;
	return rest;
}

/** Joining can take the Details content and the Sort by name from different columns.
 *  A Details column left on its own after a join carries no copy of the field's rule. */
export interface ColumnTextOwners {
	readonly content: Uuid;
	readonly sort: Uuid | undefined;
	readonly rows: Uuid | undefined;
	readonly detail: Uuid | undefined;
}

/** A generated override belongs to one output. The header on Details can
 * follow a different field than the header on Results. A column base in
 * its key follows it too, while a property option keeps its own owner. */
function generatedColumnTexts(doc: BlueprintDoc) {
	type Output = "sort" | "rows" | "detail";
	type Source = {
		language?: string;
		key: string;
		entry: TranslationEntry;
		output: Output;
		role: string;
		slots: readonly string[];
		base?: readonly string[];
	};
	const byColumn = new Map<string, Source[]>();
	const index = (
		entries: Readonly<Record<string, TranslationEntry>>,
		language?: string,
	) => {
		for (const [key, entry] of Object.entries(entries)) {
			chargeWork("visit", 1);
			const parts = translationUnitIdSegments(key);
			if (parts?.[0] !== "generated") continue;
			const [, uuid, role, ...slots] = parts;
			const detail = role === "caseDetails" || role === "searchDetails";
			if (!detail && role !== "caseRows" && role !== "searchRows") continue;
			const nested =
				slots.length === 1 ? translationUnitIdSegments(slots[0]) : undefined;
			const base =
				nested?.[0] === "column" && nested[1] === uuid
					? nested.slice(2)
					: undefined;
			const output = detail
				? "detail"
				: base?.[0] === "sort-label"
					? "sort"
					: "rows";
			const held = byColumn.get(uuid) ?? [];
			held.push({ language, key, entry, output, role, slots, base });
			byColumn.set(uuid, held);
		}
	};
	const loc = doc.localization;
	if (loc?.generatedSourceWording) index(loc.generatedSourceWording);
	for (const [language, entries] of Object.entries(loc?.translations ?? {}))
		index(entries, language);
	return byColumn;
}

/** Match on the wording each language prints, but move the complete translation
 * entries with their columns. Both operations read the original document, so
 * even a swap can copy the source entry without cloning an Immer draft. */
export function joinedColumnTexts(doc: BlueprintDoc) {
	// Column UUIDs have a fixed width. Group each language's units once
	// by the very same prefix the column would use to find them.
	function index(sample: Uuid) {
		if (!doc.localization) return [];
		const columnPrefix = makeTranslationUnitId("column");
		const width = columnUnitPrefix(sample).length;
		const sortSuffix = makeTranslationUnitId(
			"column",
			sample,
			"sort-label",
		).slice(width);
		return Object.entries(doc.localization.translations).map(
			([language, entries]) => {
				const content = new Map<string, [string, TranslationEntry][]>();
				const labels = new Map<string, TranslationEntry>();
				for (const [unit, entry] of Object.entries(entries)) {
					chargeWork("visit", 1);
					if (!unit.startsWith(columnPrefix)) continue;
					const prefix = unit.slice(0, width);
					const suffix = unit.slice(width);
					if (suffix === sortSuffix) {
						labels.set(prefix, entry);
						continue;
					}
					const held = content.get(prefix) ?? [];
					held.push([suffix, entry]);
					content.set(prefix, held);
				}
				return { language, content, labels, sortSuffix };
			},
		);
	}
	let languages: ReturnType<typeof index> | undefined;
	let generated: ReturnType<typeof generatedColumnTexts> | undefined;
	const keys = new Map<Column, string>();
	function printKey(column: Column) {
		const held = keys.get(column);
		if (held !== undefined) return held;
		const prefix = columnUnitPrefix(column.uuid);
		languages ??= index(column.uuid);
		const texts = languages.map(({ language, content }) => [
			language,
			(content.get(prefix) ?? [])
				.sort(([a], [b]) => (a < b ? -1 : 1))
				.map(([suffix, entry]) => [suffix, entry.value]),
		]);
		const key = JSON.stringify([columnContent(column), texts]);
		keys.set(column, key);
		return key;
	}
	function remap(
		draft: Draft<BlueprintDocShape>,
		before: readonly Pick<Column, "uuid">[],
		owners: ReadonlyMap<Uuid, ColumnTextOwners>,
	) {
		if (!draft.localization || !before.length) return;
		generated ??= generatedColumnTexts(doc);
		if (generated.size) {
			// Erase before copying, since the same operation can swap two IDs.
			const loc = draft.localization;
			const target = (language?: string) =>
				language === undefined
					? loc.generatedSourceWording
					: loc.translations[language];
			for (const { uuid } of before) {
				const owner = owners.get(uuid);
				for (const { language, output, key } of generated.get(uuid) ?? []) {
					chargeWork("visit", 1);
					if (owner?.[output] !== uuid) delete target(language)?.[key];
				}
			}
			for (const [uuid, owner] of owners) {
				for (const output of ["rows", "detail", "sort"] as const) {
					const from = owner[output];
					if (from === undefined || from === uuid) continue;
					for (const saved of generated.get(from) ?? []) {
						chargeWork("visit", 1);
						if (saved.output !== output) continue;
						const entries = target(saved.language);
						if (!entries) continue;
						const slots = saved.base
							? [makeTranslationUnitId("column", uuid, ...saved.base)]
							: saved.slots;
						entries[
							makeTranslationUnitId("generated", uuid, saved.role, ...slots)
						] = structuredClone(saved.entry);
					}
				}
			}
		}
		languages ??= index(before[0].uuid);
		for (const { language, content, labels, sortSuffix } of languages) {
			const targets = draft.localization.translations[language];
			if (!targets || (!content.size && !labels.size)) continue;
			for (const { uuid } of before) {
				chargeWork("visit", 1);
				const owner = owners.get(uuid);
				const prefix = columnUnitPrefix(uuid);
				if (owner?.sort !== uuid && labels.has(prefix))
					delete targets[prefix + sortSuffix];
				if (owner?.content === uuid) continue;
				for (const [suffix] of content.get(prefix) ?? []) {
					chargeWork("visit", 1);
					delete targets[prefix + suffix];
				}
			}
			for (const [uuid, owner] of owners) {
				chargeWork("visit", 1);
				const prefix = columnUnitPrefix(uuid);
				if (owner.sort !== undefined && owner.sort !== uuid) {
					const label = labels.get(columnUnitPrefix(owner.sort));
					if (label) targets[prefix + sortSuffix] = structuredClone(label);
				}
				if (uuid === owner.content) continue;
				const source = content.get(columnUnitPrefix(owner.content));
				for (const [suffix, entry] of source ?? []) {
					chargeWork("visit", 1);
					targets[prefix + suffix] = structuredClone(entry);
				}
			}
		}
	}
	/** A property rule can land on a different column, or a tile can
	 * acquire a plain column for the rule. Move its ordinary Sort by name
	 * and the separate case and Search names, leaving other wording alone. */
	function moveSortLabels(
		draft: Draft<BlueprintDocShape>,
		moves: ReadonlyMap<Uuid, Uuid>,
	) {
		if (!draft.localization || !moves.size) return;
		const owners = new Map<Uuid, ColumnTextOwners>();
		for (const [from, to] of moves) {
			if (!owners.has(from))
				owners.set(from, {
					content: from,
					rows: from,
					detail: from,
					sort: undefined,
				});
			owners.set(to, { content: to, rows: to, detail: to, sort: from });
		}
		remap(
			draft,
			Array.from(owners.keys(), (uuid) => ({ uuid })),
			owners,
		);
	}
	return { printKey, remap, moveSortLabels };
}

/** The header a column prints in each app language: on Details its header's text map (a
 *  current translation, else the source), and in a column hidden from Results and from Details,
 *  whose `invisible` field carries it, its stored header in every language
 *  (`hqJson/caseList.ts::projectColumnForShortDetail`). */
function headerTexts(
	column: Column,
	doc: BlueprintDoc,
	onDetail: boolean,
): Record<string, string> {
	const languages = doc.localization?.languageOrder ?? ["source"];
	const unit = makeTranslationUnitId("column", column.uuid, "header");
	return recordFromEntries(
		languages.map((language) => {
			const entry = onDetail
				? (
						doc.localization?.translations?.[language] as
							| Record<string, { readonly value?: unknown }>
							| undefined
					)?.[unit]
				: undefined;
			return [
				language,
				typeof entry?.value === "string" ? entry.value : column.header,
			];
		}),
	);
}

/** The projected columns in the reader's order, before it looks up their
 * UUIDs. No identity map is needed to compute their external keys. */
export function columnJoinPlan(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	config: CaseListConfig,
	uniqueId: string,
	printKey: (column: Column) => string,
) {
	const effectiveTypes = effectiveCaseTypes(doc);
	const columns = new Map(config.columns.map((one) => [one.uuid, one]));
	const column = (uuid: Uuid) => columns.get(uuid) as Column;
	const planned = caseListOrderPlan(config, [], {
		mediaOn: false,
		calculatedType: () => undefined,
		expressionText: () => "",
	}).fields;
	const fieldByUuid = new Map(
		planned.map((field) => [field.column.uuid, field]),
	);
	// A hidden field whose rule names it in Sort by prints that name in its header's place, so
	// it joins the first column over its property whatever that column's header.
	const sortNamed = new Set(
		planned.flatMap((field) =>
			field.hidden && field.rule?.label !== undefined
				? [field.column.uuid]
				: [],
		),
	);
	const fields = config.listColumnOrder.filter(
		(uuid) => fieldByUuid.has(uuid) && columns.has(uuid),
	);
	const long = config.detailColumnOrder.filter(
		(uuid) => columns.has(uuid) && column(uuid).visibleInDetail !== false,
	);
	const joinedBy = new Map<Uuid, Uuid>();
	const partnerOf = new Map<Uuid, Uuid>();
	const stored = doc.modules[moduleUuid];
	const caseType = menuWithInheritedCaseSettings(doc, moduleUuid)?.caseType;
	// The reader recognizes a bare @case_id before it pairs the screens.
	// A cached calculation can therefore be plain on one side only.
	const projected = (uuid: Uuid, detail: boolean) => {
		const own = column(uuid);
		if (own.kind !== "calculated") return own;
		const origin = detail
			? detailColumnCaseType(doc, stored, own, caseType)
			: caseType;
		const field = calculatedAttributeField(
			own,
			origin,
			config,
			detail ? "details" : "results",
		);
		return field === undefined
			? own
			: plainColumn(uuid, field, own.header, own);
	};
	const keys = (
		uuid: Uuid,
		modes: ReadonlySet<ColumnMatch>,
		detail: boolean,
	) => {
		const own = projected(uuid, detail);
		return Array.from(modes, (mode) => {
			if (mode === "visible") {
				// The same authored field can print labels on one screen
				// and plain text on the other. Only the content is shared.
				const key = printKey(own);
				if (own.kind !== "plain") return key;
				const origin = detail
					? detailColumnCaseType(doc, stored, own, caseType)
					: caseType;
				return storedColumnKind(own, origin, effectiveTypes, config, detail) ===
					"choice-label"
					? `choice-label:${key}`
					: key;
			}
			const calculated = own.kind === "calculated";
			return columnKey([
				mode,
				calculated,
				calculated ? own.expression : columnFieldText(own),
				mode === "hidden"
					? headerTexts(own, doc, own.visibleInDetail !== false)
					: undefined,
			]);
		});
	};
	const partners = detailPartners<Uuid>(
		fields,
		long,
		(uuid) =>
			fieldByUuid.get(uuid)?.hidden
				? sortNamed.has(uuid)
					? "named"
					: "hidden"
				: "visible",
		(uuid, modes) => keys(uuid, modes, false),
		(uuid, modes) => keys(uuid, modes, true),
	);
	fields.forEach((short, index) => {
		const position = partners[index];
		if (position === undefined) return;
		const partner = long[position];
		joinedBy.set(partner, short);
		partnerOf.set(short, partner);
	});
	const unchanged = fields.every(
		(uuid) =>
			partnerOf.get(uuid) ===
			(column(uuid).visibleInDetail !== false ? uuid : undefined),
	);
	if (unchanged) return;

	// The list the join gives, each column with the uuid of the column whose print it holds.
	const built: { column: Column; printOf: Uuid }[] = [];
	for (const short of fields) {
		const own = column(short);
		const partner = partnerOf.get(short);
		const fromDetail = fieldByUuid.get(short)?.hidden ? partner : undefined;
		const printOf = fromDetail ?? short;
		built.push({
			column: {
				...columnContent(projected(printOf, fromDetail !== undefined)),
				uuid: short,
				...(own.sort !== undefined && { sort: own.sort }),
				...(own.tile !== undefined && { tile: own.tile }),
				...(own.visibleInList === false && { visibleInList: false }),
				...(partner === undefined && { visibleInDetail: false }),
			} as Column,
			printOf,
		});
	}
	const longOnly = long.filter((uuid) => !joinedBy.has(uuid));
	// A long detail column no field joined is off the list: one the short detail holds a field
	// for, whose field joined another column, is read as its print alone; any other is read as
	// it stands (off the list, or in a tile list a column hidden from Results whose order rule
	// the reader lands on it).
	for (const uuid of longOnly)
		built.push({
			column: fieldByUuid.has(uuid)
				? ({
						...columnContent(projected(uuid, true)),
						uuid,
						visibleInList: false,
						notOnList: true,
					} as Column)
				: projected(uuid, true),
			printOf: uuid,
		});
	// Every column the join reads (each field, each column on Details, joined or not) is
	// rebuilt above; the rest (columns no screen shows, which an order rule alone carries)
	// stand as they are.
	const placed = new Set([...fields, ...long]);
	const rest = config.listColumnOrder.filter(
		(uuid) => !placed.has(uuid) && columns.has(uuid),
	);

	// Each built column's identity: the one a re-read gives its key, by kind, property and
	// ordinal among equal pairs in its list order, as the reader claims it. A uuid of the
	// document can stand twice among them (a field hidden from Results that joined another
	// column, and its own column on Details that no field joined), so each is named by place.
	const identityOf = (display: Column) => {
		const origin = columnDisplayCaseType(doc, stored, display, caseType);
		const { kind, field } = storedColumnIdentity(
			display,
			origin,
			effectiveTypes,
			config,
		);
		return { kind, field, pair: JSON.stringify([kind, field]) };
	};
	const counts = new Map<string, number>();
	const joined = built.map(({ column: one, printOf }, index) => {
		// A hidden short field can adopt a different Details column.
		// Its tab is still anchored at the original long field here.
		// A raw named slot is keyed by the short UUID. Keep it hidden
		// while looking up its partner's tab under the long UUID.
		const display =
			printOf === one.uuid
				? one
				: { ...one, uuid: printOf, visibleInList: false };
		const { kind, field, pair } = identityOf(display);
		const n = counts.get(pair) ?? 0;
		counts.set(pair, n + 1);
		const detailOnly = index >= fields.length;
		const detail = detailOnly ? printOf : partnerOf.get(one.uuid);
		return {
			column: one,
			printOf,
			detail,
			// A split needs another identity only for the half that
			// changed kind. A hidden field taking a Details-only column
			// uses that existing occurrence instead.
			extra: detailOnly
				? fieldByUuid.has(one.uuid) && identityOf(column(printOf)).pair !== pair
				: (detail === undefined || fieldByUuid.has(detail)) &&
					splitAttributeOnResults(column(one.uuid), caseType, config),
			pair,
			n,
			key: externalKey.caseListColumn(uniqueId, kind, field, n),
		};
	});
	return { joined, fields, long, rest, column };
}
