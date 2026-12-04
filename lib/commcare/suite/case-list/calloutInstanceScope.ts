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

/** Core uses the first entry selected by the current command, then every
 * menu contribution with that exact identifier. Other entries in the menu
 * may share the selection datum while supplying different fixture data. */
export function calloutCommandInstances(
	suite: Element,
	command: string,
): ReadonlyMap<string, string> {
	const menus = namedChildren(suite, "menu").filter(
		(menu) => menu.attribs.id === command,
	);
	const entries = new Map<string, Element>();
	for (const child of suite.children) {
		if (
			!isTag(child) ||
			(child.name !== "entry" && child.name !== "remote-request")
		)
			continue;
		const id = namedChildren(child, "command")[0]?.attribs.id;
		if (id !== undefined) entries.set(id, child);
	}
	const firstCommand = menus.flatMap((menu) =>
		namedChildren(menu, "command"),
	)[0]?.attribs.id;
	const entry = entries.get(firstCommand ?? command);
	const scope = new Map<string, string>();
	for (const node of entry === undefined ? menus : [entry, ...menus])
		for (const {
			attribs: { id, src },
		} of namedChildren(node, "instance"))
			if (id && src) scope.set(id, src);
	return scope;
}

/** Read the declarations Nova ships on this command. Empty fixtures suffice
 * to compile the declaration graph, even when the worker's data is large. */
export function compileCalloutInstanceScope(
	doc: BlueprintDoc,
	command: CalloutCommand,
	definitions: readonly LookupNamingDefinition[],
	installationProfileUuid?: Uuid,
): ReadonlyMap<string, string> {
	const deployed = emissionPlan(doc).doc;
	const ctx = formLinkProjectionContext(deployed, { entryMetadataOnly: true });
	const index = moduleIndexOf(ctx, command.module);
	const commandId =
		command.kind === "menu"
			? menuIdOf(deployed, ctx, command.module)
			: command.kind === "list"
				? `m${index}-case-list`
				: command.kind === "form"
					? formCommandId(ctx, command.module, command.form)
					: `search_command.m${index}`;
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
	return calloutCommandInstances(root, commandId);
}
