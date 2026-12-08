// lib/commcare/suite/case-search/requestOrder.ts
//
// The order a search asks HQ's server to choose its matches in, spelled the
// two ways HQ stores it: the dedicated `custom_sort_properties` rows, and the
// `commcare_sort` text a default filter sends. HQ joins the rows into that
// same text (`suite_xml/post_process/remote_requests.py::
// _remote_request_query_datums`: `{+|-}{property_name}:{sort_type}`, comma
// separated), and its search reads every `commcare_sort` value in request
// order (`case_search/models.py::_parse_commcare_sort_properties`), sorting
// on the value its index holds under that key
// (`es/case_search.py::sort_by_case_property`).

import { authoredCasePropertyNameSchema } from "@/lib/domain/casePropertyName";
import type {
	SearchFilterOrder,
	SearchRequestOrder,
} from "@/lib/domain/modules";
import {
	FORBIDDEN_CASE_OPERATION_WRITE_PROPERTIES,
	isDeviceOnlyCaseProperty,
} from "@/lib/domain/standardCaseProperties";

type Term = SearchRequestOrder[number];

const WIRE_COMPARISON = {
	text: "exact",
	date: "date",
	number: "numeric",
} as const;

/** The record's own attributes, under the keys HQ's index holds them at
 *  (`case_search/const.py::INDEXED_METADATA_BY_KEY`). */
const ATTRIBUTE_KEYS = {
	"@case_id": "case_id",
	"@owner_id": "owner_id",
	"@case_type": "case_type",
	"@status": "status",
} as const;

/** The keys of HQ's index Nova reads as a record's own information. */
export const SERVER_ORDER_RECORD_KEYS: ReadonlySet<string> = new Set([
	...Object.keys(ATTRIBUTE_KEYS),
	"name",
	"case_name",
	"external_id",
	"date_opened",
	"last_modified",
]);

/**
 * Whether an order key names a property Nova reserves: a saved property
 * under a name Nova keeps for a record's own information or CommCare's
 * reserved words (`status` without `@` is what a form saved as `status`, not
 * the record's open or closed state). Nova's catalog holds no such property,
 * so an order keeps the literal index key.
 */
export function serverOrderKeyNovaReserves(key: string): boolean {
	return (
		!SERVER_ORDER_RECORD_KEYS.has(key) &&
		FORBIDDEN_CASE_OPERATION_WRITE_PROPERTIES.has(key)
	);
}

/** The inventory class of an independently named key in the Search index. */
function specialIndexKey(key: string): "reserved" | "device-only" | undefined {
	if (serverOrderKeyNovaReserves(key)) return "reserved";
	if (isDeviceOnlyCaseProperty(key)) return "device-only";
}

/** The built-in index defines only three sortable subfields. Its phonetic
 * subfield is analyzed text. An empty comparison replaces every earlier
 * sort, including a term Elasticsearch would otherwise reject. */
export function invalidOrderRows(texts: readonly string[]): Set<number> {
	const invalid = new Set<number>();
	for (const [index, text] of texts.entries()) {
		for (const term of text.split(",")) {
			const [, comparison = "exact"] = term.split(":");
			if (comparison === "") invalid.clear();
			else if (!["exact", "numeric", "date"].includes(comparison))
				invalid.add(index);
		}
	}
	return invalid;
}

function specialIndexClass(keys: readonly string[]) {
	const reasons = keys.map(specialIndexKey);
	if (reasons.includes("reserved")) return "reserved";
	if (reasons.includes("device-only")) return "device-only";
}

/** The special index keys used by a literal Search filter. */
export function defaultOrderIndexClass(text: string) {
	return specialIndexClass(
		text
			.split(",")
			.map((part) => part.replace(/^[-+]+/, "").split(":")[0] ?? ""),
	);
}

/** The special index keys in the dedicated sort rows saved in Search settings. */
export function dedicatedOrderIndexClass(value: unknown) {
	return !Array.isArray(value)
		? undefined
		: specialIndexClass(
				value.flatMap((row) =>
					row !== null &&
					typeof row === "object" &&
					typeof row.property_name === "string"
						? [row.property_name]
						: [],
				),
			);
}

/** The key HQ's index holds a term's value under. */
export function requestOrderKey(
	term: Pick<Term, "property" | "recordName" | "literalKey">,
): string {
	if (term.literalKey) return term.property;
	if (term.recordName) return "name";
	for (const [wire, property] of Object.entries(ATTRIBUTE_KEYS))
		if (term.property === property) return wire;
	return term.property;
}

