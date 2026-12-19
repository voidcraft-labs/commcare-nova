// lib/doc/scaffolds.ts
//
// Pure `Mutation[]` builders for the builder's in-tree "add module / add form"
// affordances. They are the UI twin of the SA's `lib/agent/blueprintHelpers.ts`
// + `createModule` / `createForm` tools: every creation lands the entity TOGETHER
// with the minimal contents that make it valid, so the whole batch passes the
// commit gate (`mutationCommitVerdict`) as one candidate. Valid-by-construction
// forbids an empty shell — a lone `addModule` (of ANY kind) introduces
// `NO_FORMS_OR_CASE_LIST` (a module needs a form or a case list), a case-managing
// one adds `MISSING_CASE_LIST_COLUMNS`, and a lone `addForm` introduces
// `EMPTY_FORM` — so the defaults below aren't cosmetic, they're what keeps
// creation alive under the gate.
//
// The reducer applies a batch sequentially, so an `addForm` that names the
// module the same batch just added resolves against the live draft — the same
// shape the SA emits. uuids are minted here so the caller can navigate to the
// new entity after the gated commit.

import { freeze } from "immer";
import { v4 as uuidv4 } from "uuid";
import { anchorForIndex } from "@/lib/doc/mutations/sequence";
import {
	asUuid,
	type BlueprintDoc,
	type BlueprintDocShape,
	CASE_CLAIM_CASE_TYPE,
	CASE_SCALAR_PROPERTY_NAMES,
	type CaseListConfig,
	type CaseOperation,
	caseDataTypeForFieldKind,
	caseWriteValueField,
	childModuleUuids,
	type Expression,
	type Form,
	type FormType,
	formTypeLabels,
	humanizeId,
	type Module,
	menuFormUuidsOf,
	type OwnCaseOperation,
	ownCaseOperationId,
	plainColumn,
	proseText,
	type TextField,
	USERCASE_CASE_TYPE,
	type Uuid,
	uniqueSlug,
} from "@/lib/domain";
import {
	formCaseSelections,
	menuEmittedAdvanced,
} from "@/lib/domain/advancedEntryDatums";
import { possibleCaseOperationWriteTypes } from "@/lib/domain/caseTypeFormula";
import { resolveRelationDestination } from "@/lib/domain/expression/relationDestination";
import {
	replacementFormSelection,
	sharedEntryValues,
} from "@/lib/domain/formEntryCases";
import { settledCopyOf } from "@/lib/domain/settled";
import { addModuleMutation } from "./addModuleMutation";
import type { CaseTypeRetirement } from "./caseTypeRetirement";
import { orderedFormUuids } from "./fieldWalk";
import {
	type ModuleAuthoringPatch,
	modulePatchMutations,
} from "./modulePatchMutations";
import { offeredSearchResultsName } from "./searchResultsNaming";
import { initialSharedChild, sharedChildUuid } from "./sharedFormChildren";
import type { Mutation } from "./types";

/** The form a new one inserted at `index` (default append) should follow within
 *  its module — `null` when it goes first. */
export function formAfterAtIndex(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	index: number | undefined,
): Uuid | null {
	const sequence = orderedFormUuids(doc, moduleUuid);
	const at = index ?? sequence.length;
	return at > 0 ? (sequence[Math.min(at, sequence.length) - 1] ?? null) : null;
}

/**
 * The form's own case, born for a form of a module whose case type is
 * `caseType`: its id is that type made unique among `takenIds` (the form's
 * other operation ids, `caseOperationIdentifiers.ts::ownCaseOperationId`),
 * its uuid is minted here, and `name` is a registration's name for the new
 * case. It writes nothing until an author saves an answer to it.
 */
export function ownCaseOperation(
	caseType: string,
	takenIds: ReadonlySet<string>,
	name?: Expression,
): OwnCaseOperation {
	return {
		uuid: asUuid(uuidv4()),
		id: ownCaseOperationId(caseType, takenIds),
		action: "own",
		...(name !== undefined && { name }),
	};
}

