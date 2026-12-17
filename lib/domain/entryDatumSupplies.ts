import {
	advancedEntryActionsUnder,
	advancedLoadChainUnder,
	menuEmittedAdvanced,
	menuEmittedAdvancedUnder,
} from "./advancedEntryDatums";
import {
	type AnswerKey,
	documentAnswerBy,
	partAnswer,
	partsAnswerBy,
} from "./answers";
import {
	basicWorkerAction,
	caseSlotFacts,
	isWorkerRecordUpdate,
	registrationMintsOwnCaseId,
	rootBasicSubcaseCreates,
} from "./basicCaseSlots";
import type { BlueprintDoc } from "./blueprint";
import { generatedCreate } from "./caseTargetOrder";
import type { FormStructure } from "./expression/formStructure";
import { type DatumRef, datumRefKey } from "./expression/types";
import {
	entrySelectionSettings,
	implicitFormSelectionId,
} from "./formEntryCases";
import type { ResolvedFormLinkTarget } from "./formLinkTargets";
import { CASE_LOADING_FORM_TYPES } from "./forms";
import { documentScope, type LinkScope } from "./linkScope";
import {
	basicMenuSelectionPath,
	formRouteUuids,
	menuWithInheritedCaseSettings,
	routeContainsForm,
} from "./listedForms";
import { menuFormUuidsOf } from "./menuForms";
import { menuScreenOf, screenChoosesCaseFirst } from "./menuScreens";
import { moduleParent } from "./moduleHierarchy";
import {
	caseSelectionCanFlowBetweenModules,
	caseSelectionCardinality,
	caseSelectionMaximum,
	moduleFormsReadSearch,
	moduleHasCaseListMenuItem,
} from "./modules";
import type { Uuid } from "./uuid";

/** A physical entry. A browse entry includes its own selection; a case-list
 * evaluation point below runs before that selection has been made. */
export type DatumEntry =
	| { readonly kind: "form"; readonly module: Uuid; readonly form: Uuid }
	| { readonly kind: "browse"; readonly module: Uuid };

export type EntryDatumPoint =
	| Extract<DatumEntry, { kind: "form" }>
	| { readonly kind: "case-list" | "search"; readonly module: Uuid }
	| { readonly kind: "form-menu"; readonly module: Uuid; readonly form: Uuid };

export interface SelectionBoundMismatch {
	readonly moduleUuid: Uuid;
	readonly sourceModuleUuid: Uuid;
	readonly targetModuleUuid: Uuid;
	readonly sourceMaximum: number;
	readonly targetMaximum: number;
}

export interface RootSelectionAlignment {
	readonly parentEntry?: DatumEntry;
	/** Accepted pairs, in the parent's selection order. Both identities are
	 * the original modules in their entries' complete parent-selection chains. */
	readonly matches: readonly {
		readonly sourceModuleUuid: Uuid;
		readonly targetModuleUuid: Uuid;
		readonly sourceChoice?: Uuid;
		readonly targetChoice?: Uuid;
	}[];
	readonly boundMismatches: readonly SelectionBoundMismatch[];
	readonly parentSelectionConflict: boolean;
}

export interface EntryDatumSupplies {
	readonly refs: readonly {
		readonly ref: DatumRef;
		readonly scalar: boolean;
	}[];
	readonly searchResults?: { readonly module: Uuid };
	/** The still-readable query steps in entry order when more than one supplies results. */
	readonly searchResultModules?: readonly Uuid[];
	/** At a `case-list` or `search` point: the refs the module's own entries
	 * supply before its selection, which another entry the list runs in
	 * (`module`'s) holds in another place or not at all, so no one datum id
	 * names the chosen case in every entry. */
	readonly differs?: readonly {
		readonly ref: DatumRef;
		readonly module: Uuid;
	}[];
}

/** A destination can use the same tag as an ID allocated in another
 * form. An automatic match consumes the destination's tag. */
export function allocatedCaseKey(caseType: string, index: number): string {
	return JSON.stringify(["tag", `new_${caseType}_${index}`]);
}

/** The slice of a document the selection projections read: the menus,
 * their order, and the forms each menu holds. */
export type EntrySelectionSource = Pick<
	BlueprintDoc,
	"modules" | "moduleOrder" | "forms" | "formOrder"
>;

const EMPTY_SUPPLIES: EntryDatumSupplies = { refs: [] };

/** Loaded queries in the order the worker completed them. A navigation parent can appear
 * on the path without supplying a selection and therefore without supplying a query. */
export function loadedSearchModules(
	supplies: EntryDatumSupplies,
): readonly Uuid[] {
	return (
		supplies.searchResultModules ??
		(supplies.searchResults ? [supplies.searchResults.module] : [])
	);
}

/** Every property of an entry an answer about it reads. */
function entryKey(entry: DatumEntry): AnswerKey {
	return [
		entry.kind,
		entry.module,
		entry.kind === "form" ? entry.form : undefined,
	];
}

