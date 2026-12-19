import type { FormSyntax } from "../../xpath/formSyntax";
import { sameSyntax } from "../syntaxCompare";
import { relativeContextPathSteps, resolveContextPath } from "../xform/model";

/** Compare selector paths at their original binds. Prefer the same route
 * in a generated guard. When spelling a current() reference at a case ID
 * or index, Core anchors first and copies the row for every common step
 * (TreeReference.contextualize). This also holds inside a predicate, but
 * only for current(), with no predicate on the steps being compared. */
export function sameAtGeneratedBinds(
	check: FormSyntax,
	guard: readonly string[],
	expression: FormSyntax | undefined,
	operation: readonly string[],
	contextualize = false,
): boolean {
	if (!expression) return false;
	let common = 0;
	while (common < guard.length && guard[common] === operation[common]) common++;
	let invalid = false;
	let reentered = false;
	const project = (tree: FormSyntax, bind: readonly string[]) => {
		const visit = (
			node: FormSyntax,
			predicate = false,
			step = false,
		): FormSyntax => {
			// Only the head of a path starts at the bind. Within a predicate
			// bare paths start at its candidate while current() keeps the bind.
			const steps = !step && relativeContextPathSteps(node);
			if (steps) {
				const current = resolveContextPath(node, bind, "data") !== undefined;
				if ((predicate || contextualize) && !current) return node;
				let up = 0;
				while (steps[up] === "..") up++;
				if (up > bind.length || steps.includes("..", up)) {
					invalid = true;
					return node;
				}
				if (current && up > 0 && steps[up] === bind[bind.length - up])
					reentered = true;
				const shared = contextualize ? 0 : Math.min(common, bind.length - up);
				const down = bind.slice(shared, bind.length - up);
				// A key for comparison only. The brackets cannot be part of
				// an authored variable name.
				return {
					kind: "variable",
					name: JSON.stringify([current, shared, ...down, ...steps.slice(up)]),
					from: node.from,
					to: node.to,
				};
			}
			switch (node.kind) {
				case "group":
				case "negative":
					return { ...node, value: visit(node.value, predicate, step) };
				case "binary":
					return {
						...node,
						left: visit(node.left, predicate),
						right: visit(node.right, predicate),
					};
				case "filter":
					return {
						...node,
						base: visit(node.base, predicate, step || contextualize),
						where: visit(node.where, true),
					};
				case "call":
					return {
						...node,
						args: node.args.map((arg) => visit(arg, predicate)),
					};
				case "child":
					return {
						...node,
						...(node.left && {
							left: visit(node.left, predicate, step || contextualize),
						}),
						step: visit(node.step, predicate, true),
					};
				default:
					return node;
			}
		};
		return visit(tree);
	};
	const atGuard = project(check, guard);
	const atOperation = project(expression, operation);
	return (
		!invalid &&
		(!contextualize || reentered) &&
		sameSyntax(atGuard, atOperation, { ruleSet: "form" })
	);
}
