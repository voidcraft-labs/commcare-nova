// The cases an Android frame can keep when the worker goes back. Match
// choices by the physical keys the entries share, never by form-local UUID.
import {
	advancedLoadTagsUnder,
	menuEmittedAdvancedUnder,
} from "./advancedEntryDatums";
import type { BlueprintDoc } from "./blueprint";
import { orderCaseSelections } from "./caseSelectionIdentity";
import { entrySelections } from "./entryDatumSupplies";
import { firstModuleListingForm } from "./formMembership";
import type { Form } from "./forms";
import { type LinkScope, scopeAnswerBy } from "./linkScope";
import { menuFormUuidsOf } from "./listedForms";
import { menuScreenKey, menuScreenOf } from "./menuScreens";
import { moduleParent, projectedModulePreorder } from "./moduleHierarchy";
import { moduleShowsFormsInMenuAbove } from "./modules";
import { effectivePostSubmit, firstMenuCaseRead } from "./postSubmit";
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

function frameOf(scope: LinkScope, entry: Uuid): Frame {
	const { doc } = scope;
	const owner = firstModuleListingForm(doc.formOrder, entry);
	const menu = owner === undefined ? undefined : doc.modules[owner];
	if (!menu || !doc.forms[entry]) return { keys: [], choices: [] };
	const selections = entrySelections(
		doc,
		{ kind: "form", module: menu.uuid, form: entry },
		(form, owner) =>
			menuEmittedAdvancedUnder(scope, owner)
				? advancedLoadTagsUnder(scope, form)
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
				JSON.stringify(["tag", advancedLoadTagsUnder(scope, entry)[index]]),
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

export interface ReturnRoute {
	readonly common: readonly Uuid[];
	readonly destinations: readonly Uuid[];
	readonly home: boolean;
}

export interface KeptCase {
	readonly source: FrameChoice;
	readonly target: Uuid;
	readonly choice: Uuid;
	readonly opening: boolean;
}

/** One entry's frame: kept per document and entry, and the chain indexes
 *  it reads where it reads them (`linkScope.ts::scopeAnswerBy`). */
const frame = scopeAnswerBy(
	"case frame",
	(entry: Uuid) => entry,
	(scope: LinkScope, entry: Uuid) => frameOf(scope, entry),
);

/** The choices of `entry`'s frame, in frame order. */
export function frameChoices(
	scope: LinkScope,
	entry: Uuid,
): readonly FrameChoice[] {
	return frame(scope, entry).choices;
}

/** Where Previous takes a worker after each form, and which forms supply
 * the first menu's selection, from one walk of the menus. */
export interface ReturnIndex {
	readonly root: ReturnRoute | undefined;
	readonly previous: ReadonlyMap<Uuid, readonly ReturnRoute[]>;
	readonly homeSuppliers: ReadonlySet<Uuid>;
}

/** Structural inputs to Android routes, after resolving the link guards. */
export type RouteParts = Pick<
	BlueprintDoc,
	| "forms"
	| "formOrder"
	| "modules"
	| "moduleOrder"
	| "appSettings"
	| "caseTypes"
>;

/** What the walk of the menus for Previous's frames is given: whether every
 * menu counts, the forms a link reaches, and where to report each target a
 * form can hand its choices to. */
export interface FrameWalk {
	readonly skipped: ReadonlySet<Form>;
	readonly considerAll: boolean;
	readonly linked: ReadonlySet<Uuid>;
	readonly add: (target: Uuid, source: Uuid) => void;
}

/**
 * The frames Previous returns to, from one walk of the menus: none where no
 * walk is asked for (an app that does not run on Android).
 */
export function caseFrames(
	doc: RouteParts,
	walk: FrameWalk | undefined,
): ReturnIndex {
	if (walk === undefined)
		return { root: undefined, previous: new Map(), homeSuppliers: new Set() };
	const firstCase = firstMenuCaseRead(doc);
	const { considerAll, linked, add } = walk;
	const previous = new Map<Uuid, ReturnRoute[]>();
	const homeSuppliers = new Set<Uuid>();
	let root: ReturnRoute | undefined;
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
		for (const entry of roots) if (linked.has(entry)) homeSuppliers.add(entry);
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
					!walk.skipped.has(form)
				) &&
				effectivePostSubmit(doc, id, firstCase) !== "previous"
			)
				continue;
			const routes = previous.get(id) ?? [];
			routes.push(route);
			previous.set(id, routes);
			for (const target of route.destinations) add(target, id);
		}
	}
	return { root, previous, homeSuppliers };
}

/** Whether Previous can take a worker back from `entry`. */
export function canReturn(index: ReturnIndex, entry: Uuid): boolean {
	return index.previous.has(entry) || index.homeSuppliers.has(entry);
}

/** The form that supplies the first menu's selection, if any. */
export function firstSupplier(index: ReturnIndex): Uuid | undefined {
	return index.root?.common[0];
}

/**
 * The keys the route's forms share from the start: a frame keeps the common
 * prefix up to the first mismatch, even where later positions once again ask
 * for exactly the same ID. Kept per document and route, and the chain
 * indexes it reads where it reads them (`linkScope.ts::scopeAnswerBy`). The
 * route is keyed by identity: it is a route of a kept return index
 * (`caseFrames`, kept with the case link routes), which is never written
 * once made.
 */
const prefix = scopeAnswerBy(
	"return route prefix",
	(route: ReturnRoute) => route,
	(scope: LinkScope, route: ReturnRoute): ReadonlySet<string> => {
		const keys = new Set<string>();
		const entries = route.common.map((entry) => frame(scope, entry));
		for (const [i, key] of (entries[0]?.keys ?? []).entries()) {
			if (!entries.every((row) => row.keys[i] === key)) break;
			keys.add(key);
		}
		return keys;
	},
);

/** The cases `entry`'s choices stay kept as when the worker goes back. */
export function keptCases(
	scope: LinkScope,
	index: ReturnIndex,
	entry: Uuid,
): KeptCase[] {
	const links: KeptCase[] = [];
	const selected = frame(scope, entry).choices;
	if (!selected.length) return links;
	const supply = (route: ReturnRoute, opening: boolean) => {
		const common = prefix(scope, route);
		// Previous drops the last step. If it is a choice, the worker
		// stays inside the form, with just its earlier choices. If it
		// is the command, a sibling can use the retained cases too.
		const inside = !opening && !selected.every((c) => common.has(c.key));
		for (const source of selected) {
			if (inside && source !== selected.at(-1))
				links.push({ source, target: entry, choice: source.uuid, opening });
			if (!common.has(source.key) || (inside && !route.home)) continue;
			for (const target of route.destinations) {
				const match = frame(scope, target).choices.find(
					(other) => other.key === source.key,
				);
				if (match) links.push({ source, target, choice: match.uuid, opening });
			}
		}
	};
	if (index.root && index.homeSuppliers.has(entry)) supply(index.root, true);
	for (const route of index.previous.get(entry) ?? []) supply(route, false);
	return links;
}
