/**
 * Dependency footprints for validity-preserving Builder commits.
 *
 * The Blueprint store contains a valid snapshot. For a mutation family whose
 * writes are confined to one known form or module, the scoped validator can
 * re-check that complete footprint while still running every app-wide and
 * lookup rule. The scoped-run equivalence then proves the untouched portion
 * remains valid. Unknown, cross-scope, or structurally ambiguous mutations
 * return `undefined` and take the absolute whole-document gate.
 *
 * Expression inference is document-wide: a Hidden Value's type, a case
 * operation's write opinion and every effective case-property type are one
 * fixpoint over all forms, so an edit in one form can move a verdict in any
 * other form or module through it. A batch keeps its footprint only while
 * `inferenceFingerprint` is the same before and after it. Any change to an
 * inferred type takes the absolute gate.
 *
 * The fingerprint also tracks the parent link each case read follows.
 * A question edit can let a case change clear a link another form reads
 * even when every inferred type stays the same.
 *
 * A menu's kind, ordinary or advanced, is document-wide in the same way: it
 * decides where every form of the menu keeps its case changes and the
 * session values every link into the menu reads. The commit gate takes the
 * absolute gate for any batch whose candidate emits some menu as another
 * kind (`commitVerdicts.ts`, through `lib/commcare/moduleKind.ts`), whatever
 * edit did it. Which creates a form's links carry also decides the session
 * values that form's entry gives, which links from other forms read, so an
 * edit that can change them takes it here: a held kind, a form's links, and
 * in a form with links an operation added, removed or reordered, or an
 * operation's links, repeat and target.
 *
 * Whether a screen asks for a case before its forms reads every module that
 * lists forms there (`lib/domain/menuScreens.ts::screenChoosesCaseFirst`), so
 * one menu's edit can move a verdict in another menu on the same screen.
 * Turning a menu's forms in the menu above on or off changes which screen
 * lists what and takes the absolute gate; every other footprint grows by the
 * modules that share a touched module's screen, before and after the batch,
 * with their forms.
 *
 * Whether every form listed from a menu above opens one chosen case
 * (`lib/domain/menuScreens.ts::firstMenuOpensOneCase`) is document-wide too:
 * the after-submit destinations of every submenu under a menu above, and
 * every frame built through the first menu, read it. A batch that turns it
 * takes the absolute gate, whatever edit did it.
 *
 * Search button conditions and calculated choices can depend on the fixture
 * declarations of a shared entry, so their menus join every footprint.
 */

import { formHoldsPlacement } from "@/lib/doc/heldIdentity";
import { findContainingForm } from "@/lib/doc/mutations/helpers";
import type { BlueprintDoc, Mutation, Uuid } from "@/lib/doc/types";
import {
	afterEmptySearchRegistrationFormOf,
	dormantRegistrationMedia,
	effectiveCaseSearchConfig,
	firstMenuOpensOneCase,
	formLinkEntries,
	menuScreenContributors,
	menuScreenOf,
	orderedCaseOperations,
} from "@/lib/domain";
import { partsAnswer } from "@/lib/domain/answers";
import {
	automaticCarriedTypes,
	caseLinkEntriesOf,
	savedWriteTypesDependOnLayout,
} from "@/lib/domain/caseLinkOwners";
import { caseListLookupCountSource } from "@/lib/domain/caseListLookupCount";
import { modulesSelectingThrough } from "@/lib/domain/entryDatumSupplies";
import { inferenceFingerprint } from "@/lib/domain/expression/inference";
import { firstOrderedModuleListingForm } from "@/lib/domain/formMembership";
import { formRouteUuids } from "@/lib/domain/listedForms";
import { childModuleUuids, moduleParent } from "@/lib/domain/moduleHierarchy";
import { declaresAndroid } from "@/lib/domain/platforms";

/** Structural twin of the validator scope kept on the domain side of the
 * CommCare boundary. `commitVerdicts` is the allowlisted adapter that passes
 * this footprint into the validator. */
export interface IncrementalValidationScope {
	readonly moduleUuids?: ReadonlySet<Uuid>;
	readonly formUuids?: ReadonlySet<Uuid>;
}

interface MutableScope {
	readonly moduleUuids: Set<Uuid>;
	readonly formUuids: Set<Uuid>;
	readonly editedForms: Set<Uuid>;
}