/** A bare read of the answer to the question `uuid`. */
export function bareFieldRead(uuid: Uuid): Expression {
	return { kind: "term", term: { kind: "field", uuid } };
}

/** Header for the `Name` column a new case module is born with. `case_name` is
 *  a CommCare standard property, so the column resolves (`columnReferences` →
 *  `augmentCaseType`) once the case type is in the catalog — which is why the
 *  viewer declares its type even when no form writes `case_name` yet. */
const NAME_COLUMN_HEADER = "Name";

/** The canonical starter case-list column; config membership arrays own order. */
function nameColumn(uuid: Uuid) {
	return {
		...plainColumn(uuid, "case_name", NAME_COLUMN_HEADER),
	};
}

/** A case-list config carrying a `Name` column, preserving an existing
 *  config's search inputs + filter. The single home of the "born with a Name
 *  column" shape every creation/case-type path seeds. */
function caseListConfigWithName(existing?: CaseListConfig): CaseListConfig {
	// The column's uuid is minted here so both ordering arrays can name it — a
	// column belongs to the Results and Details sequences from birth.
	const uuid = asUuid(uuidv4());
	return {
		columns: [nameColumn(uuid)],
		listColumnOrder: [uuid],
		detailColumnOrder: [uuid],
		searchInputs: existing?.searchInputs ?? [],
		...(existing?.filter && { filter: existing.filter }),
	};
}

function existingModuleIds(doc: BlueprintDoc): Set<string> {
	const ids = new Set<string>();
	for (const uuid of doc.moduleOrder) {
		const mod = doc.modules[uuid];
		if (mod) ids.add(mod.id);
	}
	return ids;
}

function existingFormIds(doc: BlueprintDoc): Set<string> {
	const ids = new Set<string>();
	for (const list of Object.values(doc.formOrder)) {
		for (const uuid of list ?? []) {
			const form = doc.forms[uuid];
			if (form) ids.add(form.id);
		}
	}
	return ids;
}

/** A text field. Typed as `TextField` (not cast to `Field`) so the per-kind
 *  schema check still applies — a property the kind doesn't have won't compile,
 *  the guarantee `newFieldDefaults.ts` was created to keep. */
function textField(id: string, label: string): TextField {
	return {
		kind: "text",
		uuid: asUuid(uuidv4()),
		id,
		label: proseText(label),
	};
}

/** The question a registration form is born with: the one its own case
 *  reads as the new case's name (`CASE_CREATE_NAME_MISSING`). A name-only
 *  case create is valid across the whole wire (verified against commcare-hq /
 *  commcare-core / formplayer), so no extra "saved property" field is forced.
 *  The question itself saves nowhere; the own case's `name` reads it. */
function registrationNameQuestion(): TextField {
	return textField("case_name", "Name");
}

/** A plain text question — the default first field for a non-registration
 *  form, so the form isn't born empty (`EMPTY_FORM`). */
function defaultQuestion(): TextField {
	return textField("question_1", "Question 1");
}

export interface CaseListModuleScaffold {
	/** The case type the module manages (existing or freshly-named). */
	caseType: string;
	/** Display name; defaults to the humanized case type. */
	name?: string;
	/** Optional parent menu. Omission creates a top-level module. */
	parentModuleUuid?: Uuid;
	/** Sibling predecessor; null is first and omission appends. */
	after?: Uuid | null;
}

/** Declare `caseType` in the catalog (empty properties) when it's new — a no-op
 *  for a type already present. A formless viewer (or a settings-set type) has no
 *  form to write `case_name`, so the type must be in the catalog for the `Name`
 *  column's standard property to resolve (`augmentCaseType`). Emits the granular
 *  `declareCaseType` (the reducer is idempotent), so a concurrent catalog edit
 *  merges. */
export function declareCaseTypeMutations(
	doc: BlueprintDoc,
	caseType: string,
): Mutation[] {
	const existing = doc.caseTypes ?? [];
	if (
		caseType === USERCASE_CASE_TYPE ||
		existing.some((ct) => ct.name === caseType)
	)
		return [];
	return [{ kind: "declareCaseType", caseType }];
}

