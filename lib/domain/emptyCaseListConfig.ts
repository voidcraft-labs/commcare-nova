import type { CaseListConfig } from "./modules";

/** An empty config owns its column order, even before the first column. */
export function emptyCaseListConfig(): CaseListConfig {
	return {
		columns: [],
		listColumnOrder: [],
		detailColumnOrder: [],
		searchInputs: [],
	};
}
