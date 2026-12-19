import {
	literalInstanceId,
	needsInstanceDeclaration,
} from "../../xpath/formSyntax";
import { readStoredNameSyntax } from "../syntaxRead";

/** An itemset's nodeset as `instance('item-list:<tag>')/<tag>_list/<tag>[filter]`: the tag and the
 *  filter's text, where it is that shape. */
export function itemsetSource(
	text: unknown,
	suiteSources?: ReadonlyMap<string, string>,
): { tag: string; filter?: string; undiscovered?: true } | undefined {
	if (typeof text !== "string") return undefined;
	const read = readStoredNameSyntax(text);
	let node = read.ok ? read.node : undefined;
	let filter: string | undefined;
	if (node?.kind === "filter") {
		filter = text.slice(node.where.from, node.where.to);
		node = node.base;
	}
	if (node?.kind !== "child" || node.step.kind !== "name") return undefined;
	const item = node.step.name;
	const list = node.left;
	if (
		list?.kind !== "child" ||
		list.step.kind !== "name" ||
		list.step.name !== `${item}_list`
	)
		return undefined;
	const id = literalInstanceId(list.left);
	if (id?.value !== `item-list:${item}`) return undefined;
	if (
		suiteSources !== undefined &&
		list.left !== undefined &&
		needsInstanceDeclaration(list.left, text) &&
		!suiteSources.has(id.value)
	)
		return { tag: item, undiscovered: true };
	return filter === undefined ? { tag: item } : { tag: item, filter };
}

/** A missing editor table can be recovered from the root of the rows path.
 * A wildcard, filter or column below the root still belongs to this table.
 * A table read inside a predicate or a projection says nothing about the
 * source of the rows. Leave the path itself to the expression reader. */
export function itemsetTableTag(text: unknown): string | undefined {
	if (typeof text !== "string") return undefined;
	const read = readStoredNameSyntax(text);
	let node = read.ok ? read.node : undefined;
	while (node !== undefined) {
		if (node.kind === "filter") node = node.base;
		else if (node.kind === "group") node = node.value;
		else if (node.kind === "child") {
			const id = literalInstanceId(node.left)?.value;
			if (id?.startsWith("item-list:")) {
				const tag = id.slice("item-list:".length);
				return tag &&
					!node.descendant &&
					node.step.kind === "name" &&
					node.step.name === `${tag}_list`
					? tag
					: undefined;
			}
			node = node.left;
		} else return undefined;
	}
	return undefined;
}