function addAllModuleRules(doc: BlueprintDoc, scope: MutableScope): void {
	for (const moduleUuid of doc.moduleOrder) scope.moduleUuids.add(moduleUuid);
}

/** Case-operation expression types are derived against the app-wide writer
 * catalog. Retargeting one ordinary field can therefore add a type opinion to
 * an operation in another form even though that form's own entity is
 * unchanged. Re-run exactly the forms that own operations; forms without an
 * operation cannot produce a case-operation finding. */
function addCaseOperationForms(doc: BlueprintDoc, scope: MutableScope): void {
	for (const form of Object.values(doc.forms)) {
		if (orderedCaseOperations(form).length > 0) scope.formUuids.add(form.uuid);
	}
}

function owningModule(doc: BlueprintDoc, formUuid: Uuid): Uuid | undefined {
	return firstOrderedModuleListingForm(doc, formUuid) as Uuid | undefined;
}

/** Each link checks the actions of its source and destination menus, including
 * their parent and parent-case menus (moduleFrameActionsBuildable). A shared
 * form can contribute through every entry, on every menu listing that entry.
 * A field edit leaves those edges alone. Follow them backwards once per batch
 * to find the sources whose frames can read the changed questions. */
const frameReaders = partsAnswer(
	"menu frame readers",
	{ modules: true, forms: true, formOrder: true },
	(doc: Pick<BlueprintDoc, "modules" | "forms" | "formOrder">) => {
		const children = new Map<Uuid, Set<Uuid>>();
		const sources = new Map<Uuid, Set<Uuid>>();
		const menus = new Map<Uuid, Set<Uuid>>();
		function add(index: Map<Uuid, Set<Uuid>>, key: Uuid, value: Uuid) {
			const bucket = index.get(key);
			if (bucket) bucket.add(value);
			else index.set(key, new Set([value]));
		}
		for (const menu of Object.values(doc.modules)) {
			for (const parent of [menu.parentModuleUuid, menu.parentCaseModuleUuid])
				if (parent) add(children, parent, menu.uuid);
			for (const id of doc.formOrder[menu.uuid] ?? []) {
				const form = doc.forms[id];
				if (!form) continue;
				const routes = formRouteUuids(doc, menu.uuid, id);
				for (const route of routes)
					add(menus, form.shadowOf?.form ?? id, route);
				const links = formLinkEntries(form);
				if (!links.length) continue;
				for (const route of routes) add(sources, route, id);
				for (const { link } of links)
					if (link.target.type !== "this-form")
						add(sources, link.target.moduleUuid, id);
			}
		}
		return { menus, sources, children };
	},
);

function addFieldLinkReaders(doc: BlueprintDoc, scope: MutableScope): void {
	if (!scope.editedForms.size) return;
	const { menus, sources, children } = frameReaders(doc);
	const affected = new Set<Uuid>();
	for (const form of scope.editedForms)
		for (const menu of menus.get(form) ?? []) affected.add(menu);
	// Set iteration also visits the children added on the way.
	for (const menu of affected) {
		for (const child of children.get(menu) ?? []) affected.add(child);
		for (const source of sources.get(menu) ?? []) scope.formUuids.add(source);
	}
}

/** Changes to menu selections, searches and case operations can change the
 * frames themselves. Keep the broader source check for those. */
function addFormLinkSources(doc: BlueprintDoc, scope: MutableScope): void {
	for (const form of Object.values(doc.forms)) {
		if (formLinkEntries(form).length > 0) scope.formUuids.add(form.uuid);
	}
}

/** Selection changes alter four bounded validator dependencies: the edited
 * module's own topology, its direct parent's child-consumer topology, every
 * form the edited module owns, and every source form whose link may target the
 * edited module. The document snapshot is valid before the edit, so any
 * missing structural owner makes the footprint unprovable and falls back to
 * the absolute gate. */
