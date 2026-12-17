import { caseTypesWithRelations } from "./appCaseRelations";
import type { BlueprintDoc, CaseType } from "./blueprint";
import { columnPropertyBindings } from "./columnRelation";
import { resolveRelationDestination } from "./expression/relationDestination";
import type { Expression } from "./expression/types";
import { walkExpressionTerms } from "./expression/walk";
import { CASE_SCALAR_PROPERTY_NAMES } from "./standardCaseProperties";

/** A `form-case` read names its destination. A `prop` read names its origin.
 * `propertyRefSchema` requires that type for every custom property, even
 * inside a query or projection. Standard columns have fixed types and
 * Search index keys never identify a property writer. */
export function visitOpeningProperties(
	doc: BlueprintDoc,
	value: Expression,
	visit: (caseType: string, property: string) => void,
): void {
	let relations: readonly CaseType[] | undefined;
	walkExpressionTerms(value, (term) => {
		if (term.kind !== "form-case" && term.kind !== "prop") return;
		const { caseType, property } = term;
		if (caseType === undefined || CASE_SCALAR_PROPERTY_NAMES.has(property))
			return;
		if (term.kind === "prop" && term.searchIndexKey) return;
		if (term.kind === "form-case" || !term.via || term.via.kind === "self") {
			visit(caseType, property);
			return;
		}
		relations ??= caseTypesWithRelations(doc);
		if (term.readReached && term.via.kind === "ancestor") {
			for (const name of columnPropertyBindings(
				{ field: property, via: term.via.via },
				caseType,
				relations,
			))
				visit(name, property);
			return;
		}
		const destination = resolveRelationDestination(
			term.via,
			caseType,
			relations,
		);
		if (destination.ok) visit(destination.caseType, property);
	});
}
