import { type Element, isTag } from "domhandler";
import type { BlueprintDoc, Uuid } from "@/lib/domain";
import type { CalloutCommand } from "@/lib/domain/calloutCommand";
import { compileCczParts } from "../../compiler";
import { emissionPlan } from "../../emissionPlan";
import { expandDoc } from "../../expander";
import {
	formCommandId,
	formLinkProjectionContext,
	menuIdOf,
	moduleIndexOf,
} from "../../formLinkProjection";
import { buildLookupFixtures } from "../../lookup/fixtures";
import {
	type LookupNamingDefinition,
	lookupWireNaming,
} from "../../lookup/naming";
import { tryParseXml } from "../../xmlParse";

function namedChildren(node: Element, name: string): Element[] {
	return node.children.filter(
		(child): child is Element => isTag(child) && child.name === name,
	);
}

function declarations(node: Element): readonly (readonly [string, string])[] {
	return namedChildren(node, "instance").flatMap(({ attribs: { id, src } }) =>
		id && src ? [[id, src] as const] : [],
	);
}

/** Retain the navigation declaration graph and discard form and locale bytes. */
function navigationDeclarations(suite: Element) {
	const menus = new Map<
		string,
		{ first?: string; instances: Map<string, string> }
	>();
	for (const menu of namedChildren(suite, "menu")) {
		const id = menu.attribs.id;
		if (!id) continue;
		const held = menus.get(id) ?? { instances: new Map() };
		held.first ??= namedChildren(menu, "command")[0]?.attribs.id;
		for (const [name, src] of declarations(menu)) held.instances.set(name, src);
		menus.set(id, held);
	}
	const entries = new Map<string, ReturnType<typeof declarations>>();
	for (const child of suite.children) {
		if (
			!isTag(child) ||
			(child.name !== "entry" &&
				child.name !== "remote-request" &&
				child.name !== "view")
		)
			continue;
		const id = namedChildren(child, "command")[0]?.attribs.id;
		if (id !== undefined) entries.set(id, declarations(child));
	}
	// Core starts with the first entry selected by the current command, then
	// applies every same-id menu's declaration in suite order.
	return (command: string): ReadonlyMap<string, string> => {
		const menu = menus.get(command);
		return new Map([
			...(entries.get(menu?.first ?? command) ?? []),
			...(menu?.instances ?? []),
		]);
	};
}

export type CalloutInstanceScopes = (
	command: CalloutCommand,
) => ReadonlyMap<string, string>;

/** Read the declarations Nova ships. Empty fixtures suffice to compile the
 * graph, even when the worker's data is large. */
export function compileCalloutInstanceScopes(
	doc: BlueprintDoc,
	definitions: readonly LookupNamingDefinition[],
	installationProfileUuid?: Uuid,
): CalloutInstanceScopes {
	const deployed = emissionPlan(doc).doc;
	const ctx = formLinkProjectionContext(deployed, { entryMetadataOnly: true });
	const modules = new Map(
		ctx.moduleOrder.map((module) => [
			module,
			{
				menu: menuIdOf(deployed, ctx, module),
				index: moduleIndexOf(ctx, module),
				forms: new Map(
					(ctx.formOrder[module] ?? []).map((form) => [
						form,
						formCommandId(ctx, module, form),
					]),
				),
			},
		]),
	);
	const lookupNaming = lookupWireNaming(definitions);
	const lookupFixtures = buildLookupFixtures(
		lookupNaming,
		new Map(lookupNaming.tables.map(({ tableId }) => [tableId, []])),
	);
	const runtimeTarget = {
		server: "production",
		domain: "nova-preview-scope",
		appId: doc.appId,
	} as const;
	const hq = expandDoc(doc, { runtimeTarget, lookupNaming });
	const { files } = compileCczParts(hq, doc.appName, doc, {
		runtimeTarget,
		lookupNaming,
		lookupFixtures,
		installationProfileUuid,
	});
	const parsed = tryParseXml(files["suite.xml"]);
	if ("issue" in parsed)
		throw new Error("The compiled suite could not be read for the lookup.");
	const root = parsed.doc.children.find(
		(child): child is Element => isTag(child) && child.name === "suite",
	);
	if (root === undefined) throw new Error("The compiled lookup has no suite.");
	const instances = navigationDeclarations(root);
	return (command) => {
		const owner = modules.get(command.module);
		if (!owner)
			throw new Error("Reopen the case list to load its lookup data.");
		const id =
			command.kind === "menu"
				? owner.menu
				: command.kind === "list"
					? `m${owner.index}-case-list`
					: command.kind === "search"
						? `search_command.m${owner.index}`
						: owner.forms.get(command.form);
		if (!id) throw new Error("Reopen the case list to load its lookup data.");
		return instances(id);
	};
}
