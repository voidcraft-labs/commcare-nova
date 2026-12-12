import { canonicalJsonText } from "@/lib/utils/canonicalJsonText";
import { type ExpressionNode, expressionChildren } from "./children";
import { mapExpressionAst } from "./mapAst";
import {
	type CheckPath,
	COMPARISON_KINDS,
	type ComparisonKind,
	type Expression,
	isExpression,
} from "./types";
import { walkExpressionNodes } from "./walk";

type Comparison = Extract<Expression, { kind: ComparisonKind }>;
type Held = "heldCoreComparison" | "heldCoreOrdering";
const comparisons = new Set<string>(COMPARISON_KINDS);

function heldKind(node: Comparison): Held | undefined {
	if (node.heldCoreComparison) return "heldCoreComparison";
	if (node.heldCoreOrdering) return "heldCoreOrdering";
	return undefined;
}

/** An operand may itself contain a device comparison. Match only the
 * operator and the identities and values the author can actually edit. */
function asAuthored(tree: Expression): Expression {
	return mapExpressionAst(tree, {
		mapExpression(node) {
			if ("heldCoreComparison" in node || "heldCoreOrdering" in node) {
				const {
					heldCoreComparison: _,
					heldCoreOrdering: _ordering,
					...test
				} = node;
				return asAuthored(test);
			}
			return undefined;
		},
	});
}

interface Occurrence {
	readonly position: string;
	readonly children: readonly Occurrence[];
	readonly peers: Map<string, Occurrence>;
}

/** Group identical expressions by their resolved, author-visible content.
 * Keep the surrounding expressions too, so identical comparisons in two
 * different branches can follow their own branch when it moves. */
function occurrences(tree: Expression) {
	const groups = new Map<string, Map<string, Occurrence>>();
	function visit(node: ExpressionNode, path: CheckPath): Occurrence[] {
		const children = expressionChildren(node, path).flatMap((child) =>
			child.kind === "relation" ? [] : visit(child.value, child.path),
		);
		if (
			!isExpression(node) ||
			(!children.length && !comparisons.has(node.kind))
		)
			return children;
		const key = canonicalJsonText(node);
		const peers = groups.get(key) ?? new Map<string, Occurrence>();
		const position = JSON.stringify(path);
		const occurrence = { position, children, peers };
		peers.set(position, occurrence);
		groups.set(key, peers);
		return [occurrence];
	}
	visit(tree, []);
	return groups;
}

/** Both dialects print a bare device test with the same operator as a new
 * comparison. Match the largest intact expressions first, including those
 * with ordinary comparisons. Within each group reserve original positions,
 * then pair remaining occurrences in source order. */
export function keepDeviceComparisons(
	parsed: Expression,
	current: Expression | undefined,
): Expression {
	if (!current) return parsed;
	const held = new Map<string, Held>();
	walkExpressionNodes(current, (node, path) => {
		if ("heldCoreComparison" in node || "heldCoreOrdering" in node) {
			const marker = heldKind(node);
			if (marker) held.set(JSON.stringify(path), marker);
		}
	});
	if (!held.size) return parsed;
	const prior = occurrences(asAuthored(current));
	const next = occurrences(parsed);
	const matches = new Map<string, Held>();
	function reserve(before: Occurrence, after: Occurrence) {
		before.peers.delete(before.position);
		after.peers.delete(after.position);
		const marker = held.get(before.position);
		if (marker) matches.set(after.position, marker);
		// The expressions are identical after removing the markers, so
		// their children correspond one to one in the same order.
		before.children.forEach((child, index) => {
			reserve(child, after.children[index] as Occurrence);
		});
	}
	// A parent's canonical text contains each child's entire text.
	for (const key of [...next.keys()].sort((a, b) => b.length - a.length)) {
		const sources = prior.get(key);
		const targets = next.get(key);
		if (!sources?.size || !targets?.size) continue;
		for (const [position, target] of targets) {
			const source = sources.get(position);
			if (source) reserve(source, target);
		}
		const remaining = sources.values();
		for (const target of targets.values()) {
			const source = remaining.next();
			if (source.done) break;
			reserve(source.value, target);
		}
	}
	function restore(node: Expression, path: CheckPath): Expression | undefined {
		if (!comparisons.has(node.kind)) return undefined;
		const key = JSON.stringify(path);
		const marker = matches.get(key);
		if (!marker) return undefined;
		matches.delete(key);
		return mapExpressionAst(
			{ ...(node as Comparison), [marker]: true },
			{ mapExpression: restore },
			path,
		);
	}
	return matches.size
		? mapExpressionAst(parsed, { mapExpression: restore })
		: parsed;
}
