import { deepEqual } from "@/lib/doc/deepEqual";
import { mutationIdentityAdmissionIssue } from "@/lib/doc/mutationIdentityAdmission";
import { mutationSequenceAdmissionIssue } from "@/lib/doc/mutationSequenceAdmission";
import {
	appliedBatch,
	PendingReduction,
	type TargetGuard,
} from "@/lib/doc/mutations";
import { spliceAfter } from "@/lib/doc/mutations/sequence";
import { type Mutation, placementTargetKey } from "@/lib/doc/types";
import {
	type BlueprintDoc,
	collectTranslationUnits,
	effectiveAppLocalization,
	entryPointAt,
	entryPointByUuid,
	fieldKindDeclaresKey,
	isContainer,
	isRepresentableConversion,
	languageTag,
	ownRecordValue,
	reviewedTranslationValueMode,
	type SearchFilter,
	type TranslationEntry,
	type TranslationUnitId,
	translationEntryIntegrityIssue,
	translationValueIntegrityIssue,
} from "@/lib/domain";
import {
	reboundLanguageCodes,
	translationSourceFingerprintsEqual,
} from "@/lib/domain/localization";
import { projectSearchOf } from "@/lib/domain/modules";
import { hasGeneratedWording } from "@/lib/domain/translationUnits";
import { assertNever } from "@/lib/utils/assertNever";
import { caseWriteIdOf, caseWriteKeyId } from "./caseWriteKeys";
import { currentCaseSelections } from "./formEntryMutations";
import { wordingSourceUnit } from "./localizationWorkspace";

type SearchFilterKind = "order" | "value";

function searchFilterKind(filter: SearchFilter): SearchFilterKind {
	return "order" in filter ? "order" : "value";
}

/** The kind of row a filter edit's patch belongs to: an order patch names
 *  `order`, a value patch its `target` or `value`. */
function searchFilterPatchKind(patch: object): SearchFilterKind {
	return "order" in patch ? "order" : "value";
}

/**
 * Whether any mutation in `mutations` targets an entity that no longer exists
 * on `doc` (accounting for entities the batch itself adds/removes along the
 * way).
 *
 * This is document-aware admission, not reducer behavior. It runs before and during
 * candidate reduction so a missing or wrong-scope target cannot become a
 * successful unchanged document. A batch that adds an entity then edits it is
 * valid because the simulated live set tracks same-batch births.
 *
 * The `switch` is exhaustive over the `Mutation` union — the `default` calls
 * `assertNever`, so a new kind added without a live-set rule fails the build
 * rather than silently returning `false` (the invisible-loss trap).
 */
export function mutationTargetsInvalid(
	doc: BlueprintDoc,
	mutations: readonly Mutation[],
): boolean {
	if (
		mutations.length === 1 &&
		mutations[0]?.kind === "updateField" &&
		!("optionsSource" in mutations[0].patch)
	)
		return doc.fields[mutations[0].uuid]?.kind !== mutations[0].targetKind;
	if (mutationIdentityAdmissionIssue(doc, mutations) !== undefined) return true;
	if (mutationSequenceAdmissionIssue(doc, mutations) !== undefined) return true;
	const targets = new TargetAdmission(doc, mutations);
	return (
		targets.invalid() || (needsOrderedTargets(mutations) && !targets.apply())
	);
}

type Translations = Map<string, Map<string, TranslationEntry>>;

export interface PendingTargets {
	readonly reduction: PendingReduction;
	readonly translations?: Translations;
}

/** A translation fingerprint may need the app as of an earlier point
 * in the batch. Advance to that point once. A closed view is only for
 * reading, and later writes resume the unclosed reduction. */
export class TargetAdmission {
	private reduction: PendingReduction | undefined;
	private translations?: Translations;
	constructor(
		private readonly doc: BlueprintDoc,
		private readonly mutations: readonly Mutation[],
		private readonly previous?: PendingTargets,
	) {
		this.reduction = previous?.reduction;
	}

	private through(count: number): PendingReduction {
		if (this.reduction?.mutations.length === count) return this.reduction;
		const edits =
			count === this.mutations.length
				? this.mutations
				: this.mutations.slice(0, count);
		this.reduction = this.reduction
			? this.reduction.append(edits, checkOrderedTarget)
			: PendingReduction.start(this.doc, edits, checkOrderedTarget);
		return this.reduction;
	}

	invalid(): boolean {
		return (
			checkingOrderedTargets(() =>
				indexedTargetsInvalid(
					this.doc,
					this.mutations,
					(count) => this.through(count).close().doc,
					this.previous,
					(entries) => {
						this.translations = entries;
					},
				),
			) ?? true
		);
	}

	apply() {
		return checkingOrderedTargets(() =>
			this.reduction
				? this.through(this.mutations.length).close()
				: appliedBatch(this.doc, this.mutations, checkOrderedTarget),
		);
	}

	pending(): PendingTargets | undefined {
		return checkingOrderedTargets(() => ({
			reduction: this.through(this.mutations.length),
			translations: this.translations,
		}));
	}
}

function needsOrderedTargets(mutations: readonly Mutation[]): boolean {
	return mutations.some(
		(m) =>
			(m.kind === "setModuleMedia" && m.caseListItem === true) ||
			(m.kind === "setFormMedia" && m.registrationOf !== undefined) ||
			(m.kind === "updateForm" && m.entryChange !== undefined) ||
			m.kind === "addEntryPoint" ||
			m.kind === "updateEntryPoint" ||
			m.kind === "removeEntryPoint" ||
			m.kind === "holdPlacements" ||
			(m.kind === "updateModule" && Object.hasOwn(m.patch, "formsFromMenu")),
	);
}

class InvalidTarget extends Error {}

/** Abort the reduction on the first stale owner. Only the target guard
 * throws this refusal. Other exceptions are reducer failures. */
function checkingOrderedTargets<T>(apply: () => T): T | undefined {
	try {
		return apply();
	} catch (error) {
		if (error instanceof InvalidTarget) return undefined;
		throw error;
	}
}

const checkOrderedTarget: TargetGuard = (current, mutation) => {
	if (orderedTargetInvalid(current, mutation)) throw new InvalidTarget();
};

/** Singleton ownership and derived choices depend on earlier edits. Read
 * them immediately before each command, in the batch's one reduction. */
