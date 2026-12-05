import type { LookupChoice } from "../engine/types";
import {
	invalidPathError,
	isXPathNodeSet,
	type XPathRuntimeValue,
} from "./runtimeValues";
import type { EvalContext } from "./types";

export interface ChoiceProjection {
	readonly kind: "choice-rows";
	readonly label: string;
	readonly value: string;
	readonly sort?: string;
	readonly labelAsTranslationId?: true;
	/** Return the selected fixture ordinals for validation against the signed snapshot. */
	readonly lookupRows?: true;
}

/** Core evaluates the three refs at each selected node and sorts the complete
 * list stably, comparing the sort text as a Java string. The caller evaluates
 * each read in its own runtime, including the browser worker's async XPath. */
export function* projectChoices(
	nodes: XPathRuntimeValue,
	context: EvalContext,
	projection: ChoiceProjection,
): Generator<
	{ source: string; context: EvalContext },
	readonly LookupChoice[],
	string
> {
	if (!isXPathNodeSet(nodes))
		throw new Error("The choice query did not select rows.");
	if (!nodes.validPath) throw invalidPathError(nodes);
	const choices: { choice: LookupChoice; order: string }[] = [];
	const codes = projection.lookupRows ? new Set<string>() : undefined;
	for (const node of nodes.nodes) {
		const row = {
			...context,
			contextNode: node,
			originalContextNode: node,
			position: undefined,
		};
		const label = yield { source: projection.label, context: row };
		const value = yield { source: projection.value, context: row };
		if (codes) {
			if (!label.trim())
				throw new Error(
					"A row offered by this question has a blank choice label.",
				);
			if (!value || /[\t\n\r ]/.test(value))
				throw new Error(
					"A row offered by this question has an empty choice code or a code containing whitespace.",
				);
			if (codes.has(value))
				throw new Error(
					"Two choices offered together by this question have the same code.",
				);
			codes.add(value);
		}
		const order =
			projection.sort === undefined
				? ""
				: yield { source: projection.sort, context: row };
		choices.push({
			choice: {
				key: projection.lookupRows
					? String(node.fixtureSourceIndex ?? node.multiplicity)
					: node.path,
				label: projection.labelAsTranslationId ? "" : label,
				value,
			},
			order,
		});
	}
	if (projection.sort !== undefined)
		choices.sort((a, b) =>
			a.order < b.order ? -1 : a.order > b.order ? 1 : 0,
		);
	return choices.map(({ choice }) => choice);
}