function addCaseSelectionDependencies(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	scope: MutableScope,
): boolean {
	const module = doc.modules[moduleUuid];
	if (module === undefined) return false;

	scope.moduleUuids.add(moduleUuid);
	if (module.parentModuleUuid !== undefined) {
		if (doc.modules[module.parentModuleUuid] === undefined) return false;
		scope.moduleUuids.add(module.parentModuleUuid);
	}

	for (const formUuid of doc.formOrder[moduleUuid] ?? []) {
		if (doc.forms[formUuid] === undefined) return false;
		scope.formUuids.add(formUuid);
	}
	/* A case list, a search or a form menu that reads the case chosen in this
	 * module runs in a module that chooses through it, or in a menu nested
	 * under it whose selections align with its own: a switch
	 * to several cases refuses those reads, so their rules must run. */
	const readers = new Set<Uuid>(modulesSelectingThrough(doc, moduleUuid));
	for (let grew = true; grew; ) {
		grew = false;
		for (const candidate of Object.keys(doc.modules) as Uuid[]) {
			const parent = moduleParent(doc, candidate);
			if (
				!readers.has(candidate) &&
				parent !== undefined &&
				parent !== null &&
				(parent === moduleUuid || readers.has(parent))
			) {
				readers.add(candidate);
				grew = true;
			}
		}
	}
	for (const reader of readers) {
		scope.moduleUuids.add(reader);
		for (const formUuid of doc.formOrder[reader] ?? [])
			scope.formUuids.add(formUuid);
	}
	addFormLinkSources(doc, scope);
	return true;
}

function addFieldForm(
	doc: BlueprintDoc,
	fieldUuid: Uuid,
	scope: MutableScope,
): boolean {
	const formUuid = findContainingForm(doc, fieldUuid);
	if (formUuid === undefined) return false;
	scope.formUuids.add(formUuid);
	/* A held placement's rules read the whole form and its module, and a
	 * field edit can strand a hold, so a form that holds one takes its
	 * module's scope. A form that holds none keeps its own. */
	if (formHoldsPlacement(doc, formUuid)) {
		const moduleUuid = owningModule(doc, formUuid);
		if (moduleUuid === undefined) return false;
		addWholeModule(doc, moduleUuid, scope);
	}
	scope.editedForms.add(formUuid);
	return true;
}

/** The whole-module scope: the module's rules and every form of it. */
function addWholeModule(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	scope: MutableScope,
): void {
	scope.moduleUuids.add(moduleUuid);
	for (const formUuid of doc.formOrder[moduleUuid] ?? [])
		scope.formUuids.add(formUuid);
}

/** Every form in a module can read its Search: the forms of a menu whose
 * forms read the search read what it found, and its case list registration
 * form reads the Search fields. A Search edit can withdraw that supply, so each of those forms'
 * own rules must run, and so must every link source, whose target's frame
 * the Search shapes. */
function addModuleSearchReaders(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	scope: MutableScope,
): void {
	scope.moduleUuids.add(moduleUuid);
	for (const formUuid of doc.formOrder[moduleUuid] ?? [])
		scope.formUuids.add(formUuid);
	addFormLinkSources(doc, scope);
}

/** Whether an edit of an existing case operation can change which creates
 *  its form's links carry: a create's place among the form's new cases (a
 *  reorder), its links, its repeat, or its target (a key in `idFrom`). */
function changesCarriedCreates(
	patch: Extract<Mutation, { kind: "updateForm" }>["caseOperationPatch"],
): boolean {
	if (patch === undefined) return false;
	switch (patch.operation) {
		case "move":
		case "add-link":
		case "update-link":
		case "remove-link":
		case "move-link":
			return true;
		case "update":
			return (
				Object.hasOwn(patch.patch, "forEach") ||
				Object.hasOwn(patch.patch, "target")
			);
		default:
			return false;
	}
}

/** A saved answer can land on the type Android carried into a form before
 * a later guard restores its declared type. The final links in the inference
 * fingerprint can stay identical. Compare each choice separately, including
 * a shared entry's replacements and cases passed through several forms. */
function carriedTypesChanged(
	doc: BlueprintDoc,
	nextDoc: BlueprintDoc,
	entry: Uuid,
): boolean {
	const before = automaticCarriedTypes(doc, entry);
	const after = automaticCarriedTypes(nextDoc, entry);
	if (before === after) return false;
	if (!before || !after || before.size !== after.size) return true;
	for (const [choice, types] of before) {
		const current = after.get(choice);
		if (!current || current.size !== types.size) return true;
		for (const type of types) if (!current.has(type)) return true;
	}
	return false;
}

/** Return the exact validator footprint for a conservatively safe batch.
 * `doc` is the valid snapshot the batch applies to and `nextDoc` the
 * candidate it produces. */
