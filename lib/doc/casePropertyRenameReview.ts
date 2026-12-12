import {
	type CasePropertyRenameImpact,
	casePropertyRenameImpact,
} from "@/lib/doc/casePropertyRenameImpact";
import {
	type CasePropertyRenamePlanEntry,
	type CasePropertyRenamePlanIssue,
	planCasePropertyRenames,
} from "@/lib/doc/casePropertyRenames";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import type { LookupValidationContext } from "@/lib/doc/lookupReferences";
import { userFacingErrors } from "@/lib/doc/userFacingErrors";
import type { BlueprintDoc } from "@/lib/domain";

export type CasePropertyRenameReview =
	| {
			readonly ok: true;
			readonly impact: CasePropertyRenameImpact;
	  }
	| {
			readonly ok: false;
			readonly reason: string;
			readonly renameIndex?: number;
	  };

function issueReason(reason: CasePropertyRenamePlanIssue): string {
	switch (reason.reason) {
		case "self-rename":
			return "Choose a different new name.";
		case "duplicate-source":
			return "Each property can appear once in this rename.";
		case "duplicate-destination":
			return "Two properties cannot end with the same name.";
		case "standard-scalar-property":
			return "Nova-managed case properties cannot be renamed.";
		case "incompatible-property-name":
			return "A setting that now uses this property cannot use its earlier name. You can review that setting first.";
		case "source-missing":
			return "This property is no longer in the app. Refresh the list.";
		case "shared-write-changes-meaning":
			return `A linked write in ${reason.dependent} could still save “${reason.from}”. You can rename the property on every case type the write reaches or change the form first.`;
		case "related-read-changes-meaning":
			return `This would change ${reason.dependent}. Choose which related cases it should read, or rename the property on every case type the link can reach.`;
		case "shared-menu-property":
			return "A menu reads this property on several record types. Give it the same new name on each type, or change the menu field first.";
		case "occupied-destination":
			return `“${reason.to}” already exists. Add it as another property to rename so no data is overwritten.`;
	}
}

/** Pure complete-document review used by the builder and its focused tests. */
export function reviewCasePropertyRenames(
	doc: BlueprintDoc,
	renames: readonly CasePropertyRenamePlanEntry[],
	lookupContext: LookupValidationContext,
): CasePropertyRenameReview {
	if (renames.length === 0) {
		return { ok: false, reason: "Choose at least one property to rename." };
	}
	const mutation = {
		kind: "renameCaseProperties" as const,
		renames: renames.map(({ caseType, from, to }) => ({
			caseType,
			from,
			to,
		})),
	};
	const plan = planCasePropertyRenames(doc, mutation);
	if (!plan.ok) {
		return {
			ok: false,
			reason: issueReason(plan.issue),
			renameIndex: plan.issue.renameIndex,
		};
	}
	const verdict = mutationCommitVerdict(doc, [mutation], lookupContext);
	if (!verdict.ok) {
		return {
			ok: false,
			reason:
				userFacingErrors(verdict.findings)[0] ??
				"This rename is not available in the current app.",
		};
	}
	return {
		ok: true,
		impact: casePropertyRenameImpact(doc, plan.plan.entries),
	};
}
