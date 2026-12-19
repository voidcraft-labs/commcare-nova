/** The client consumes restored cases, never Flight's escaped property names. */
import * as binding from "./caseDataBinding";
import { decodeCaseReply } from "./casePropertyTransport";

export async function loadCasesAction(
	...args: Parameters<typeof binding.loadCasesAction>
) {
	return decodeCaseReply(await binding.loadCasesAction(...args));
}

export async function loadCaseDataAction(
	...args: Parameters<typeof binding.loadCaseDataAction>
) {
	return decodeCaseReply(await binding.loadCaseDataAction(...args));
}

export async function loadSearchResultsSnapshotAction(
	...args: Parameters<typeof binding.loadSearchResultsSnapshotAction>
) {
	return decodeCaseReply(
		await binding.loadSearchResultsSnapshotAction(...args),
	);
}

export async function loadCaseDatabaseSnapshotAction(
	...args: Parameters<typeof binding.loadCaseDatabaseSnapshotAction>
) {
	return decodeCaseReply(await binding.loadCaseDatabaseSnapshotAction(...args));
}

export async function loadFilterPreviewAction(
	...args: Parameters<typeof binding.loadFilterPreviewAction>
) {
	return decodeCaseReply(await binding.loadFilterPreviewAction(...args));
}

export async function submitFormAction(
	...args: Parameters<typeof binding.submitFormAction>
) {
	return decodeCaseReply(await binding.submitFormAction(...args));
}
