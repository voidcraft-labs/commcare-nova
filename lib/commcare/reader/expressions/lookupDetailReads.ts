import { type FormSyntax, literalInstanceId } from "../../xpath/formSyntax";

type FixturePath =
	| { tag: string; level: "instance" | "list" | "row" }
	| { tag: string; level: "field"; column: string };

/** Trace physical value-detail reads during dependency discovery. A predicate
 * inherits the node it filters, while an explicit instance starts a new path. */
export function observeLookupValueDetails(
	syntax: FormSyntax,
	resolveInstance: (id: string) => string | undefined,
	observe: (tag: string, column: string, property: string) => void,
	rowTag?: string,
) {
	const initial: FixturePath | undefined =
		rowTag === undefined ? undefined : { tag: rowTag, level: "row" };
	function trace(
		node: FormSyntax,
		scope?: FixturePath,
	): FixturePath | undefined {
		switch (node.kind) {
			case "group":
				return trace(node.value, scope);
			case "self":
				return scope;
			case "parent":
				return scope?.level === "field"
					? { tag: scope.tag, level: "row" }
					: scope?.level === "row"
						? { tag: scope.tag, level: "list" }
						: scope?.level === "list"
							? { tag: scope.tag, level: "instance" }
							: undefined;
			case "name":
				if (!scope || node.wildcard) return undefined;
				if (scope.level === "instance" && node.name === `${scope.tag}_list`)
					return { tag: scope.tag, level: "list" };
				if (scope.level === "list" && node.name === scope.tag)
					return { tag: scope.tag, level: "row" };
				if (scope.level === "row")
					return { tag: scope.tag, level: "field", column: node.name };
				return undefined;
			case "child": {
				const parent = node.left ? trace(node.left, scope) : undefined;
				return trace(node.step, node.descendant ? undefined : parent);
			}
			case "filter": {
				const selected = trace(node.base, scope);
				trace(node.where, selected);
				return selected;
			}
			case "axis":
				if (node.axis === "child") return trace(node.value, scope);
				if (
					node.axis === "attribute" &&
					scope?.level === "field" &&
					node.value.kind === "name" &&
					!node.value.wildcard
				)
					observe(scope.tag, scope.column, node.value.name);
				return undefined;
			case "binary":
				trace(node.left, scope);
				trace(node.right, scope);
				return undefined;
			case "negative":
				trace(node.value, scope);
				return undefined;
			case "call": {
				const id = literalInstanceId(node);
				const tag = id && resolveInstance(id.value);
				if (tag) return { tag, level: "instance" };
				for (const arg of node.args) trace(arg, scope);
				return undefined;
			}
			default:
				return undefined;
		}
	}
	trace(syntax, initial);
}
