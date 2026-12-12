export * from "./preview-form-lifecycle-boundary";

import type * as Actions from "@/lib/preview/engine/caseDataBinding";
import { row } from "./preview-cases-boundary";

const selectedRow = {
	...row,
	case_id: "old-record",
	case_type: "patient",
	case_name: "Old record",
	properties: { stage: "retired" },
};
const rows = new URLSearchParams(location.search).has("position")
	? [selectedRow, { ...selectedRow, case_id: "patient-2", case_name: "Zoe" }]
	: [selectedRow];
export const loadCaseDataAction: typeof Actions.loadCaseDataAction =
	async () => ({ kind: "row", row: selectedRow, ancestors: [] });
export const loadCaseDatabaseSnapshotAction: typeof Actions.loadCaseDatabaseSnapshotAction =
	async () => ({
		kind: "data",
		snapshot: { rows, indices: [] },
	});
