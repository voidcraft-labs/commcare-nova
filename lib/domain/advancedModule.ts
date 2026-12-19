// lib/domain/advancedModule.ts
//
// What keeps a menu from being an advanced module in CommCare HQ, the one
// index name an advanced form's chained loads follow, and the index a form's
// read of an ancestor case follows from each case to its parent. Nova never offers
// an advanced menu as a choice: a menu is emitted advanced only where its
// kind is held (`Module.heldKind`) or a create an after-submit link carries
// needs it (`lib/commcare/moduleKind.ts::emittedModuleKind`), and only where
// none of these blockers holds. The blockers stay in the domain because the
// builder and the commit gate read them, and both restate wire facts in
// domain terms; `lib/commcare` reads them, never the reverse.

import {
	documentAnswer,
	documentAnswerBy,
	partAnswer,
	partsAnswer,
} from "./answers";
import { formReadCaseTypes } from "./appCaseRelations";
import type { BlueprintDoc } from "./blueprint";
import {
	caseOperationsWithLinkTypesUnder,
	layoutFreeLinkTypes,
	uncarriedLinkTypes,
} from "./caseLinkOwners";
import { caseLinkCanMissTarget } from "./caseOperationLinks";
import {
	implicitSelectionChain,
	ownFormSelectionIndex,
} from "./caseSelectionIdentity";
import { reachableCaseTypes } from "./caseTypes";
import { rootSelectionAlignment } from "./entryDatumSupplies";
import { effectiveFilterForEmission } from "./expression/simplify";
import { substituteUnansweredSearchInputs } from "./expression/walk";
import { entrySelectionSettings } from "./formEntryCases";
import { firstOrderedModuleListingForm } from "./formMembership";
import { type CaseOperation, usesFormEntryActions } from "./forms";
import {
	assumedScope,
	type ChainIndexes,
	chainIndexesIn,
	documentScope,
	type LinkScope,
	NO_CHAIN,
	sameChainIndexes,
	scopeAnswer,
	scopeAnswerBy,
	settleChainIndexes,
} from "./linkScope";
import { menuWithInheritedCaseSettings } from "./listedForms";
import {
	caseSelectionCardinality,
	type Module,
	moduleFormsReadSearch,
	moduleHasCaseListMenuItem,
} from "./modules";
import type { Uuid } from "./uuid";

/**
 * One reason a menu cannot be an advanced module, each a case HQ's
 * advanced entry would show differently from the ordinary one:
 *
 * - `several-cases`: the menu lets a worker choose several cases. HQ's
 *   advanced entry asks for one (`AdvancedModule.is_multi_select` is false).
 * - `forms-read-search`: the menu's forms read the search
 *   (`caseSearchConfig.formsReadSearch`). An existing Advanced menu can retain
 *   this setting. Its form opens on the restored list and its case sync follows
 *   selection. An ordinary menu with an opening query cannot be promoted
 *   without changing that navigation.
 * - `case-list-menu-item-narrowed`: the menu has its case list as a menu
 *   item, and that list is narrowed by a filter (`filter`), by hidden
 *   owners (`hidden-owners`), or by a case chosen before it
 *   (`chosen-before`). HQ's advanced menu item lists every open case of the
 *   type (`entries.py::entry_for_module`).
 * - `chain-index`: the menu selects a parent case, and the app links one
 *   pair of its chain's case types under more than one index name. HQ's
 *   advanced load follows one index by name
 *   (`entries.py::get_parent_filter_by_ref_id`).
 */
export type AdvancedKindBlocker =
	| { readonly kind: "several-cases" }
	| { readonly kind: "forms-read-search" }
	| { readonly kind: "individual-grid" }
	| {
			readonly kind: "case-list-menu-item-narrowed";
			readonly why: "filter" | "hidden-owners" | "chosen-before";
	  }
	| {
			readonly kind: "chain-index";
			readonly childType: string;
			readonly parentType: string;
			readonly identifiers: readonly string[];
	  };

