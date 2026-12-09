"use client";

import type { Uuid } from "@/lib/domain";
import {
	caseListRegistrationRefusalCopy,
	type CaseListRegistrationRefusal as Refusal,
} from "@/lib/preview/caseListRegistration";
import { useNavigate } from "@/lib/routing/hooks";
import { FORM_PRIMARY_ACTION_CLS } from "./formActionButtonStyles";

/**
 * The running app's refusal of a registration a case list offers only after
 * its search found nothing, reached without that empty search
 * (`useCaseListRegistrationAdmission`). The device has no other door to it
 * (`<menu relevant="false()">`), so neither does Preview: the panel says
 * why and leads back to the menu's Search.
 */
export function CaseListRegistrationRefusal({
	reason,
	moduleUuid,
}: {
	readonly reason: Refusal;
	readonly moduleUuid: Uuid | undefined;
}) {
	const navigate = useNavigate();
	const copy = caseListRegistrationRefusalCopy(reason);
	return (
		<div className="flex h-full items-center justify-center px-6 py-10">
			<div
				role="status"
				data-no-matches-refusal={reason}
				className="flex max-w-md flex-col items-start gap-4 rounded-2xl border border-pv-input-border bg-pv-surface p-6 shadow-sm"
			>
				<div className="space-y-2">
					<h2 className="text-lg font-semibold text-nova-text">{copy.title}</h2>
					<p className="text-sm leading-relaxed text-nova-text-secondary">
						{copy.description}
					</p>
				</div>
				<button
					type="button"
					onClick={() => {
						if (moduleUuid !== undefined) navigate.openCaseList(moduleUuid);
					}}
					className={FORM_PRIMARY_ACTION_CLS}
				>
					Go to Search
				</button>
			</div>
		</div>
	);
}