export function parentSelectionChain(
	doc: Pick<EntrySelectionSource, "modules">,
	moduleUuid: Uuid,
): Uuid[] {
	return basicMenuSelectionPath(doc, moduleUuid)
		.slice(0, -1)
		.map((row) => row.detail);
}

function selectionModules(
	doc: EntrySelectionSource,
	entry: DatumEntry,
	prepared?: FormStructure,
): Uuid[] {
	if (doc.modules[entry.module] === undefined) return [];
	if (entry.kind === "form") {
		const rows = entrySelectionSettings(doc.forms[entry.form]);
		if (rows)
			return rows.flatMap((row) =>
				row.source.kind === "choose" ? [row.source.module] : [],
			);
		const form =
			prepared?.formUuid === entry.form ? prepared : doc.forms[entry.form];
		if (form === undefined || !CASE_LOADING_FORM_TYPES.has(form.type))
			return [];
	}
	return [...parentSelectionChain(doc, entry.module), entry.module].filter(
		(uuid) => Boolean(menuWithInheritedCaseSettings(doc, uuid)?.caseType),
	);
}

/** The one domain match used by both admission and wire projection. Computed
 * parent values do not consume a child selection; wire naming and their
 * placement remain with the entry projector. */
export function rootSelectionAlignment(
	doc: EntrySelectionSource,
	entry: DatumEntry,
	prepared?: FormStructure,
): RootSelectionAlignment {
	// Case changes can ask for the same entry twice during one edit. An
	// unfinished edit keeps its identity while its selections change, so a
	// prepared form is derived for each time.
	return prepared === undefined
		? alignmentOf(doc, entry)
		: deriveRootSelectionAlignment(doc, entry, prepared);
}

/** One alignment per entry, an answer of the parts an alignment reads
 * (`answers.ts`). */
const alignmentOf = partsAnswerBy(
	"root selection alignment",
	{ modules: true, moduleOrder: true, forms: true, formOrder: true },
	entryKey,
	(doc: EntrySelectionSource, entry: DatumEntry) =>
		deriveRootSelectionAlignment(doc, entry, undefined),
);

function deriveRootSelectionAlignment(
	doc: EntrySelectionSource,
	entry: DatumEntry,
	prepared: FormStructure | undefined,
): RootSelectionAlignment {
	const parentUuid = moduleParent(doc, entry.module);
	const parentForm =
		parentUuid === null || parentUuid === undefined
			? undefined
			: menuFormUuidsOf(doc, parentUuid)[0];
	const parentEntry: DatumEntry | undefined =
		parentUuid === null || parentUuid === undefined
			? undefined
			: parentForm === undefined
				? { kind: "browse", module: parentUuid }
				: { kind: "form", module: parentUuid, form: parentForm };
	const matches: Array<RootSelectionAlignment["matches"][number]> = [];
	const explicitOf = (at: DatumEntry) =>
		at.kind === "form" ? entrySelectionSettings(doc.forms[at.form]) : undefined;
	const boundMismatches: SelectionBoundMismatch[] = [];
	let parentSelectionConflict = false;
	if (parentEntry !== undefined) {
		const explicit = explicitOf(entry);
		const prefix = explicit?.slice(
			0,
			explicit.findIndex((row) => row.source.kind !== "choose") < 0
				? explicit.length
				: explicit.findIndex((row) => row.source.kind !== "choose"),
		);
		const remaining =
			prefix?.flatMap((row) =>
				row.source.kind === "choose"
					? [{ module: row.source.module, choice: row.uuid }]
					: [],
			) ??
			selectionModules(doc, entry, prepared).map((module) => ({
				module,
				choice: undefined,
			}));
		const sourceChoices = explicitOf(parentEntry)?.filter(
			(row) => row.source.kind === "choose",
		);
		const parentSelections = parentSelectionChain(doc, entry.module);
		for (const [index, sourceModuleUuid] of selectionModules(
			doc,
			parentEntry,
		).entries()) {
			const targetChoice = remaining[0]?.choice;
			const sourceChoice = sourceChoices?.[index]?.uuid;
			const targetModuleUuid = remaining[0]?.module;
			if (targetModuleUuid === undefined) break;
			const source = menuWithInheritedCaseSettings(doc, sourceModuleUuid);
			const target = menuWithInheritedCaseSettings(doc, targetModuleUuid);
			if (source === undefined || target === undefined) continue;
			if (
				source.caseType === target.caseType &&
				caseSelectionCardinality(source) === "multiple" &&
				caseSelectionCardinality(target) === "multiple" &&
				caseSelectionMaximum(source) > caseSelectionMaximum(target)
			) {
				boundMismatches.push({
					moduleUuid: entry.module,
					sourceModuleUuid,
					targetModuleUuid,
					sourceMaximum: caseSelectionMaximum(source),
					targetMaximum: caseSelectionMaximum(target),
				});
			}
			if (!caseSelectionCanFlowBetweenModules(source, target)) continue;
			remaining.shift();
			matches.push({
				sourceModuleUuid,
				targetModuleUuid,
				...(sourceChoice && { sourceChoice }),
				...(targetChoice && { targetChoice }),
			});
			if (
				targetModuleUuid !== sourceModuleUuid &&
				parentSelections.includes(targetModuleUuid)
			) {
				parentSelectionConflict = true;
			}
		}
	}
	const result: RootSelectionAlignment = {
		...(parentEntry === undefined ? {} : { parentEntry }),
		matches,
		boundMismatches,
		parentSelectionConflict,
	};
	return result;
}