function orderedTargetInvalid(
	current: Parameters<TargetGuard>[0],
	mutation: Mutation,
): boolean {
	if (mutation.kind === "setModuleMedia" && mutation.caseListItem) {
		return !current.modules[mutation.uuid]?.caseListMenuItem;
	} else if (
		mutation.kind === "setFormMedia" &&
		mutation.registrationOf !== undefined
	) {
		return (
			current.modules[mutation.registrationOf]?.caseListRegistrationForm
				?.formUuid !== mutation.uuid
		);
	} else if (
		mutation.kind === "updateModule" &&
		Object.hasOwn(mutation.patch, "formsFromMenu")
	) {
		const source = current.modules[mutation.uuid]?.formsFromMenu;
		return (
			source?.menuUuid !== mutation.patch.formsFromMenu?.menuUuid &&
			!!source?.entryPoints?.length
		);
	} else if (mutation.kind === "holdPlacements") {
		for (const hold of mutation.holds) {
			if (hold.target === "query-repeat") {
				const field = ownRecordValue(current.fields, hold.fieldUuid);
				if (field?.kind !== "repeat" || field.repeat_mode !== "query_bound")
					return true;
			}
			if (
				hold.target === "form-selection" &&
				hold.placement !== null &&
				!currentCaseSelections(current, hold.formUuid).some(
					(row) => row.uuid === hold.selectionUuid,
				)
			)
				return true;
		}
	} else if (mutation.kind === "updateForm" && mutation.entryChange) {
		const form = ownRecordValue(current.forms, mutation.uuid);
		if (!form) return true;
		const change = mutation.entryChange;
		const members: readonly { readonly uuid: string }[] =
			change.operation.endsWith("-value")
				? (form.computedDatums ?? [])
				: change.operation.endsWith("-assignment")
					? (form.openingAssignments ?? [])
					: currentCaseSelections(current, form.uuid);
		if (change.operation === "restore-shared-choice") {
			// A restored choice is one of the parent's this entry left out.
			const parent = form.shadowOf?.form;
			if (
				parent === undefined ||
				members.some((row) => row.uuid === change.uuid) ||
				!currentCaseSelections(current, parent).some(
					(row) => row.uuid === change.uuid,
				)
			)
				return true;
		} else if (
			"uuid" in change &&
			!members.some((row) => row.uuid === change.uuid)
		)
			return true;
		if (change.operation === "change-shared-form") {
			const parent = ownRecordValue(current.forms, change.parentFormUuid);
			if (!form.shadowOf || !parent || parent.shadowOf) return true;
		}
		const added =
			"value" in change && "uuid" in change.value
				? change.value.uuid
				: undefined;
		if (added !== undefined && members.some((row) => row.uuid === added))
			return true;
		if (
			"after" in change &&
			change.after != null &&
			(("uuid" in change && change.uuid === change.after) ||
				!members.some((row) => row.uuid === change.after))
		)
			return true;
	} else if (mutation.kind === "addEntryPoint") {
		const target = mutation.target;
		if (
			!ownRecordValue(current.modules, target.moduleUuid) ||
			entryPointAt(current, target)
		)
			return true;
		if (
			target.kind === "form" &&
			current.modules[target.moduleUuid].formsFromMenu &&
			mutation.entryPoint.ignoreDisplayConditions
		)
			return true;
		if (
			target.kind === "form" &&
			(!ownRecordValue(current.forms, target.formUuid) ||
				!current.formOrder[
					current.modules[target.moduleUuid].formsFromMenu?.menuUuid ??
						target.moduleUuid
				]?.includes(target.formUuid))
		)
			return true;
	} else if (
		mutation.kind === "updateEntryPoint" ||
		mutation.kind === "removeEntryPoint"
	) {
		const item = entryPointByUuid(current, mutation.entryPointUuid);
		if (
			!item ||
			(mutation.kind === "updateEntryPoint" &&
				mutation.patch.ignoreDisplayConditions &&
				item.target.kind === "form" &&
				current.modules[item.target.moduleUuid]?.formsFromMenu)
		)
			return true;
	}
	return false;
}

/** Target simulation after the identity and sequence fences. The ordered
 * checks run with the reduction, so they never replay each preceding edit. */