/**
 * The index name a chained load follows from a case of `childType` to the
 * one of `parentType` it was chosen under: the one identifier the app's
 * child links between the two types use, or `parent` where none does
 * (HQ's own name for a basic subcase's index, `xform.py::_create_casexml`
 * writes `reference_id or 'parent'`). `several` is a chain no one name
 * follows, the `chain-index` blocker.
 */
export type ChainIndex =
	| { readonly kind: "one"; readonly identifier: string }
	| { readonly kind: "several"; readonly identifiers: readonly string[] };

function pairKey(childType: string, parentType: string): string {
	return JSON.stringify([childType, parentType]);
}

/**
 * The index name an advanced load of a `childType` case chained to a
 * `parentType` load follows: every link of every case operation in the app
 * (a create's, an update's, a form's own case's) from `childType` to
 * `parentType` with relationship `child`, by identifier, deduplicated in
 * document order. Extension links are not counted: a parent selection
 * lists children, never extensions.
 */
export function advancedChainIndex(
	doc: BlueprintDoc,
	childType: string,
	parentType: string,
): ChainIndex {
	const scope = documentScope(doc);
	// Where the analysis reads the chain indexes, the document's are the ones
	// its scope takes as given, so this and every read under the scope give
	// one answer, also where no one reading settled and the scope holds each
	// reading's names (`linkScope.ts::settleChainIndexes`). Where it reads
	// none, the scope takes none as given and the link facts hold them.
	if (readsChainIndexes(doc.modules))
		return advancedChainIndexUnder(scope, childType, parentType);
	return chainIndexOf(
		linkFactsUnder(scope).pairs.get(pairKey(childType, parentType))
			?.childIdentifiers ?? [],
	);
}

/** `advancedChainIndex` under `scope`: read off the chain indexes the scope
 *  takes as given. The analysis reads it only for a menu that chooses its
 *  case under a parent with no saved parent link (`readsChainIndexes`). */
export function advancedChainIndexUnder(
	scope: LinkScope,
	childType: string,
	parentType: string,
): ChainIndex {
	return chainIndexOf(
		chainIndexesIn(scope).get(pairKey(childType, parentType)) ?? [],
	);
}

function chainIndexOf(identifiers: readonly string[]): ChainIndex {
	if (identifiers.length === 0) return { kind: "one", identifier: "parent" };
	if (identifiers.length === 1)
		return { kind: "one", identifier: identifiers[0] };
	return { kind: "several", identifiers: [...identifiers] };
}

function savedParentLink(doc: BlueprintDoc, moduleUuid: Uuid) {
	return heldParentLink(doc.modules[moduleUuid]);
}

function heldParentLink(module: Module | undefined) {
	const held = module?.parentCaseLink;
	return module?.heldKind === "advanced" &&
		held !== undefined &&
		module.parentCaseModuleUuid === held.parentUuid
		? held
		: undefined;
}

/** An imported Advanced entry follows the index its manual load names on
 * restored cases. The app's current writes do not determine that name. */
export function advancedMenuChainIndex(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	childType: string,
	parentType: string,
): ChainIndex {
	const held = savedParentLink(doc, moduleUuid);
	if (held) return { kind: "one", identifier: held.identifier };
	return advancedChainIndex(doc, childType, parentType);
}

/** `advancedMenuChainIndex` under `scope`. */
export function advancedMenuChainIndexUnder(
	scope: LinkScope,
	moduleUuid: Uuid,
	childType: string,
	parentType: string,
): ChainIndex {
	const held = savedParentLink(scope.doc, moduleUuid);
	if (held) return { kind: "one", identifier: held.identifier };
	return advancedChainIndexUnder(scope, childType, parentType);
}

/** One case operation's links between one pair of case types: the
 *  identifiers it writes to a case with a target, whatever their
 *  relationship, and whether the operation creates the case it links. */
interface PairLinking {
	readonly identifiers: readonly string[];
	readonly creates: boolean;
}

/** What the app's case operations write between one pair of case types. */
interface PairFacts {
	readonly childIdentifiers: readonly string[];
	/** Each operation that links the pair, in document order. */
	readonly linkings: readonly PairLinking[];
	/** Each identifier's relationship, from the first link that writes it,
	 *  a creating operation's first. */
	readonly relationships: ReadonlyMap<string, "child" | "extension">;
}

