// The cases an Android frame can keep when the worker goes back. Match
// choices by the physical keys the entries share, never by form-local UUID.
import { advancedKindTriggers, advancedLoadTags } from "./advancedEntryDatums";
import { otherwiseMayRun } from "./afterSubmit";
import type { BlueprintDoc, PersistableDoc } from "./blueprint";
import { orderCaseSelections } from "./caseSelectionIdentity";
import { entrySelections } from "./entryDatumSupplies";
import { firstModuleListingForm } from "./formMembership";
import { menuFormUuidsOf } from "./listedForms";
import { asWalkableDoc } from "./mediaRefs";
import { menuScreenKey, menuScreenOf } from "./menuScreens";
import { moduleParent, projectedModulePreorder } from "./moduleHierarchy";
import { moduleShowsFormsInMenuAbove } from "./modules";
import { effectivePostSubmit } from "./postSubmit";
import type { Uuid } from "./uuid";

export interface FrameChoice {
	readonly uuid: Uuid;
	readonly key: string;
	readonly caseType: string;
	readonly list?: Uuid;
}

interface Frame {
	readonly keys: readonly string[];
	readonly choices: readonly FrameChoice[];
}

function frameOf(doc: BlueprintDoc | PersistableDoc, entry: Uuid): Frame {
	const owner = firstModuleListingForm(doc.formOrder, entry);
	const menu = owner === undefined ? undefined : doc.modules[owner];
	if (!menu || !doc.forms[entry]) return { keys: [], choices: [] };
	const source = "fieldParent" in doc ? doc : asWalkableDoc(doc);
	const selections = entrySelections(
		source,
		{ kind: "form", module: menu.uuid, form: entry },
		(form, owner) =>
			advancedKindTriggers(source, owner).length > 0
				? advancedLoadTags(source, form)
				: undefined,
	);
	// The list for an earlier choice can be missing during an edit.
	// Match authored choices by identity and implicit ones by their menu.
	const names = new Map<Uuid, string>();
	for (const { module, refs, key } of selections) {
		const choice = refs.find((ref) => ref.kind === "form-selection");
		names.set(choice?.selection ?? module, key);
	}
	const keys: string[] = [];
	const choices: FrameChoice[] = [];
	for (const [index, choice] of orderCaseSelections(doc, entry).entries()) {
		// A calculated load has a position in the common prefix but
		// supplies no case to the automatic link matcher.
		if (choice.source.kind !== "choose") {
			keys.push(
				JSON.stringify(["tag", advancedLoadTags(source, entry)[index]]),
			);
			continue;
		}
		const key = names.get(choice.uuid) ?? names.get(choice.source.module);
		if (key === undefined) continue;
		keys.push(key);
		choices.push({
			uuid: choice.uuid,
			caseType: choice.caseType,
			key,
			list: choice.source.module,
		});
	}
	return { keys, choices };
}

interface ReturnRoute {
	readonly common: readonly Uuid[];
	readonly destinations: readonly Uuid[];
	readonly home: boolean;
}

interface KeptCase {
	readonly source: FrameChoice;
	readonly target: Uuid;
	readonly choice: Uuid;
	readonly opening: boolean;
}

/** A single walk owns its frame cache. In particular, the reference
 * index can ask about an unsettled edit, before any of it is frozen. */