export function incrementalValidationScope(
	doc: BlueprintDoc,
	mutations: readonly Mutation[],
	nextDoc: BlueprintDoc,
): IncrementalValidationScope | undefined {
	const scope = mutationFootprint(doc, mutations, nextDoc);
	if (scope === undefined) return undefined;
	// A saved Register file can be the only ordinary file that supplies a
	// translated icon or spoken label on any other menu or form. A tile
	// change can withdraw the same file as a grouped history step.
	for (const uuid of scope.moduleUuids) {
		const before = dormantRegistrationMedia(doc.modules[uuid], doc.forms);
		const after = dormantRegistrationMedia(
			nextDoc.modules[uuid],
			nextDoc.forms,
		);
		if (before?.filesByCode !== after?.filesByCode) return undefined;
	}
	if (
		nextDoc !== doc &&
		(inferenceFingerprint(doc) !== inferenceFingerprint(nextDoc) ||
			firstMenuOpensOneCase(doc) !== firstMenuOpensOneCase(nextDoc))
	)
		return undefined;
	addFieldLinkReaders(doc, scope);
	addScreenContributors(doc, nextDoc, scope);
	addSearchInstanceConsumers(nextDoc, scope);
	const entriesChanged =
		doc.modules !== nextDoc.modules ||
		doc.moduleOrder !== nextDoc.moduleOrder ||
		doc.forms !== nextDoc.forms ||
		doc.formOrder !== nextDoc.formOrder;
	const checkCarry =
		declaresAndroid(nextDoc) &&
		(entriesChanged ||
			doc.fields !== nextDoc.fields ||
			doc.fieldOrder !== nextDoc.fieldOrder);
	if (entriesChanged || checkCarry) {
		for (const form of Object.values(nextDoc.forms)) {
			if (scope.formUuids.has(form.uuid)) continue;
			// A menu mirror or an incoming form link can withdraw a lookup count
			// from a form elsewhere in the document.
			if (
				entriesChanged &&
				caseListLookupCountSource(doc, form.uuid) !==
					caseListLookupCountSource(nextDoc, form.uuid)
			) {
				scope.formUuids.add(form.uuid);
				continue;
			}
			// A carried case can receive an answer even without an index.
			const operations = form.caseOperations;
			if (
				checkCarry &&
				operations?.some((op) => op.writes?.length) &&
				savedWriteTypesDependOnLayout(nextDoc, form.uuid, operations) &&
				caseLinkEntriesOf(nextDoc, form.uuid).some((entry) =>
					carriedTypesChanged(doc, nextDoc, entry),
				)
			)
				scope.formUuids.add(form.uuid);
		}
	}
	// A parent edit changes every entry that opens its questions or runs its writes.
	for (const entry of Object.values(nextDoc.forms)) {
		if (entry.shadowOf && scope.formUuids.has(entry.shadowOf.form))
			scope.formUuids.add(entry.uuid);
	}
	return {
		...(scope.moduleUuids.size > 0 && { moduleUuids: scope.moduleUuids }),
		...(scope.formUuids.size > 0 && { formUuids: scope.formUuids }),
	};
}

/** Each touched module's screen, before and after the batch: where another
 *  module lists its forms there too, every such module and its forms join
 *  the footprint, since the screen's case-first answer reads them all. A
 *  screen only the touched module lists on is that module's own answer,
 *  which the footprint already covers. */
/** A Search button condition that reads the worker, the session or a table is
 *  admitted only where every entry that shows its list declares what it
 *  reads (`suite/case-search/buttonCondition.ts::searchButtonUndeclaredInstances`),
 *  and that reads the whole app: each form's after-submit and display
 *  condition, each menu's selection and the filters of the menus it selects
 *  through, the list's columns. A calculated choice projection can depend on
 *  a fixture that another part of the same generated entry loads. Both
 *  consumers re-run their module rules when any entry can change. */
function addSearchInstanceConsumers(
	nextDoc: BlueprintDoc,
	scope: MutableScope,
): void {
	for (const moduleUuid of nextDoc.moduleOrder) {
		const module = nextDoc.modules[moduleUuid];
		if (
			module !== undefined &&
			(effectiveCaseSearchConfig(module)?.searchButtonDisplayCondition !==
				undefined ||
				module.caseListConfig?.searchInputs.some(
					(input) => "options" in input && input.options.kind === "query",
				))
		)
			scope.moduleUuids.add(moduleUuid);
	}
}