/** Every pair's facts by `(childType, parentType)` pair, the number of
 *  operations that create a case of each type (a registration form's own
 *  case, whether or not it holds its own arm, and every create), and the
 *  link-writing changes of each child type (`linkFactsUnder`). */
interface LinkFacts {
	readonly pairs: ReadonlyMap<string, PairFacts>;
	readonly creates: ReadonlyMap<string, number>;
	readonly writes: ReadonlyMap<string, readonly LinkWrite[]>;
}

/** A change that writes links on a case of one type, and its form. */
interface LinkWrite {
	readonly formUuid: Uuid;
	readonly operation: CaseOperation;
}

/** Follow only the parents of the case the form actually opens. An
 * additional choice need not be its parent. A form's own choices or
 * their replacements take the place of the menu's default chain. */
function visitParentSelections(
	doc: BlueprintDoc,
	formUuid: Uuid,
	visit: (child: string, parent: string, identifier?: string) => void,
	ancestors: (
		type: string | undefined,
	) => ReturnType<typeof reachableCaseTypes>,
) {
	const rows = entrySelectionSettings(doc.forms[formUuid]);
	if (rows === undefined) {
		const chain = implicitSelectionChain(doc, formUuid);
		for (const [index, row] of chain.entries()) {
			const parent = chain[index - 1];
			if (parent)
				visit(
					row.caseType,
					parent.caseType,
					savedParentLink(doc, row.moduleUuid)?.identifier,
				);
		}
		return;
	}
	const own = ownFormSelectionIndex(doc, formUuid);
	if (own === undefined) return;
	const source = rows[own]?.source;
	if (source?.kind !== "choose" || !source.under) return;
	const byId = new Map(rows.map((row) => [row.uuid, row]));
	const seen = new Set<Uuid>();
	// A shared entry replaces the chosen cases and their indexes but
	// runs the original XForm. Where both walks reach the same ancestor,
	// that form must be able to follow the whole path to the chosen case.
	// Match by depth and type. An unrelated slot can be reused or omitted.
	const shared = doc.forms[formUuid].shadowOf;
	const owner = shared && firstOrderedModuleListingForm(doc, shared.form);
	const printed =
		owner === undefined ? [] : ancestors(doc.modules[owner]?.caseType);
	const path: string[] = [];
	let sharedDepth = 0;
	let row = rows[own];
	while (
		row?.source.kind === "choose" &&
		row.source.under &&
		!seen.has(row.uuid)
	) {
		seen.add(row.uuid);
		const { selection, identifier } = row.source.under;
		const parent = byId.get(selection);
		if (!parent) return;
		visit(row.caseType, parent.caseType, identifier);
		if (path.length + 1 < printed.length) {
			path.push(identifier);
			if (printed[path.length].name === parent.caseType)
				sharedDepth = path.length;
		}
		row = parent;
	}
	for (let i = 0; i < sharedDepth; i++)
		visit(printed[i].name, printed[i + 1].name, path[i]);
}

interface ParentChoices {
	readonly names: ReadonlySet<string>;
	readonly derived: boolean;
}

/** Derive the choices after the writer facts. Computing the effective
 * catalog of a shared form can itself ask which link a menu follows. One
 * answer per document (`answers.ts`). */
const choicesByPair = documentAnswer(
	"parent choices by pair",
	(doc): ReadonlyMap<string, ParentChoices> => {
		const result = new Map<string, { names: Set<string>; derived: boolean }>();
		// An in-progress document may change between calls. Within this
		// pass all entries can share one catalog and one path per type.
		let catalog: ReturnType<typeof formReadCaseTypes> | undefined;
		const paths = new Map<string, ReturnType<typeof reachableCaseTypes>>();
		const ancestors = (type: string | undefined) => {
			if (!type) return [];
			let path = paths.get(type);
			if (!path) {
				catalog ??= formReadCaseTypes(doc);
				path = reachableCaseTypes(type, catalog);
				paths.set(type, path);
			}
			return path;
		};
		const visit = (child: string, parent: string, identifier?: string) => {
			const key = pairKey(child, parent);
			let choices = result.get(key);
			if (!choices) {
				choices = { names: new Set(), derived: false };
				result.set(key, choices);
			}
			if (identifier) choices.names.add(identifier);
			else choices.derived = true;
		};
		for (const moduleUuid of doc.moduleOrder) {
			for (const formUuid of doc.formOrder[moduleUuid] ?? []) {
				const form = doc.forms[formUuid];
				if (
					form &&
					(form.caseSelections ||
						form.shadowOf ||
						doc.modules[moduleUuid]?.parentCaseModuleUuid)
				)
					visitParentSelections(doc, formUuid, visit, ancestors);
			}
		}
		return result;
	},
);