export function caseFrames(doc: PersistableDoc) {
	const frames = new Map<Uuid, Frame>();
	const previous = new Map<Uuid, ReturnRoute[]>();
	const frame = (entry: Uuid) => {
		const known = frames.get(entry);
		if (known) return known;
		const value = frameOf(doc, entry);
		frames.set(entry, value);
		return value;
	};
	let root: ReturnRoute | undefined;
	// A frame keeps the common prefix up to the first mismatch, even
	// where later positions once again ask for exactly the same ID.
	const prefixes = new Map<ReturnRoute, ReadonlySet<string>>();
	const prefix = (route: ReturnRoute) => {
		const cached = prefixes.get(route);
		if (cached) return cached;
		const keys = new Set<string>();
		const entries = route.common.map(frame);
		for (const [i, key] of (entries[0]?.keys ?? []).entries()) {
			if (!entries.every((row) => row.keys[i] === key)) break;
			keys.add(key);
		}
		prefixes.set(route, keys);
		return keys;
	};
	const homeSuppliers = new Set<Uuid>();
	function indexReturns(
		considerAll: boolean,
		linked: ReadonlySet<Uuid>,
		add: (target: Uuid, source: Uuid) => void,
	) {
		const menus = projectedModulePreorder(doc);
		const lists = new Map<Uuid, Uuid[]>();
		const screens = new Map<string, Uuid[]>();
		const roots: Uuid[] = [];
		for (const menu of menus) {
			const forms = menuFormUuidsOf(doc, menu);
			lists.set(menu, forms);
			const key = menuScreenKey(menuScreenOf(doc, menu));
			const visible = screens.get(key) ?? [];
			visible.push(...forms);
			screens.set(key, visible);
			if (moduleShowsFormsInMenuAbove(doc.modules[menu])) roots.push(...forms);
		}
		// Back retains a selection before the first command even without
		// submitting a form. The first root entry supplies that selection.
		if (roots.length) {
			root = {
				common: roots,
				destinations: [...new Set([...screens.values()].flat())],
				home: true,
			};
			// The first form supplies the ordinary picker. A link can
			// supply its own ID before any of the other commands as well.
			homeSuppliers.add(roots[0]);
			for (const entry of roots)
				if (linked.has(entry)) homeSuppliers.add(entry);
			for (const supplier of homeSuppliers)
				for (const target of root.destinations) add(target, supplier);
		}
		for (const [menu, forms] of lists) {
			const screen = menuScreenOf(doc, menu);
			const visible = screens.get(menuScreenKey(screen)) ?? [];
			if (
				!considerAll &&
				!root &&
				visible.length === forms.length &&
				!forms.some(
					(id) => doc.forms[id]?.caseSelections || doc.forms[id]?.shadowOf,
				)
			)
				continue;
			const parent = moduleParent(doc, menu);
			const parentScreen = parent ? menuScreenOf(doc, parent) : undefined;
			// Previous builds the child frame together with the forms of
			// the parent screen. A parent survey can break the whole prefix.
			const route =
				screen.kind === "first-menu"
					? root
					: {
							common:
								parentScreen?.kind === "menu"
									? [...forms, ...(lists.get(parentScreen.moduleUuid) ?? [])]
									: forms,
							destinations: visible,
							home: false,
						};
			if (!route) continue;
			for (const id of forms) {
				const form = doc.forms[id];
				if (
					!(
						form.otherwise?.kind === "destination" &&
						form.otherwise.destination === "previous" &&
						otherwiseMayRun(asWalkableDoc(doc), form)
					) &&
					effectivePostSubmit(doc, id) !== "previous"
				)
					continue;
				const routes = previous.get(id) ?? [];
				routes.push(route);
				previous.set(id, routes);
				for (const target of route.destinations) add(target, id);
			}
		}
	}
	function kept(entry: Uuid) {
		const links: KeptCase[] = [];
		const selected = frame(entry).choices;
		if (!selected.length) return links;
		const supply = (route: ReturnRoute, opening: boolean) => {
			const common = prefix(route);
			// Previous drops the last step. If it is a choice, the worker
			// stays inside the form, with just its earlier choices. If it
			// is the command, a sibling can use the retained cases too.
			const inside = !opening && !selected.every((c) => common.has(c.key));
			for (const source of selected) {
				if (inside && source !== selected.at(-1))
					links.push({ source, target: entry, choice: source.uuid, opening });
				if (!common.has(source.key) || (inside && !route.home)) continue;
				for (const target of route.destinations) {
					const match = frame(target).choices.find(
						(other) => other.key === source.key,
					);
					if (match)
						links.push({ source, target, choice: match.uuid, opening });
				}
			}
		};
		if (root && homeSuppliers.has(entry)) supply(root, true);
		for (const route of previous.get(entry) ?? []) supply(route, false);
		return links;
	}
	const firstSupplier = () => root?.common[0];
	return {
		indexReturns,
		kept,
		firstSupplier,
		choices: (entry: Uuid) => frame(entry).choices,
		canReturn: (entry: Uuid) => previous.has(entry) || homeSuppliers.has(entry),
	};
}