/** A type-only case ID names the first allocation. An explicit saved ID can
 * name any allocation, even when two actions open the same case type. */
function addNewChildCaseSupplies(
	creates: readonly { operationUuid: Uuid; caseType: string }[],
	add: (ref: DatumRef) => void,
): void {
	for (const { caseType, operationUuid } of creates) {
		add({ kind: "new-child-case", caseType });
		add({ kind: "new-child-case", caseType, operation: operationUuid });
	}
}

function suppliedAtEntry(
	scope: LinkScope,
	entry: DatumEntry,
	visiting: ReadonlySet<Uuid>,
	prepared?: FormStructure,
): EntryDatumSupplies {
	const { doc } = scope;
	const mod = menuWithInheritedCaseSettings(doc, entry.module);
	if (mod === undefined || visiting.has(entry.module)) return EMPTY_SUPPLIES;
	if (
		menuEmittedAdvancedUnder(scope, mod.formsFromMenu?.menuUuid ?? entry.module)
	) {
		const advanced = suppliedAtAdvancedEntry(scope, entry, visiting, prepared);
		if (advanced !== undefined) return advanced;
	}
	const alignment = rootSelectionAlignment(doc, entry, prepared);
	const parent =
		alignment.parentEntry &&
		suppliedAtEntry(
			scope,
			alignment.parentEntry,
			new Set([...visiting, entry.module]),
		);
	let mints = false;
	let worker = false;
	let children: ReturnType<typeof rootBasicSubcaseCreates> = [];
	if (entry.kind === "form") {
		const form =
			prepared?.formUuid === entry.form ? prepared : doc.forms[entry.form];
		if (form === undefined) return EMPTY_SUPPLIES;
		// A prepared structure carries no case operations: what a form saves
		// is its saved operations, which the commit gate checks again over
		// the committed document. The case a registration creates, and each
		// child it creates at the root, has a session value only where its
		// change takes a slot of Case Management (`basicCaseSlots.ts`).
		const saved = doc.forms[entry.form];
		if (
			form.type === "registration" &&
			mod.caseType !== undefined &&
			(saved === undefined ||
				saved.type !== "registration" ||
				registrationMintsOwnCaseId(doc, entry.form))
		)
			mints = true;
		if (saved !== undefined) {
			// Every answer checks its entry. On an unfinished edit the slot
			// plan walks the whole form each time, so only ask for it when
			// an operation can supply the corresponding ID.
			const operations = saved.caseOperations ?? [];
			// HQ adds this datum when its Basic action has an update map.
			// Save to Case writes address the worker in the restore directly.
			const workerAction = operations.some(isWorkerRecordUpdate)
				? basicWorkerAction(caseSlotFacts(doc, entry.form))
				: undefined;
			if (
				workerAction !== undefined &&
				((workerAction.writes?.length ?? 0) > 0 ||
					workerAction.rename !== undefined ||
					workerAction.owner !== undefined)
			)
				worker = true;
			if (
				mod.caseType !== undefined &&
				(form.type === "registration" ||
					caseSelectionCardinality(mod) === "single") &&
				operations.some(
					(op) => op.action === "create" && !op.forEach && generatedCreate(op),
				)
			)
				children = rootBasicSubcaseCreates(doc, entry.form);
		}
	}
	return basicEntrySupplies(
		{ modules: doc.modules, alignment, parent, mints, worker },
		entry,
		selectionModules(doc, entry, prepared),
		children,
	);
}

interface EntryInputs {
	readonly alignment: RootSelectionAlignment;
	readonly parent: EntryDatumSupplies | undefined;
	readonly mints: boolean;
	readonly worker: boolean;
}

interface BasicEntryInputs extends EntryInputs {
	readonly modules: BlueprintDoc["modules"];
}

type Children = readonly {
	readonly operationUuid: Uuid;
	readonly caseType: string;
}[];

/** The menus decide the selections. A change elsewhere can also change
 * what the parent supplies or which creates receive a session id. */
const basicEntrySupplies = partsAnswerBy(
	"basic entry datum supplies",
	{
		modules: true,
		alignment: true,
		parent: true,
		mints: true,
		worker: true,
	},
	(entry: DatumEntry, selected: readonly Uuid[], children: Children) => [
		entry.kind,
		entry.module,
		entry.kind === "form" ? entry.form : undefined,
		selected.length,
		...selected,
		...children.flatMap((child) => [child.operationUuid, child.caseType]),
	],
	deriveBasicEntry,
);