/** One form's case operations, each with the case types it can change:
 *  `caseLinkOwners.ts::caseOperationsWithLinkTypes`'s rows. */
type OperationLinkTypes = (
	formUuid: Uuid,
	moduleType: string | undefined,
) => Iterable<{
	readonly operation: CaseOperation;
	readonly creating: boolean;
	readonly types: ReadonlySet<string>;
}>;

interface LinkSource {
	readonly formUuid: Uuid;
	readonly moduleType: string | undefined;
	readonly implicitRegistration: boolean;
}

/** One ordered traversal for the uncarried start and every round. An
 * implicit registration creates a case even without an own operation. */
const linkSources = partsAnswer(
	"forms contributing case links",
	{ modules: true, forms: true, formOrder: true, moduleOrder: true },
	(
		doc: Pick<BlueprintDoc, "modules" | "forms" | "formOrder" | "moduleOrder">,
	): readonly LinkSource[] => {
		const sources: LinkSource[] = [];
		for (const moduleUuid of doc.moduleOrder) {
			const moduleType = doc.modules[moduleUuid]?.caseType;
			for (const formUuid of doc.formOrder[moduleUuid] ?? []) {
				const form = doc.forms[formUuid];
				if (!form) continue;
				sources.push({
					formUuid,
					moduleType,
					implicitRegistration:
						form.type === "registration" &&
						!form.caseOperations?.some(
							(operation) => operation.action === "own",
						),
				});
			}
		}
		return sources;
	},
);

/** Link facts from the ordered sources and the rows of this round. */
function linkFactsFrom(
	sources: readonly LinkSource[],
	typesOf: OperationLinkTypes,
): LinkFacts {
	const pairs = new Map<
		string,
		{
			childIdentifiers: Set<string>;
			linkings: PairLinking[];
			relationships: Map<string, "child" | "extension">;
			created: Map<string, "child" | "extension">;
		}
	>();
	const creates = new Map<string, number>();
	const writes = new Map<string, LinkWrite[]>();
	const pairOf = (key: string) => {
		let pair = pairs.get(key);
		if (pair === undefined) {
			pair = {
				childIdentifiers: new Set(),
				linkings: [],
				relationships: new Map(),
				created: new Map(),
			};
			pairs.set(key, pair);
		}
		return pair;
	};
	for (const { formUuid, moduleType, implicitRegistration } of sources) {
		if (implicitRegistration && moduleType !== undefined)
			creates.set(moduleType, (creates.get(moduleType) ?? 0) + 1);
		for (const { operation, creating, types } of typesOf(
			formUuid,
			moduleType,
		)) {
			for (const childType of types) {
				if (creating) creates.set(childType, (creates.get(childType) ?? 0) + 1);
				// A disabled update still declares its links, but never
				// supplies a stable target or clears one another change wrote.
				const skippedUpdate =
					operation.action === "update" &&
					operation.condition?.kind === "match-none";
				if (operation.links?.length && !skippedUpdate) {
					const changes = writes.get(childType) ?? [];
					changes.push({ formUuid, operation });
					writes.set(childType, changes);
				}
				const byTarget = new Map<string, string[]>();
				for (const link of operation.links ?? []) {
					if (link.target === null || link.targetType === "") continue;
					const pair = pairOf(pairKey(childType, link.targetType));
					if (
						link.relationship === "child" &&
						link.relationshipQuestion === undefined
					)
						pair.childIdentifiers.add(link.identifier);
					const order = creating ? pair.created : pair.relationships;
					if (
						link.relationshipQuestion === undefined &&
						!order.has(link.identifier)
					)
						order.set(link.identifier, link.relationship);
					const identifiers = byTarget.get(link.targetType);
					if (identifiers === undefined)
						byTarget.set(link.targetType, [link.identifier]);
					else if (!identifiers.includes(link.identifier))
						identifiers.push(link.identifier);
				}
				for (const [targetType, identifiers] of byTarget)
					pairOf(pairKey(childType, targetType)).linkings.push({
						identifiers,
						creates: creating,
					});
			}
		}
	}
	const facts: LinkFacts = {
		pairs: new Map(
			[...pairs].map(([key, pair]) => [
				key,
				{
					childIdentifiers: [...pair.childIdentifiers],
					linkings: pair.linkings,
					relationships: new Map([...pair.relationships, ...pair.created]),
				},
			]),
		),
		creates,
		writes,
	};
	return facts;
}