/**
 * Catalog prerequisites for a case-operation add/update. The operation is a
 * first-class writer, so its destination type and every written property land
 * through the same granular, concurrency-safe catalog mutations as fields.
 */
export function caseOperationCatalogMutations(
	doc: BlueprintDoc,
	operation: CaseOperation,
	ownCaseType?: string,
	directTargetTypes?: ReadonlySet<string>,
): Mutation[] {
	return catalogMutationsForOperations(doc, [
		{ operation, ownCaseType, directTargetTypes },
	]);
}

/**
 * The catalog prerequisites of several operations in one batch, each type and
 * property declared once. `ownCaseType` is an own arm's case type (its
 * module's, or the module's next one when the module is retyped or the form
 * moves); an own arm without one declares nothing, and the gate names it.
 *
 * A write through `via` saves to the case its indices reach, so its
 * property is declared on that case's type; a `via` the catalog cannot
 * resolve declares nothing and is the gate's to refuse
 * (`CASE_WRITE_VIA_INVALID` reason `unresolved`).
 */
export function catalogMutationsForOperations(
	doc: BlueprintDoc,
	entries: readonly {
		readonly operation: CaseOperation;
		readonly ownCaseType?: string;
		readonly directTargetTypes?: ReadonlySet<string>;
	}[],
): Mutation[] {
	const caseTypes = doc.caseTypes ?? [];
	const declared = new Map(
		caseTypes.map((caseType) => [
			caseType.name,
			new Set(caseType.properties.map((property) => property.name)),
		]),
	);
	const mutations: Mutation[] = [];
	const ensureType = (caseType: string) => {
		if (caseType === USERCASE_CASE_TYPE || declared.has(caseType)) return;
		declared.set(caseType, new Set());
		mutations.push({ kind: "declareCaseType", caseType });
	};
	for (const { operation, ownCaseType, directTargetTypes } of entries) {
		if (operation.action === "create" && operation.typeExpression !== undefined)
			continue;
		const operationType =
			operation.action === "own" ? ownCaseType : operation.caseType;
		if (operationType === undefined) continue;
		if (operationType !== "" && operationType !== CASE_CLAIM_CASE_TYPE)
			ensureType(operationType);
		if (operation.retype !== undefined) ensureType(operation.retype);
		for (const link of operation.links ?? []) {
			if (link.targetType !== "") ensureType(link.targetType);
			if (typeof link.nativeIndex === "object")
				ensureType(link.nativeIndex.lookupType);
		}

		const writtenType = operation.retype ?? operationType;
		const allocatedWriteTypes =
			directTargetTypes === undefined
				? undefined
				: possibleCaseOperationWriteTypes(operation, directTargetTypes);
		for (const write of operation.writes ?? []) {
			if (CASE_SCALAR_PROPERTY_NAMES.has(write.property)) continue;
			const destination = resolveRelationDestination(
				write.via === undefined
					? undefined
					: { kind: "ancestor", via: write.via },
				writtenType,
				caseTypes,
			);
			if (
				!destination.ok ||
				destination.caseType === USERCASE_CASE_TYPE ||
				destination.caseType === CASE_CLAIM_CASE_TYPE
			)
				continue;
			const destinations =
				write.via === undefined && allocatedWriteTypes !== undefined
					? allocatedWriteTypes
					: [destination.caseType];
			// A question's answer saved as it is seeds the new entry's type
			// from the question's kind, as a field's "Saves to" always has: a
			// select's choices then belong to a select property.
			const source = caseWriteValueField(write.value);
			const field =
				source === undefined || source.link
					? undefined
					: doc.fields[source.field];
			const dataType =
				field === undefined ? undefined : caseDataTypeForFieldKind(field.kind);
			for (const caseType of destinations) {
				ensureType(caseType);
				const properties = declared.get(caseType);
				if (!properties || properties.has(write.property)) continue;
				properties.add(write.property);
				mutations.push({
					kind: "addCaseProperty",
					caseType,
					property: {
						name: write.property,
						label: proseText(humanizeId(write.property)),
						...(dataType !== undefined && { data_type: dataType }),
					},
				});
			}
		}
	}
	return mutations;
}