function deriveBasicEntry(
	doc: BasicEntryInputs,
	entry: DatumEntry,
	selected: readonly Uuid[],
	children: Children,
): EntryDatumSupplies {
	const { parent, mints, worker, alignment } = doc;
	const mod = menuWithInheritedCaseSettings(doc, entry.module);
	if (!mod) return EMPTY_SUPPLIES;
	const refs = new Map<string, { ref: DatumRef; scalar: boolean }>();
	const add = (ref: DatumRef, scalar = true): void => {
		refs.set(datumRefKey(ref), { ref, scalar });
	};
	const sources = new Map(
		basicMenuSelectionPath(doc, entry.module).map((row) => [
			row.detail,
			row.source,
		]),
	);
	for (const module of selected) {
		const source = sources.get(module) ?? module;
		const scalar =
			caseSelectionCardinality(
				menuWithInheritedCaseSettings(doc, source) ?? doc.modules[source],
			) === "single";
		add({ kind: "selected-case", module }, scalar);
		if (source !== module)
			add({ kind: "selected-case", module: source }, scalar);
		if (entry.kind === "form")
			add(
				{
					kind: "form-selection",
					selection: implicitFormSelectionId(entry.form, module),
				},
				scalar,
			);
		const match = alignment.matches.find(
			(pair) => pair.targetModuleUuid === module,
		);
		if (match !== undefined)
			add({ kind: "selected-case", module: match.sourceModuleUuid }, scalar);
	}
	if (parent !== undefined) {
		for (const supplied of parent.refs) {
			if (
				supplied.ref.kind === "worker-record" ||
				supplied.ref.kind === "tile-group-parents"
			)
				add(supplied.ref, supplied.scalar);
		}
	}
	if (entry.kind === "form") {
		if (mints) add({ kind: "new-case" });
		if (worker) add({ kind: "worker-record" });
		addNewChildCaseSupplies(children, add);
		if (
			selected.includes(entry.module) &&
			mod.caseListConfig?.tile?.grouping !== undefined
		)
			add({ kind: "tile-group-parents", module: entry.module });
	}
	// Queries are inserted after alignment for the original selectable source,
	// never for an alias or an inherited computed value.
	const queries = selected.filter((module) =>
		moduleFormsReadSearch(doc.modules[module]),
	);
	// Core collects session instances in frame order with putAll, but an XForm
	// declaration finds the first matching source (CommCareInstanceInitializer).
	// Non-adjacent queries may reuse a name; neither is an unambiguous supplier.
	const counts = new Map<string, number>();
	for (const uuid of queries) {
		const name = doc.modules[uuid].searchResultsName ?? "inline";
		counts.set(name, (counts.get(name) ?? 0) + 1);
	}
	const distinct = queries.filter(
		(uuid) => counts.get(doc.modules[uuid].searchResultsName ?? "inline") === 1,
	);
	return {
		refs: [...refs.values()],
		...(queries.length > 1 && { searchResultModules: distinct }),
		...(queries.length > 0 && {
			searchResults: { module: queries[queries.length - 1] },
		}),
	};
}

/**
 * The entry of a menu emitted advanced, as HQ's build writes it
 * (`entries.py::EntriesHelper.configure_entry_advanced_form`):
 * each chain load supplies its list menu's selected case (and,
 * after root alignment, the root's), the worker's load the worker's record,
 * the registration's open action `new-case` and every other open action
 * outside a repeat `new-child-case` of its type
 * (`advancedEntryDatums.ts::advancedEntryActions`). A form entry is aligned
 * with its root menu, whose worker's record and grouped-tile parents it
 * holds as placeholders; it writes no query and no grouped-tile companion of
 * its own. A case list menu entry is one selection over every open case of
 * its type, aligned with nothing
 * (`formLinkProjection.ts::caseListSessionDatums`).
 *
 * `undefined` where a prepared structure changes the form's type: the
 * advanced plan reads the saved form, so the entry is read as basic until
 * the change is saved.
 */
