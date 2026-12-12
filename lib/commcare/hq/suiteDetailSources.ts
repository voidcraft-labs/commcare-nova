import { readWorkLimit } from "../reader/work";
import {
	chargeWork,
	currentWorkMeter,
	underMeter,
	WorkMeter,
} from "../workMeter";
import { elementChildren, elementNamespace } from "../xmlNamespaces";
import { tryParseXml } from "../xmlParse";
import { sessionInstance } from "../xpath/wire/instances";

/** Detail IDs and tagged navigation scopes. A null scope was absent from
 * the suite. A null source is missing or ambiguous in that evaluator.
 * For a companion session only, null means absent. A declared but
 * ambiguous session has an empty source and cannot be supplied by Nova. */
export type SuiteDetailSources = ReadonlyMap<
	string,
	ReadonlyMap<string, string | null> | null
>;
export type SuiteDetailReads = ReadonlyMap<string, ReadonlySet<string>>;

/** HQ gives each menu contributor the commands of one physical module, even
 * when several contributors share the same rendered menu ID. */
export function suiteMenuScope(module: number): string {
	return `menu:m${module}`;
}

/** A companion is reachable through direct entries and menus that first ask for this detail. */
export function suiteLookupScope(detail: string): string {
	return `lookup:${detail}`;
}

export function isSuiteLookupScope(scope: string): boolean {
	return scope.startsWith("lookup:");
}

/** A companion can use a session reachable through another opening route.
 * A declaration for a different source, or an ambiguous declaration,
 * must survive every route and profile so it is never read as absent. */
export function lookupSessionSource(
	known: string | null | undefined,
	next: string | null | undefined,
): string | null {
	if (known != null && known !== sessionInstance().src) return known;
	return next ?? known ?? null;
}

/** The ID of the entry evaluating a physical form command. */
export function suiteFormScope(module: number, form: number): string {
	return `entry:m${module}-f${form}`;
}

/** The entry or remote request carrying one module’s Search prompts. */
export function suiteSearchScope(module: number): string {
	return `search:m${module}`;
}

/** Intersect the scopes where the expression really runs. Never give a query
 * an instance declared only by another entry or by another build profile. */
export function sharedSources(
	scopes: readonly ReadonlyMap<string, string>[],
): ReadonlyMap<string, string> {
	if (scopes.length === 1) return scopes[0];
	const common = new Map(scopes[0]);
	for (const scope of scopes.slice(1)) {
		chargeWork("compare", common.size);
		for (const [id, src] of common)
			if (scope.get(id) !== src) common.delete(id);
	}
	return common;
}

/** Each real caller of the expression must supply the same instance.
 * An absent route supplies no constraint. An observed missing declaration
 * remains explicit so the reader cannot infer it from the expression. */
export function intersectObservedSuiteSources(
	scopes: SuiteDetailSources | undefined,
	keys: readonly string[],
): ReadonlyMap<string, string | null> | undefined {
	let shared: Map<string, string | null> | undefined;
	for (const key of keys) {
		const found = scopes?.get(key);
		if (!found) continue;
		if (!shared) {
			chargeWork("compare", found.size);
			shared = new Map(found);
			continue;
		}
		chargeWork("compare", shared.size + found.size);
		for (const [id, source] of shared)
			if (found.get(id) !== source) shared.set(id, null);
		for (const id of found.keys()) if (!shared.has(id)) shared.set(id, null);
	}
	return shared;
}

/** Preserve a binding where at least one real companion route supplies it.
 * Each running route still needs to use its own declarations. */
export function reachableLookupSuiteSources(
	scopes: SuiteDetailSources | undefined,
	keys: readonly string[],
): ReadonlyMap<string, string | null> | undefined {
	let reachable: Map<string, string | null> | undefined;
	const knownUnavailable = new Set<string>();
	for (const key of keys) {
		const scope = scopes?.get(key);
		if (!scope) continue;
		reachable ??= new Map();
		chargeWork("compare", scope.size);
		for (const [id, source] of scope) {
			if (source === null) knownUnavailable.add(id);
			else if (reachable.has(id) && reachable.get(id) !== source)
				reachable.set(id, null);
			else reachable.set(id, source);
		}
	}
	for (const id of knownUnavailable)
		if (!reachable?.has(id)) reachable?.set(id, null);
	return reachable;
}

/** InstancesHelper collects detail-select, -confirm, -inline and -persistent
 * from session datums. Only the direct declarations of the owning entry or
 * remote request can supply a source in that entry. */
export function readSuiteDetailSources(
	xml: string,
	reads: SuiteDetailReads,
	signal?: AbortSignal,
	menuInstances = true,
	searchCommandId?: string,
): SuiteDetailSources | undefined {
	return underMeter(
		new WorkMeter({
			limit: readWorkLimit(xml.length),
			parent: currentWorkMeter(),
			signal,
		}),
		() => sourcesIn(xml, reads, menuInstances, searchCommandId),
	);
}

