// lib/domain/caseClaim.ts
//
// The search claim's case: what a worker's claim of a searched case is
// stored as. HQ's claim is an open case of its own type owned by the worker,
// with one extension index to the case it claims
// (`corehq/ex-submodules/casexml/apps/case/cleanup.py::claim_case`). A
// client-safe leaf: the case store and Preview read these names.

import type { CaseType } from "./blueprint";

/** HQ's claim case type (`case_search/models.py::CLAIM_CASE_TYPE`). A
 * claim can be posted by Search or created by a form. */
export const CASE_CLAIM_CASE_TYPE = "commcare-case-claim";

/** The claim's one index (`casexml/apps/case/const.py`, the extension default:
 *  `DEFAULT_CASE_INDEX_IDENTIFIERS[CASE_INDEX_EXTENSION]`). */
export const CASE_CLAIM_HOST_INDEX = "host";

/** The system record has no catalog properties. Forms can create claims
 * without declaring a new case type. */
export function caseClaimCaseType(): CaseType {
	return { name: CASE_CLAIM_CASE_TYPE, properties: [] };
}
