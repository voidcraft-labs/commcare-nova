/**
 * Whether the running app lets this entry of a form open as the
 * registration a case list offers (`caseListRegistration.ts::
 * caseListRegistrationAdmission`), read from the session: the launch on the
 * form's case target, the list whose Register action opened it, and the
 * menu's standing search. `FormEntryScreen` reads it before it asks the
 * server for a signed opening, and `FormScreen` before it runs the form, so
 * both refuse the same entries the same way.
 */

import { useMemo } from "react";
import type { Uuid } from "@/lib/domain";
import {
	type CaseListRegistrationAdmission,
	caseListRegistrationAdmission,
} from "@/lib/preview/caseListRegistration";
import { usePreviewMenuSource } from "@/lib/preview/hooks/usePreviewMenuSource";
import { usePreviewStandingSearchState } from "@/lib/preview/hooks/usePreviewStandingSearch";
import {
	usePreviewCaseListRegistrationEntry,
	usePreviewCaseTarget,
} from "@/lib/session/hooks";

export function useCaseListRegistrationAdmission(
	moduleUuid: Uuid | undefined,
	formUuid: Uuid | undefined,
): CaseListRegistrationAdmission {
	const { doc } = usePreviewMenuSource();
	const target = usePreviewCaseTarget();
	const entry = usePreviewCaseListRegistrationEntry();
	const searchState = usePreviewStandingSearchState(moduleUuid);
	const launch =
		target !== undefined && target.formUuid === formUuid
			? target.searchLaunch
			: undefined;
	const actionHost =
		entry !== undefined &&
		entry.moduleUuid === moduleUuid &&
		entry.formUuid === formUuid
			? entry.hostModuleUuid
			: undefined;
	return useMemo(
		() =>
			caseListRegistrationAdmission({
				doc,
				formUuid,
				moduleUuid,
				launch,
				actionHost,
				searchState,
			}),
		[doc, formUuid, moduleUuid, launch, actionHost, searchState],
	);
}