/**
 * The catalog writes for a module case-type change: retire the orphaned OLD
 * type and/or declare the brand-NEW one. Both are granular kinds keyed by type
 * name, so emitting them separately merges a concurrent edit to a DIFFERENT
 * type. Returns `[]` when neither applies (an existing type set on a
 * still-owned module, or a non-case-type patch).
 */
export function caseTypeCatalogMutations(
	doc: BlueprintDoc,
	retirement: CaseTypeRetirement,
	nextCaseType: string | undefined,
): Mutation[] {
	const existing = doc.caseTypes ?? [];
	const isNew =
		typeof nextCaseType === "string" &&
		nextCaseType !== USERCASE_CASE_TYPE &&
		!existing.some((ct) => ct.name === nextCaseType);
	const mutations: Mutation[] = [];
	if (retirement.kind === "retire") {
		mutations.push({ kind: "retireCaseType", caseType: retirement.caseType });
	}
	if (isNew) {
		mutations.push({
			kind: "declareCaseType",
			caseType: nextCaseType as string,
		});
	}
	return mutations;
}

/**
 * A case-list module, born as a VIEWER: the module + its case type + its case
 * list as a menu entry (`caseListMenuItem: {}`) + a `Name` case-list column,
 * and NO forms. A formless case module must list its case list
 * (otherwise `NO_FORMS_OR_CASE_LIST`); the user adds a form afterward via the
 * form affordance, and the entry stays beside it (`formScaffoldMutations`).
 * The case type is declared in the catalog so the Name column resolves before
 * any form writes `case_name`.
 */
export function caseListModuleMutations(
	doc: BlueprintDoc,
	{ caseType, name, parentModuleUuid, after }: CaseListModuleScaffold,
): { mutations: Mutation[]; moduleUuid: Uuid } {
	const moduleUuid = asUuid(uuidv4());
	const moduleName = name ?? humanizeId(caseType);
	const module: Module = {
		uuid: moduleUuid,
		id: uniqueSlug(moduleName, "module", existingModuleIds(doc)),
		name: moduleName,
		...(parentModuleUuid !== undefined && { parentModuleUuid }),
		caseType,
		caseListMenuItem: {},
		caseListConfig: caseListConfigWithName(),
	};
	return {
		mutations: [
			...declareCaseTypeMutations(doc, caseType),
			addModuleMutation(
				{
					...module,
					...(offeredSearchResultsName(doc, module) && {
						searchResultsName: offeredSearchResultsName(doc, module),
					}),
				},
				after,
			),
		],
		moduleUuid,
	};
}

/** A second way to reach the same forms. Each route has its own editable case
 * detail and extends to the source's children. No form or question is copied. */
