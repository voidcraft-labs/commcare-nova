import type { CaseType } from "../blueprint";
import { reachedPropertyRename } from "../columnRelation";
import { resolveRelationDestination } from "./relationDestination";
import type {
	Expression,
	FormCaseEffectRef,
	FormNodeRef,
	PropertyRef,
	RelationPath,
} from "./types";
import { walkExpressionTerms } from "./walk";
export interface CasePropertyRename {
	readonly caseType: string;
	readonly oldName: string;
	readonly newName: string;
}
export type CasePropertyNameResolver = (
	caseType: string,
	property: string,
) => string | undefined;
export type CaseEffectPropertyNameResolver = (
	node: FormCaseEffectRef,
) => string | undefined;
/** Identity resolution is authoritative even for relation steps with no authored type hint. */
export function relationDestinationCaseType(
	via: RelationPath | undefined,
	originCaseType: string | undefined,
	caseTypes: readonly CaseType[],
): string | undefined {
	if (via === undefined || via.kind === "self") return originCaseType;
	const result = resolveRelationDestination(via, originCaseType, caseTypes);
	if (!result.ok) return undefined;
	return result.caseType;
}
function mappedProperty(
	ref: PropertyRef,
	resolve: CasePropertyNameResolver,
	caseTypes: readonly CaseType[],
): string | undefined {
	if (
		ref.readReached &&
		ref.caseType !== undefined &&
		ref.via?.kind === "ancestor"
	) {
		const result = reachedPropertyRename(
			{ field: ref.property, via: ref.via.via },
			ref.caseType,
			caseTypes,
			resolve,
		);
		return result.name === ref.property || result.conflict
			? undefined
			: result.name;
	}
	const destination = relationDestinationCaseType(
		ref.via,
		ref.caseType,
		caseTypes,
	);
	return destination === undefined
		? undefined
		: resolve(destination, ref.property);
}
/** Mutates an Immer draft and counts changed name-backed identities. */
export function mapCasePropertiesInExpression(
	expression: Expression,
	resolve: CasePropertyNameResolver,
	caseTypes: readonly CaseType[],
	resolveCaseEffect?: CaseEffectPropertyNameResolver,
): number {
	let renamed = 0;
	const seen = new Set<FormNodeRef>();
	const rewriteOnce = (node: FormNodeRef) => {
		const target = node.kind === "form-child-path" ? node.anchor : node;
		if (
			target.kind !== "form-case-effect" ||
			target.facet.role !== "property" ||
			seen.has(target)
		)
			return;
		seen.add(target);
		const name = resolveCaseEffect?.(target);
		if (name === undefined || name === target.facet.name) return;
		target.facet.name = name;
		renamed++;
	};
	walkExpressionTerms(expression, (term) => {
		if (resolveCaseEffect !== undefined) {
			if (term.kind === "form-node") rewriteOnce(term.node);
			if (
				term.kind === "field" ||
				term.kind === "repeat-row" ||
				term.kind === "form-node"
			)
				for (const filter of term.filters ?? []) rewriteOnce(filter.step);
		}
		if (term.kind !== "prop" && term.kind !== "form-case") return;
		const property =
			term.kind === "form-case"
				? resolve(term.caseType, term.property)
				: mappedProperty(term, resolve, caseTypes);
		if (property === undefined || property === term.property) return;
		term.property = property;
		renamed++;
	});
	return renamed;
}
export function renameCasePropertyInExpression(
	expression: Expression,
	rename: CasePropertyRename,
	caseTypes: readonly CaseType[],
): number {
	return mapCasePropertiesInExpression(
		expression,
		(caseType, property) =>
			caseType === rename.caseType && property === rename.oldName
				? rename.newName
				: undefined,
		caseTypes,
	);
}
