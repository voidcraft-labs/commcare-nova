// FixtureIndexSchema.validateIndexValue accepts this alphabet before a
// worker can install an indexed fixture. Ordinary XML field names are wider.
export function nativeFixtureIndexName(name: string) {
	return name.length > 0 && !/[^a-zA-Z0-9,@_.-]/u.test(name);
}

/** HQ's table API omits indexes. Only an actual schema answers whether a
 * field outside Core's index alphabet prevents this fixture from loading. */
export function needsFixtureIndexWitness(table: {
	columns: readonly { index?: string; wireName: string }[];
}) {
	return table.columns.some(
		(c) => c.index === "unobserved" && !nativeFixtureIndexName(c.wireName),
	);
}
