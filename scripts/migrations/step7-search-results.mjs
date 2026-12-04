/** Old snapshots could omit a search name or result mode that the adopted HQ app carried.
 * The outer exact-source conversion authenticates the frozen facts and reruns
 * their selector inside the fenced transaction. */
export function convertSearchResults(
	snapshot,
	settings,
	{ appId, projectId, purpose },
) {
	if (purpose === "private-genesis") return snapshot;
	if (
		snapshot.appId !== appId ||
		!projectId ||
		!Array.isArray(settings.searchResults?.targets)
	)
		throw new Error(
			"Search name conversion requires its app, Project and verified adoption sources.",
		);
	const names = new Map();
	const modes = new Set();
	for (const target of settings.searchResults.targets) {
		if (target.app_id !== appId || target.project_id !== projectId) continue;
		if (target.resultMode != null) modes.add(target.resultMode);
		for (const { menu, name } of target.menus) {
			if (names.has(menu) && names.get(menu) !== name)
				throw new Error(
					"Two active adoptions disagree about a search name. Compare the retained sources before cutover.",
				);
			names.set(menu, name);
		}
	}
	let modules = snapshot.modules;
	for (const [id, name] of names) {
		const menu = Object.hasOwn(modules, id) ? modules[id] : undefined;
		if (!menu || name === null || menu.searchResultsName !== undefined)
			continue;
		if (modules === snapshot.modules) modules = { ...modules };
		modules[id] = { ...menu, searchResultsName: name };
	}
	if (modes.size > 1 && snapshot.appSettings?.searchResultMode === undefined)
		throw new Error(
			"Two active adoptions disagree about Search indexing. Compare the retained sources before cutover.",
		);
	const takesUnindexed =
		modes.has("unindexed") &&
		snapshot.appSettings?.searchResultMode === undefined;
	if (modules === snapshot.modules && !takesUnindexed) return snapshot;
	return {
		...snapshot,
		modules,
		...(takesUnindexed && {
			appSettings: { ...snapshot.appSettings, searchResultMode: "unindexed" },
		}),
	};
}
