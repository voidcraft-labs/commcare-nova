import {
	advancedIndexHoldsSelectedId,
	type CaseOperationLink,
	type CasePlacement,
} from "@/lib/domain";

export interface CalculationChoice {
	readonly title: string;
	readonly detail: string;
}

export const calculatedCase: CalculationChoice = {
	title: "A case found by a calculation",
	detail: "The calculation supplies the case ID",
};

/** Describe the saved connection while a replacement is still a local draft.
 * A miss on one lookup never guarantees the rest of the form can submit. */
export function caseLinkTargetView(
	link: CaseOperationLink,
	usesLookup: boolean,
	placement: CasePlacement | undefined,
) {
	const keepsSelectedId = advancedIndexHoldsSelectedId(placement, link.target);
	const lookupType =
		typeof link.nativeIndex === "object"
			? link.nativeIndex.lookupType
			: undefined;
	const holdsTypeLabel =
		link.keepTargetId ||
		lookupType !== undefined ||
		link.target?.kind === "worker-record" ||
		keepsSelectedId;
	let calculation: CalculationChoice | undefined;
	if (link.target?.kind === "expression" && !keepsSelectedId) {
		if (usesLookup) {
			calculation = {
				title: "A case lookup",
				detail: lookupType
					? `The app checks the “${lookupType}” cases available when the form opened. If no case matches the ID, a successful submission removes the existing connection.`
					: "The app checks the cases available when the form opened. If no case matches the ID and type, a successful submission removes the existing connection.",
			};
		} else if (link.keepTargetId) {
			calculation = {
				title: "A calculated case ID",
				detail:
					"The app uses the calculated ID directly. If it’s blank, a successful submission removes the existing connection.",
			};
		} else {
			calculation = {
				title: calculatedCase.title,
				detail:
					"If no case matches the ID and type, the whole submission stops",
			};
		}
	}
	return {
		calculation,
		holdsTypeLabel,
		typePlaceholder: link.targetType === "" ? "No case type saved" : undefined,
		notice:
			link.target === null
				? `When this change runs, it removes the “${link.identifier}” connection by name`
				: calculation?.detail,
	};
}