function suppliedAtAdvancedEntry(
	scope: LinkScope,
	entry: DatumEntry,
	visiting: ReadonlySet<Uuid>,
	prepared?: FormStructure,
): EntryDatumSupplies | undefined {
	const { doc } = scope;
	if (entry.kind === "browse") {
		const mod = doc.modules[entry.module];
		if (mod === undefined || !moduleHasCaseListMenuItem(mod) || !mod.caseType)
			return undefined;
		return {
			refs: [
				{ ref: { kind: "selected-case", module: entry.module }, scalar: true },
			],
		};
	}
	const saved = doc.forms[entry.form];
	if (
		saved === undefined ||
		(prepared?.formUuid === entry.form && prepared.type !== saved.type)
	)
		return undefined;
	const alignment = rootSelectionAlignment(doc, entry, prepared);
	const explicit = entrySelectionSettings(saved);
	const menus =
		explicit === undefined
			? advancedLoadChainUnder(scope, entry.form).map((row) => row.moduleUuid)
			: explicit.flatMap((row) =>
					row.source.kind === "choose" ? [row.source.module] : [],
				);
	const parent =
		alignment.parentEntry &&
		suppliedAtEntry(
			scope,
			alignment.parentEntry,
			new Set([...visiting, entry.module]),
		);
	const actions = advancedEntryActionsUnder(scope, entry.form);
	const rootOpens = actions.opens.filter((open) => open.repeat === undefined);
	return advancedEntrySupplies(
		{
			saved,
			alignment,
			parent,
			worker: actions.workerLoad,
			mints: rootOpens.some((open) => open.own),
		},
		entry.form,
		menus,
		rootOpens.filter((open) => !open.own),
	);
}

interface AdvancedEntryInputs extends EntryInputs {
	readonly saved: BlueprintDoc["forms"][Uuid];
}

const advancedEntrySupplies = partsAnswerBy(
	"advanced entry datum supplies",
	{ saved: true, alignment: true, parent: true, worker: true, mints: true },
	(form: Uuid, menus: readonly Uuid[], children: Children) => [
		form,
		menus.length,
		...menus,
		...children.flatMap((child) => [child.operationUuid, child.caseType]),
	],
	(
		{ saved, alignment, parent, worker, mints }: AdvancedEntryInputs,
		form: Uuid,
		menus: readonly Uuid[],
		children: Children,
	): EntryDatumSupplies => {
		const explicit = entrySelectionSettings(saved);
		const refs = new Map<string, { ref: DatumRef; scalar: boolean }>();
		const add = (ref: DatumRef): void => {
			refs.set(datumRefKey(ref), { ref, scalar: true });
		};
		for (const selection of explicit ?? []) {
			add({ kind: "form-selection", selection: selection.uuid });
			if (selection.source.kind === "worker-record")
				add({ kind: "worker-record" });
		}
		for (const datum of saved.computedDatums ?? [])
			add({ kind: "entry-value", datum: datum.uuid });
		for (const moduleUuid of menus) {
			if (explicit === undefined)
				add({
					kind: "form-selection",
					selection: implicitFormSelectionId(form, moduleUuid),
				});
			if (menus.indexOf(moduleUuid) !== menus.lastIndexOf(moduleUuid)) continue;
			add({ kind: "selected-case", module: moduleUuid });
			const match = alignment.matches.find(
				(pair) => pair.targetModuleUuid === moduleUuid,
			);
			if (match !== undefined)
				add({ kind: "selected-case", module: match.sourceModuleUuid });
		}
		if (parent !== undefined) {
			for (const supplied of parent.refs)
				if (
					supplied.ref.kind === "worker-record" ||
					supplied.ref.kind === "tile-group-parents"
				)
					refs.set(datumRefKey(supplied.ref), supplied);
		}
		if (worker) {
			add({ kind: "worker-record" });
			if (explicit === undefined)
				add({
					kind: "form-selection",
					selection: implicitFormSelectionId(form, "worker-record"),
				});
		}
		if (mints) add({ kind: "new-case" });
		addNewChildCaseSupplies(children, add);
		return { refs: [...refs.values()] };
	},
);

/** A module target contributes its command only. Each ancestor contributes
 * the selections common to every real form entry. Case-loading forms share
 * the same selection chain; a create or survey entry has none, so it ends
 * that common selection prefix. This is the domain half of frame assembly.
 * The target is resolved (`formLinkTargets.ts::resolveFormLinkTarget`), so
 * `this-form` reads as the source form in its own menu. */
export function formLinkTargetSupplies(
	doc: BlueprintDoc,
	target: ResolvedFormLinkTarget,
): EntryDatumSupplies {
	return formLinkTargetSuppliesUnder(documentScope(doc), target);
}

/** `formLinkTargetSupplies` under `scope`. */
export function formLinkTargetSuppliesUnder(
	scope: LinkScope,
	target: ResolvedFormLinkTarget,
): EntryDatumSupplies {
	const { doc } = scope;
	const refs = new Map<string, EntryDatumSupplies["refs"][number]>();
	const addSelections = (
		entry: DatumEntry,
		choices?: ReadonlySet<Uuid>,
	): void => {
		for (const row of suppliedAtEntry(scope, entry, new Set()).refs) {
			if (
				row.ref.kind === "selected-case" ||
				(row.ref.kind === "form-selection" && choices?.has(row.ref.selection))
			)
				refs.set(datumRefKey(row.ref), row);
		}
	};
	const ancestors: Uuid[] = [];
	const seen = new Set<Uuid>([target.moduleUuid]);
	let parent = moduleParent(doc, target.moduleUuid);
	while (parent !== undefined && parent !== null && !seen.has(parent)) {
		seen.add(parent);
		ancestors.unshift(parent);
		parent = moduleParent(doc, parent);
	}
	for (const module of ancestors) {
		const forms = menuFormUuidsOf(doc, module);
		if (
			forms.length > 0 &&
			forms.every(
				(uuid) =>
					doc.forms[uuid] !== undefined &&
					CASE_LOADING_FORM_TYPES.has(doc.forms[uuid].type),
			)
		)
			addSelections({ kind: "form", module, form: forms[0] });
	}
	if (
		target.type === "form" &&
		routeContainsForm(doc, target.moduleUuid, target.formUuid)
	)
		addSelections(
			{
				kind: "form",
				module: target.moduleUuid,
				form: target.formUuid,
			},
			new Set(
				entrySelectionSettings(doc.forms[target.formUuid])
					?.filter((row) => row.source.kind === "choose")
					.map((row) => row.uuid),
			),
		);
	return { refs: [...refs.values()] };
}