function readTerm(
	key: string,
	comparison: string,
	direction: "ascending" | "descending",
): Term | undefined {
	const attribute = Object.entries(ATTRIBUTE_KEYS).find(
		([wire]) => wire === key,
	)?.[1];
	const property = attribute ?? (key === "name" ? "case_name" : key);
	const literalKey =
		specialIndexKey(key) !== undefined ||
		// HQ's index can name a saved property that its Data Dictionary cannot catalog.
		property.length > 255 ||
		!authoredCasePropertyNameSchema.safeParse(property).success;
	if (literalKey && (/^[-+]/.test(key) || /[:,]/.test(key))) return;
	if (
		comparison !== "exact" &&
		comparison !== "numeric" &&
		comparison !== "date"
	)
		return;
	return {
		property,
		...(literalKey && { literalKey: true as const }),
		...(key === "name" && { recordName: true as const }),
		comparison:
			comparison === "exact"
				? "text"
				: comparison === "numeric"
					? "number"
					: "date",
		direction,
	};
}

/** The dedicated rows HQ's Case Search settings save. */
export function projectRequestOrder(order: SearchRequestOrder) {
	return order.map((term) => ({
		doc_type: "CaseSearchCustomSortProperty" as const,
		property_name: requestOrderKey(term),
		sort_type: WIRE_COMPARISON[term.comparison],
		direction: term.direction,
	}));
}

/** The order the dedicated rows hold, or `undefined` for rows Nova cannot
 *  hold. A row without a type or direction is HQ's default for it
 *  (`sort_property.sort_type or 'exact'`; `direction` defaults to ascending). */
export function readDedicatedOrder(
	value: unknown,
): SearchRequestOrder | undefined {
	if (!Array.isArray(value) || value.length === 0) return;
	const order: Term[] = [];
	for (const row of value) {
		if (row === null || typeof row !== "object") return;
		const { property_name, sort_type, direction } = row as Record<
			string,
			unknown
		>;
		if (typeof property_name !== "string") return;
		if (
			sort_type !== undefined &&
			sort_type !== null &&
			typeof sort_type !== "string"
		)
			return;
		// HQ writes `-` for `descending` and `+` for anything else
		// (`remote_requests.py`); a row saved outside its editor may hold no
		// direction at all, which it builds ascending, as it does a blank sort.
		if (
			direction !== undefined &&
			direction !== null &&
			direction !== "" &&
			direction !== "ascending" &&
			direction !== "descending"
		)
			return;
		const term = readTerm(
			property_name,
			sort_type || "exact",
			direction || "ascending",
		);
		if (term === undefined) return;
		order.push(term);
	}
	return order as SearchRequestOrder;
}

/** The `commcare_sort` text a default filter sends for `order`. */
export function requestOrderText(order: SearchFilterOrder): string {
	return order
		.map((term) => {
			if (term.comparison === "discarded") {
				const key = term.literalKey ? term.property : requestOrderKey(term);
				const comparison =
					term.savedComparison === null ? "" : `:${term.savedComparison}`;
				return `${term.savedDirectionSigns}${key}${comparison}${term.savedSuffix === undefined ? "" : `:${term.savedSuffix}`}`;
			}
			const signs =
				term.savedDirectionSigns ??
				(term.direction === "descending" ? "-" : "+");
			if (term.comparison === "indexed-fallback") {
				const suffix =
					term.savedSuffix === null ? "" : `:${term.savedSuffix ?? "ignored"}`;
				return `${signs}${requestOrderKey(term)}:${suffix}`;
			}
			return (
				(term.implicitDirection ? "" : signs) +
				requestOrderKey(term) +
				(term.implicitComparison
					? ""
					: `:${WIRE_COMPARISON[term.comparison]}`) +
				(term.savedSuffix === undefined ? "" : `:${term.savedSuffix}`)
			);
		})
		.join(",");
}

/** HQ reads the results of all order expressions and prompts in the order received.
 * A colon with no comparison resets the entire order, including an earlier
 * unmapped comparison. Without a colon the comparison is exact. */
export function evaluatedRequestOrder(values: readonly string[]) {
	type Key = {
		key: string;
		direction: "asc" | "desc";
		type: "number" | "text" | "date";
		missing?: "last";
	};
	const order: Key[] = [];
	let unsupported: string | undefined;
	for (const text of values) {
		for (const part of text.split(",")) {
			const [key, comparison = "exact"] = part.replace(/^[+-]+/, "").split(":");
			const direction = part.startsWith("-") ? "desc" : "asc";
			if (comparison === "") {
				order.length = 0;
				unsupported = undefined;
				for (const type of ["number", "date", "text"] as const)
					order.push({ key, direction, type, missing: "last" });
			} else if (
				comparison === "exact" ||
				comparison === "numeric" ||
				comparison === "date"
			) {
				order.push({
					key,
					direction,
					type:
						comparison === "exact"
							? "text"
							: comparison === "numeric"
								? "number"
								: "date",
				});
			} else {
				unsupported = comparison;
			}
		}
	}
	return unsupported === undefined
		? ({ order } as const)
		: ({ unsupported } as const);
}

