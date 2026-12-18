import type { ExpressionOfKind, Term } from "@/lib/domain/expression";
import {
	isWorkerRestoredCaseQuery,
	positionedRestoredSearchCase,
	restoredPropertyNode,
} from "@/lib/domain/expression/ruleSets";
import { humanizeId } from "@/lib/domain/idSlug";
import type { EditorPath } from "./path";

function propertyName(value: Term) {
	if (!restoredPropertyNode(value)) return;
	switch (value.kind) {
		case "prop":
			return humanizeId(value.property);
		case "restored-property":
			return humanizeId(value.name);
		case "case-row-type":
			return "Case type";
		case "case-index":
			return `${humanizeId(value.identifier)} case ID`;
	}
}

export interface CountFilterGroup {
	readonly label: string;
	readonly source: ExpressionOfKind<"cases" | "filtered-nodes">;
	readonly path: EditorPath;
}

/** Case tests run before the saved position. Value tests run afterwards,
 * with the property itself as the current value. The Count card and focus
 * navigation must address those two lists independently. */
export function restoredPropertyCount(value: ExpressionOfKind<"count">) {
	const { via } = value;
	const projection = via.kind === "filtered-nodes" ? via.of : via;
	if (
		projection.kind !== "project" ||
		!isWorkerRestoredCaseQuery(projection.of)
	)
		return;
	const property = propertyName(projection.value);
	if (!property) return;
	const rows = projection.of;
	const selection = positionedRestoredSearchCase(rows);
	const type = selection?.caseType ? `${humanizeId(selection.caseType)} ` : "";
	const owner = !selection
		? "matching cases"
		: selection.position === 1
			? `the first matching ${type}case`
			: `matching ${type}case number ${selection.position}`;
	const groups: CountFilterGroup[] = [
		{
			label: "Case conditions",
			source: rows,
			path: [
				"count",
				"via",
				...(via.kind === "filtered-nodes" ? ["filtered-nodes", "of"] : []),
				"project",
				"of",
				"cases",
				"where",
			],
		},
	];
	if (via.kind === "filtered-nodes")
		groups.push({
			label: "Value conditions",
			source: via,
			path: ["count", "via", "filtered-nodes", "where"],
		});
	return {
		description: `Counts ${property} values from ${owner} on this device.`,
		groups,
	};
}