/**
 * One selection an entry makes, in its session's order, with a key that is
 * equal for two selections exactly when they print one datum id. The id half
 * (`lib/commcare/formLinkProjection.ts::selectableDatums`, `::alignWithRootMenu`)
 * spells that id from two facts this key holds without spelling it: the
 * selection's place counted back from the entry's last selection (the
 * `parent_` prefixes, and whether it holds several cases), and the root
 * alignment, under which an aligned selection takes the root datum's id and
 * an unaligned one that collides with a root datum is renamed by its case
 * type. A root datum other than a selection never collides with one, and a
 * root with no forms aligns and renames nothing.
 */
export interface EntrySelection {
	readonly module: Uuid;
	readonly refs: readonly DatumRef[];
	readonly scalar: boolean;
	readonly key: string;
}

export function entrySelections(
	doc: EntrySelectionSource,
	entry: DatumEntry,
	// Automatic links compare allocated tags. Projections that help decide
	// whether a menu needs Advanced loads still use the ordinary list keys.
	implicitTags?: (form: Uuid, module: Uuid) => readonly string[] | undefined,
	visiting: ReadonlySet<Uuid> = new Set(),
): readonly EntrySelection[] {
	if (visiting.has(entry.module)) return [];
	const path = basicMenuSelectionPath(doc, entry.module);
	const chain = path.map((row) => row.detail);
	const alignment = rootSelectionAlignment(doc, entry);
	// Only a root's first form renames or aligns a child's datums; a form-less
	// root leaves every one under the child's own id (HQ's `add_parent_datums`).
	const parent =
		alignment.parentEntry?.kind !== "form"
			? []
			: entrySelections(
					doc,
					alignment.parentEntry,
					implicitTags,
					new Set([...visiting, entry.module]),
				);
	const parentKeys = new Set(parent.map((row) => row.key));
	const selections = selectionModules(doc, entry);
	const form = entry.kind === "form" ? doc.forms[entry.form] : undefined;
	const shared = form?.shadowOf;
	const content = shared && doc.forms[shared.form];
	const tagBySelection = new Map(
		content?.caseSelections?.map((row) => [row.uuid, row.tag]),
	);
	const authored = (
		form?.caseSelections ??
		shared?.selections.map((row) =>
			row.kind === "add"
				? row
				: {
						uuid: row.selection,
						source: row.source,
						tag: tagBySelection.get(row.selection),
					},
		)
	)?.filter((row) => row.source.kind === "choose");
	const contentOwner =
		content &&
		doc.moduleOrder.find((module) =>
			doc.formOrder[module]?.includes(content.uuid),
		);
	const inheritedKeys = new Map<Uuid, string>();
	if (content && !content.shadowOf && !content.caseSelections && contentOwner) {
		// A survey or registration can load the worker without asking for
		// any case from its menu. The worker then has the first tag.
		const original = selectionModules(doc, {
			kind: "form",
			module: contentOwner,
			form: content.uuid,
		});
		const tags = implicitTags?.(content.uuid, contentOwner);
		for (const [index, module] of original.entries()) {
			const tag = tags?.[index];
			const key = JSON.stringify(
				tag !== undefined
					? ["tag", tag]
					: [
							"chain",
							original.length - index - 1,
							caseSelectionCardinality(doc.modules[module]) === "single",
						],
			);
			inheritedKeys.set(implicitFormSelectionId(content.uuid, module), key);
		}
		const worker = tags?.[original.length];
		if (worker !== undefined)
			inheritedKeys.set(
				implicitFormSelectionId(content.uuid, "worker-record"),
				JSON.stringify(["tag", worker]),
			);
	}

	const tags =
		form && !authored && selections.length
			? implicitTags?.(form.uuid, entry.module)
			: undefined;
	return selections.flatMap((module, index) => {
		const choice = authored?.[index];
		const source = path.find((row) => row.detail === module)?.source ?? module;
		const mod =
			menuWithInheritedCaseSettings(doc, source) ?? doc.modules[source];
		// A batch can remove a list before retargeting its choice. It supplies
		// no selection in between. Keep each later choice's original index.
		if (!mod || !doc.modules[module]) return [];
		const scalar = caseSelectionCardinality(mod) === "single";
		const match = alignment.matches.find(
			(pair) =>
				pair.targetModuleUuid === module && pair.targetChoice === choice?.uuid,
		);
		const refs: DatumRef[] = choice
			? [{ kind: "form-selection", selection: choice.uuid }]
			: [];
		if (selections.indexOf(module) === selections.lastIndexOf(module))
			refs.push({ kind: "selected-case", module });
		if (source !== module && source !== match?.sourceModuleUuid)
			refs.push({ kind: "selected-case", module: source });
		if (match !== undefined && match.sourceModuleUuid !== module)
			refs.push({ kind: "selected-case", module: match.sourceModuleUuid });
		const aligned =
			match === undefined
				? undefined
				: parent.find(
						(row) =>
							row.module === match.sourceModuleUuid &&
							(!match.sourceChoice ||
								row.refs.some(
									(ref) =>
										ref.kind === "form-selection" &&
										ref.selection === match.sourceChoice,
								)),
					);
		const place = chain.length - 1 - chain.indexOf(module);
		const tag = choice?.tag ?? tags?.[index];
		const own =
			tag !== undefined
				? JSON.stringify(["tag", tag])
				: choice
					? (inheritedKeys.get(choice.uuid) ??
						JSON.stringify(["selection", choice.uuid]))
					: JSON.stringify(["chain", place, scalar]);
		const key =
			aligned !== undefined
				? aligned.key
				: parentKeys.has(own)
					? JSON.stringify(["renamed", place, scalar, mod?.caseType ?? ""])
					: own;
		return [{ module, refs, scalar, key }];
	});
}

