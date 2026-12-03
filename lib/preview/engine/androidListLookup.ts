import type { AndroidCalloutRecordKey } from "@/lib/case-store/store";
import type { Expression } from "@/lib/domain/expression";
import { concat, literal, prop, term } from "@/lib/domain/expression/builders";
import type { CaseListDeviceLookup } from "@/lib/domain/modules";
import { javaTrim } from "../xpath/javaString";

/** The native host decodes the Android result before passing it into Preview.
 * Presence of `primary` carries Intent.hasExtra("odk_intent_data"), even when
 * the parcel's declared value is null. Identity providers send their matches
 * in Android's order with display strengths already resolved. */
export interface AndroidListLookupReturn {
	readonly primary?: string | null;
	readonly extras?: ReadonlyMap<string, string | null>;
	readonly matches?: readonly {
		readonly key: string;
		readonly strength: string;
	}[];
}

export type AndroidListLookupResult =
	| { readonly kind: "unchanged" }
	| { readonly kind: "text"; readonly text: string }
	| { readonly kind: "matches"; readonly values: ReadonlyMap<string, string> };

export function androidListLookupResult(
	result: AndroidListLookupReturn | null,
	responseKeys: readonly string[],
): AndroidListLookupResult {
	if (result === null) return { kind: "unchanged" };
	if (Object.hasOwn(result, "primary")) {
		if (typeof result.primary === "string") {
			return { kind: "text", text: javaTrim(result.primary) };
		}
		for (const key of responseKeys) {
			const value = result.extras?.get(key);
			if (typeof value === "string") return { kind: "text", text: value };
		}
		return { kind: "unchanged" };
	}
	if (result.matches === undefined) return { kind: "unchanged" };
	// Core's OrderedHashtable retains the first insertion's position and
	// replaces its value on subsequent puts. Count this table, even if no
	// authorized row has a returned key.
	return {
		kind: "matches",
		values: new Map(result.matches.map(({ key, strength }) => [key, strength])),
	};
}

/** The row loader supplies eligible, authorized rows in case-list order.
 * Multiple cases can share one extra key and each receives its own row. */
export function androidListLookupRows<Row>(
	rows: readonly Row[],
	keyFor: (row: Row) => string | undefined,
	values: ReadonlyMap<string, string>,
): readonly { readonly row: Row; readonly strength: string }[] {
	const byKey = new Map<string, Row[]>();
	for (const row of rows) {
		const key = keyFor(row);
		if (key === undefined || !values.has(key)) continue;
		const matching = byKey.get(key);
		if (matching === undefined) byKey.set(key, [row]);
		else matching.push(row);
	}
	return [...values].flatMap(([key, strength]) =>
		(byKey.get(key) ?? []).map((row) => ({ row, strength })),
	);
}

/** The companion's response field evaluates once for every eligible record. */
export function androidCalloutRecordKey(
	caseType: string,
	lookup: CaseListDeviceLookup & { readonly resultFormula?: Expression },
): AndroidCalloutRecordKey | undefined {
	if (lookup.resultHeading === undefined) return undefined;
	if (lookup.resultFormula !== undefined)
		return { kind: "expression", expression: lookup.resultFormula };
	const affixes = lookup.resultKeyAffixes;
	if (lookup.resultProperty === undefined)
		return { kind: "record-id", ...affixes };
	const property = term(prop(caseType, lookup.resultProperty));
	if (affixes === undefined)
		return { kind: "expression", expression: property };
	const tokens = [
		...(affixes.prefix === undefined ? [] : [term(literal(affixes.prefix))]),
		property,
		...(affixes.suffix === undefined ? [] : [term(literal(affixes.suffix))]),
	];
	return {
		kind: "expression",
		expression: concat(tokens[0], ...tokens.slice(1)),
	};
}

/** List callouts send text payloads, including blank text. The caller takes
 * these values from the worker frame before the current list selects a case. */
export function androidListLookupExtraValues(
	lookup: CaseListDeviceLookup,
	context: Readonly<Partial<Record<string, string>>>,
): [string, string][] {
	const args = new Map<string, [string, string]>();
	for (const extra of lookup.extras) {
		const value =
			"value" in extra
				? extra.value
				: extra.expression.kind === "term"
					? (context[extra.expression.term.field] ?? "")
					: String(
							extra.expression.left.term.value +
								extra.expression.right.term.value,
						);
		args.set(extra.name, [extra.name, value]);
	}
	return [...args.values()];
}