function indexedTargetsInvalid(
	doc: BlueprintDoc,
	mutations: readonly Mutation[],
	project: (count: number) => BlueprintDoc,
	previous: PendingTargets | undefined,
	remember: (translations: Translations) => void,
): boolean {
	/* A scalar field edit cannot create, remove, move, or claim an authored
	 * identity. It also cannot alter a sequence. The general admission path
	 * below materializes every live collection in the document so it can
	 * simulate structural batches; doing that for each keystroke made an
	 * ordinary inspector edit O(document size). Keep inline-option replacement
	 * on the general path because it does replace authored option identities. */
	if (
		mutations.length === 1 &&
		mutations[0]?.kind === "updateField" &&
		!("optionsSource" in mutations[0].patch)
	) {
		const mutation = mutations[0];
		const field = doc.fields[mutation.uuid];
		return field === undefined || field.kind !== mutation.targetKind;
	}
	const modules = new Set(Object.keys(doc.modules));
	const searchStates = new Map<string, ReturnType<typeof projectSearchOf>>();

	const moduleParents = new Map<string, string | null>();
	const routeSources = new Map<string, string>();

	const moduleChildren = new Map<string, Set<string>>();
	for (const module of Object.values(doc.modules)) {
		const parent = module.parentModuleUuid ?? null;
		if (module.formsFromMenu)
			routeSources.set(module.uuid, module.formsFromMenu.menuUuid);

		moduleParents.set(module.uuid, parent);
		moduleChildren.set(module.uuid, new Set());
	}
	for (const [uuid, parent] of moduleParents) {
		if (parent !== null) moduleChildren.get(parent)?.add(uuid);
	}
	const forms = new Set(Object.keys(doc.forms));
	const fields = new Set(Object.keys(doc.fields));
	const formOwners = new Map<string, string>();
	for (const [moduleUuid, order] of Object.entries(doc.formOrder)) {
		for (const formUuid of order) formOwners.set(formUuid, moduleUuid);
	}
	const fieldOwners = new Map<string, string>();
	const fieldChildren = new Map<string, Set<string>>();
	for (const [parentUuid, order] of Object.entries(doc.fieldOrder)) {
		fieldChildren.set(parentUuid, new Set(order));
		for (const fieldUuid of order) fieldOwners.set(fieldUuid, parentUuid);
	}
	const fieldKinds = new Map<string, BlueprintDoc["fields"][string]["kind"]>(
		Object.values(doc.fields).map((field) => [field.uuid, field.kind]),
	);
	const containerFields = new Set<string>(
		Object.values(doc.fields)
			.filter((field) => isContainer(field))
			.map((field) => field.uuid),
	);
	const caseProperties = new Map(
		(doc.caseTypes ?? []).map((caseType) => [
			caseType.name,
			new Set(caseType.properties.map((property) => property.name)),
		]),
	);
	const organizationLevelParents = new Map<string, string | undefined>(
		Object.values(doc.organizationLevels ?? {}).map((level) => [
			level.uuid,
			level.parentLevelUuid,
		]),
	);
	// Sub-entity live sets at ITEM granularity, mirroring the entity sets: a
	// column / search-input / option the batch edits, moves, or removes must
	// still exist — a concurrent DELETE of the same item makes the reducer
	// silently no-op instead of surfacing the conflict, the exact invisible
	// data loss this guard closes. Option, column, and search-input uuids are
	// schema-required in the canonical fresh document.
	const columnOwners = new Map<string, string>();
	const sortOwners = new Map<string, string>();
	const searchInputOwners = new Map<string, string>();
	const filterOwners = new Map<string, string>();
	/* Each filter row's kind: an order or a value matched under a key. An
	 * edit of one kind on a row of the other would merge into a row of
	 * neither shape, which no reader holds. */
	const filterKinds = new Map<string, SearchFilterKind>();
	// Modules whose `caseListConfig` is present. `setCaseListMeta` EDITS an
	// existing config's metadata (`filter` / `selection` / `icon` /
	// `audioLabel`); a config a
	// peer concurrently cleared is a missing target, not one to resurrect (the
	// reducer no-ops on it — see `mutations/modules.ts`). Tracking config
	// presence (seeded here from the fresh doc, advanced by semantic / collection
	// births and explicit clears below) turns a `setCaseListMeta` on a cleared
	// config into a conflict rather than a silent lost filter.
	const modulesWithConfig = new Set<string>();
	for (const mod of Object.values(doc.modules)) {
		const config = mod.caseListConfig;
		if (!config) continue;
		modulesWithConfig.add(mod.uuid);
		for (const sort of config.calculatedSorts ?? [])
			sortOwners.set(sort.uuid, mod.uuid);
		for (const filter of config.searchFilters ?? []) {
			filterOwners.set(filter.uuid, mod.uuid);
			filterKinds.set(filter.uuid, searchFilterKind(filter));
		}
		for (const col of config.columns) columnOwners.set(col.uuid, mod.uuid);
		for (const input of config.searchInputs) {
			searchInputOwners.set(input.uuid, mod.uuid);
		}
	}
	const optionOwners = new Map<string, string>();
	const inlineOptionFields = new Set<string>();
	for (const field of Object.values(doc.fields)) {
		if (!("optionsSource" in field) || field.optionsSource.kind !== "inline") {
			continue;
		}
		inlineOptionFields.add(field.uuid);
		for (const opt of field.optionsSource.options) {
			optionOwners.set(opt.uuid, field.uuid);
		}
	}
	// The three flat user collections, tracked at the same item granularity:
	// an update or remove against an entity a peer concurrently removed is a
	// conflict, because the reducer would silently no-op on it.
	const userProperties = new Set(Object.keys(doc.userProperties ?? {}));
	const userTypes = new Set(Object.keys(doc.userTypes ?? {}));
	const personas = new Set(Object.keys(doc.personas ?? {}));
	const organizationLevels = new Set(Object.keys(doc.organizationLevels ?? {}));
	const locationProperties = new Set(Object.keys(doc.locationProperties ?? {}));
	const automations = new Map<string, "case-update" | "conditional-alert">();
	const automationScheduleKinds = new Map<string, "immediate" | "timed">();
	const automationItemOwners = new Map<
		string,
		{ automationUuid: string; collection: string }
	>();
	const seedAutomation = (
		automation: NonNullable<BlueprintDoc["automations"]>[string],
	): void => {
		automations.set(automation.uuid, automation.kind);
		for (const criterion of automation.criteria) {
			automationItemOwners.set(criterion.uuid, {
				automationUuid: automation.uuid,
				collection: "criterion",
			});
		}
		for (const criterion of automation.setupOnlyCriteria) {
			automationItemOwners.set(criterion.uuid, {
				automationUuid: automation.uuid,
				collection: "setup-only-criterion",
			});
		}
		if (automation.kind === "case-update") {
			for (const update of automation.updates) {
				automationItemOwners.set(update.uuid, {
					automationUuid: automation.uuid,
					collection: "update",
				});
			}
			return;
		}
		automationScheduleKinds.set(automation.uuid, automation.schedule.kind);
		for (const recipient of automation.recipients) {
			automationItemOwners.set(recipient.uuid, {
				automationUuid: automation.uuid,
				collection: "recipient",
			});
		}
		for (const event of automation.schedule.events) {
			automationItemOwners.set(event.uuid, {
				automationUuid: automation.uuid,
				collection: `${automation.schedule.kind}-event`,
			});
		}
		for (const filter of automation.userDataFilters) {
			automationItemOwners.set(filter.uuid, {
				automationUuid: automation.uuid,
				collection: "user-data-filter",
			});
		}
	};
	for (const automation of Object.values(doc.automations ?? {})) {
		seedAutomation(automation);
	}
	const userTypeValues = new Map(
		Object.values(doc.userTypes ?? {}).map((userType) => [
			userType.uuid,
			new Set(Object.keys(userType.values ?? {})),
		]),
	);
	const personaValues = new Map(
		Object.values(doc.personas ?? {}).map((persona) => [
			persona.uuid,
			new Set(Object.keys(persona.values ?? {})),
		]),
	);
	const personaUserTypes = new Map(
		Object.values(doc.personas ?? {})
			.filter((persona) => persona.userTypeUuid !== undefined)
			.map((persona) => [persona.uuid, persona.userTypeUuid as string]),
	);
	// Case operations are form-owned; their writes and links have logical
	// identity inside one operation. Track all three levels so the authoritative
	// writer rejects the reducer's otherwise-silent no-op both for concurrent
	// deletes and for colliding same-key adds.
	const caseOperationsByForm = new Map<string, Set<string>>();
	const caseOperationWrites = new Map<string, Set<string>>();
	const caseOperationLinks = new Map<string, Set<string>>();
	/**
	 * Operations BORN in this batch. A same-key write/link add against one of
	 * them is the author's own sequence, never a peer's — nobody else has seen
	 * the operation, so there is nothing it can collide with.
	 *
	 * The batch is the author's command log, not a minimal diff: creating an
	 * operation that already carries a link and then configuring that link
	 * records both commands. The reducers are idempotent on the logical key (a
	 * second `add-link` / `add-write` for a key that already exists returns
	 * without touching the draft), so the batch replays to exactly the right
	 * document — and rejecting it as a conflict fails a save that has none.
	 */
	const caseOperationsBornInBatch = new Set<string>();
	const caseOperationKey = (formUuid: string, operationUuid: string) =>
		`${formUuid}\0${operationUuid}`;
	const seedCaseOperation = (
		formUuid: string,
		operation: NonNullable<
			BlueprintDoc["forms"][string]["caseOperations"]
		>[number],
	): void => {
		const operationUuids = caseOperationsByForm.get(formUuid) ?? new Set();
		operationUuids.add(operation.uuid);
		caseOperationsByForm.set(formUuid, operationUuids);
		const key = caseOperationKey(formUuid, operation.uuid);
		caseOperationWrites.set(
			key,
			new Set((operation.writes ?? []).map(caseWriteIdOf)),
		);
		caseOperationLinks.set(
			key,
			new Set((operation.links ?? []).map((link) => link.identifier)),
		);
	};
	const removeSeededCaseOperation = (
		formUuid: string,
		operationUuid: string,
	): void => {
		caseOperationsByForm.get(formUuid)?.delete(operationUuid);
		const key = caseOperationKey(formUuid, operationUuid);
		caseOperationWrites.delete(key);
		caseOperationLinks.delete(key);
		caseOperationsBornInBatch.delete(key);
	};
	for (const form of Object.values(doc.forms)) {
		caseOperationsByForm.set(form.uuid, new Set());
		for (const operation of form.caseOperations ?? []) {
			seedCaseOperation(form.uuid, operation);
		}
	}
	// After-submit links are form-owned entities addressed by uuid. A link a
	// peer removed (or a duplicate uuid on add) is a conflict, not a silent
	// reducer no-op.
	const formLinkOwners = new Map<string, string>();
	for (const form of Object.values(doc.forms)) {
		for (const link of form.formLinks ?? []) {
			formLinkOwners.set(link.uuid, form.uuid);
		}
	}
	function removeFieldTree(fieldUuid: string): void {
		for (const childUuid of fieldChildren.get(fieldUuid) ?? []) {
			removeFieldTree(childUuid);
		}
		fieldChildren.get(fieldOwners.get(fieldUuid) ?? "")?.delete(fieldUuid);
		fieldChildren.delete(fieldUuid);
		fieldOwners.delete(fieldUuid);
		fields.delete(fieldUuid);
		fieldKinds.delete(fieldUuid);
		containerFields.delete(fieldUuid);
		inlineOptionFields.delete(fieldUuid);
		for (const [optionUuid, owner] of optionOwners) {
			if (owner === fieldUuid) optionOwners.delete(optionUuid);
		}
	}
	const removeFormTree = (formUuid: string): void => {
		for (const fieldUuid of fieldChildren.get(formUuid) ?? []) {
			removeFieldTree(fieldUuid);
		}
		fieldChildren.delete(formUuid);
		formOwners.delete(formUuid);
		forms.delete(formUuid);
		for (const operationUuid of caseOperationsByForm.get(formUuid) ?? []) {
			removeSeededCaseOperation(formUuid, operationUuid);
		}
		caseOperationsByForm.delete(formUuid);
		for (const [linkUuid, owner] of formLinkOwners) {
			if (owner === formUuid) formLinkOwners.delete(linkUuid);
		}
	};
	const removeModuleTree = (moduleUuid: string): void => {
		for (const [formUuid, owner] of formOwners) {
			if (owner === moduleUuid) removeFormTree(formUuid);
		}
		modules.delete(moduleUuid);
		routeSources.delete(moduleUuid);

		moduleParents.delete(moduleUuid);
		moduleChildren.delete(moduleUuid);
		modulesWithConfig.delete(moduleUuid);
		for (const [id, owner] of sortOwners)
			if (owner === moduleUuid) sortOwners.delete(id);
		for (const [columnUuid, owner] of columnOwners) {
			if (owner === moduleUuid) columnOwners.delete(columnUuid);
		}
		for (const [filter, owner] of filterOwners)
			if (owner === moduleUuid) filterOwners.delete(filter);
		for (const [inputUuid, owner] of searchInputOwners) {
			if (owner === moduleUuid) searchInputOwners.delete(inputUuid);
		}
	};
	// A field's parent is a form or a group/repeat field — either may hold it.
	const container = (uuid: string) =>
		forms.has(uuid) || containerFields.has(uuid);
	const containingForm = (uuid: string): string | undefined => {
		let current: string | undefined = uuid;
		const seen = new Set<string>();
		while (current !== undefined && !seen.has(current)) {
			if (forms.has(current)) return current;
			seen.add(current);
			current = fieldOwners.get(current);
		}
		return undefined;
	};
	const projectSearches = new Set(
		Object.keys(doc.appSettings.projectSearches ?? {}),
	);
	const initialLocalization = effectiveAppLocalization(doc.localization);
	let sourceLanguage = initialLocalization.sourceLanguage;
	let languages = [...initialLocalization.languageOrder];
	const profiles = new Set(
		Object.keys(doc.appSettings.installationProfiles ?? {}),
	);
	const wireCodes = new Map<string, string>(
		Object.entries(initialLocalization.wireCodes),
	);
	let translations = new Map<string, Map<string, TranslationEntry>>(
		Object.entries(initialLocalization.translations).map(
			([language, entries]) => [language, new Map(Object.entries(entries))],
		),
	);
	translations.set(
		sourceLanguage,
		new Map(Object.entries(initialLocalization.generatedSourceWording ?? {})),
	);
	const unitsOf = (at: BlueprintDoc) =>
		new Map(collectTranslationUnits(at).map((unit) => [unit.id, unit]));
	let translationUnits: ReturnType<typeof unitsOf> | undefined;
	const validated = previous?.translations
		? previous.reduction.mutations.length
		: 0;
	let index = 0;
	let translationDoc = doc;
	let translationUnitsDirty = false;
	/* Units whose original wording an admitted mutation changed since the
	 * inventory was last built. A generated unit's fingerprint reads its own
	 * original and its base's, a saved original can make a system message a
	 * unit, and a search check's default reads the shared guard, so a read
	 * that could see one of these rebuilds; any other read keeps the
	 * inventory, which a batch of many originals would otherwise rebuild once
	 * per entry. */
	const wordingChanged = new Set<TranslationUnitId>();
	const sourceUnit = (unitId: TranslationUnitId) => {
		if (translationUnits && !translationUnitsDirty && wordingChanged.size > 0) {
			const held = translationUnits.get(unitId);
			const base = held?.generated?.base;
			if (
				held === undefined ||
				wordingChanged.has(unitId) ||
				(base !== undefined && wordingChanged.has(base)) ||
				held.generated?.role === "promptValidation"
			)
				translationUnitsDirty = true;
		}
		if (translationUnitsDirty) {
			const projected = project(index);
			translationDoc = projected;
			translationUnits = unitsOf(projected);
			translationUnitsDirty = false;
			wordingChanged.clear();
		}
		translationUnits ??= unitsOf(translationDoc);
		const raw = translationUnits.get(unitId);
		return raw && wordingSourceUnit(translationDoc, raw);
	};
	for (const m of mutations) {
		if (index === validated && previous?.translations) {
			// The prefix may have provisionally pruned entries. Admission
			// needs its actual live translation targets before cleanup.
			translations = new Map(
				[...previous.translations].map(([tag, entries]) => [
					tag,
					new Map(entries),
				]),
			);
			translationUnitsDirty = true;
		}
		switch (m.kind) {
			case "addEntryPoint":
			case "updateEntryPoint":
			case "removeEntryPoint":
				break;
			case "addModule":
				searchStates.set(m.module.uuid, projectSearchOf(m.module));
				{
					const parent = m.module.parentModuleUuid ?? null;
					if (
						parent === m.module.uuid ||
						(parent !== null &&
							(!modules.has(parent) || moduleParents.get(parent) !== null))
					) {
						return true;
					}
					modules.add(m.module.uuid);
					if (m.module.formsFromMenu)
						routeSources.set(m.module.uuid, m.module.formsFromMenu.menuUuid);

					moduleParents.set(m.module.uuid, parent);
					moduleChildren.set(m.module.uuid, new Set());
					if (parent !== null) moduleChildren.get(parent)?.add(m.module.uuid);
					// A module can be born WITH a case-list config (the scaffold's
					// case-list viewer) — seed config presence so a same-batch
					// `setCaseListMeta` on it resolves.
					if (m.module.caseListConfig !== undefined) {
						modulesWithConfig.add(m.module.uuid);
						for (const sort of m.module.caseListConfig.calculatedSorts ?? [])
							sortOwners.set(sort.uuid, m.module.uuid);
						for (const filter of m.module.caseListConfig?.searchFilters ?? []) {
							filterOwners.set(filter.uuid, m.module.uuid);
							filterKinds.set(filter.uuid, searchFilterKind(filter));
						}
						for (const column of m.module.caseListConfig.columns) {
							columnOwners.set(column.uuid, m.module.uuid);
						}
						for (const input of m.module.caseListConfig.searchInputs) {
							searchInputOwners.set(input.uuid, m.module.uuid);
						}
					}
				}
				break;
			case "removeModule":
				if (!modules.has(m.uuid)) return true;
				if ((moduleChildren.get(m.uuid)?.size ?? 0) > 0) return true;
				{
					const parent = moduleParents.get(m.uuid);
					if (parent !== undefined && parent !== null) {
						moduleChildren.get(parent)?.delete(m.uuid);
					}
				}
				removeModuleTree(m.uuid);
				break;
			case "updateModule":
				if (!modules.has(m.uuid)) return true;
				if (
					m.listedForm &&
					(routeSources.get(m.uuid) !== m.listedForm.sourceUuid ||
						!modules.has(m.listedForm.sourceUuid) ||
						formOwners.get(m.listedForm.formUuid) !== m.listedForm.sourceUuid)
				)
					return true;
				if (Object.hasOwn(m.patch, "formsFromMenu")) {
					const source = m.patch.formsFromMenu?.menuUuid;
					if (source !== routeSources.get(m.uuid)) {
						if (source && !modules.has(source)) return true;
						if (source) routeSources.set(m.uuid, source);
						else routeSources.delete(m.uuid);
					}
				}
				if (m.caseSearchConfigPatch?.projectSearch) {
					const { before, after } = m.caseSearchConfigPatch.projectSearch;
					const current = searchStates.has(m.uuid)
						? searchStates.get(m.uuid)
						: projectSearchOf(doc.modules[m.uuid]);
					if (!deepEqual(current ?? null, before)) return true;
					searchStates.set(m.uuid, after ?? undefined);
				} else if (Object.hasOwn(m.patch, "caseSearchConfig")) {
					searchStates.set(m.uuid, undefined);
				}

				// Canonical update payloads own only structural teardown here:
				// `caseListConfig:null` clears the config and all of its members.
				// Config birth is the distinct `ensureCaseListConfig` command below.
				if ("caseListConfig" in m.patch) {
					for (const [id, owner] of sortOwners)
						if (owner === m.uuid) sortOwners.delete(id);
					for (const [filter, owner] of filterOwners)
						if (owner === m.uuid) filterOwners.delete(filter);
					for (const [columnUuid, owner] of columnOwners) {
						if (owner === m.uuid) columnOwners.delete(columnUuid);
					}
					for (const [inputUuid, owner] of searchInputOwners) {
						if (owner === m.uuid) searchInputOwners.delete(inputUuid);
					}
					modulesWithConfig.delete(m.uuid);
				}
				if (m.ensureCaseListConfig === true) {
					modulesWithConfig.add(m.uuid);
				}
				break;
			case "moveModule": {
				if (!modules.has(m.uuid)) return true;
				const currentParent = moduleParents.get(m.uuid);
				if (currentParent === undefined) return true;
				const destinationParent = Object.hasOwn(m, "parentModuleUuid")
					? (m.parentModuleUuid ?? null)
					: currentParent;
				if (
					destinationParent === m.uuid ||
					(destinationParent !== null &&
						(!modules.has(destinationParent) ||
							moduleParents.get(destinationParent) !== null)) ||
					(destinationParent !== null &&
						(moduleChildren.get(m.uuid)?.size ?? 0) > 0)
				) {
					return true;
				}
				if (currentParent !== null) {
					moduleChildren.get(currentParent)?.delete(m.uuid);
				}
				if (destinationParent !== null) {
					moduleChildren.get(destinationParent)?.add(m.uuid);
				}
				moduleParents.set(m.uuid, destinationParent);
				break;
			}
			case "setModuleMedia":
				if (
					m.languageEntry !== undefined &&
					(!m.language || m.icon !== null || m.audioLabel !== null)
				)
					return true;
				if (
					!modules.has(m.uuid) ||
					(m.language !== undefined && !languages.includes(m.language))
				)
					return true;
				break;
			case "renameModule":
			case "setCaseListMenuItem":
				if (!modules.has(m.uuid)) return true;
				break;
			case "addForm":
				if (!modules.has(m.moduleUuid)) return true;
				forms.add(m.form.uuid);
				formOwners.set(m.form.uuid, m.moduleUuid);
				fieldChildren.set(m.form.uuid, new Set());
				caseOperationsByForm.set(m.form.uuid, new Set());
				for (const operation of m.form.caseOperations ?? []) {
					seedCaseOperation(m.form.uuid, operation);
				}
				for (const link of m.form.formLinks ?? []) {
					formLinkOwners.set(link.uuid, m.form.uuid);
				}
				break;
			case "removeForm":
				if (!forms.has(m.uuid)) return true;
				removeFormTree(m.uuid);
				break;
			// ── After-submit links (form-owned) ────────────────────────
			case "addFormLink":
				if (!forms.has(m.formUuid)) return true;
				// A second add of the same uuid is a conflict, never a no-op: the
				// reducer would drop it silently.
				if (formLinkOwners.has(m.link.uuid)) return true;
				formLinkOwners.set(m.link.uuid, m.formUuid);
				break;
			case "updateFormLink":
				if (formLinkOwners.get(m.uuid) !== m.formUuid) return true;
				break;
			case "moveFormLink":
				if (formLinkOwners.get(m.uuid) !== m.formUuid) return true;
				if (m.after === m.uuid) return true;
				break;
			case "removeFormLink":
				if (formLinkOwners.get(m.uuid) !== m.formUuid) return true;
				formLinkOwners.delete(m.uuid);
				break;
			case "setFormOtherwise":
				if (!forms.has(m.formUuid)) return true;
				break;
			case "moveForm":
				if (!forms.has(m.uuid) || !modules.has(m.toModuleUuid)) return true;
				formOwners.set(m.uuid, m.toModuleUuid);
				break;
			case "setFormMedia":
				if (
					m.languageEntry !== undefined &&
					(!m.language || m.icon !== null || m.audioLabel !== null)
				)
					return true;
				if (
					!forms.has(m.uuid) ||
					(m.language !== undefined && !languages.includes(m.language))
				)
					return true;
				break;
			case "renameForm":
				if (!forms.has(m.uuid)) return true;
				break;
			case "updateForm": {
				if (!forms.has(m.uuid)) return true;
				const operationUuids =
					caseOperationsByForm.get(m.uuid) ?? new Set<string>();
				caseOperationsByForm.set(m.uuid, operationUuids);
				const semantic = m.caseOperationPatch;
				if (semantic !== undefined) {
					if (!operationUuids.has(semantic.uuid)) return true;
					const key = caseOperationKey(m.uuid, semantic.uuid);
					const writes = caseOperationWrites.get(key) ?? new Set<string>();
					const links = caseOperationLinks.get(key) ?? new Set<string>();
					caseOperationWrites.set(key, writes);
					caseOperationLinks.set(key, links);
					const born = caseOperationsBornInBatch.has(key);
					switch (semantic.operation) {
						case "update":
							break;
						case "add-write": {
							const added = caseWriteIdOf(semantic.value);
							if (writes.has(added) && !born) return true;
							if (
								semantic.after !== undefined &&
								semantic.after !== null &&
								!writes.has(caseWriteKeyId(semantic.after))
							) {
								return true;
							}
							writes.add(added);
							break;
						}
						case "update-write":
							if (!writes.has(caseWriteKeyId(semantic.key))) return true;
							break;
						case "remove-write": {
							const removed = caseWriteKeyId(semantic.key);
							if (!writes.has(removed)) return true;
							writes.delete(removed);
							break;
						}
						case "move-write": {
							const moved = caseWriteKeyId(semantic.key);
							const anchor =
								semantic.after === null ? null : caseWriteKeyId(semantic.after);
							if (
								!writes.has(moved) ||
								(anchor !== null && (anchor === moved || !writes.has(anchor)))
							) {
								return true;
							}
							break;
						}
						case "add-link":
							if (links.has(semantic.value.identifier) && !born) return true;
							if (
								semantic.after !== undefined &&
								semantic.after !== null &&
								!links.has(semantic.after)
							) {
								return true;
							}
							links.add(semantic.value.identifier);
							break;
						case "update-link":
							if (!links.has(semantic.identifier)) return true;
							break;
						case "remove-link":
							if (!links.has(semantic.identifier)) return true;
							links.delete(semantic.identifier);
							break;
						case "move-link":
							if (
								!links.has(semantic.identifier) ||
								(semantic.after !== null &&
									(semantic.after === semantic.identifier ||
										!links.has(semantic.after)))
							) {
								return true;
							}
							break;
						case "move":
							if (
								semantic.after !== null &&
								(semantic.after === semantic.uuid ||
									!operationUuids.has(semantic.after))
							) {
								return true;
							}
							break;
					}
					break;
				}

				// Adds and removals are the only whole-operation events. Simulate
				// their membership effect for later edits in this same batch.
				const change = m.caseOperationChange;
				if (change === undefined) break;
				switch (change.operation) {
					case "add":
						if (operationUuids.has(change.value.uuid)) return true;
						seedCaseOperation(m.uuid, change.value);
						caseOperationsBornInBatch.add(
							caseOperationKey(m.uuid, change.value.uuid),
						);
						break;
					case "remove":
						if (!operationUuids.has(change.uuid)) return true;
						removeSeededCaseOperation(m.uuid, change.uuid);
						break;
				}
				break;
			}
			case "addField":
				if (!container(m.parentUuid)) return true;
				fields.add(m.field.uuid);
				fieldKinds.set(m.field.uuid, m.field.kind);
				fieldOwners.set(m.field.uuid, m.parentUuid);
				fieldChildren.get(m.parentUuid)?.add(m.field.uuid);
				if (isContainer(m.field)) {
					containerFields.add(m.field.uuid);
					fieldChildren.set(m.field.uuid, new Set());
				}
				if (
					"optionsSource" in m.field &&
					m.field.optionsSource.kind === "inline"
				) {
					inlineOptionFields.add(m.field.uuid);
					for (const option of m.field.optionsSource.options) {
						optionOwners.set(option.uuid, m.field.uuid);
					}
				}
				break;
			case "removeField":
				if (!fields.has(m.uuid)) return true;
				removeFieldTree(m.uuid);
				break;
			case "moveField":
				if (!fields.has(m.uuid) || !container(m.toParentUuid)) return true;
				if (
					m.uuid === m.toParentUuid ||
					containingForm(m.uuid) !== containingForm(m.toParentUuid)
				) {
					return true;
				}
				// Submitted siblings and cycles are checked in their own tree
				// by sequence admission and the form placement validator.
				if (m.where === "submission") break;
				for (
					let ancestor: string | undefined = m.toParentUuid;
					ancestor !== undefined;
					ancestor = fieldOwners.get(ancestor)
				) {
					if (ancestor === m.uuid) return true;
				}
				// The candidate validator checks sibling names at their submitted addresses.
				// Screen siblings may legitimately save under different parents.
				fieldChildren.get(fieldOwners.get(m.uuid) ?? "")?.delete(m.uuid);
				fieldOwners.set(m.uuid, m.toParentUuid);
				fieldChildren.get(m.toParentUuid)?.add(m.uuid);
				break;
			case "updateField":
				if (!fields.has(m.uuid)) return true;
				if (fieldKinds.get(m.uuid) !== m.targetKind) return true;
				if (Object.hasOwn(m.patch, "id")) {
					if (typeof m.patch.id !== "string") return true;
				}
				break;
			case "convertField": {
				if (!fields.has(m.uuid)) return true;
				const currentKind = fieldKinds.get(m.uuid);
				if (currentKind === undefined) return true;
				if (
					currentKind !== m.toKind &&
					!isRepresentableConversion(currentKind, m.toKind)
				) {
					return true;
				}
				// A birth into a kind that requires a label, from a kind with none
				// (a Hidden Value back to a question), needs a label seed. Without
				// it the reducer cannot convert, so accepting would acknowledge a
				// no-op.
				if (
					currentKind !== m.toKind &&
					fieldKindDeclaresKey(m.toKind, "label") &&
					!fieldKindDeclaresKey(currentKind, "label") &&
					m.label === undefined
				)
					return true;
				// A select birth needs a complete authored source. Without it the
				// reducer cannot convert, so accepting would acknowledge a no-op.
				if (
					fieldKindDeclaresKey(m.toKind, "optionsSource") &&
					!fieldKindDeclaresKey(currentKind, "optionsSource") &&
					m.optionsSource === undefined
				)
					return true;
				fieldKinds.set(m.uuid, m.toKind);
				if (!fieldKindDeclaresKey(m.toKind, "optionsSource")) {
					inlineOptionFields.delete(m.uuid);
					for (const [optionUuid, owner] of optionOwners) {
						if (owner === m.uuid) optionOwners.delete(optionUuid);
					}
				} else if (m.optionsSource?.kind === "inline") {
					inlineOptionFields.add(m.uuid);
					for (const [optionUuid, owner] of optionOwners) {
						if (owner === m.uuid) optionOwners.delete(optionUuid);
					}
					for (const option of m.optionsSource.options) {
						optionOwners.set(option.uuid, m.uuid);
					}
				}
				break;
			}
			case "setFieldMedia": {
				if (
					m.sharedOnly &&
					(m.language !== undefined ||
						m.languageEntry !== undefined ||
						m.media?.mediaByLanguage !== undefined)
				)
					return true;
				if (m.languageEntry !== undefined && (!m.language || m.media !== null))
					return true;
				if (!fields.has(m.fieldUuid)) return true;
				if (
					m.language !== undefined &&
					(!languages.includes(m.language) ||
						m.media?.mediaByLanguage ||
						m.media?.formDefaultLanguage)
				)
					return true;
				/* A choice's files are set through a language, or, for the
				 * shared files alone, `sharedOnly` (what a document diff
				 * emits when only a choice's shared files changed). */
				if (
					m.optionUuid !== undefined &&
					((m.language === undefined && m.sharedOnly !== true) ||
						m.slot !== "label" ||
						optionOwners.get(m.optionUuid) !== m.fieldUuid)
				)
					return true;
				const currentKind = fieldKinds.get(m.fieldUuid);
				if (
					currentKind === undefined ||
					!fieldKindDeclaresKey(currentKind, `${m.slot}_media`)
				) {
					return true;
				}
				break;
			}
			// ── Granular case-type catalog ─────────────────────────────
			case "declareCaseType":
				if (caseProperties.has(m.caseType)) return true;
				caseProperties.set(m.caseType, new Set());
				break;
			case "retireCaseType":
				if (!caseProperties.has(m.caseType)) return true;
				caseProperties.delete(m.caseType);
				break;
			case "addCaseProperty":
				if (!caseProperties.has(m.caseType)) return true;
				if (caseProperties.get(m.caseType)?.has(m.property.name)) return true;
				caseProperties.get(m.caseType)?.add(m.property.name);
				break;
			case "setCaseProperty":
				if (!caseProperties.has(m.caseType)) return true;
				caseProperties.get(m.caseType)?.add(m.property.name);
				break;
			case "moveCaseProperty":
				if (!caseProperties.get(m.caseType)?.has(m.property)) return true;
				break;
			case "removeCaseProperty":
				if (!caseProperties.get(m.caseType)?.has(m.property)) return true;
				caseProperties.get(m.caseType)?.delete(m.property);
				break;
			case "setCaseTypeMeta":
				// A catalog edit against a type a concurrent writer retired (and
				// not re-declared earlier in this batch) is a conflict, not a
				// silent no-op.
				if (!caseProperties.has(m.caseType)) return true;
				break;
			// ── Granular case-list collections (module-owned) ──────────
			// Add checks the parent module and seeds the new item; update / move
			// / remove check the ITEM's own uuid (a concurrently-removed target is
			// a conflict, not a silent no-op). `setCaseListMeta` is module-scoped.
			case "addCalculatedSort":
				if (!modules.has(m.moduleUuid)) return true;
				modulesWithConfig.add(m.moduleUuid);
				sortOwners.set(m.sort.uuid, m.moduleUuid);
				break;
			case "updateCalculatedSort":
			case "removeCalculatedSort":
				if (sortOwners.get(m.uuid) !== m.moduleUuid) return true;
				if (
					m.kind === "updateCalculatedSort" &&
					m.after != null &&
					(m.after === m.uuid || sortOwners.get(m.after) !== m.moduleUuid)
				)
					return true;
				if (m.kind === "removeCalculatedSort") sortOwners.delete(m.uuid);
				break;
			case "addColumn":
				if (!modules.has(m.moduleUuid)) return true;
				// The first column births a config-less module's config (the
				// legitimate config-birth path); seed presence so a same-batch
				// `setCaseListMeta` on it resolves.
				modulesWithConfig.add(m.moduleUuid);
				columnOwners.set(m.column.uuid, m.moduleUuid);
				break;
			case "removeColumn":
				if (columnOwners.get(m.uuid) !== m.moduleUuid) return true;
				columnOwners.delete(m.uuid);
				break;
			case "updateColumn":
			case "moveColumn":
				if (columnOwners.get(m.uuid) !== m.moduleUuid) return true;
				break;
			case "addSearchInput":
				if (!modules.has(m.moduleUuid)) return true;
				// The first search input births a config-less module's config;
				// seed presence so a same-batch `setCaseListMeta` resolves.
				modulesWithConfig.add(m.moduleUuid);
				searchInputOwners.set(m.searchInput.uuid, m.moduleUuid);
				break;
			case "removeSearchInput":
				if (searchInputOwners.get(m.uuid) !== m.moduleUuid) return true;
				searchInputOwners.delete(m.uuid);
				break;
			case "updateSearchInput":
			case "moveSearchInput":
				if (searchInputOwners.get(m.uuid) !== m.moduleUuid) return true;
				break;
			case "setCaseListMeta":
				// Editing an existing config's metadata: the module AND its config
				// must still be present. A peer who cleared the whole case-list
				// config (`updateModule{caseListConfig:null}`) is a concurrent
				// removal — reject it as a conflict so the filter/icon edit reloads
				// (409) rather than resurrecting the removed case list empty.
				if (!modules.has(m.uuid) || !modulesWithConfig.has(m.uuid)) {
					return true;
				}
				if (
					m.patch.searchGroupAssignments?.some(
						({ input }) => searchInputOwners.get(input) !== m.uuid,
					)
				)
					return true;
				if (m.patch.searchFilterEdit) {
					const edit = m.patch.searchFilterEdit;
					const id = edit.operation === "add" ? edit.filter.uuid : edit.uuid;
					if (
						"after" in edit &&
						edit.after != null &&
						(edit.after === id || filterOwners.get(edit.after) !== m.uuid)
					)
						return true;
					if (edit.operation === "add") {
						if (filterOwners.has(id)) return true;
						filterOwners.set(id, m.uuid);
						filterKinds.set(id, searchFilterKind(edit.filter));
					} else {
						if (filterOwners.get(id) !== m.uuid) return true;
						if (
							edit.operation === "edit" &&
							filterKinds.get(id) !== searchFilterPatchKind(edit.patch)
						)
							return true;
						if (edit.operation === "remove") filterOwners.delete(id);
					}
				}
				break;
			// ── Granular select options (field-owned) ──────────────────
			case "addOption":
				if (!inlineOptionFields.has(m.fieldUuid)) return true;
				if (m.option.uuid !== undefined) {
					optionOwners.set(m.option.uuid, m.fieldUuid);
				}
				break;
			case "removeOption":
				if (optionOwners.get(m.uuid) !== m.fieldUuid) return true;
				optionOwners.delete(m.uuid);
				break;
			case "updateOption":
			case "moveOption":
				if (optionOwners.get(m.uuid) !== m.fieldUuid) return true;
				break;
			// ── User properties, user types, personas ──────────────────
			case "addUserProperty":
				userProperties.add(m.property.uuid);
				break;
			case "removeUserProperty":
				if (!userProperties.has(m.uuid)) return true;
				if (
					[...userTypeValues.values(), ...personaValues.values()].some(
						(values) => values.has(m.uuid),
					)
				) {
					return true;
				}
				userProperties.delete(m.uuid);
				break;
			case "updateUserProperty":
				if (!userProperties.has(m.uuid)) return true;
				break;
			case "addUserType":
				if (
					Object.keys(m.userType.values ?? {}).some(
						(propertyUuid) => !userProperties.has(propertyUuid),
					)
				) {
					return true;
				}
				userTypes.add(m.userType.uuid);
				userTypeValues.set(
					m.userType.uuid,
					new Set(Object.keys(m.userType.values ?? {})),
				);
				break;
			case "removeUserType":
				if (!userTypes.has(m.uuid)) return true;
				if ([...personaUserTypes.values()].includes(m.uuid)) return true;
				userTypes.delete(m.uuid);
				userTypeValues.delete(m.uuid);
				break;
			case "updateUserType": {
				if (!userTypes.has(m.uuid)) return true;
				if (m.valuePatch !== undefined) {
					if (!userProperties.has(m.valuePatch.userPropertyUuid)) return true;
					const values = userTypeValues.get(m.uuid) ?? new Set<string>();
					if (m.valuePatch.value === null) {
						values.delete(m.valuePatch.userPropertyUuid);
					} else {
						values.add(m.valuePatch.userPropertyUuid);
					}
					userTypeValues.set(m.uuid, values);
				}
				break;
			}
			case "addPersona":
				if (
					m.persona.userTypeUuid !== undefined &&
					!userTypes.has(m.persona.userTypeUuid)
				) {
					return true;
				}
				if (
					Object.keys(m.persona.values ?? {}).some(
						(propertyUuid) => !userProperties.has(propertyUuid),
					)
				) {
					return true;
				}
				personas.add(m.persona.uuid);
				personaValues.set(
					m.persona.uuid,
					new Set(Object.keys(m.persona.values ?? {})),
				);
				if (m.persona.userTypeUuid !== undefined) {
					personaUserTypes.set(m.persona.uuid, m.persona.userTypeUuid);
				}
				break;
			case "removePersona":
				if (!personas.has(m.uuid)) return true;
				personas.delete(m.uuid);
				personaValues.delete(m.uuid);
				personaUserTypes.delete(m.uuid);
				break;
			case "updatePersona": {
				if (!personas.has(m.uuid)) return true;
				if ("userTypeUuid" in m.patch) {
					const nextUserType = m.patch.userTypeUuid;
					if (nextUserType === undefined) return true;
					if (nextUserType !== null && !userTypes.has(nextUserType)) {
						return true;
					}
					if (nextUserType === null) {
						personaUserTypes.delete(m.uuid);
					} else {
						personaUserTypes.set(m.uuid, nextUserType);
					}
				}
				if (m.valuePatch !== undefined) {
					if (!userProperties.has(m.valuePatch.userPropertyUuid)) return true;
					const values = personaValues.get(m.uuid) ?? new Set<string>();
					if (m.valuePatch.value === null) {
						values.delete(m.valuePatch.userPropertyUuid);
					} else {
						values.add(m.valuePatch.userPropertyUuid);
					}
					personaValues.set(m.uuid, values);
				}
				break;
			}
			case "addOrganizationLevel":
				if (
					m.level.parentLevelUuid !== undefined &&
					(!organizationLevels.has(m.level.parentLevelUuid) ||
						m.level.parentLevelUuid === m.level.uuid)
				) {
					return true;
				}
				organizationLevels.add(m.level.uuid);
				organizationLevelParents.set(m.level.uuid, m.level.parentLevelUuid);
				break;
			case "removeOrganizationLevel":
				if (!organizationLevels.has(m.uuid)) return true;
				organizationLevels.delete(m.uuid);
				organizationLevelParents.delete(m.uuid);
				break;
			case "updateOrganizationLevel": {
				if (!organizationLevels.has(m.uuid)) return true;
				if (Object.hasOwn(m.patch, "parentLevelUuid")) {
					const parent = m.patch.parentLevelUuid;
					if (
						parent !== null &&
						parent !== undefined &&
						(!organizationLevels.has(parent) || parent === m.uuid)
					) {
						return true;
					}
					organizationLevelParents.set(
						m.uuid,
						parent === null ? undefined : parent,
					);
				}
				break;
			}
			case "addLocationProperty":
				locationProperties.add(m.property.uuid);
				break;
			case "removeLocationProperty":
				if (!locationProperties.has(m.uuid)) return true;
				locationProperties.delete(m.uuid);
				break;
			case "updateLocationProperty":
				if (!locationProperties.has(m.uuid)) return true;
				break;
			case "addAutomation":
				seedAutomation(m.automation);
				break;
			case "removeAutomation":
				if (automations.get(m.uuid) !== m.targetKind) return true;
				automations.delete(m.uuid);
				automationScheduleKinds.delete(m.uuid);
				for (const [uuid, owner] of automationItemOwners) {
					if (owner.automationUuid === m.uuid)
						automationItemOwners.delete(uuid);
				}
				break;
			case "updateAutomation":
				if (automations.get(m.uuid) !== m.targetKind) return true;
				break;
			case "moveAutomation":
				if (automations.get(m.uuid) !== m.targetKind) return true;
				break;
			case "setAutomationSchedule":
				if (automations.get(m.uuid) !== "conditional-alert") return true;
				for (const [uuid, owner] of automationItemOwners) {
					if (
						owner.automationUuid === m.uuid &&
						(owner.collection === "immediate-event" ||
							owner.collection === "timed-event")
					) {
						automationItemOwners.delete(uuid);
					}
				}
				automationScheduleKinds.set(m.uuid, m.schedule.kind);
				for (const event of m.schedule.events) {
					automationItemOwners.set(event.uuid, {
						automationUuid: m.uuid,
						collection: `${m.schedule.kind}-event`,
					});
				}
				break;
			case "updateAutomationSchedule":
				if (
					automations.get(m.uuid) !== "conditional-alert" ||
					automationScheduleKinds.get(m.uuid) !== "timed"
				) {
					return true;
				}
				break;
			case "editAutomationItem": {
				const edit = m.edit;
				const kind = automations.get(m.automationUuid);
				if (kind === undefined || kind !== m.targetKind) return true;
				if (
					(edit.collection === "update" && kind !== "case-update") ||
					((edit.collection === "recipient" ||
						edit.collection === "user-data-filter" ||
						edit.collection === "immediate-event" ||
						edit.collection === "timed-event") &&
						kind !== "conditional-alert") ||
					(edit.collection === "immediate-event" &&
						automationScheduleKinds.get(m.automationUuid) !== "immediate") ||
					(edit.collection === "timed-event" &&
						automationScheduleKinds.get(m.automationUuid) !== "timed")
				) {
					return true;
				}
				if (edit.operation === "add") {
					automationItemOwners.set(edit.value.uuid, {
						automationUuid: m.automationUuid,
						collection: edit.collection,
					});
					break;
				}
				const itemUuid =
					edit.operation === "update" ? edit.value.uuid : edit.uuid;
				const owner = automationItemOwners.get(itemUuid);
				if (
					owner?.automationUuid !== m.automationUuid ||
					owner.collection !== edit.collection
				) {
					return true;
				}
				if (edit.operation === "remove") {
					automationItemOwners.delete(itemUuid);
				}
				break;
			}
			// ── App-level scalars — no entity target, always safe ──────
			case "setAppName":
			case "setConnectRoles":
			case "setAppLogo":
				break;
			case "setAppSettings": {
				const edit = m.settings.projectSearch;
				if (edit) {
					if (edit.operation === "add") {
						if (projectSearches.has(edit.uuid)) return true;
						projectSearches.add(edit.uuid);
					} else if (!projectSearches.has(edit.uuid)) return true;
					else if (edit.operation === "remove")
						projectSearches.delete(edit.uuid);
				}
				const change = m.settings.installationProfile;
				if (!change) break;
				if (change.operation === "remove") {
					if (!profiles.delete(change.uuid)) return true;
				} else if (change.operation === "add") {
					if (profiles.has(change.profile.uuid)) return true;
					profiles.add(change.profile.uuid);
				} else if (!profiles.has(change.uuid)) return true;
				break;
			}
			case "relabelSourceLanguage": {
				if (languages.length !== 1) return true;
				const tag = languageTag(m.language);
				if ("kind" in m.language && m.language.language !== m.wireCode)
					return true;
				languages = [tag];
				const wording = translations.get(sourceLanguage);
				translations.clear();
				translations.set(tag, wording ?? new Map());
				wireCodes.clear();
				wireCodes.set(tag, m.wireCode);
				sourceLanguage = tag;
				break;
			}
			case "addLanguage": {
				const tag = languageTag(m.language);
				if ("kind" in m.language && m.language.language !== m.wireCode)
					return true;
				if (languages.includes(tag)) return true;
				// A wire code is an identity: one another language holds would
				// give two languages one CommCare code.
				if ([...wireCodes.values()].includes(m.wireCode)) return true;
				languages.push(tag);
				translations.set(tag, new Map());
				wireCodes.set(tag, m.wireCode);
				break;
			}
			case "removeLanguage":
				if (
					!languages.includes(m.code) ||
					m.code === sourceLanguage ||
					m.code === languages[0]
				) {
					return true;
				}
				languages = languages.filter((tag) => tag !== m.code);
				translations.delete(m.code);
				wireCodes.delete(m.code);
				break;
			case "setProjectLanguageDirection":
				if (!m.code.startsWith("project:") || !languages.includes(m.code))
					return true;
				break;
			case "rebindLanguageCodes": {
				const rebound = reboundLanguageCodes(wireCodes, m.changes);
				if (!rebound) return true;
				for (const { language, to } of m.changes) wireCodes.set(language, to);
				break;
			}
			case "rebaseSourceLanguage": {
				if (
					sourceLanguage !== m.from ||
					m.from === m.to ||
					!languages.includes(m.to)
				)
					return true;
				if (index < validated) {
					sourceLanguage = m.to;
					break;
				}
				const projected = project(index + 1);
				const localization = effectiveAppLocalization(projected.localization);
				if (localization.sourceLanguage !== m.to) return true;
				sourceLanguage = localization.sourceLanguage;
				translations.clear();
				translations.set(
					sourceLanguage,
					new Map(Object.entries(localization.generatedSourceWording ?? {})),
				);
				for (const [tag, entries] of Object.entries(localization.translations))
					translations.set(tag, new Map(Object.entries(entries)));
				break;
			}
			case "setDefaultLanguage":
			case "moveLanguage": {
				const after = m.kind === "moveLanguage" ? m.after : null;
				if (
					!languages.includes(m.code) ||
					after === m.code ||
					(after !== null && !languages.includes(after))
				)
					return true;
				languages = spliceAfter(languages, m.code, after);
				break;
			}
			case "setTranslation": {
				if (index < validated) break;
				const unit = sourceUnit(m.unitId);
				const target = translations.get(m.language);
				if (
					!unit ||
					!target ||
					(m.language === sourceLanguage && !hasGeneratedWording(unit))
				)
					return true;
				if (m.entry === null) {
					if (!target.delete(m.unitId)) return true;
					if (m.language === sourceLanguage) wordingChanged.add(m.unitId);
					break;
				}
				const { workerFallback, ...saved } = m.entry;
				const existing = target.get(m.unitId);
				if (m.restoreAgainst) {
					if (
						!translationSourceFingerprintsEqual(
							m.restoreAgainst.sourceFingerprint,
							unit.sourceFingerprint,
						) ||
						!deepEqual(m.restoreAgainst.previous, existing ?? null)
					)
						return true;
				} else {
					const prior = existing && { ...existing };
					if (prior) delete prior.workerFallback;
					const preservesExistingDraft = !!prior && deepEqual(prior, saved);
					if (
						!preservesExistingDraft &&
						(workerFallback ||
							!translationSourceFingerprintsEqual(
								saved.sourceFingerprint,
								unit.sourceFingerprint,
							) ||
							translationEntryIntegrityIssue(unit, saved) !== undefined)
					)
						return true;
				}
				if (
					workerFallback &&
					translationSourceFingerprintsEqual(
						workerFallback.sourceFingerprint,
						unit.sourceFingerprint,
					) &&
					translationValueIntegrityIssue(unit, workerFallback.value) !==
						undefined
				)
					return true;
				target.set(m.unitId, m.entry);
				if (m.language === sourceLanguage) wordingChanged.add(m.unitId);
				break;
			}
			case "reviewTranslation": {
				if (index < validated) break;
				const unit = sourceUnit(m.unitId);
				if (
					unit === undefined ||
					!translationSourceFingerprintsEqual(
						m.sourceFingerprint,
						unit.sourceFingerprint,
					)
				) {
					return true;
				}
				const target = translations.get(m.language);
				const entry = target?.get(m.unitId);
				if (
					target === undefined ||
					entry === undefined ||
					translationEntryIntegrityIssue(unit, {
						value: entry.value,
						...reviewedTranslationValueMode(unit, entry),
					}) !== undefined ||
					!translationSourceFingerprintsEqual(
						entry.sourceFingerprint,
						m.expectedSourceFingerprint,
					) ||
					!deepEqual(entry.value, m.value)
				) {
					return true;
				}
				const { workerFallback: _fallback, ...saved } = entry;
				if (m.language === sourceLanguage) wordingChanged.add(m.unitId);
				target.set(m.unitId, {
					...saved,
					sourceFingerprint: m.sourceFingerprint,
					review: "reviewed",
				});
				break;
			}
			case "renameCaseProperties":
				break;
			case "holdPlacements": {
				// A hold names an operation of its form, a form's own close, a
				// query repeat, or a menu, each as the batch has left it so far; one
				// mutation holds a target once, so no entry overwrites another
				// unseen. A later mutation may hold it again: private work
				// concatenates its steps, and a later step can take back a move
				// an earlier one made.
				const heldTargets = new Set<string>();
				for (const hold of m.holds) {
					const key = placementTargetKey(hold);
					if (heldTargets.has(key)) return true;
					heldTargets.add(key);
					if (hold.target === "module-kind") {
						if (!modules.has(hold.moduleUuid)) return true;
					} else if (hold.target === "query-repeat") {
						if (
							!fields.has(hold.fieldUuid) ||
							fieldKinds.get(hold.fieldUuid) !== "repeat"
						)
							return true;
					} else {
						if (!forms.has(hold.formUuid)) return true;
						if (
							hold.target === "case-operation" &&
							!caseOperationsByForm.get(hold.formUuid)?.has(hold.operationUuid)
						)
							return true;
					}
				}
				break;
			}
			default:
				assertNever(m, "mutationTargetsInvalid");
		}
		index++;
		if (
			m.kind !== "relabelSourceLanguage" &&
			m.kind !== "addLanguage" &&
			m.kind !== "removeLanguage" &&
			m.kind !== "moveLanguage" &&
			m.kind !== "setProjectLanguageDirection" &&
			m.kind !== "rebindLanguageCodes" &&
			m.kind !== "setDefaultLanguage" &&
			m.kind !== "setTranslation" &&
			m.kind !== "reviewTranslation"
		) {
			translationUnitsDirty = true;
		}
	}
	remember(translations);
	return false;
}