/** What the app's case operations write, with the route analysis that types
 *  them run under `scope`. Kept per document, or per document and chain
 *  indexes where it reads them (`linkScope.ts::scopeAnswer`). */
const linkFactsUnder = scopeAnswer(
	"case link facts",
	(scope: LinkScope): LinkFacts =>
		linkFactsFrom(linkSources(scope.doc), (formUuid, moduleType) =>
			caseOperationsWithLinkTypesUnder(scope, formUuid, moduleType),
		),
);

/** The link facts of `doc`: those of its document scope. */
function linkFactsOf(doc: BlueprintDoc): LinkFacts {
	return linkFactsUnder(documentScope(doc));
}

/** The chain indexes `facts` give: each pair's child link identifiers. */
function chainIndexesOf(facts: LinkFacts): ChainIndexes {
	const chain = new Map<string, readonly string[]>();
	for (const [key, pair] of facts.pairs)
		if (pair.childIdentifiers.length > 0) chain.set(key, pair.childIdentifiers);
	return chain;
}

/**
 * Whether the link analysis of a document with these menus reads its chain
 * indexes: some menu chooses its case under a parent and holds no saved
 * parent link. Only such a menu's blockers (`advancedKindBlockersUnder`) and
 * the loads of its forms (`advancedEntryDatums.ts::computeChain`) read an
 * index name under a scope. One answer per `modules` part (`answers.ts`).
 */
const readsChainIndexes = partAnswer(
	"reads chain indexes",
	(modules: BlueprintDoc["modules"]): boolean =>
		Object.values(modules).some(
			(module) =>
				module.parentCaseModuleUuid !== undefined &&
				heldParentLink(module) === undefined,
		),
);

/** The chain indexes `doc`'s link analysis settles on, and the rounds it
 *  took. */
interface LinkSolution {
	readonly chain: ChainIndexes;
	readonly rounds: number;
}

/**
 * The chain indexes the link analysis of `doc` settles on: the ones its own
 * link facts give. It runs only where a derivation under the document scope
 * reads them (`linkScope.ts::chainIndexesIn`). A document whose analysis
 * reads no index name (`readsChainIndexes`) settles on none, in no round.
 * Otherwise the first assumption is the chain indexes of every operation
 * typed with nothing carried into its form (`caseLinkOwners.ts::
 * uncarriedLinkTypes`), worked out under the indexes of the operations whose
 * link types no layout decides (`layoutFreeLinkTypes`); neither reads a
 * route. Each round derives the link facts under the assumed scope of its
 * indexes, until they give back what they assumed
 * (`linkScope.ts::settleChainIndexes`), and the indexes returned are the
 * very object the last round assumed, so every answer of that round that
 * reads them is the document scope's. One answer per document (`answers.ts`).
 */
