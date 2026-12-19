import type { Element } from "domhandler";
import { pathSteps } from "../xform/model";
import type { ParsedXForm } from "../xform/parse";

type Source = Pick<ParsedXForm, "binds" | "dataRoot">;
interface Binding {
	readonly element: Element;
	readonly steps: readonly string[];
	duplicate: boolean;
}
interface Branch {
	first?: Element;
	children?: Map<string, Branch>;
	readonly ordered: Binding[];
}

/** One path walk per form bind. Each prefix holds a reference in source
 * order, so reading a block does not visit its siblings. Do not build
 * strings for every suffix of a path or merge distinct XML spellings. */
function indexBinds({ binds, dataRoot }: Source) {
	const root: Branch = { ordered: [] };
	const paths = new Map<Element, readonly string[]>();
	const spellings = new Map<string, Element[]>();
	for (const element of binds) {
		const text = element.attribs.nodeset ?? "";
		const spelling = text.trim();
		const same = spellings.get(spelling);
		if (same) same.push(element);
		else spellings.set(spelling, [element]);
		const steps = pathSteps(text);
		if (!steps) continue;
		paths.set(element, steps);
		if (steps[0] !== "/" || steps[1] !== dataRoot.name) continue;
		const binding = { element, steps, duplicate: false };
		let branch = root;
		branch.ordered.push(binding);
		for (let i = 2; i < steps.length; i++) {
			branch.children ??= new Map();
			const children: Map<string, Branch> = branch.children;
			let child = children.get(steps[i]);
			if (!child) {
				child = { ordered: [] };
				children.set(steps[i], child);
			}
			branch = child;
			branch.ordered.push(binding);
		}
		binding.duplicate = branch.first !== undefined;
		branch.first ??= element;
	}
	function at(path: readonly string[]) {
		let branch: Branch | undefined = root;
		for (const step of path) {
			branch = branch.children?.get(step);
			if (!branch) return undefined;
		}
		return branch;
	}
	return {
		steps: (element: Element) => paths.get(element),
		// A refused index leaf can have a name outside the XPath grammar.
		source: (nodeset: string): readonly Element[] =>
			spellings.get(nodeset) ?? [],
		first: (path: readonly string[]) => at(path)?.first,
		under(prefix: readonly string[]): ReadonlyMap<string, Element> {
			const out = new Map<string, Element>();
			for (const { element, steps, duplicate } of at(prefix)?.ordered ?? []) {
				if (!duplicate)
					out.set(steps.slice(2 + prefix.length).join("/"), element);
			}
			return out;
		},
		// The XForm stage binds the first declaration. A repeat stands
		// under its block's finding, even if another path came between.
		later(prefix: readonly string[]): readonly Element[] {
			return (at(prefix)?.ordered ?? [])
				.filter((b) => b.duplicate)
				.map((b) => b.element);
		},
	};
}

const indexes = new WeakMap<Source, ReturnType<typeof indexBinds>>();

export function caseBinds(parsed: Source) {
	let index = indexes.get(parsed);
	if (!index) {
		index = indexBinds(parsed);
		indexes.set(parsed, index);
	}
	return index;
}
