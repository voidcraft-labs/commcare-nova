import type { QueriedOptionsSource, Uuid } from "@/lib/domain";
import type {
	Expression,
	FieldExpressionSlotRef,
} from "@/lib/domain/expression/types";
import type { QueriedSearchInputOptions } from "@/lib/domain/modules";
import { GROUPS_INSTANCE } from "./workerGroupsWire";
import { w } from "./xpath/wire/builders";
import type { WireExpr, WirePath, WireStep } from "./xpath/wire/tree";

/** Fixture declarations HQ normally discovers on a Search entry. Cases,
 * session data and the active query's answers use device instances instead. */
export function isSearchChoiceFixture(id: string): boolean {
	return (
		id.startsWith("item-list:") ||
		id === GROUPS_INSTANCE.id ||
		id === "locations"
	);
}

export function searchChoiceFixtureSource(id: string): string {
	return id === GROUPS_INSTANCE.id ? GROUPS_INSTANCE.src : `jr://fixture/${id}`;
}

/** Lower each expression in the context the device uses for it. */
export function queriedChoicePaths<T>(
	source: QueriedOptionsSource,
	uuid: Uuid,
	lower: (expression: Expression, ref: FieldExpressionSlotRef) => T,
) {
	const ref = (
		slot:
			| "choice_rows"
			| "choice_row_label"
			| "choice_row_value"
			| "choice_row_sort",
	) => ({ entity: "field", uuid, slot }) as const;
	return {
		rows: lower(source.rows, ref("choice_rows")),
		label: lower(source.rowLabel, ref("choice_row_label")),
		value: lower(source.rowValue, ref("choice_row_value")),
		sort: source.rowSort && lower(source.rowSort, ref("choice_row_sort")),
	};
}

/** Search projects the same queried rows without a primary form instance. */
export function searchChoicePaths<T>(
	source: QueriedSearchInputOptions,
	lower: (
		expression: Expression,
		slot:
			| "search_choice_rows"
			| "search_choice_label"
			| "search_choice_value"
			| "search_choice_sort",
	) => T,
) {
	return {
		rows: lower(source.rows, "search_choice_rows"),
		label: lower(source.rowLabel, "search_choice_label"),
		value: lower(source.rowValue, "search_choice_value"),
		sort: lower(source.rowSort ?? source.rowLabel, "search_choice_sort"),
	};
}

/** Core forms an absolute TreeReference for each itemset binding. Predicates
 * filter the selected nodes at runtime and are absent from the ancestry
 * comparison. The comparison uses step names and multiplicities. */
function absoluteReference(
	path: WireExpr,
	context: readonly WireStep[],
): WireStep[] | undefined {
	if (path.k !== "path") return undefined;
	let reference: WireStep[];
	switch (path.root.k) {
		case "form":
			reference = [w.step(path.root.name ?? "data")];
			break;
		case "instance":
			reference = [];
			break;
		case "context":
		case "current":
			reference = [...context];
			break;
		default:
			return undefined;
	}
	for (const step of path.steps) {
		if (step.axis === "self") continue;
		// TreeReference.parent rejects every positive refLevel against an
		// absolute parent, even if later steps would re-enter that parent.
		if (step.axis === "parent") return undefined;
		reference.push(step);
	}
	return reference;
}

/** Core treats a named main-instance itemset source as a repeat. A visible
 * control below it needs the corresponding body repeat. External instances
 * and wildcard sources do not change the main instance's repeat tree. */
export function conflictingChoiceRepeatPaths(
	controls: Iterable<{ path: readonly string[]; repeat: boolean }>,
): ReadonlySet<string> {
	const ancestors = new Set<string>();
	const repeats = new Set<string>();
	for (const { path, repeat } of controls) {
		let key = "";
		for (const name of path) {
			key += `/${name}`;
			ancestors.add(key);
		}
		if (repeat) repeats.add(key);
	}
	for (const repeat of repeats) ancestors.delete(repeat);
	return ancestors;
}

export function namedMainChoicePath(
	source: WireExpr,
	question: WirePath,
): string | undefined {
	if (source.k !== "path" || source.root.k === "instance") return undefined;
	const context = absoluteReference(question, []);
	const steps = context && absoluteReference(source, context);
	if (!steps?.every((step) => step.axis === "child" && step.name !== undefined))
		return undefined;
	return `/${steps.map((step) => step.name).join("/")}`;
}

/** Core parses Search itemsets from a root context. Unlike a form itemset,
 * Search does not require the label or value to descend from the selected row. */
export function searchChoiceBindingProblem(
	paths: ReturnType<typeof searchChoicePaths<WireExpr>>,
): string | undefined {
	const rows = absoluteReference(paths.rows, []);
	if (!rows)
		return "The Search choices need a path to the nodes available on the device.";
	for (const part of ["label", "value", "sort"] as const) {
		if (!absoluteReference(paths[part], rows))
			return `The Search choice ${part} needs a path CommCare can resolve from each selected node.`;
	}
	return undefined;
}

export function choiceBindingProblem(
	paths: ReturnType<typeof queriedChoicePaths<WireExpr>>,
	question: WirePath,
): string | undefined {
	const parent = absoluteReference(question, []);
	const rows = parent && absoluteReference(paths.rows, parent);
	if (!rows)
		return "The choice source needs a path to the rows available to this question.";
	for (const part of ["label", "value", "sort"] as const) {
		const path = paths[part];
		if (!path) continue;
		const ref = absoluteReference(path, rows);
		if (!ref)
			return `The choice ${part} needs a path that CommCare can resolve from each row.`;
		// verifyItemsetBindings checks the label and the stored value. A sort
		// key can also come from elsewhere in the worker's data.
		if (
			part !== "sort" &&
			!rows.every((step, index) => {
				const child = ref[index];
				return (
					child !== undefined &&
					step.name === child.name &&
					(step.axis !== "attribute" || child.axis === "attribute")
				);
			})
		)
			return `The choice ${part} must come from the selected row itself or one of its descendants.`;
	}
	return undefined;
}