const linkSolution = documentAnswer(
	"solved link scope",
	(doc): LinkSolution => {
		if (!readsChainIndexes(doc.modules)) return { chain: NO_CHAIN, rounds: 0 };
		const layoutFree = chainIndexesOf(
			linkFactsFrom(linkSources(doc), (formUuid, moduleType) =>
				layoutFreeLinkTypes(doc, formUuid, moduleType),
			),
		);
		const startScope = assumedScope(doc, layoutFree);
		const uncarried = chainIndexesOf(
			linkFactsFrom(linkSources(doc), (formUuid, moduleType) =>
				uncarriedLinkTypes(startScope, formUuid, moduleType),
			),
		);
		const { chain, rounds } = settleChainIndexes(
			sameChainIndexes(uncarried, layoutFree) ? layoutFree : uncarried,
			(assumed) => chainIndexesOf(linkFactsUnder(assumedScope(doc, assumed))),
		);
		return { chain, rounds };
	},
);

/** The chain indexes `doc`'s solve settles on: the document scope's
 *  (`linkScope.ts::chainIndexesIn`). Asking for them runs the solve. */
export function documentChainIndexes(doc: BlueprintDoc): ChainIndexes {
	return linkSolution(doc).chain;
}

/** How many rounds `doc`'s solve took. Asking runs the solve. */
export function linkScopeRounds(doc: BlueprintDoc): number {
	return linkSolution(doc).rounds;
}

/** Each identifier's target type on a case of `childType`, or null if a
 * write can clear the identifier or point it at a different type. Core's
 * Case.setIndex replaces by name alone. Even a required match can replace a
 * link to another type. Check for blanks after the chain names are known, as
 * Android selections read them. One answer per document and child type
 * (`answers.ts`). */
const stableTargetsOf = documentAnswerBy(
	"stable link targets",
	(childType: string) => childType,
	(doc, childType) => {
		const targets = new Map<string, string | null>();
		for (const { formUuid, operation } of linkFactsOf(doc).writes.get(
			childType,
		) ?? [])
			for (const link of operation.links ?? []) {
				const previous = targets.get(link.identifier);
				if (previous === null) continue;
				const unstable =
					link.targetType === "" ||
					(previous !== undefined && previous !== link.targetType) ||
					caseLinkCanMissTarget(doc, formUuid, operation, link);
				targets.set(link.identifier, unstable ? null : link.targetType);
			}
		return targets;
	},
);

/**
 * The index a form's read of an ancestor case (`#<type>/<property>`) walks
 * from a `childType` case to its `parentType` case, the type's `parent_type`
 * in the catalog. A read walks an index by its identifier whatever its
 * relationship, so a child link and an extension link (whose host CommCare
 * HQ's own convention names `host`, `casexml/apps/case/const.py::
 * DEFAULT_CASE_INDEX_IDENTIFIERS`) count alike.
 *
 * When choosing among several names, a common name must never be cleared
 * or redirected to a different type. Every operation linking these types
 * must write it, except that an update can rely on a name every create of
 * `childType` writes. A create that links nothing to `parentType` writes
 * no such name.
 *
 * - `one`: where the app names one, that name. With no current writer,
 *   follow the saved selection or fall back to `parent`, HQ's own name for a subcase's index
 *   (`xform.py::_create_casexml`). Where the app names several: the one
 *   name its child links use (`advancedChainIndex`, the name a parent
 *   selection of an advanced menu lists a `childType` case under, and the
 *   only one a basic parent selection lists it under), so a form reads the
 *   case a worker chose it under; where its child links use none or
 *   several, a name on every such case, `parent` first, then the first in
 *   document order.
 * - `several`: selections name different parents (`different-choices`),
 *   no one name is on every such case (`why: "no-name"`), or
 *   the one name the child links use is not (`why: "child-name"`), so a
 *   read through any one name reads blank for some cases, or reads a case
 *   other than the one a worker chose
 *   (`FORM_CASE_READ_ACROSS_SEVERAL_LINKS` refuses the read).
 */
export type AncestorWalk =
	| {
			readonly kind: "one";
			readonly identifier: string;
			/** The relationship the app's links under `identifier` state,
			 *  `undefined` where no link of the app writes it. */
			readonly relationship: "child" | "extension" | undefined;
	  }
	| {
			readonly kind: "several";
			readonly identifiers: readonly string[];
			readonly why:
				| { readonly kind: "different-choices" }
				| { readonly kind: "no-name" }
				| { readonly kind: "child-name"; readonly identifier: string };
	  };

