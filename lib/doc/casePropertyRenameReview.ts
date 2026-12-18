import {
	type CasePropertyRenameImpact,
	casePropertyRenameImpact,
} from "@/lib/doc/casePropertyRenameImpact";
import type { CasePropertyRenamePlanEntry } from "@/lib/doc/casePropertyRenames";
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
		referenceScope: "all" as const,
		renames: renames.map(({ caseType, from, to }) => ({
			caseType,
			from,
			to,
		})),
	};
	const verdict = mutationCommitVerdict(doc, [mutation], lookupContext);
	if (!verdict.ok) {
		const first = verdict.findings[0];
		const index =
			first?.code === "MUTATION_CASE_PROPERTY_RENAME_INVALID"
				? first.details?.renameIndex
				: undefined;
		return {
			ok: false,
			reason:
				userFacingErrors(verdict.findings)[0] ??
				"This rename is not available in the current app.",
			...(index !== undefined && { renameIndex: Number(index) }),
		};
	}
	return {
		ok: true,
		impact: casePropertyRenameImpact(doc, renames),
	};
}
