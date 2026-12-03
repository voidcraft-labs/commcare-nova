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
			// Android's String.trim removes boundary code units through U+0020.
			// A non-breaking space and other Unicode space are kept.
			return {
				kind: "text",
				// biome-ignore lint/suspicious/noControlCharactersInRegex: Java trim uses this exact range.
				text: result.primary.replace(/^[\x00-\x20]+|[\x00-\x20]+$/g, ""),
			};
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