function addScreenContributors(
	doc: BlueprintDoc,
	nextDoc: BlueprintDoc,
	scope: MutableScope,
): void {
	for (const moduleUuid of [...scope.moduleUuids]) {
		for (const side of [doc, nextDoc]) {
			if (side.modules[moduleUuid] === undefined) continue;
			const contributors = menuScreenContributors(
				side,
				menuScreenOf(side, moduleUuid),
			);
			if (contributors.length < 2) continue;
			for (const contributor of contributors) {
				if (nextDoc.modules[contributor] === undefined) continue;
				addWholeModule(nextDoc, contributor, scope);
			}
		}
	}
}

function mutationFootprint(
	doc: BlueprintDoc,
	mutations: readonly Mutation[],
	nextDoc: BlueprintDoc,
): MutableScope | undefined {
	if (mutations.length === 0) return undefined;
	const hasMixedRecordLists = Object.values(doc.modules).some(
		(menu) =>
			menu.caseListConfig?.additionalCaseTypes?.length ||
			effectiveCaseSearchConfig(menu)?.searchOnClear === "inactive" ||
			menu.caseListConfig?.searchInputs.some(
				(input) => input.startingValueInactive === true,
			),
	);
	const scope: MutableScope = {
		moduleUuids: new Set(),
		formUuids: new Set(),
		editedForms: new Set(),
	};

	for (const mutation of mutations) {
		switch (mutation.kind) {
			/* A single fresh leaf with plain wording introduces no reads, case
			 * writes or containers. Existing references are by identity, so
			 * sibling order, names and layout need the same readers as a field
			 * edit. Resolve its owner on the candidate. If closing the batch
			 * rebased held groups, changed write marks or normalized other
			 * state, the leaf alone no longer describes the edit. */
			case "addField": {
				const { field } = mutation;
				if (
					mutations.length !== 1 ||
					(field.kind !== "text" && field.kind !== "int") ||
					Object.keys(field).some(
						(key) => !["uuid", "kind", "id", "label"].includes(key),
					) ||
					field.label?.parts.some((part) => part.kind !== "text") ||
					doc.fields[field.uuid] !== undefined ||
					nextDoc.fieldParent[field.uuid] !== mutation.parentUuid ||
					doc.forms !== nextDoc.forms ||
					doc.modules !== nextDoc.modules ||
					doc.appSettings !== nextDoc.appSettings ||
					doc.localization !== nextDoc.localization ||
					!addFieldForm(nextDoc, field.uuid, scope)
				)
					return undefined;
				break;
			}
			/* A field scalar or option edit can alter field/form/deep findings in
			 * its containing form. Cross-form writer/type/translation and lookup
			 * constraints are app-wide or lookup rules, which always run. */
			case "updateField":
				if (!addFieldForm(doc, mutation.uuid, scope)) return undefined;
				break;
			case "setFieldMedia":
				if (!addFieldForm(doc, mutation.fieldUuid, scope)) {
					return undefined;
				}
				break;
			case "addOption":
			case "updateOption":
			case "removeOption":
			case "moveOption":
				if (!addFieldForm(doc, mutation.fieldUuid, scope)) return undefined;
				break;

			/* These collections are owned wholly by one module. */
			case "addCalculatedSort":
			case "updateCalculatedSort":
			case "removeCalculatedSort":
			case "addColumn":
			case "updateColumn":
			case "removeColumn":
			case "moveColumn":
			case "moveSearchInput":
				scope.moduleUuids.add(mutation.moduleUuid);
				break;
			/* A case list registration form reads the module's Search fields by
			 * identity: an input's kind types every read of it there, and
			 * removing one can leave a dangling read on that form. */
			case "updateSearchInput":
			case "addSearchInput":
			case "removeSearchInput": {
				if (hasMixedRecordLists) return undefined;
				scope.moduleUuids.add(mutation.moduleUuid);
				const registrationForm = afterEmptySearchRegistrationFormOf(
					doc,
					mutation.moduleUuid,
				);
				if (registrationForm !== undefined)
					scope.formUuids.add(registrationForm);
				break;
			}
			case "setCaseListMeta":
				// A companion result can share a native slot with a form's
				// opening value through any of its menu routes.
				if (Object.hasOwn(mutation.patch, "deviceLookup")) return undefined;
				if (
					Object.hasOwn(mutation.patch, "additionalCaseTypes") ||
					(hasMixedRecordLists &&
						(Object.hasOwn(mutation.patch, "searchFilters") ||
							Object.hasOwn(mutation.patch, "searchCondition")))
				)
					return undefined;
				if (
					Object.hasOwn(mutation.patch, "selection") &&
					!addCaseSelectionDependencies(doc, mutation.uuid, scope)
				) {
					return undefined;
				}
				if (!Object.hasOwn(mutation.patch, "selection")) {
					scope.moduleUuids.add(mutation.uuid);
				}
				break;
			case "setModuleMedia":
				scope.moduleUuids.add(mutation.uuid);
				break;
			/* Whether the menu lists its case list is read by the module's own
			 * rules (`NO_FORMS_OR_CASE_LIST`), by its child modules' parent
			 * rules, by the destinations its forms are offered (a bare case
			 * list), and by the session an entry through the list supplies,
			 * which links into the module read. */
			case "setCaseListMenuItem": {
				if (doc.modules[mutation.uuid] === undefined) return undefined;
				addWholeModule(doc, mutation.uuid, scope);
				for (const child of childModuleUuids(doc, mutation.uuid))
					addWholeModule(doc, child, scope);
				addFormLinkSources(doc, scope);
				break;
			}
			case "renameModule":
				scope.moduleUuids.add(mutation.uuid);
				break;
			case "updateModule": {
				/* Showing a menu's forms in the menu above, or giving it its own
				 * screen again, moves its forms, its case list entry and its
				 * submenus to another screen, which every screen's case-first
				 * answer, every link and entry point into it, and the first
				 * menu's shared case read. */
				if (
					Object.hasOwn(mutation.patch, "formsInMenuAbove") ||
					Object.hasOwn(mutation.patch, "formsFromMenu") ||
					Object.hasOwn(mutation.patch, "menuLayout") ||
					mutation.listedForm
				)
					return undefined;
				/* A module case-type/mode change alters the session requirements seen
				 * by form links elsewhere in the app. Turning Forms read the search
				 * on or off gives or takes its search instance from a submenu or a
				 * parent-select child, whose own rules must run, and the platform
				 * rule reads it; it rewrites its forms' after-submit destinations
				 * too. Naming a case list registration form moves a form on or off
				 * the menu, which the module's structural rules and every link
				 * targeting the form read. All other module settings own only this
				 * module's rules. */
				if (
					Object.hasOwn(mutation.patch, "caseType") ||
					Object.hasOwn(mutation.patch, "parentCaseModuleUuid") ||
					Object.hasOwn(mutation.patch, "searchResultsName") ||
					Object.hasOwn(mutation.patch, "caseListRegistrationForm") ||
					(mutation.caseSearchConfigPatch !== undefined &&
						Object.hasOwn(mutation.caseSearchConfigPatch, "formsReadSearch"))
				) {
					return undefined;
				}
				scope.moduleUuids.add(mutation.uuid);
				/* Any other Search change, a patch or a semantic operation, can
				 * take away the search results or the Search answers a form in
				 * the module reads; those forms' own rules must run. */
				if (
					mutation.caseSearchConfigPatch !== undefined ||
					mutation.caseSearchConfigOperation !== undefined
				) {
					if (hasMixedRecordLists) return undefined;
					addModuleSearchReaders(doc, mutation.uuid, scope);
				}
				break;
			}

			case "setFormMedia":
				if (mutation.registrationOf)
					scope.moduleUuids.add(mutation.registrationOf);
				else scope.formUuids.add(mutation.uuid);
				// An ordinary form image may package a translated icon on a
				// different menu. Revalidate every translated menu icon.
				for (const uuid of doc.moduleOrder)
					if (
						Object.values(doc.modules[uuid]?.mediaByLanguage ?? {}).some(
							(files) => files.iconOverride !== undefined,
						)
					)
						scope.moduleUuids.add(uuid);
				break;
			case "renameForm":
				scope.formUuids.add(mutation.uuid);
				break;
			case "updateForm": {
				// A form's first or last explicit supply can change the whole menu's emitted kind
				// and the aligned entries of child menus, links and display conditions.
				if (mutation.entryChange) return undefined;
				/* A type change moves the form between the case-loading and the
				 * other forms, which decides whether its module lands on its case
				 * list (`isCaseFirstModule`), what a child menu selecting through it
				 * reads, and the action inventory links elsewhere consume. It takes
				 * the whole-document gate. */
				if (Object.hasOwn(mutation.patch, "type")) {
					return undefined;
				}
				/* Which creates a form's links carry decides where the form keeps
				 * them and the session values its entry gives them, which links
				 * from other forms read: in a form with links, an operation
				 * added, removed, reordered, or given other links, another
				 * repeat or another target. */
				if (
					(doc.forms[mutation.uuid]?.formLinks?.length ?? 0) > 0 &&
					(mutation.caseOperationChange !== undefined ||
						(mutation.caseOperationPatch !== undefined &&
							changesCarriedCreates(mutation.caseOperationPatch)))
				) {
					return undefined;
				}
				const moduleUuid = owningModule(doc, mutation.uuid);
				if (moduleUuid === undefined) return undefined;
				/* A case change, or the form's open or close condition, decides
				 * where its form's case changes are placed, which reads the whole
				 * form and its module, so the module and every form
				 * in it re-run. Operation writes declare and type case properties
				 * that case-list rules in any module and operations in any form
				 * read, and the action inventory reaches links whose findings sit
				 * on other forms. Other form settings are confined to this form. */
				if (
					mutation.caseOperationChange !== undefined ||
					mutation.caseOperationPatch !== undefined ||
					Object.hasOwn(mutation.patch, "openCondition") ||
					Object.hasOwn(mutation.patch, "closeCondition")
				) {
					addWholeModule(doc, moduleUuid, scope);
					if (
						mutation.caseOperationChange !== undefined ||
						mutation.caseOperationPatch !== undefined
					) {
						addAllModuleRules(doc, scope);
						addCaseOperationForms(doc, scope);
					}
					addFormLinkSources(doc, scope);
				}
				scope.formUuids.add(mutation.uuid);
				break;
			}
			/* A form's links decide which of its creates they carry, and so its
			 * menu's kind (`lib/commcare/moduleKind.ts`), which moves every form
			 * of the menu and every link into it. */
			case "addFormLink":
			case "updateFormLink":
			case "removeFormLink":
			case "moveFormLink":
				return undefined;
			/* An otherwise link carries creates as a destination does, so a
			 * change that holds a link on either side takes the whole-document
			 * gate with the four link kinds. A built-in otherwise changes only
			 * where its own form goes. A later change of the menu's shape moves
			 * it to the nearest destination still offered in the same reducer
			 * step (`mutations/modules.ts::reconcilePostSubmitWithMenuShape`). */
			case "setFormOtherwise": {
				const form = doc.forms[mutation.formUuid];
				if (form === undefined) return undefined;
				if (
					form.otherwise?.kind === "link" ||
					mutation.otherwise?.kind === "link"
				) {
					return undefined;
				}
				scope.formUuids.add(mutation.formUuid);
				break;
			}
			/* A held placement decides where its form's case changes are
			 * placed, which reads the whole form and its module,
			 * so the module of each target's form re-runs. */
			case "holdPlacements":
				for (const hold of mutation.holds) {
					/* A menu's held kind decides its kind, which moves every form
					 * of it and every link into it. */
					if (hold.target === "module-kind") return undefined;
					/* Where a basic form keeps its starting values decides
					 * whether its menu emits advanced, as a held kind does. */
					if (hold.target === "basic-opening") return undefined;
					const formUuid =
						hold.target === "query-repeat"
							? findContainingForm(doc, hold.fieldUuid)
							: hold.formUuid;
					const moduleUuid =
						formUuid === undefined ? undefined : owningModule(doc, formUuid);
					if (moduleUuid === undefined) return undefined;
					addWholeModule(doc, moduleUuid, scope);
				}
				break;

			/* The app's name and logo have no module or form dependency. */
			case "setAppName":
			case "setAppLogo":
				break;
			/* The platform declaration affects every slot. Automatic location
			 * can supply a node to any form, even one with no case writers.
			 * The two home-screen switches are read by no rule. */
			case "setAppSettings":
				if (
					mutation.settings.runsOnlyOn !== undefined ||
					mutation.settings.captureLocation !== undefined ||
					mutation.settings.projectSearch ||
					mutation.settings.installationProfile !== undefined
				)
					return undefined;
				break;

			default:
				return undefined;
		}
	}

	return scope;
}