/** The modules whose entries choose `moduleUuid`'s case before their own:
 * every module whose parent-selection chain passes through it. Their case
 * lists run in entries that hold `moduleUuid`'s choice. */
export function modulesSelectingThrough(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
): readonly Uuid[] {
	return selectingThroughOf(doc.modules).get(moduleUuid) ?? NO_MODULES;
}

const NO_MODULES: readonly Uuid[] = [];

/**
 * Every module's answer at once, from one walk of each module's chain: an
 * answer of the `modules` record (`answers.ts`), since a chain reads only
 * the menus. A chain never holds its own module, and holds each module once,
 * so a module is listed under each module of its chain once, in the record's
 * key order.
 */
const selectingThroughOf = partAnswer(
	"modules selecting through",
	(modules: BlueprintDoc["modules"]) => {
		const byModule = new Map<Uuid, Uuid[]>();
		for (const uuid of Object.keys(modules) as Uuid[])
			for (const through of parentSelectionChain({ modules }, uuid)) {
				const listed = byModule.get(through);
				if (listed === undefined) byModule.set(through, [uuid]);
				else listed.push(uuid);
			}
		return byModule;
	},
);

/** The entry that stands for every entry of `moduleUuid` that selects its
 * case: they share one selection chain and one root alignment, so one is
 * enough. None when the module has neither a case-loading form nor a case
 * list of its own. */
function selectingEntry(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
): DatumEntry | undefined {
	const mod = menuWithInheritedCaseSettings(doc, moduleUuid);
	if (mod?.caseType === undefined) return undefined;
	const form = menuFormUuidsOf(doc, moduleUuid).find((uuid) => {
		const candidate = doc.forms[uuid];
		return (
			candidate !== undefined && CASE_LOADING_FORM_TYPES.has(candidate.type)
		);
	});
	if (form !== undefined) return { kind: "form", module: moduleUuid, form };
	return moduleHasCaseListMenuItem(mod)
		? { kind: "browse", module: moduleUuid }
		: undefined;
}

/**
 * The set at a module's case list step (its `case-list` and `search`
 * points): the selections every entry whose session reaches the module's
 * list makes before the module's own selection. Those entries are the
 * module's own entries that select its case and the entries of every module
 * that selects through it as a parent. The
 * filter, the detail and the remote request are each one text per module,
 * so a selection one of them supplies at another datum id, or not at all,
 * is in `differs` rather than `refs`.
 */