export function listedFormMenuMutations(
	doc: BlueprintDoc,
	args: {
		menuUuid: Uuid;
		uuid?: Uuid;
		name?: string;
		purpose?: string;
		parentCaseModuleUuid?: Uuid;
		parentModuleUuid?: Uuid;
		after?: Uuid | null;
		excludedFormUuids?: readonly Uuid[];
	},
):
	| { ok: true; moduleUuid: Uuid; mutations: Mutation[] }
	| { ok: false; message: string } {
	const owner = doc.modules[args.menuUuid];
	if (!owner || owner.formsFromMenu)
		return {
			ok: false,
			message: "Choose the menu where the forms are edited.",
		};
	if (
		args.parentModuleUuid !== undefined &&
		args.parentModuleUuid !== owner.parentModuleUuid
	)
		return {
			ok: false,
			message: `Choose a source that belongs under the same parent as “${owner.name}”.`,
		};
	const available = new Set(menuFormUuidsOf(doc, owner.uuid));
	if (args.excludedFormUuids?.some((uuid) => !available.has(uuid)))
		return {
			ok: false,
			message: `Choose forms that belong to “${owner.name}”.`,
		};
	const moduleUuid = args.uuid ?? asUuid(uuidv4());
	const ids = existingModuleIds(doc);
	const mutations: Mutation[] = [];
	const add = (
		source: Module,
		uuid: Uuid,
		name: string,
		parent: Uuid | undefined,
		after?: Uuid | null,
		excluded?: readonly Uuid[],
	) => {
		const id = uniqueSlug(name, "module", ids);
		ids.add(id);
		const module: Module = {
			uuid,
			id,
			name,
			...(parent && { parentModuleUuid: parent }),
			...(uuid === moduleUuid && args.purpose && { purpose: args.purpose }),
			...(uuid === moduleUuid &&
				args.parentCaseModuleUuid && {
					parentCaseModuleUuid: args.parentCaseModuleUuid,
				}),
			formsFromMenu: {
				menuUuid: source.uuid,
				...(excluded?.length && { excludedFormUuids: [...new Set(excluded)] }),
			},
			...(source.caseType && { caseListConfig: caseListConfigWithName() }),
		};
		const translations =
			uuid === moduleUuid ? [] : initialSharedChild(doc, source, module);
		mutations.push(addModuleMutation(module, after), ...translations);
	};
	add(
		owner,
		moduleUuid,
		args.name ?? `${owner.name} forms`,
		owner.parentModuleUuid,
		args.after,
		args.excludedFormUuids,
	);
	for (const uuid of childModuleUuids(doc, owner.uuid)) {
		const child = doc.modules[uuid];
		if (child && !child.formsFromMenu)
			add(
				child,
				sharedChildUuid(moduleUuid, child.uuid),
				child.name,
				moduleUuid,
			);
	}
	return { ok: true, moduleUuid, mutations };
}

/** One form's visibility, addressed by both menu identities so a stale edit
 * cannot affect a replacement source. A saved deep link pauses while hidden. */
export function listedFormVisibilityMutation(
	doc: BlueprintDoc,
	routeUuid: Uuid,
	sourceUuid: Uuid,
	formUuid: Uuid,
	included: boolean,
): Mutation | undefined {
	if (
		doc.modules[routeUuid]?.formsFromMenu?.menuUuid !== sourceUuid ||
		!menuFormUuidsOf(doc, sourceUuid).includes(formUuid)
	)
		return;
	return {
		kind: "updateModule",
		uuid: routeUuid,
		patch: {},
		listedForm: { sourceUuid, formUuid, included },
	};
}

/**
 * A survey/menu module — no case type — born WITH one survey form (a single
 * text question, so the form isn't empty either).
 *
 * The form is not optional padding: a module with no forms and no case list is
 * a HARD, build-blocking error in CommCare ("<menu> has no forms or case list"
 * — see `NO_FORMS_OR_CASE_LIST` in `rules/module.ts`), regardless of case type.
 * So a bare module is NOT a valid state, and this lands the module together
 * with the minimum that makes it exportable — the same valid-by-construction
 * shape as `caseListModuleMutations` (born a full viewer) and `formScaffoldMutations`
 * (born with a field). The reducer applies the batch sequentially, so the
 * `addForm` / `addField` naming this module resolve against the live draft.
 */
export function surveyModuleMutations(
	doc: BlueprintDoc,
	{
		name,
		parentModuleUuid,
		after,
	}: {
		name?: string;
		parentModuleUuid?: Uuid;
		after?: Uuid | null;
	} = {},
): {
	mutations: Mutation[];
	moduleUuid: Uuid;
	formUuid: Uuid;
	fieldUuid: Uuid;
} {
	const moduleUuid = asUuid(uuidv4());
	const moduleName = name ?? "Survey";
	const module: Module = {
		uuid: moduleUuid,
		id: uniqueSlug(moduleName, "module", existingModuleIds(doc)),
		name: moduleName,
		...(parentModuleUuid !== undefined && { parentModuleUuid }),
	};
	const formUuid = asUuid(uuidv4());
	const formName = formTypeLabels.survey;
	const form: Form = {
		uuid: formUuid,
		id: uniqueSlug(formName, "form", existingFormIds(doc)),
		name: formName,
		type: "survey",
	};
	const field: TextField = defaultQuestion();
	return {
		mutations: [
			addModuleMutation(
				{
					...module,
					...(offeredSearchResultsName(doc, module) && {
						searchResultsName: offeredSearchResultsName(doc, module),
					}),
				},
				after,
			),
			{ kind: "addForm", moduleUuid, form },
			{ kind: "addField", parentUuid: formUuid, field },
		],
		moduleUuid,
		formUuid,
		fieldUuid: field.uuid,
	};
}