function sourcesIn(
	xml: string,
	reads: SuiteDetailReads,
	menuInstances: boolean,
	searchCommandId: string | undefined,
): SuiteDetailSources | undefined {
	const parsed = tryParseXml(xml);
	if ("issue" in parsed) return;
	type Node = ReturnType<typeof elementChildren>[number];
	const roots = elementChildren(parsed.doc.children, new Map());
	const plain = (n: Node) => elementNamespace(n.element, n.scope) === null;
	if (
		roots.length !== 1 ||
		!plain(roots[0]) ||
		roots[0].element.name !== "suite"
	)
		return;
	const children = (n: Node) =>
		elementChildren(n.element.children, n.scope).filter(plain);
	const top = children(roots[0]);
	const details = new Set<string>();
	for (const n of top)
		if (
			n.element.name === "detail" &&
			(reads.has(n.element.attribs.id) ||
				reads.has(suiteLookupScope(n.element.attribs.id)))
		) {
			if (details.has(n.element.attribs.id)) return;
			details.add(n.element.attribs.id);
		}
	const commandIds = (owned: readonly Node[]) =>
		owned.flatMap(({ element }) =>
			element.name === "command" && element.attribs.id
				? [element.attribs.id]
				: [],
		);
	const contributor = (commands: readonly string[]) => {
		const owners = new Set(
			commands
				.map((id) => /^(m[0-9]+)-/.exec(id)?.[1])
				.filter((owner): owner is string => owner !== undefined),
		);
		return owners.size === 1 ? `menu:${[...owners][0]}` : undefined;
	};

	// Before 2.54 HQ puts menu declarations on the entries reached by all
	// contributors that share the displayed menu ID.
	const menuScopesByCommand = new Map<string, Set<string>>();
	if (!menuInstances) {
		const menus = new Map<
			string,
			{ scopes: Set<string>; commands: string[] }
		>();
		for (const menu of top) {
			const {
				name,
				attribs: { id },
			} = menu.element;
			if (name !== "menu" || !id) continue;
			const commands = commandIds(children(menu));
			const record = menus.get(id) ?? {
				scopes: new Set<string>(),
				commands: [],
			};
			const scope = contributor(commands);
			if (scope && reads.has(scope)) record.scopes.add(scope);
			for (const command of commands) record.commands.push(command);
			menus.set(id, record);
		}
		for (const { scopes, commands } of menus.values()) {
			if (!scopes.size) continue;
			chargeWork("compare", commands.length * scopes.size);
			for (const id of commands) {
				const reached = menuScopesByCommand.get(id) ?? new Set<string>();
				for (const scope of scopes) reached.add(scope);
				menuScopesByCommand.set(id, reached);
			}
		}
	}
	const declaredBy = (owned: readonly Node[]) => {
		const declarations = new Map<string, string | null>();
		for (const n of owned)
			if (n.element.name === "instance") {
				const { id, src } = n.element.attribs;
				if (id)
					declarations.set(id, declarations.has(id) ? null : (src ?? null));
			}
		return declarations;
	};
	const sessionDatums = (owned: readonly Node[]) =>
		owned.flatMap((session) =>
			session.element.name === "session"
				? children(session).filter(({ element }) =>
						["datum", "instance-datum", "query"].includes(element.name),
					)
				: [],
		);
	const promptSearchScopes = (datums: readonly Node[]) => {
		const scopes = new Set<string>();
		for (const datum of datums) {
			if (datum.element.name !== "query") continue;
			const prompts = children(datum).flatMap((node) =>
				node.element.name === "prompts" ? children(node) : [node],
			);
			for (const prompt of prompts) {
				if (prompt.element.name !== "prompt") continue;
				const display = children(prompt).find(
					({ element }) => element.name === "display",
				);
				const text =
					display &&
					children(display).find(({ element }) => element.name === "text");
				const locale =
					text &&
					children(text).find(({ element }) => element.name === "locale");
				const module = /^search_property\.m(\d+)\./.exec(
					locale?.element.attribs.id ?? "",
				)?.[1];
				if (module !== undefined) scopes.add(suiteSearchScope(Number(module)));
			}
		}
		return scopes;
	};
	const observesSearch = [...reads.keys()].some((scope) =>
		scope.startsWith("search:"),
	);
	const optionsByCommand = new Map<
		string,
		{
			readonly datums: readonly Node[];
			readonly sources: ReadonlyMap<string, string | null>;
		}
	>();
	const lookupSources = new Map<string, Map<string, string | null>>();
	const searchSources = new Map<string, Map<string, string | null>>();
	const lookupAt = (
		detailId: string,
		available: ReadonlyMap<string, string | null>,
	) => {
		const key = suiteLookupScope(detailId);
		const needed = reads.get(key);
		if (!needed || !details.has(detailId)) return;
		const known = lookupSources.get(key) ?? new Map<string, string | null>();
		chargeWork("compare", needed.size);
		for (const id of needed) {
			const source = available.get(id);
			if (id === "commcaresession" && source !== undefined) {
				// declaredBy gives null for a duplicate ID or a missing src.
				known.set(id, lookupSessionSource(known.get(id), source ?? ""));
				continue;
			}
			if (!source) continue;
			known.set(id, known.has(id) && known.get(id) !== source ? null : source);
		}
		lookupSources.set(key, known);
	};
	const output = new Map<string, ReadonlyMap<string, string | null> | null>();
	const result = new Map<string, Map<string, string> | null>(
		Array.from(reads.keys(), (id) => [id, null]),
	);
	for (const entry of top) {
		const kind = entry.element.name;
		if (kind !== "entry" && kind !== "remote-request" && kind !== "menu")
			continue;
		const owned = children(entry);
		const used = new Set<string>();
		if (kind === "menu") {
			if (!menuInstances) continue;
			// A training or custom menu that mixes contributors supplies no
			// declaration for an ordinary module's expressions.
			const scope = contributor(commandIds(owned));
			if (scope && reads.has(scope)) used.add(scope);
		} else {
			const [command] = commandIds(owned);
			if (command) {
				const key = `entry:${command}`;
				if (kind === "entry" && reads.has(key)) used.add(key);
				for (const scope of menuScopesByCommand.get(command) ?? [])
					used.add(scope);
			}
		}

		const datums = sessionDatums(owned);
		const sources = declaredBy(owned);
		if (kind === "entry" || kind === "remote-request") {
			const [command] = commandIds(owned);
			if (command && !optionsByCommand.has(command))
				optionsByCommand.set(command, { datums, sources });
			if (
				observesSearch &&
				(searchCommandId === undefined || command === searchCommandId)
			) {
				for (const scope of promptSearchScopes(datums)) {
					const needed = reads.get(scope);
					if (!needed) continue;
					const reachable =
						searchSources.get(scope) ?? new Map<string, string | null>();
					chargeWork("compare", needed.size);
					for (const id of needed) {
						const src = sources.get(id);
						if (src)
							reachable.set(
								id,
								reachable.has(id) && reachable.get(id) !== src ? null : src,
							);
						else if (sources.has(id)) reachable.set(id, null);
					}
					searchSources.set(scope, reachable);
				}
			}
		}
		for (const datum of datums) {
			const attributes = datum.element.attribs;
			if (attributes["detail-select"])
				lookupAt(attributes["detail-select"], sources);
			for (const attr of [
				"detail-select",
				"detail-confirm",
				"detail-inline",
				"detail-persistent",
			]) {
				const id = attributes[attr];
				if (!reads.has(id)) continue;
				if (!details.has(id)) return;
				used.add(id);
			}
		}
		if (!used.size) continue;
		for (const detail of used) {
			const shared = result.get(detail);
			if (shared) {
				chargeWork("compare", shared.size);
				for (const [id, src] of shared)
					if (sources.get(id) !== src) shared.delete(id);
			} else {
				const current = new Map<string, string>();
				const names = reads.get(detail);
				if (!names) continue;
				chargeWork("compare", names.size);
				for (const id of names) {
					const src = sources.get(id);
					if (src) current.set(id, src);
				}
				result.set(detail, current);
			}
		}
	}
	if (menuInstances && [...reads.keys()].some(isSuiteLookupScope)) {
		const menus = new Map<
			string,
			{ commands: string[]; sources: Map<string, string | null> }
		>();
		for (const menu of top) {
			const {
				name,
				attribs: { id },
			} = menu.element;
			if (name !== "menu" || !id) continue;
			const owned = children(menu);
			const context: {
				commands: string[];
				sources: Map<string, string | null>;
			} = menus.get(id) ?? { commands: [], sources: new Map() };
			for (const command of commandIds(owned)) context.commands.push(command);
			for (const [name, source] of declaredBy(owned))
				context.sources.set(name, source);
			menus.set(id, context);
		}
		for (const [id, { commands, sources }] of menus) {
			const entries = [...commands, id].flatMap((command) => {
				const entry = optionsByCommand.get(command);
				return entry ? [entry] : [];
			});
			const [first] = entries;
			if (!first) continue;
			const available = new Map([...first.sources, ...sources]);
			// Core takes the first entry and the current menu instances. It
			// asks for the shared datum prefix before offering a form command.
			for (const [index, node] of first.datums.entries()) {
				chargeWork("compare", entries.length);
				const id = node.element.attribs.id;
				if (
					!id ||
					entries.some(({ datums }) => datums[index]?.element.attribs.id !== id)
				)
					break;
				const detail = node.element.attribs["detail-select"];
				if (detail) lookupAt(detail, available);
			}
		}
	}
	for (const [detail, scope] of result)
		if (scope) {
			const answered = new Map<string, string | null>(scope);
			for (const id of reads.get(detail) ?? [])
				if (!scope.has(id)) answered.set(id, null);
			output.set(detail, answered);
		} else output.set(detail, null);
	for (const [scope, sources] of [...lookupSources, ...searchSources]) {
		for (const id of reads.get(scope) ?? [])
			if (!sources.has(id)) sources.set(id, null);
		output.set(scope, sources);
	}
	return output;
}