function caseListStepSupplies(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
): EntryDatumSupplies {
	const reaching = [moduleUuid, ...modulesSelectingThrough(doc, moduleUuid)];
	const befores = reaching.flatMap((module) => {
		const entry = selectingEntry(doc, module);
		if (entry === undefined) return [];
		const selections = entrySelections(doc, entry);
		const own = selections.findIndex((row) => row.module === moduleUuid);
		return own < 0 ? [] : [{ module, rows: selections.slice(0, own) }];
	});
	const [primary, ...others] = befores;
	if (primary === undefined) return EMPTY_SUPPLIES;
	const refs: { ref: DatumRef; scalar: boolean }[] = [];
	const differs: { ref: DatumRef; module: Uuid }[] = [];
	for (const row of primary.rows)
		for (const ref of row.refs) {
			const elsewhere = others.find(
				(other) =>
					!other.rows.some(
						(candidate) =>
							candidate.key === row.key &&
							candidate.refs.some(
								(held) => datumRefKey(held) === datumRefKey(ref),
							),
					),
			);
			if (elsewhere === undefined) refs.push({ ref, scalar: row.scalar });
			else differs.push({ ref, module: elsewhere.module });
		}
	// A completed inline query leaves a named answer instance behind at
	// the next query. Standalone requests return through a fresh entry.
	const queryModules = ({ rows }: typeof primary) => {
		const modules = rows
			.map(({ module }) => module)
			.filter((module) => moduleFormsReadSearch(doc.modules[module]));
		const counts = new Map<string, number>();
		for (const module of modules) {
			const name = doc.modules[module].searchResultsName ?? "inline";
			counts.set(name, (counts.get(name) ?? 0) + 1);
		}
		return modules.filter(
			(module) =>
				counts.get(doc.modules[module].searchResultsName ?? "inline") === 1,
		);
	};
	const otherQueries = others.map(queryModules);
	const searchResultModules = queryModules(primary).filter((module) =>
		otherQueries.every((queries) => queries.includes(module)),
	);
	return {
		refs,
		...(differs.length && { differs }),
		...(searchResultModules.length && { searchResultModules }),
	};
}

/** A form slot is shared by its routes. Publish writes it once, so a source
 * reference must identify a value of the same shape everywhere it can run. */
export function sharedFormDatumSupplies(
	doc: BlueprintDoc,
	point: Extract<EntryDatumPoint, { kind: "form" | "form-menu" }>,
	prepared?: FormStructure,
): EntryDatumSupplies {
	const primary = entryDatumSupplies(doc, point, prepared);
	const routes = formRouteUuids(doc, point.module, point.form).slice(1);
	if (!routes.length) return primary;
	const others = routes.map((module) =>
		entryDatumSupplies(doc, { ...point, module }, prepared),
	);
	const refs = primary.refs.filter(({ ref, scalar }) =>
		others.every((other) =>
			other.refs.some(
				(candidate) =>
					datumRefKey(candidate.ref) === datumRefKey(ref) &&
					candidate.scalar === scalar,
			),
		),
	);
	const results = primary.searchResults;
	return {
		refs,
		...(results &&
			others.every(
				(other) => other.searchResults?.module === results.module,
			) && { searchResults: results }),
	};
}

/** Domain identities available at the evaluating slot, without session names. */
export function entryDatumSupplies(
	doc: BlueprintDoc,
	point: EntryDatumPoint,
	prepared?: FormStructure,
): EntryDatumSupplies {
	// At a form entry the prepared structure supplies only its type.
	// An unchanged type resolves through the saved entry even during inference.
	return prepared === undefined ||
		(point.kind === "form" &&
			(point.form !== prepared.formUuid ||
				doc.forms[point.form]?.type === prepared.type))
		? suppliesAt(doc, point)
		: deriveEntryDatumSupplies(doc, point, prepared);
}

/** One answer per document and point (`answers.ts`). */
const suppliesAt = documentAnswerBy(
	"entry datum supplies",
	(point: EntryDatumPoint) => [
		point.kind,
		point.module,
		"form" in point ? point.form : undefined,
	],
	(doc, point) => deriveEntryDatumSupplies(doc, point, undefined),
);

function deriveEntryDatumSupplies(
	doc: BlueprintDoc,
	point: EntryDatumPoint,
	prepared: FormStructure | undefined,
): EntryDatumSupplies {
	let result: EntryDatumSupplies = EMPTY_SUPPLIES;
	if (point.kind === "form") {
		result = suppliedAtEntry(documentScope(doc), point, new Set(), prepared);
	} else if (point.kind === "form-menu") {
		// A case is chosen before the form is listed only where the screen
		// that lists it chooses one first, which every entry there decides.
		if (
			screenChoosesCaseFirst(doc, menuScreenOf(doc, point.module), prepared)
		) {
			const entry = suppliedAtEntry(
				documentScope(doc),
				{ ...point, kind: "form" },
				new Set(),
				prepared,
			);
			result = {
				refs: entry.refs.filter(({ ref }) => ref.kind === "selected-case"),
			};
		}
	} else result = caseListStepSupplies(doc, point.module);
	return result;
}

/** A Details screen observes the selection and its inline query. The case
 * steps preceding it have the same entry alignment as this menu's list. */
export function detailEntrySupplies(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
): EntryDatumSupplies {
	const earlier = entryDatumSupplies(doc, {
		kind: "case-list",
		module: moduleUuid,
	});
	const module = doc.modules[moduleUuid];
	return module &&
		!menuEmittedAdvanced(doc, moduleUuid) &&
		moduleFormsReadSearch(module)
		? { ...earlier, searchResults: { module: moduleUuid } }
		: earlier;
}