// ── Canonical app genesis ────────────────────────────────────────────

import {
	APP_GENESIS_FALLBACK_NAME,
	NEW_APP_SETTINGS,
} from "@/lib/domain/blueprint";

export { APP_GENESIS_FALLBACK_NAME };

/**
 * The ONE canonical empty in-memory Blueprint every genesis path reduces
 * from. Never persisted: it is the reducer input for the explicit-blank
 * starter batch and the exact replay base a genesis change set records its
 * digest over — which is why there is exactly one spelling. A drifted copy
 * would silently split the digest a materialization proves against. It is
 * settled (`lib/domain/settled.ts`), as every document a derivation reads is.
 */
export function emptyBlueprintDoc(appId: string): BlueprintDoc {
	const empty: BlueprintDocShape = {
		appId,
		appName: APP_GENESIS_FALLBACK_NAME,
		connectRoles: [],
		caseTypes: null,
		appSettings: { ...NEW_APP_SETTINGS },
		modules: {},
		forms: {},
		fields: {},
		moduleOrder: [],
		formOrder: {},
		fieldOrder: {},
		fieldParent: {},
	};
	// Frozen whole first, so the settled document is this one, not a copy.
	return settledCopyOf(freeze(empty, true));
}

/**
 * The one shape every persisted app is born with: a real non-blank name plus
 * one survey module, one survey form, and one text question.
 *
 * This is genesis, not an optional template: `createApp` admits this entire
 * construction batch, persists its result as the immutable sequence-1
 * Project-bearing sequence-one baseline and attributed `fold-baseline` app
 * change.
 * The construction mutations are never replay history. Returning the three
 * UUIDs lets every caller continue from identity without rediscovering the
 * starter through mutable names or order.
 *
 * A case type instead of none would oblige case-list columns on top. A bare
 * module would fail `NO_FORMS_OR_CASE_LIST`, and a bare form would fail
 * `EMPTY_FORM`, so this is the smallest export-ready survey.
 */
export function canonicalAppGenesis(
	doc: BlueprintDoc,
	requestedName?: string,
): {
	mutations: Mutation[];
	moduleUuid: Uuid;
	formUuid: Uuid;
	fieldUuid: Uuid;
} {
	const starter = surveyModuleMutations(doc);
	return {
		mutations: [
			{
				kind: "setAppName",
				name: requestedName?.trim() || APP_GENESIS_FALLBACK_NAME,
			},
			...starter.mutations,
		],
		moduleUuid: starter.moduleUuid,
		formUuid: starter.formUuid,
		fieldUuid: starter.fieldUuid,
	};
}

/**
 * Prepare a module with a case type to host a form in the same batch: a
 * case-managing module with forms obliges a case-list column
 * (`MISSING_CASE_LIST_COLUMNS`), so one with none is seeded a `Name` column.
 * The case list menu entry is left as it is: a form added to a bare case
 * list keeps the menu's entry beside it, since an authored entry is never
 * removed in passing.
 */
export function moduleFormHostMutations(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
): Mutation[] {
	const mod = doc.modules[moduleUuid];
	if (mod?.caseType === undefined) return [];
	if ((mod.caseListConfig?.columns.length ?? 0) > 0) return [];
	return modulePatchMutations(mod, {
		caseListConfig: caseListConfigWithName(mod.caseListConfig),
	});
}