/** Read all literal default orders in the sequence the built-in receiver
 * consumes. An empty comparison discards every earlier term, including those
 * in preceding filter rows. Each filter keeps its own identity and spelling. */
export function readBuiltInOrderRows(
	texts: readonly string[],
): SearchFilterOrder[] | undefined {
	let laterReset = false;
	const result: SearchFilterOrder[] = [];
	for (const text of texts.toReversed()) {
		const row: SearchFilterOrder = [];
		for (const part of text.split(",").reverse()) {
			const signs = part.match(/^[+-]*/)?.[0] ?? "";
			const [key, comparison, ...tail] = part.slice(signs.length).split(":");
			const direction = signs.startsWith("-") ? "descending" : "ascending";
			const suffix = tail.length ? tail.join(":") : undefined;
			const spelledSigns =
				signs === (direction === "descending" ? "-" : "+")
					? {}
					: { savedDirectionSigns: signs };
			const indexed = readTerm(key, "exact", direction);
			if (!indexed || (indexed.literalKey && laterReset && comparison !== "")) {
				if (!laterReset) return;
				row.push({
					property: key,
					literalKey: true,
					comparison: "discarded",
					savedComparison: comparison ?? null,
					savedDirectionSigns: signs,
					...(suffix !== undefined && { savedSuffix: suffix }),
				});
				continue;
			}
			const target = {
				property: indexed.property,
				...(indexed.literalKey && { literalKey: indexed.literalKey }),
				...(indexed.recordName && { recordName: indexed.recordName }),
			};
			if (comparison === "") {
				laterReset = true;
				row.push({
					...target,
					comparison: "indexed-fallback",
					direction,
					...spelledSigns,
					...(suffix !== "ignored" && { savedSuffix: suffix ?? null }),
				});
				continue;
			}
			const term = readTerm(key, comparison ?? "exact", direction);
			if (term) {
				row.push({
					...term,
					...(signs ? spelledSigns : { implicitDirection: true as const }),
					...(comparison === undefined && {
						implicitComparison: true as const,
					}),
					...(suffix !== undefined && { savedSuffix: suffix }),
				});
				continue;
			}
			if (!laterReset || !comparison) return;
			row.push({
				...target,
				comparison: "discarded",
				savedComparison: comparison,
				savedDirectionSigns: signs,
				...(suffix !== undefined && { savedSuffix: suffix }),
			});
		}
		result.push(row.reverse());
	}
	return result.reverse();
}

export function isIndependentSearchIndexKey(key: string): boolean {
	return readTerm(key, "exact", "ascending")?.literalKey === true;
}

export function indexedResetProperty(
	term: Pick<Term, "property" | "recordName" | "literalKey">,
): boolean {
	return (
		readTerm(requestOrderKey(term), "exact", "ascending")?.property ===
		term.property
	);
}

/** The order a literal `commcare_sort` text names, or `undefined` for text
 *  Nova cannot hold. HQ strips leading signs from the property and reads
 *  only the first for direction. A single nonempty suffix after an explicit
 *  comparison is discarded by the receiver, which reads only the first two
 *  fields. An empty comparison instead resets the accumulated sort. */
export function readRequestOrderText(
	text: string,
): { order: SearchRequestOrder; removedSuffix: boolean } | undefined {
	const order: Term[] = [];
	let removedSuffix = false;
	let repeatedSigns = false;
	for (const part of text.split(",")) {
		const signed = /^[+-]/.test(part);
		repeatedSigns ||= /^[+-]{2}/.test(part);
		const [key, comparison, suffix, ...extra] = part
			.replace(/^[-+]+/, "")
			.split(":");
		if (extra.length > 0 || key === undefined || suffix === "") return;
		removedSuffix ||= suffix !== undefined;
		const term = readTerm(
			key,
			comparison ?? "exact",
			part.startsWith("-") ? "descending" : "ascending",
		);
		if (term === undefined) return;
		order.push({
			...term,
			...(comparison === undefined && { implicitComparison: true as const }),
			...(!signed && { implicitDirection: true as const }),
		});
	}
	// The two source rewrites have independent first-publish controls.
	if (
		(removedSuffix && repeatedSigns) ||
		((removedSuffix || repeatedSigns) && order.some((term) => term.literalKey))
	)
		return;
	return { order: order as SearchRequestOrder, removedSuffix };
}
