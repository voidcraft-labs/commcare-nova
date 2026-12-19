import { partAnswer, partAnswerBy } from "../answers";
import { expressionChildPath, expressionChildren } from "./children";
import { calculationTruth } from "./clockCalculation";
import type { ExpressionContext } from "./context";
import { csqlPositionAt, csqlPositions } from "./csqlPositions";
import { readsCurrentSearchAnswers } from "./profiles";
import { effectiveFilterForEmission } from "./simplify";
import {
	type CheckPath,
	type Expression,
	isSearchChoiceSlot,
	type Term,
} from "./types";
import { slotSite } from "./vocabulary/sites";
import { walkExpressionTerms } from "./walk";

type Source = "unavailable" | "earlier";
function sourceOf(node: Expression | Term): Source | undefined {
	if (node.kind === "search-field-nodes" && node.unavailable)
		return "unavailable";
	if (
		(node.kind === "search-field-nodes" || node.kind === "input") &&
		node.supplier !== undefined
	)
		return "earlier";
	return undefined;
}

// Most requests refer only to the current prompts. Never simplify them or
// derive a second set of CSQL positions just to rule out another source.
const answerSources = partAnswer(
	"Search answer sources",
	(root: Expression) => {
		const sources = { earlier: false, unavailable: false };
		walkExpressionTerms(root, (term) => {
			const key = sourceOf(term);
			if (key) sources[key] = true;
		});
		return sources;
	},
);

/** A single XPath evaluates only the selected branch.
 * A menu can retain an old source in a disabled branch, but changing the
 * guard must never make a worker reach that source. Only fixed truth can
 * rule out an operand. A field that happens to be empty today cannot. */
export const reachesSearchAnswer = partAnswerBy(
	"reachable Search answers",
	(source: Source, query: boolean) => [source, query],
	(root: Expression, source: Source, query: boolean): boolean => {
		if (!answerSources(root)[source]) return false;
		// Carry fixed truth up once with the result, even for nested logical
		// operands. Disabled aliases are retained on the document, never used.
		type Result = "reached" | boolean | undefined;
		function reaches(node: Expression | Term): boolean {
			if (sourceOf(node) === source) return true;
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
		if (!query) return visit(root) === "reached";

		// HQ's logical operators combine clauses in a string. The device
		// constructs every clause before HQ evaluates any of them. Only a
		// runtime subtree or a device choice between clauses can skip work.
		// Use the same simplified tree and positions as the request writer.
		const effective = effectiveFilterForEmission(root, "case-search");
		if (!effective) return false;
		const positions = csqlPositions(effective);
		function request(node: Expression, path: CheckPath): boolean {
			if (csqlPositionAt(positions, path) === "runtime")
				return visit(node) === "reached";
			if (node.kind === "if") {
				const branch = (slot: "cond" | "then" | "else") =>
					expressionChildPath("if", { kind: "operand", slot }, path);
				if (csqlPositionAt(positions, branch("cond")) === "runtime") {
					const guard = visit(node.cond);
					if (guard === "reached") return true;
					if (guard !== undefined) {
						const chosen = guard ? "then" : "else";
						return request(node[chosen], branch(chosen));
					}
					return (
						request(node.then, branch("then")) ||
						request(node.else, branch("else"))
					);
				}
			}
			return expressionChildren(node, path).some((child) =>
				child.kind === "expression"
					? request(child.value, child.path)
					: child.kind === "term" && reaches(child.value),
			);
		}
		return request(effective, []);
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
		reachesSearchAnswer(
			root,
			"earlier",
			slotSite(slot) === "server-search" && !context.runsOnDevice,
		)
	);
}