export function ancestorWalk(
	doc: BlueprintDoc,
	childType: string,
	parentType: string,
): AncestorWalk {
	const facts = linkFactsOf(doc);
	const pair = facts.pairs.get(pairKey(childType, parentType));
	const linkings = pair?.linkings ?? [];
	const names: string[] = [];
	for (const linking of linkings)
		for (const identifier of linking.identifiers)
			if (!names.includes(identifier)) names.push(identifier);
	const one = (identifier: string): AncestorWalk => ({
		kind: "one",
		identifier,
		relationship: pair?.relationships.get(identifier),
	});
	const choices = choicesByPair(doc).get(pairKey(childType, parentType));
	const selected = new Set(choices?.names);
	const chain = advancedChainIndex(doc, childType, parentType);
	if (chain.kind === "one" && choices?.derived && selected.size)
		selected.add(chain.identifier);
	if (selected.size > 1)
		return {
			kind: "several",
			identifiers: [...selected],
			why: { kind: "different-choices" },
		};
	// A saved list can still choose restored cases through a link this
	// version of the app no longer writes on that type.
	if (names.length === 0) return one([...selected][0] ?? "parent");
	if (names.length === 1 && (!selected.size || selected.has(names[0])))
		return one(names[0]);
	const createCount = facts.creates.get(childType) ?? 0;
	const everyCreateWrites = (name: string) =>
		createCount > 0 &&
		linkings.filter(
			(linking) => linking.creates && linking.identifiers.includes(name),
		).length === createCount;
	const targets = stableTargetsOf(doc, childType);
	const onEveryCase = (name: string) =>
		targets.get(name) === parentType &&
		linkings.every(
			(linking) =>
				linking.identifiers.includes(name) ||
				(!linking.creates && everyCreateWrites(name)),
		);
	// An imported menu can still choose by a particular name even when
	// several child links are written. A different common name can lead
	// to a different parent on the very same member.
	if (
		!selected.size &&
		chain.kind === "one" &&
		names.includes(chain.identifier)
	)
		selected.add(chain.identifier);
	const [identifier] = selected;
	if (identifier !== undefined)
		return onEveryCase(identifier)
			? one(identifier)
			: {
					kind: "several",
					identifiers: names,
					why: { kind: "child-name", identifier },
				};
	const common = names.filter(onEveryCase);
	if (common.length === 0)
		return { kind: "several", identifiers: names, why: { kind: "no-name" } };
	return one(common.includes("parent") ? "parent" : common[0]);
}

/**
 * The identifier `ancestorWalk` gives, the one a form's read of the parent
 * prints and Nova's own rows name a sample or supplied child's parent by;
 * `parent` where no one name walks to every case, a walk the commit gate
 * refuses every read of.
 */
export function ancestorIndex(
	doc: BlueprintDoc,
	childType: string,
	parentType: string,
): string {
	const walk = ancestorWalk(doc, childType, parentType);
	return walk.kind === "one" ? walk.identifier : "parent";
}

/**
 * The index Nova's own rows name a sample or supplied `childType` case's
 * `parentType` parent by, with its relationship: `ancestorIndex`'s name,
 * under the relationship the app's links under that name state, or the
 * catalog's (`fallback`) where no link of the app writes it.
 */
export function ancestorLink(
	doc: BlueprintDoc,
	childType: string,
	parentType: string,
	fallback: "child" | "extension",
): {
	readonly identifier: string;
	readonly relationship: "child" | "extension";
} {
	const walk = ancestorWalk(doc, childType, parentType);
	return walk.kind === "one"
		? {
				identifier: walk.identifier,
				relationship: walk.relationship ?? fallback,
			}
		: { identifier: "parent", relationship: fallback };
}

/** The modules of `moduleUuid`'s parent selection, root first, ending at
 *  `moduleUuid`. A cycle, which the validator refuses, ends the walk. */
function parentSelectionChain(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
): readonly Uuid[] {
	const chain: Uuid[] = [moduleUuid];
	const seen = new Set<Uuid>([moduleUuid]);
	let current = doc.modules[moduleUuid]?.parentCaseModuleUuid;
	while (current !== undefined && !seen.has(current)) {
		seen.add(current);
		chain.unshift(current);
		current = doc.modules[current]?.parentCaseModuleUuid;
	}
	return chain;
}