/**
 * A new form of `type` in `moduleUuid`, born with a default first field:
 *   - `registration` → a `case_name` question its own case names the new
 *     case from (needs the module's case type)
 *   - everything else → a plain text question
 *
 * A registration, follow-up or close form of a module with a case type is
 * born with its own case first in its operations: on a registration it
 * names the new case with a bare read of that question, and on a follow-up
 * or close it writes nothing.
 *
 * A module with a case type and no case-list column is seeded a `Name`
 * column first (a case-managing module with forms obliges one —
 * `MISSING_CASE_LIST_COLUMNS`); its case list menu entry stays as it is.
 * Returns `null` when the module doesn't exist.
 */
export function formScaffoldMutations(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	type: FormType,
	index?: number,
): { mutations: Mutation[]; formUuid: Uuid } | null {
	const mod = doc.modules[moduleUuid];
	if (!mod) return null;

	const formUuid = asUuid(uuidv4());
	const formName = formTypeLabels[type];
	// A registration form is born with just the question that names its case;
	// every other type gets one text question so it isn't born empty
	// (`EMPTY_FORM`).
	const fields =
		type === "registration"
			? [registrationNameQuestion()]
			: [defaultQuestion()];
	const caseType = mod.caseType;
	const own =
		caseType !== undefined && type !== "survey"
			? ownCaseOperation(
					caseType,
					new Set(),
					type === "registration" ? bareFieldRead(fields[0].uuid) : undefined,
				)
			: undefined;
	const form: Form = {
		uuid: formUuid,
		id: uniqueSlug(formName, "form", existingFormIds(doc)),
		name: formName,
		type,
		...(own !== undefined && { caseOperations: [own] }),
	};

	const mutations: Mutation[] = [];
	// `mod.caseType` can be ABSENT from the catalog (dropped from the data
	// model, or a retire-vs-add race), and the reducer never mints a type, so
	// the form's own case declares it first; idempotent (a no-op) when the
	// type is already present.
	if (own !== undefined && caseType !== undefined) {
		mutations.push(...declareCaseTypeMutations(doc, caseType));
	}
	mutations.push(...moduleFormHostMutations(doc, moduleUuid));
	const after = anchorForIndex(doc.formOrder[moduleUuid] ?? [], index);
	mutations.push({
		kind: "addForm",
		moduleUuid,
		form,
		...(after !== undefined && { after }),
	});
	// The born-with fields land in ascending display order, which is simply the
	// order they are emitted in: each add appends to the form's sequence.
	for (let i = 0; i < fields.length; i++) {
		mutations.push({
			kind: "addField",
			parentUuid: formUuid,
			field: fields[i],
		});
	}
	return { mutations, formUuid };
}

/**
 * The module patch that SETS a case type on an existing module, born valid:
 *
 *   - No forms → a VIEWER: its case list as a menu entry
 *     (`caseListMenuItem: {}`, or the entry it already holds) with a `Name`
 *     column, exactly like a born viewer (`caseListModuleMutations`). A
 *     formless case module with no case list entry is invalid
 *     (`NO_FORMS_OR_CASE_LIST`); a form added later keeps the entry beside it.
 *   - Has forms, no columns → seed a `Name` column (a form-bearing case module
 *     obliges one, `MISSING_CASE_LIST_COLUMNS`).
 *   - Has forms + columns → just the type.
 *
 * A brand-new `caseType` must ALSO be declared in the catalog so the `Name`
 * column resolves — that's the caller's job (`updateModule` prepends
 * `declareCaseTypeMutations`), not part of this module patch.
 *
 * Centralizing the born-valid decision here keeps the settings UI from
 * re-encoding the rule; callers pass the module + whether it has forms (both in
 * hand from their entity hooks) rather than the whole doc.
 */
export function caseTypeSetPatch(
	mod: Module,
	hasForms: boolean,
	caseType: string,
): ModuleAuthoringPatch {
	if (!hasForms)
		return {
			caseType,
			caseListMenuItem: mod.caseListMenuItem ?? {},
			caseListConfig: caseListConfigWithName(mod.caseListConfig),
		};
	const hasColumns = (mod.caseListConfig?.columns.length ?? 0) > 0;
	return hasColumns
		? { caseType }
		: { caseType, caseListConfig: caseListConfigWithName(mod.caseListConfig) };
}

