import { partAnswerBy } from "../answers";
import { expressionChildren } from "./children";
import { calculationTruth } from "./clockCalculation";
import type { ExpressionContext } from "./context";
import { readsCurrentSearchAnswers } from "./profiles";
import { type Expression, isSearchChoiceSlot, type Term } from "./types";

/** QueryPrompt and the query builder evaluate only the selected branch.
 * A menu can retain an old source in a disabled branch, but changing the
 * guard must never make a worker reach that source. Only fixed truth can
 * rule out an operand. A field that happens to be empty today cannot. */
export const reachesSearchAnswer = partAnswerBy(
	"reachable Search answers",
	(source: "unavailable" | "earlier") => source,
	(root: Expression, source: "unavailable" | "earlier"): boolean => {
		// Carry fixed truth up once with the result, even for nested logical
		// operands. Disabled aliases are retained on the document, never used.
		type Result = "reached" | boolean | undefined;
		function reaches(node: Expression | Term): boolean {
			if (node.kind === "search-field-nodes")
				return source === "unavailable"
					? node.unavailable !== undefined
					: node.supplier !== undefined;
			if (node.kind === "input")
				return source === "earlier" && node.supplier !== undefined;
			return expressionChildren(node).some((child) =>
				child.kind === "expression"
					? visit(child.value) === "reached"
					: child.kind === "term" && reaches(child.value),
			);
		}
		function visit(node: Expression): Result {
			if (node.kind === "not") {
				const value = visit(node.clause);
				return typeof value === "boolean" ? !value : value;
			}
			if (node.kind === "if") {
				const guard = visit(node.cond);
				if (guard === "reached") return guard;
				if (guard !== undefined) return visit(guard ? node.then : node.else);
				const yes = visit(node.then);
				const no = visit(node.else);
				return yes === "reached" || no === "reached"
					? "reached"
					: yes === no
						? yes
						: undefined;
			}
			if (node.kind === "and" || node.kind === "or") {
				let outcome: boolean | undefined = node.kind === "and";
				for (const clause of node.clauses) {
					const value = visit(clause);
					if (value === "reached" || value === (node.kind === "or"))
						return value;
					if (value === undefined) outcome = undefined;
				}
				return outcome;
			}
			if (node.kind === "call" && node.fn === "cond") {
				let contingent = false;
				for (let i = 0; i < node.args.length; i += 2) {
					const guard = visit(node.args[i]);
					if (guard === "reached") return guard;
					if (i + 1 === node.args.length) return contingent ? undefined : guard;
					if (guard === false) continue;
					const selected = visit(node.args[i + 1]);
					if (selected === "reached") return selected;
					if (guard === true) return contingent ? undefined : selected;
					contingent = true;
				}
				return;
			}
			if (reaches(node)) return "reached";
			// A literal boolean prints as nonempty text. The boolean functions
			// themselves have separate match-all and match-none nodes.
			if (node.kind === "term" && node.term.kind === "literal") {
				if (typeof node.term.value === "boolean") return true;
				if (node.term.value === null) return false;
			}
			return calculationTruth(node);
		}
		return visit(root) === "reached";
	},
);

/** Android's QueryRequestActivity initializes required checks and choices,
 * and evaluates a validation if that field starts with an answer. It sends
 * the query on a press without rechecking answers entered after opening. */
export function androidNeedsEarlierSearchAnswers(
	root: Expression,
	context: ExpressionContext,
): boolean {
	const slot = context.slot.slot;
	return (
		(isSearchChoiceSlot(slot) || readsCurrentSearchAnswers(slot)) &&
		(slot !== "search_input_validation_rule" ||
			context.validatesOnSearchOpening === true) &&
		reachesSearchAnswer(root, "earlier")
	);
}