/** How the menu's own case list, shown as a menu item, is narrowed, the
 *  first of filter, hidden owners and a case chosen before it; `undefined`
 *  where it lists every open case of its type. */
export function caseListNarrowing(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
): "filter" | "hidden-owners" | "chosen-before" | undefined {
	const module = doc.modules[moduleUuid];
	if (module === undefined) return undefined;
	const filter = module.caseListConfig?.filter;
	if (
		filter !== undefined &&
		effectiveFilterForEmission(substituteUnansweredSearchInputs(filter)) !==
			undefined
	)
		return "filter";
	if (module.caseSearchConfig?.excludedOwnerIds !== undefined)
		return "hidden-owners";
	if (
		module.parentCaseModuleUuid !== undefined ||
		rootSelectionAlignment(doc, { kind: "browse", module: moduleUuid }).matches
			.length > 0
	)
		return "chosen-before";
	return undefined;
}

/**
 * What keeps `moduleUuid` from being an advanced module, in the order
 * `several-cases`, `forms-read-search`, `case-list-menu-item-narrowed`,
 * `chain-index`, each at most once. Empty where nothing does.
 */
export function advancedKindBlockers(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
): readonly AdvancedKindBlocker[] {
	return advancedKindBlockersUnder(documentScope(doc), moduleUuid);
}

/** `advancedKindBlockers` under `scope`: its `chain-index` blocker is read
 *  off the chain indexes the scope takes as given. */
export const advancedKindBlockersUnder = scopeAnswerBy(
	"advanced menu blockers",
	(module: Uuid) => module,
	computeBlockers,
);

function computeBlockers(
	scope: LinkScope,
	moduleUuid: Uuid,
): readonly AdvancedKindBlocker[] {
	const { doc } = scope;
	const module = doc.modules[moduleUuid];
	if (module === undefined) return [];
	const blockers: AdvancedKindBlocker[] = [];
	if (caseSelectionCardinality(module) === "multiple")
		blockers.push({ kind: "several-cases" });
	// Additional Search result types belong to the remote request. Advanced
	// form datums independently choose each load's declared case type.
	if (module.heldKind !== "advanced" && moduleFormsReadSearch(module))
		blockers.push({ kind: "forms-read-search" });
	if (module.menuLayout === "grid") blockers.push({ kind: "individual-grid" });
	const formEntryList =
		module.heldKind === "advanced" ||
		module.autoSelectSingle ||
		module.caseType === "commcare-user" ||
		(doc.formOrder[moduleUuid] ?? []).some((id) => {
			const form = doc.forms[id];
			return form !== undefined && usesFormEntryActions(form);
		});
	if (moduleHasCaseListMenuItem(module) && !formEntryList) {
		const why = caseListNarrowing(doc, moduleUuid);
		if (why !== undefined)
			blockers.push({ kind: "case-list-menu-item-narrowed", why });
	}
	if (module.parentCaseModuleUuid !== undefined) {
		const chain = parentSelectionChain(doc, moduleUuid);
		for (let i = 1; i < chain.length; i++) {
			const parentType = menuWithInheritedCaseSettings(
				doc,
				chain[i - 1],
			)?.caseType;
			const childType = menuWithInheritedCaseSettings(doc, chain[i])?.caseType;
			if (parentType === undefined || childType === undefined) continue;
			const index = advancedMenuChainIndexUnder(
				scope,
				chain[i],
				childType,
				parentType,
			);
			if (index.kind === "several") {
				blockers.push({
					kind: "chain-index",
					childType,
					parentType,
					identifiers: index.identifiers,
				});
				break;
			}
		}
	}
	return blockers;
}

/**
 * Whether a held advanced kind still expresses the menu: no blocker holds.
 * The `module-kind` target of `holdPlacements` reads it, and so does the
 * gate's `HELD_PLACEMENT_INEXPRESSIBLE` arm for a menu.
 */
export function heldKindExpresses(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
): boolean {
	return advancedKindBlockers(doc, moduleUuid).length === 0;
}