/**
 * The module patch that CLEARS a module's case type, turning it into a survey.
 * Drops the now-meaningless case-list + case-search config in the same patch —
 * a typeless module keeping its `caseSearchConfig` would trip
 * `caseSearchConfigRequiresCaseType`, and orphaned columns would resurface on
 * re-typing. ALSO takes the case list menu entry off: an entry with no case
 * type has no cases to list (`CASE_LIST_MENU_ITEM_NO_CASE_TYPE`), and a
 * survey has none. (Clears travel as `undefined` per the `updateModule`
 * convention; the wholesale snapshot save strips them, so absence is the
 * cleared state.)
 */
export function caseTypeClearPatch(): ModuleAuthoringPatch {
	return {
		caseType: undefined,
		caseListMenuItem: undefined,
		caseListConfig: undefined,
		caseSearchConfig: undefined,
	};
}

/** Create a second entry with the parent's opening choices. The entry stores
 * only replacements, so editing the parent changes every shared question. */
/**
 * Why `parentUuid` can't be opened by a new entry in `menu`, said to the
 * person choosing, or `undefined` where it can: the form exists and is an
 * ordinary form, and both its menu and `menu` have advanced form settings.
 */
export function sharedFormRefusal(
	doc: BlueprintDoc,
	menu: Uuid,
	parentUuid: Uuid,
): string | undefined {
	const parent = doc.forms[parentUuid];
	if (!parent)
		return `No form ${parentUuid} is in this app. You can read the menu's forms with get_module and choose one of them.`;
	if (parent.shadowOf) {
		const opened = doc.forms[parent.shadowOf.form];
		return `“${parent.name}” is itself an entry that opens “${opened?.name ?? "another form"}”. You can share “${opened?.name ?? "that form"}” instead (${parent.shadowOf.form}).`;
	}
	const owner = doc.moduleOrder.find((module) =>
		doc.formOrder[module]?.includes(parentUuid),
	);
	if (!owner)
		return `“${parent.name}” is in no menu yet. You can share it once a menu holds it.`;
	if (!menuEmittedAdvanced(doc, owner))
		return `“${parent.name}” needs to be in a menu with advanced form settings before it can be shared. You can choose another form or change “${doc.modules[owner]?.name}” first.`;
	if (!menuEmittedAdvanced(doc, menu))
		return `This entry needs a menu with advanced form settings, and “${doc.modules[menu]?.name ?? "this menu"}” has none yet. You can add the entry to a menu that has them.`;
	return undefined;
}

export function sharedFormMutations(
	doc: BlueprintDoc,
	menu: Uuid,
	parentUuid: Uuid,
	options: {
		uuid?: Uuid;
		name?: string;
		index?: number;
		purpose?: string;
		postSubmit?: Form["postSubmit"];
	} = {},
): { mutations: Mutation[]; formUuid: Uuid } | undefined {
	const parent = doc.forms[parentUuid];
	if (!parent || sharedFormRefusal(doc, menu, parentUuid) !== undefined)
		return undefined;
	const formUuid = options.uuid ?? asUuid(uuidv4());
	const name = options.name ?? `${parent.name} (another entry)`;
	const computedDatums = sharedEntryValues(parent, formUuid);
	const form: Form = {
		uuid: formUuid,
		name,
		id: uniqueSlug(name, "form", existingFormIds(doc)),
		type: parent.type,
		...(options.purpose && { purpose: options.purpose }),
		...(options.postSubmit && { postSubmit: options.postSubmit }),
		...(computedDatums?.length && { computedDatums }),
		shadowOf: {
			form: parent.uuid,
			selections: formCaseSelections(doc, parentUuid).map(
				replacementFormSelection,
			),
		},
	};
	const after = anchorForIndex(doc.formOrder[menu] ?? [], options.index);
	return {
		formUuid,
		mutations: [
			...moduleFormHostMutations(doc, menu),
			{
				kind: "addForm",
				moduleUuid: menu,
				form,
				...(after !== undefined && { after }),
			},
		],
	};
}
