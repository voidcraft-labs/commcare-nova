import { columnCaseScopes } from "@/lib/domain/expression/detailRowScope";
import { moduleCaseProperties } from "./moduleCaseProperties";
/**
 * Reference-index construction, per-mutation maintenance, and queries —
 * the machinery behind `BlueprintDoc.refIndex`
 * (`lib/domain/referenceIndex.ts` owns the shape and key vocabulary).
 *
 * Every reference operation in the write path answers "who references
 * X?" / "who declares X?" through these lookups instead of walking the
 * document: the case-property rename cascade (`mutations/fields.ts`), the
 * case-type retirement planner
 * (`caseTypeRetirement.ts`), the peer-aware rename verdict
 * (`identifierVerdicts.ts`), and the unwritten-property derivation
 * (`unwrittenProperties.ts`). Edges carry (carrier uuid, slot id),
 * never character positions — a consumer that needs structure walks the
 * named slot's typed AST/template leaves, so nothing positional can go stale
 * across mutations.
 *
 * ## One extractor, two builders
 *
 * `buildReferenceIndex(doc)` derives the whole index from the doc alone
 * — it is both the hydration builder (store load, MCP blueprint load,
 * the chat route's working doc) and the fuzz oracle the incremental
 * maintenance is proven against (`__tests__/referenceIndex.fuzz.test.ts`
 * asserts incremental ≡ rebuild after every applied batch). Both paths
 * share the same per-carrier extraction, so they cannot diverge on what
 * an edge IS — a divergence is a maintenance bug by definition.
 *
 * ## Extraction discipline
 *
 * All expression slots share the domain Expression tree; prose slots keep
 * typed templates. Identity leaves edge directly, and relation property reads
 * use the current catalog's resolved destination, exactly as rename does.
 *
 * ## Maintenance shape
 *
 * `applyMutation(s)` (the one dispatch chokepoint in
 * `mutations/index.ts`) seeds the index on first contact and then, per
 * mutation, re-derives exactly the carriers the mutation could have
 * changed: the named entity (plus its subtree on removals, plus minted
 * clones on duplication), every carrier for the explicit app-wide property
 * rename, and the `ctx[module]` group whose extraction read the module's
 * case-type context. A module case-type change or a cross-module form move
 * re-keys those edges.
 *
 * Re-extraction is idempotent, so over-approximating a touched set
 * costs only repeated parses of that carrier's own slots — never
 * correctness.
 *
 * Everything here is total in the reducer sense: malformed shapes,
 * unresolvable references, and unparseable expressions extract to
 * fewer edges (or none), never to a throw.
 */

import { freeze, isDraft } from "immer";
import type { Mutation } from "@/lib/doc/types";
import {
	type Automation,
	assignedLocationUuids,
	asUuid,
	automationsOf,
	type BlueprintDoc,
	type CaseOperation,
	type CaseOperationWrite,
	type CaseType,
	casePropertyDeclKey,
	casePropertyTargetKey,
	caseTypeTargetKey,
	columnRelationPath,
	entityTargetKey,
	type Field,
	FORM_REFERENCE_SLOTS,
	type Form,
	type FormLinkDatum,
	type FormLinkTarget,
	fieldReferenceSlotsFor,
	formLinkEntries,
	isContainer,
	isOwnRecord,
	type LocationProperty,
	locationPropertiesOf,
	locationTargetKey,
	MODULE_REFERENCE_SLOTS,
	type Module,
	menuScreenEntries,
	menuScreenKey,
	menuScreenOf,
	type OrganizationLevel,
	organizationLevelsOf,
	ownRecordValue,
	type Persona,
	type ProseTemplate,
	personasOf,
	type ReferenceIndex,
	readSlotStrings,
	readSlotValues,
	recordFromEntries,
	type SearchFilter,
	USER_PROPERTY_TARGET_PREFIX,
	type Uuid,
	userPropertyTargetKey,
	uuidSchema,
	workerFieldNameTargetKey,
} from "@/lib/domain";
import {
	advancedKindTriggers,
	isUnplacedSessionGuard,
} from "@/lib/domain/advancedEntryDatums";
import { advancedCaseBlockName } from "@/lib/domain/advancedTags";
import {
	carrierCaseRelations,
	caseTypesWithRelations,
} from "@/lib/domain/appCaseRelations";
import { subcaseBlockName } from "@/lib/domain/basicCaseSlots";
import {
	automaticCarriedTypes,
	automaticCarryInputs,
	firstMenuCaseSupplier,
	hasAndroidCarry,
	hasAutomaticCarry,
	linkTypesDependOnLayout,
	waitingForEntry,
} from "@/lib/domain/caseLinkOwners";
import {
	followsRestoredWritePath,
	linkedWritePropertyScope,
} from "@/lib/domain/caseWriteViews";
import { columnPropertyBindings } from "@/lib/domain/columnRelation";
import { entryPointByUuid } from "@/lib/domain/entryPoints";
import { resolveRelationDestination } from "@/lib/domain/expression/relationDestination";
import type {
	DatumRef,
	Expression,
	FormNodeRef,
	RelationPath,
	Term,
} from "@/lib/domain/expression/types";
import { walkExpression } from "@/lib/domain/expression/walk";
import {
	entrySelectionSettings,
	formContentUuid,
} from "@/lib/domain/formEntryCases";
import { openingAssignmentPropertyType } from "@/lib/domain/formOpeningAssignments";
import { isSelectedEntryCaseTarget } from "@/lib/domain/forms";
import { menuWithInheritedCaseSettings } from "@/lib/domain/listedForms";
import { declaresAndroid } from "@/lib/domain/platforms";
import {
	expressionSlotValues,
	translatedFieldProse,
} from "@/lib/domain/referenceSlots";
import {
	documentValue,
	isDeeplySettled,
	settledCopyOf,
} from "@/lib/domain/settled";
import { submitsWithoutQuestion } from "@/lib/domain/submissionLayout";
import { translationUnitsById } from "@/lib/domain/translationUnits";
import { findContainingForm, walkFormFieldUuids } from "./mutations/helpers";

// ── Index primitives ────────────────────────────────────────────────

function emptyReferenceIndex(): ReferenceIndex {
	return {
		in: recordFromEntries([]),
		out: recordFromEntries([]),
		decl: recordFromEntries([]),
		ctx: recordFromEntries([]),
	};
}

function isEmptyRecord(record: object): boolean {
	return Object.keys(record).length === 0;
}

type SetBucket = Record<string, Record<string, true>>;

function addToBucket(bucket: SetBucket, key: string, member: string): void {
	const members = ownRecordValue(bucket, key) ?? recordFromEntries<true>([]);
	members[member] = true;
	bucket[key] = members;
}

/** Remove `member` from `bucket[key]`, and note the key: an inner record
 *  left empty must not linger, or the incremental index stops
 *  deep-equaling a from-scratch rebuild, so the batch drops it at its end
 *  (`ReferenceIndexBatch.finish`). */
function removeFromBucket(
	bucket: SetBucket,
	key: string,
	member: string,
	emptied: Set<string>,
): void {
	const inner = ownRecordValue(bucket, key);
	if (!inner) return;
	delete inner[member];
	emptied.add(key);
}

/** Drop each named inner record of `bucket` that holds no member. */
function dropEmpty(
	bucket: Record<string, object>,
	keys: ReadonlySet<string>,
): void {
	for (const key of keys) {
		const inner = ownRecordValue(bucket, key);
		if (inner !== undefined && isEmptyRecord(inner)) delete bucket[key];
	}
}

/**
 * The owning-module context a carrier's references resolve in.
 */
interface CarrierContext {
	formUuid?: Uuid;
	moduleUuid?: Uuid;
	moduleCaseType?: string;
}

/**
 * Where a carrier sits, as one pass reads it: the form holding a field
 * (`findContainingForm`'s answer) and the module holding a form (the first
 * module in `formOrder`'s entry order that lists it under a UUID key). A
 * rebuild derives both once from the document it was handed
 * (`documentPlacement`); a batch's maintenance reads a field's form through
 * the `fieldParent` hints the batch keeps current (`noteFieldParent`) and a
 * form's module through its `ReferenceIndexBatch`. Either way the
 * answer is the structural one, so the incremental path and the rebuild
 * resolve identically.
 */
export interface CarrierPlacement {
	containingForm(fieldUuid: Uuid): Uuid | undefined;
	moduleOfForm(formUuid: Uuid): Uuid | undefined;
}

/** Each form's first module in `formOrder`'s entry order whose key is a UUID. */
function firstUuidModules(
	formOrder: BlueprintDoc["formOrder"],
): Map<string, Uuid> {
	const modules = new Map<string, Uuid>();
	for (const [moduleUuid, formUuids] of Object.entries(formOrder)) {
		const parsed = uuidSchema.safeParse(moduleUuid);
		if (!parsed.success) continue;
		for (const formUuid of formUuids)
			if (!modules.has(formUuid)) modules.set(formUuid, parsed.data);
	}
	return modules;
}

/**
 * The placement of every carrier of `doc`, derived once. A field's parent is
 * `findFieldParent`'s: its `fieldParent` hint where the hinted parent still
 * lists it, else the first parent in `fieldOrder`'s entry order that does.
 */
function documentPlacement(doc: BlueprintDoc): CarrierPlacement {
	const firstParent = new Map<string, string>();
	for (const [parentUuid, order] of Object.entries(doc.fieldOrder))
		for (const child of order)
			if (!firstParent.has(child)) firstParent.set(child, parentUuid);
	const modules = firstUuidModules(doc.formOrder);
	const parentOf = (uuid: Uuid): Uuid | undefined => {
		const hinted = doc.fieldParent?.[uuid];
		if (
			hinted !== undefined &&
			(doc.fieldOrder[hinted]?.indexOf(uuid) ?? -1) !== -1
		)
			return hinted;
		const first = firstParent.get(uuid);
		return first === undefined ? undefined : asUuid(first);
	};
	return {
		containingForm(fieldUuid) {
			let cursor: Uuid | undefined = fieldUuid;
			const visited = new Set<Uuid>();
			while (cursor !== undefined) {
				if (visited.has(cursor)) return undefined;
				visited.add(cursor);
				const parent = parentOf(cursor);
				if (parent === undefined) return undefined;
				if (ownRecordValue(doc.forms, parent) !== undefined) return parent;
				cursor = parent;
			}
			return undefined;
		},
		moduleOfForm: (formUuid) => modules.get(formUuid),
	};
}

/**
 * What one batch of mutations keeps while it maintains the reference index.
 *
 * The module each form resolves to: derived on first use from the draft's
 * `formOrder` and kept while the batch runs. An `addForm` that lists a form
 * no module listed before extends it, and every other write of `formOrder`
 * (a module born over a key that still lists forms, a removed module, a
 * removed or moved form, a form added again) drops it, so the next read
 * derives it afresh from the draft. The reducers that write `formOrder` are
 * `addModule`, `removeModule`, `addForm`, `removeForm` and `moveForm`.
 *
 * The keys whose inner records lost a member: whether such a record is now
 * empty is a count of its keys, so asking after every removal would cost a
 * batch the size of the record for every carrier it re-indexes. The batch
 * asks once per key at its end (`finish`). Until then an emptied record may
 * stand where a rebuild has none, which every query reads as no reference.
 */
export class ReferenceIndexBatch {
	private modules: Map<string, Uuid> | undefined;
	private settlement?: ReferenceIndexMaintenance;
	readonly emptied = {
		in: new Set<string>(),
		decl: new Set<string>(),
		ctx: new Set<string>(),
	};

	/** A batch can drop saved guard calculations or rebase a case group's
	 * position after its last mutation. Compare the affected forms once. */
	beforeFormSettlement(doc: BlueprintDoc, uuid: Uuid): void {
		if (!this.settlement) {
			this.settlement = { carriers: new Set() };
			if (
				doc.refIndex &&
				ownRecordValue(doc.refIndex.in, RELATION_CATALOG_TARGET)
			)
				this.settlement.previousRelationEvidence = previousRelations(doc, this);
		}
		const { carriers, previousRelationEvidence } = this.settlement;
		if (carriers.has(uuid)) return;
		carriers.add(uuid);
		previousRelationEvidence?.set(uuid, relationEvidence(doc, uuid, this));
	}

	/** Re-index settled forms and drop every inner record the batch left empty. */
	finish(doc: BlueprintDoc): void {
		const index = doc.refIndex;
		if (index === undefined) return;
		if (this.settlement)
			applyReferenceIndexMaintenance(doc, this.settlement, this);
		dropEmpty(index.in, this.emptied.in);
		dropEmpty(index.decl, this.emptied.decl);
		dropEmpty(index.ctx, this.emptied.ctx);
	}

	moduleOf(doc: BlueprintDoc, formUuid: Uuid): Uuid | undefined {
		this.modules ??= firstUuidModules(doc.formOrder);
		return this.modules.get(formUuid);
	}

	/** Called with the document before `mut`'s reducer runs. */
	before(doc: BlueprintDoc, mut: Mutation): void {
		if (this.modules === undefined) return;
		switch (mut.kind) {
			case "removeModule":
			case "removeForm":
			case "moveForm":
				this.modules = undefined;
				return;
			case "addModule":
				if ((ownRecordValue(doc.formOrder, mut.module.uuid)?.length ?? 0) > 0)
					this.modules = undefined;
				return;
			case "addForm":
				if (this.modules.has(mut.form.uuid)) this.modules = undefined;
				return;
			default:
				return;
		}
	}

	/** Called with the document after `mut`'s reducer ran. */
	after(doc: BlueprintDoc, mut: Mutation): void {
		if (mut.kind !== "addForm" || this.modules === undefined) return;
		const formUuid = mut.form.uuid;
		if (this.modules.has(formUuid)) return;
		if (!ownRecordValue(doc.formOrder, mut.moduleUuid)?.includes(formUuid))
			return;
		const parsed = uuidSchema.safeParse(mut.moduleUuid);
		if (parsed.success) this.modules.set(formUuid, parsed.data);
	}

	placement(doc: BlueprintDoc): CarrierPlacement {
		return {
			containingForm: (fieldUuid) => findContainingForm(doc, fieldUuid),
			moduleOfForm: (formUuid) => this.moduleOf(doc, formUuid),
		};
	}
}

/** A carrier's context from current doc structure, never a cached mirror. */
function carrierContext(
	doc: BlueprintDoc,
	carrier: string,
	placement: CarrierPlacement,
): CarrierContext {
	const identity = uuidSchema.safeParse(carrier);
	if (!identity.success) return {};
	const mod = ownRecordValue(doc.modules, carrier);
	if (mod) {
		return {
			moduleUuid: identity.data,
			...(mod.caseType !== undefined && { moduleCaseType: mod.caseType }),
		};
	}
	let formUuid: Uuid | undefined;
	if (ownRecordValue(doc.forms, carrier)) formUuid = identity.data;
	else if (ownRecordValue(doc.fields, carrier)) {
		formUuid = placement.containingForm(identity.data);
	} else return {};
	if (formUuid === undefined) return {};
	const moduleUuid = placement.moduleOfForm(formUuid);
	const moduleCaseType =
		moduleUuid !== undefined
			? ownRecordValue(doc.modules, moduleUuid)?.caseType
			: undefined;
	return {
		formUuid,
		...(moduleUuid !== undefined && { moduleUuid }),
		...(moduleCaseType !== undefined && { moduleCaseType }),
	};
}

/**
 * Drop every trace of `carrier` from the index in O(its own edges),
 * via its `out` mirror entry.
 */
function unindexCarrier(
	index: ReferenceIndex,
	carrier: string,
	emptied: ReferenceIndexBatch["emptied"],
): void {
	const entry = ownRecordValue(index.out, carrier);
	if (!entry) return;
	for (const target of Object.keys(entry.edges)) {
		const byCarrier = ownRecordValue(index.in, target);
		if (!byCarrier) continue;
		delete byCarrier[carrier];
		emptied.in.add(target);
	}
	for (const declaration of entry.decls ?? []) {
		removeFromBucket(index.decl, declaration, carrier, emptied.decl);
	}
	if (entry.ctx !== undefined)
		removeFromBucket(index.ctx, entry.ctx, carrier, emptied.ctx);
	delete index.out[carrier];
}

/**
 * The case type one write of `operation` saves to: the operation's
 * post-retype type (the module's case type for the form's own case), or the
 * type its `via` reaches through the current catalog. Undefined where
 * neither resolves; the validator refuses that write.
 */
function writeDestinationType(
	operation: CaseOperation,
	write: CaseOperationWrite,
	moduleCaseType: string | undefined,
	relationTypes: RelationTypes,
): string | undefined {
	if (write.fromLinkedRecord) return undefined;
	const operationType =
		operation.action === "own"
			? moduleCaseType
			: (operation.retype ?? operation.caseType);
	if (operationType === undefined || operationType.length === 0)
		return undefined;
	if (write.via === undefined) return operationType;
	const destination = resolveRelationDestination(
		{ kind: "ancestor", via: write.via },
		operationType,
		relationTypes(),
	);
	return destination.ok ? destination.caseType : undefined;
}

/** Register every property written by a form's case operations, on the
 * case type each write saves to (`writeDestinationType`), matching
 * effective property materialization and the mutation validator. Runs for
 * EVERY (re-)indexed form BEFORE any edge extraction in the same pass. */
function registerFormDeclarations(
	index: ReferenceIndex,
	doc: BlueprintDoc,
	carrier: string,
	placement: CarrierPlacement,
	relationTypes: RelationTypes,
): void {
	const form = ownRecordValue(doc.forms, carrier);
	if (!form) return;
	const moduleCaseType = carrierContext(doc, carrier, placement).moduleCaseType;
	const declarations = new Set<string>();
	for (const operation of form.caseOperations ?? []) {
		for (const write of operation.writes ?? []) {
			if (write.property.length === 0) continue;
			const caseType = writeDestinationType(
				operation,
				write,
				moduleCaseType,
				relationTypes,
			);
			if (caseType === undefined) continue;
			declarations.add(casePropertyDeclKey(caseType, write.property));
		}
	}
	if (declarations.size === 0) return;
	const entry = ownRecordValue(index.out, carrier) ?? {
		edges: recordFromEntries([]),
	};
	index.out[carrier] = entry;
	entry.decls = [...declarations];
	for (const declaration of declarations) {
		addToBucket(index.decl, declaration, carrier);
	}
}

// ── Edge sink ───────────────────────────────────────────────────────

interface EdgeSink {
	edge(targetKey: string, slot: string): void;
	markCtx(): void;
}

function makeSink(
	index: ReferenceIndex,
	carrier: string,
	ctx: CarrierContext,
): EdgeSink {
	const entry = () => {
		const existing = ownRecordValue(index.out, carrier) ?? {
			edges: recordFromEntries([]),
		};
		index.out[carrier] = existing;
		return existing;
	};
	return {
		edge(targetKey, slot) {
			const e = entry();
			const slots =
				ownRecordValue(e.edges, targetKey) ?? recordFromEntries<true>([]);
			slots[slot] = true;
			e.edges[targetKey] = slots;
			const byCarrier =
				ownRecordValue(index.in, targetKey) ?? recordFromEntries([]);
			index.in[targetKey] = byCarrier;
			const inSlots =
				ownRecordValue(byCarrier, carrier) ?? recordFromEntries<true>([]);
			inSlots[slot] = true;
			byCarrier[carrier] = inSlots;
		},
		markCtx() {
			if (ctx.moduleUuid === undefined) return;
			const e = entry();
			if (e.ctx !== undefined) return;
			e.ctx = ctx.moduleUuid;
			addToBucket(index.ctx, ctx.moduleUuid, carrier);
		},
	};
}

// ── Per-carrier extraction ──────────────────────────────────────────

// Relation-dependent carriers are re-extracted when a writer or typed load
// elsewhere changes the destinations, or an open read gains a declaration.
const RELATION_CATALOG_TARGET = "case-relation-catalog";
const FIRST_MENU_SUPPLIER = "first-menu-case-supplier";

// Changing a sibling can make this menu Advanced. That can move a guard
// onto a load or narrow the types available to a form through browse.
function menuKindTarget(moduleUuid: Uuid): string {
	return `case-link-menu-kind:${moduleUuid}`;
}

type RelationTypes = () => readonly CaseType[];

function relationTypesForPass(doc: BlueprintDoc): RelationTypes {
	let types: readonly CaseType[] | undefined;
	return () => (types ??= caseTypesWithRelations(doc));
}

function extractCarrierEdges(
	index: ReferenceIndex,
	doc: BlueprintDoc,
	carrier: string,
	ctx: CarrierContext,
	relationTypes: RelationTypes,
): void {
	const mod = ownRecordValue(doc.modules, carrier);
	if (mod) {
		const sink = makeSink(index, carrier, ctx);
		extractModuleEdges(sink, doc, mod, relationTypes);
		for (const { ref, expression } of expressionSlotValues(doc, {
			entity: "module",
			uuid: mod.uuid,
		})) {
			expressionEdges(sink, ref.slot, expression, doc, ctx, relationTypes);
		}
		return;
	}
	const form = ownRecordValue(doc.forms, carrier);
	if (form) {
		const sink = makeSink(index, carrier, ctx);
		extractFormEdges(sink, doc, form, ctx, relationTypes);
		for (const { ref, expression } of expressionSlotValues(doc, {
			entity: "form",
			uuid: form.uuid,
		})) {
			expressionEdges(sink, ref.slot, expression, doc, ctx, relationTypes);
		}
		return;
	}
	const field = ownRecordValue(doc.fields, carrier);
	if (field) {
		const sink = makeSink(index, carrier, ctx);
		extractFieldEdges(sink, field);
		for (const { ref, template } of translatedFieldProse(
			doc.localization,
			field,
		))
			extractProseRefs(sink, template, ref.slot);
		for (const { ref, expression } of expressionSlotValues(doc, {
			entity: "field",
			uuid: field.uuid,
		})) {
			expressionEdges(sink, ref.slot, expression, doc, ctx, relationTypes);
		}
		return;
	}
	const level = ownRecordValue(organizationLevelsOf(doc), carrier);
	if (level) {
		extractOrganizationLevelEdges(makeSink(index, carrier, ctx), level);
		return;
	}
	const property = ownRecordValue(locationPropertiesOf(doc), carrier);
	if (property) {
		extractLocationPropertyEdges(makeSink(index, carrier, ctx), property);
		return;
	}
	const persona = ownRecordValue(personasOf(doc), carrier);
	if (persona) {
		extractPersonaLocationEdges(makeSink(index, carrier, ctx), persona);
		return;
	}
	const automation = ownRecordValue(automationsOf(doc), carrier);
	if (automation) {
		extractAutomationEdges(makeSink(index, carrier, ctx), doc, automation);
	}
}

function automationScopeCaseType(
	doc: BlueprintDoc,
	automation: Automation,
	scope: "case" | "parent" | "host",
): string | undefined {
	if (scope === "case") return automation.caseType;
	const source = doc.caseTypes?.find(
		(type) => type.name === automation.caseType,
	);
	if (source?.parent_type === undefined) return undefined;
	if (scope === "host" && source.relationship !== "extension") {
		return undefined;
	}
	return source.parent_type;
}

function extractAutomationEdges(
	sink: EdgeSink,
	doc: BlueprintDoc,
	automation: Automation,
): void {
	sink.edge(caseTypeTargetKey(automation.caseType), "automation_case_type");
	for (const criterion of automation.criteria) {
		if (criterion.kind === "match-property") {
			const caseType = automationScopeCaseType(
				doc,
				automation,
				criterion.scope,
			);
			if (caseType !== undefined) {
				sink.edge(
					casePropertyTargetKey(caseType, criterion.property),
					"automation_criterion_property",
				);
			}
		} else if (criterion.kind === "location") {
			sink.edge(
				locationTargetKey(criterion.locationUuid),
				"automation_criterion_location",
			);
		}
	}
	if (automation.kind === "case-update") {
		for (const update of automation.updates) {
			for (const target of [
				update.target,
				...(update.value.kind === "case-property" ? [update.value.source] : []),
			]) {
				const caseType = automationScopeCaseType(doc, automation, target.scope);
				if (caseType !== undefined) {
					sink.edge(
						casePropertyTargetKey(caseType, target.property),
						"automation_update_property",
					);
				}
			}
		}
		return;
	}
	for (const recipient of automation.recipients) {
		if (recipient.kind === "location") {
			sink.edge(
				locationTargetKey(recipient.locationUuid),
				"automation_recipient_location",
			);
		} else if (
			recipient.kind === "case-property-username" ||
			recipient.kind === "case-property-user-id" ||
			recipient.kind === "case-property-email"
		) {
			sink.edge(
				casePropertyTargetKey(automation.caseType, recipient.property),
				"automation_recipient_property",
			);
		}
	}
	for (const levelUuid of automation.locationLevelUuids) {
		sink.edge(entityTargetKey(levelUuid), "automation_location_level");
	}
	for (const filter of automation.userDataFilters) {
		sink.edge(
			userPropertyTargetKey(filter.userPropertyUuid),
			"automation_user_data_filter",
		);
		for (const value of filter.values) {
			if (value.kind !== "case-property") continue;
			sink.edge(
				casePropertyTargetKey(value.caseType, value.property),
				"automation_user_data_filter_value",
			);
		}
	}
	for (const property of [
		automation.resetCaseProperty,
		automation.stopDateCaseProperty,
	]) {
		if (property !== undefined) {
			sink.edge(
				casePropertyTargetKey(automation.caseType, property),
				"automation_alert_property",
			);
		}
	}
	if (
		automation.schedule.kind === "timed" &&
		automation.schedule.start.kind === "case-property"
	) {
		sink.edge(
			casePropertyTargetKey(
				automation.caseType,
				automation.schedule.start.property,
			),
			"automation_schedule_property",
		);
	}
	const schedule = automation.schedule;
	if (schedule.kind === "timed") {
		for (const event of schedule.events) {
			if (event.timing.kind !== "case-property-time") continue;
			sink.edge(
				casePropertyTargetKey(automation.caseType, event.timing.property),
				"automation_schedule_property",
			);
		}
	}
	for (const event of schedule.events) {
		if (
			event.content.kind === "sms-survey" ||
			event.content.kind === "ivr" ||
			event.content.kind === "connect-survey"
		) {
			sink.edge(
				entityTargetKey(event.content.formUuid),
				"automation_content_form",
			);
		}
		const templates =
			event.content.kind === "email"
				? [
						event.content.subject,
						event.content.body.kind === "plain-text"
							? event.content.body.message
							: event.content.body.html,
					]
				: event.content.kind === "sms" ||
						event.content.kind === "sms-callback" ||
						event.content.kind === "connect-message"
					? [event.content.message]
					: [];
		for (const template of templates) {
			for (const part of template.parts) {
				if (part.kind !== "case-property") continue;
				sink.edge(
					casePropertyTargetKey(part.caseType, part.property),
					"automation_template_property",
				);
			}
		}
	}
}

function extractOrganizationLevelEdges(
	sink: EdgeSink,
	level: OrganizationLevel,
): void {
	const targets = new Set<string>();
	if (level.parentLevelUuid !== undefined) targets.add(level.parentLevelUuid);
	if (level.caseFlow.workers === "assigned") {
		const descendants = level.caseFlow.descendantCases;
		if (descendants.kind === "down-to") targets.add(descendants.levelUuid);
	}
	const book = level.addressBook;
	if (book.reach === "own-branch-limited") {
		for (const uuid of book.levelUuids) targets.add(uuid);
	} else if (book.reach === "shared-branch") {
		targets.add(book.fromLevelUuid);
	}
	if (book.reach !== "own-branch-limited") {
		if (book.downToLevelUuid !== undefined) targets.add(book.downToLevelUuid);
	}
	if (
		(book.reach === "own-branch" || book.reach === "own-branch-limited") &&
		book.alsoIncludeTopDownToLevelUuid !== undefined
	) {
		targets.add(book.alsoIncludeTopDownToLevelUuid);
	}
	for (const target of targets) {
		sink.edge(entityTargetKey(target), "organization_level_setting");
	}
}

function extractLocationPropertyEdges(
	sink: EdgeSink,
	property: LocationProperty,
): void {
	for (const levelUuid of property.levelUuids ?? []) {
		sink.edge(entityTargetKey(levelUuid), "location_property_level");
	}
}

function extractPersonaLocationEdges(sink: EdgeSink, persona: Persona): void {
	for (const locationUuid of assignedLocationUuids(persona.locations)) {
		sink.edge(locationTargetKey(locationUuid), "persona_location");
	}
}

function extractFieldEdges(sink: EdgeSink, field: Field): void {
	const repeatMode = field.kind === "repeat" ? field.repeat_mode : undefined;
	for (const slot of fieldReferenceSlotsFor(field.kind, repeatMode)) {
		switch (slot.kind) {
			case "expression":
				// Every expression, including a dynamic source's filter, is
				// extracted by the registry's shared typed-address enumeration.
				break;
			case "prose":
				for (const value of readSlotValues(field, slot.path)) {
					extractProseRefs(sink, value.value as ProseTemplate, slot.slot);
				}
				break;
			case "case-type-ref":
				for (const value of readSlotStrings(field, slot.path)) {
					if (value.text.length > 0)
						sink.edge(caseTypeTargetKey(value.text), slot.slot);
				}
				break;
			case "options-source":
				if (
					(field.kind === "single_select" || field.kind === "multi_select") &&
					field.optionsSource.kind === "cases"
				) {
					sink.edge(caseTypeTargetKey(field.optionsSource.caseType), slot.slot);
					sink.edge(
						casePropertyTargetKey(
							field.optionsSource.caseType,
							field.optionsSource.labelProperty,
						),
						slot.slot,
					);
					if (field.optionsSource.sortProperty !== undefined)
						sink.edge(
							casePropertyTargetKey(
								field.optionsSource.caseType,
								field.optionsSource.sortProperty,
							),
							slot.slot,
						);
				}
				break;
			// No field slot names a case property: what a field saves to is
			// its form's case operations, indexed on the form.
			case "entity-uuid":
				for (const value of readSlotStrings(field, slot.path))
					sink.edge(entityTargetKey(value.text), slot.slot);
				break;
			case "case-property-ref":
			case "relation-path":
			case "datum-ref":
			case "worker-property-ref":
				break;
			default: {
				const _exhaustive: never = slot.kind;
				break;
			}
		}
	}
}

/** The link targets the form-link slot entry at `path` holds: each
 * destination's, or the otherwise link's. */
function formLinkTargetsAt(
	form: Form,
	path: string,
): readonly FormLinkTarget[] {
	if (path.startsWith("otherwise."))
		return form.otherwise?.kind === "link" ? [form.otherwise.target] : [];
	return (form.formLinks ?? []).map((link) => link.target);
}

/** The carried values the form-link slot entry at `path` holds: each
 * destination's, or the otherwise link's. */
function formLinkDatumsAt(
	form: Form,
	path: string,
): readonly (readonly FormLinkDatum[])[] {
	if (path.startsWith("otherwise."))
		return form.otherwise?.kind === "link" ? [form.otherwise.datums ?? []] : [];
	return (form.formLinks ?? []).map((link) => link.datums ?? []);
}

function extractFormEdges(
	sink: EdgeSink,
	doc: BlueprintDoc,
	form: Form,
	ctx: CarrierContext,
	relationTypes: RelationTypes,
): void {
	const operations = form.caseOperations;
	if (ctx.moduleUuid && hasAutomaticCarry(form))
		sink.edge(menuKindTarget(ctx.moduleUuid), "form_link_target");
	if (ctx.moduleUuid && operations) {
		const menu = menuKindTarget(ctx.moduleUuid);
		if (
			linkTypesDependOnLayout(operations) &&
			operations.some(isUnplacedSessionGuard)
		)
			sink.edge(menu, "case_operation_link_target_type");
		// An explicit choice already makes its menu Advanced. An implicit
		// choice can gain or lose the extra browse types as the menu changes.
		// A saved ID calculation can return that choice in any of its branches.
		if (
			form.caseSelections === undefined &&
			form.type !== "registration" &&
			operations.some(
				(op) =>
					(op.action === "own" ||
						op.target?.kind === "session" ||
						isSelectedEntryCaseTarget(op.target) ||
						(op.placement?.kind === "save-to-case" &&
							op.placement.keepTargetId)) &&
					(op.links?.length ||
						op.writes?.some((write) => write.via?.[0]?.throughCaseType)),
			)
		)
			sink.edge(menu, "form_selection_source");
	}
	for (const assignment of form.openingAssignments ?? []) {
		const slot = "opening_assignment";
		sink.edge(entityTargetKey(assignment.field), slot);
		if (assignment.source.kind === "selection")
			sink.edge(entityTargetKey(assignment.source.selection), slot);
		for (const step of assignment.via ?? [])
			if (step.throughCaseType)
				sink.edge(caseTypeTargetKey(step.throughCaseType), slot);
		const type = openingAssignmentPropertyType(doc, form.uuid, assignment);
		if (type) sink.edge(casePropertyTargetKey(type, assignment.property), slot);
	}
	if (form.shadowOf) {
		sink.markCtx();
		if (
			ctx.moduleUuid &&
			form.shadowOf.selections.some((row) => row.source.kind === "choose")
		)
			sink.edge(menuKindTarget(ctx.moduleUuid), "form_selection_source");
		sink.edge(entityTargetKey(form.shadowOf.form), "shared_form");
		for (const choice of form.shadowOf.selections)
			if (choice.kind === "replace")
				sink.edge(entityTargetKey(choice.selection), "form_selection_source");
	}
	for (const choice of entrySelectionSettings(form) ?? []) {
		const slot = "form_selection_source";
		sink.edge(caseTypeTargetKey(choice.caseType), slot);
		if (choice.automaticDetailsMenu?.kind === "menu")
			sink.edge(entityTargetKey(choice.automaticDetailsMenu.module), slot);
		const src = choice.source;
		if (src.kind === "choose") {
			sink.edge(entityTargetKey(src.module), slot);
			if (src.under) {
				sink.edge(entityTargetKey(src.under.selection), slot);
				if (typeof src.under.relationship === "object")
					sink.edge(entityTargetKey(src.under.relationship.question), slot);
			}
		} else if (src.kind === "index")
			sink.edge(entityTargetKey(src.selection), slot);
		else if (src.kind === "worker-data") {
			sink.edge(
				src.property.kind === "session-user-property"
					? userPropertyTargetKey(src.property.userPropertyUuid)
					: workerFieldNameTargetKey(src.property.field),
				slot,
			);
		}
	}
	for (const slot of FORM_REFERENCE_SLOTS) {
		switch (slot.kind) {
			case "expression":
				break;
			case "case-type-ref":
				for (const value of readSlotStrings(form, slot.path)) {
					if (value.text.length > 0)
						sink.edge(caseTypeTargetKey(value.text), slot.slot);
				}
				break;
			case "entity-uuid":
				if (slot.slot === "form_link_target") {
					// The slot is held at two paths, the destinations' and the
					// otherwise link's; each entry reads its own. A `this-form`
					// target names no entity: it is the form itself.
					for (const target of formLinkTargetsAt(form, slot.path)) {
						if (target.type === "this-form") continue;
						sink.edge(entityTargetKey(target.moduleUuid), slot.slot);
						if (target.type === "form")
							sink.edge(entityTargetKey(target.formUuid), slot.slot);
					}
				} else {
					for (const value of readSlotStrings(form, slot.path)) {
						if (value.text.length > 0)
							sink.edge(entityTargetKey(value.text), slot.slot);
					}
				}
				break;
			case "datum-ref":
				for (const datums of formLinkDatumsAt(form, slot.path)) {
					for (const datum of datums)
						datumEdges(sink, slot.slot, datum.name, ctx);
				}
				break;
			case "case-property-ref":
				for (const value of readSlotStrings(form, slot.path)) {
					const operation = form.caseOperations?.[value.indices[0] ?? -1];
					const write = operation?.writes?.[value.indices[1] ?? -1];
					if (operation === undefined || write === undefined) continue;
					// The form's own case takes the module's case type, so a
					// module retype re-keys its writes.
					if (operation.action === "own") sink.markCtx();
					if (followsRestoredWritePath(write)) {
						const scope = linkedWritePropertyScope(
							doc,
							form.uuid,
							operation,
							write,
							relationTypes(),
						);
						for (const type of scope.types)
							sink.edge(casePropertyTargetKey(type, write.property), slot.slot);
						continue;
					}
					const caseType = writeDestinationType(
						operation,
						write,
						ctx.moduleCaseType,
						relationTypes,
					);
					if (caseType !== undefined && value.text.length > 0)
						sink.edge(casePropertyTargetKey(caseType, value.text), slot.slot);
				}
				break;
			case "relation-path":
				for (const value of readSlotValues(form, slot.path)) {
					const via = value.value as CaseOperationWrite["via"];
					if (via !== undefined)
						relationHintEdges(sink, slot.slot, { kind: "ancestor", via });
				}
				break;
			default: {
				const _exhaustive: never = slot;
				break;
			}
		}
	}
}

function extractModuleEdges(
	sink: EdgeSink,
	doc: BlueprintDoc,
	mod: Module,
	relationTypes: RelationTypes,
): void {
	const effectiveType = menuWithInheritedCaseSettings(doc, mod.uuid)?.caseType;
	// The first form on a root menu can supply the selection keys of a
	// child even if the root has no case links or destinations of its own.
	if (mod.parentModuleUuid)
		sink.edge(menuKindTarget(mod.parentModuleUuid), "module_parent");
	for (const slot of MODULE_REFERENCE_SLOTS) {
		switch (slot.kind) {
			case "expression":
			case "case-tile-grouping":
			case "options-source":
				break;
			case "entity-uuid":
				for (const value of readSlotStrings(mod, slot.path)) {
					if (value.text.length > 0)
						sink.edge(entityTargetKey(value.text), slot.slot);
				}
				break;
			case "case-type-ref":
				if (slot.slot === "search_filter_ancestor_type") {
					for (const filter of mod.caseListConfig?.searchFilters ?? [])
						relationHintEdges(sink, slot.slot, searchFilterWalk(filter));
					break;
				}
				for (const value of readSlotStrings(mod, slot.path))
					if (value.text) sink.edge(caseTypeTargetKey(value.text), slot.slot);
				break;
			case "worker-property-ref":
				for (const value of readSlotStrings(mod, slot.path))
					sink.edge(userPropertyTargetKey(value.text), slot.slot);
				break;
			case "case-property-ref":
				if (slot.slot === "search_filter_property") {
					for (const filter of mod.caseListConfig?.searchFilters ?? []) {
						if (!("target" in filter) || filter.target.kind !== "property")
							continue;
						const walk = searchFilterWalk(filter);
						const destination = resolveRelationDestination(
							walk,
							mod.caseType,
							doc.caseTypes ?? [],
						);
						if (!destination.ok) continue;
						sink.edge(
							casePropertyTargetKey(
								destination.caseType,
								filter.target.property,
							),
							slot.slot,
						);
						if (walk !== undefined)
							sink.edge(caseTypeTargetKey(destination.caseType), slot.slot);
					}
				} else if (slot.slot === "case_list_column_field") {
					if (effectiveType === undefined) break;
					for (const column of mod.caseListConfig?.columns ?? []) {
						if (column.kind === "calculated") continue;
						if (column.readFrom && !column.workerPropertyUuid)
							sink.edge(workerFieldNameTargetKey(column.field), slot.slot);
						// A column read through a relation names a property of the
						// case its walk reaches, and the walk names that type
						// (the walk's own hints are `case_list_column_via`'s).
						for (const caseType of columnCaseScopes(
							doc,
							{ ...mod, caseType: effectiveType },
							column,
						).flatMap((origin) =>
							column.via === undefined
								? [origin]
								: columnPropertyBindings(column, origin, relationTypes()),
						)) {
							sink.edge(
								casePropertyTargetKey(caseType, column.field),
								slot.slot,
							);
							if (column.via !== undefined)
								sink.edge(caseTypeTargetKey(caseType), slot.slot);
						}
					}
				} else if (slot.slot === "search_input_property") {
					for (const input of mod.caseListConfig?.searchInputs ?? []) {
						if (input.kind !== "simple") continue;
						const destination = resolveRelationDestination(
							input.via,
							effectiveType,
							input.via === undefined || input.via.kind === "self"
								? (doc.caseTypes ?? [])
								: relationTypes(),
						);
						if (!destination.ok) continue;
						sink.edge(
							casePropertyTargetKey(destination.caseType, input.property),
							slot.slot,
						);
						if (input.via !== undefined && input.via.kind !== "self")
							sink.edge(caseTypeTargetKey(destination.caseType), slot.slot);
					}
				}
				break;
			case "relation-path":
				if (slot.slot === "case_list_column_via") {
					for (const column of mod.caseListConfig?.columns ?? []) {
						if (column.kind !== "calculated" && column.via !== undefined)
							relationHintEdges(sink, slot.slot, columnRelationPath(column));
					}
				} else {
					for (const input of mod.caseListConfig?.searchInputs ?? []) {
						if (input.kind === "simple")
							relationHintEdges(sink, slot.slot, input.via);
					}
				}
				break;
			default: {
				const _exhaustive: never = slot;
				break;
			}
		}
	}
	for (const property of moduleCaseProperties(doc, mod, relationTypes)) {
		for (const type of property.types) {
			sink.edge(casePropertyTargetKey(type, property.name), property.slot);
			if (property.throughRelation)
				sink.edge(caseTypeTargetKey(type), property.slot);
		}
	}
}

// ── Expression leaf extraction ──────────────────────────────────────

function formNodeEdges(sink: EdgeSink, slot: string, node: FormNodeRef): void {
	switch (node.kind) {
		case "field":
			sink.edge(entityTargetKey(node.uuid), slot);
			return;
		case "repeat":
		case "repeat-row":
			sink.edge(entityTargetKey(node.repeat), slot);
			return;
		case "form-root":
		case "form-meta":
			sink.edge(entityTargetKey(node.form), slot);
			return;
		case "form-case-effect":
			sink.edge(entityTargetKey(node.operation), slot);
			return;
		case "form-child-path":
			formNodeEdges(sink, slot, node.anchor);
			return;
		case "connect-learn":
		case "connect-assessment":
		case "connect-delivery":
		case "connect-task":
			sink.edge(entityTargetKey(node.activity), slot);
			return;
	}
}

function datumEdges(
	sink: EdgeSink,
	slot: string,
	datum: DatumRef,
	ctx: CarrierContext,
): void {
	switch (datum.kind) {
		case "form-selection":
			sink.edge(entityTargetKey(datum.selection), slot);
			break;
		case "entry-value":
			sink.edge(entityTargetKey(datum.datum), slot);
			break;
		case "selected-case":
		case "tile-group-parents":
			sink.edge(entityTargetKey(datum.module), slot);
			return;
		case "new-child-case":
			sink.edge(caseTypeTargetKey(datum.caseType), slot);
			if (datum.operation !== undefined)
				sink.edge(entityTargetKey(datum.operation), slot);
			break;
		case "new-case":
		case "worker-record":
			break;
	}
	if (ctx.formUuid !== undefined)
		sink.edge(entityTargetKey(ctx.formUuid), slot);
}

/** Identity metadata on path filters matters just as much as their predicates. */
function termEdges(
	sink: EdgeSink,
	slot: string,
	term: Term,
	doc: BlueprintDoc,
	ctx: CarrierContext,
	relationTypes: RelationTypes,
): void {
	if (
		term.kind === "field" ||
		term.kind === "form-node" ||
		term.kind === "repeat-row"
	) {
		for (const filter of term.filters ?? [])
			formNodeEdges(sink, slot, filter.step);
	}
	switch (term.kind) {
		case "field":
			sink.edge(entityTargetKey(term.uuid), slot);
			return;
		case "capture-link":
			sink.edge(entityTargetKey(term.field), slot);
			return;
		case "form-node":
			formNodeEdges(sink, slot, term.node);
			return;
		case "repeat-row":
			sink.edge(entityTargetKey(term.repeat), slot);
			return;
		case "search-field-nodes":
			if (term.supplier !== undefined)
				sink.edge(entityTargetKey(term.supplier), slot);
			return;
		case "input":
			sink.edge(entityTargetKey(term.searchInputUuid), slot);
			if (term.supplier !== undefined)
				sink.edge(entityTargetKey(term.supplier), slot);
			return;
		case "session-user-property":
			sink.edge(userPropertyTargetKey(term.userPropertyUuid), slot);
			if (term.source === "worker-record" && ctx.formUuid !== undefined)
				sink.edge(entityTargetKey(ctx.formUuid), slot);
			return;
		case "session-user":
			sink.edge(workerFieldNameTargetKey(term.field), slot);
			if (term.source === "worker-record" && ctx.formUuid !== undefined)
				sink.edge(entityTargetKey(ctx.formUuid), slot);
			return;
		case "fixed-location":
			sink.edge(locationTargetKey(term.locationUuid), slot);
			return;
		case "owner-location-at-level":
			sink.edge(entityTargetKey(term.levelUuid), slot);
			sink.edge(caseTypeTargetKey(term.ownerCaseType), slot);
			return;
		case "form-case":
			sink.edge(caseTypeTargetKey(term.caseType), slot);
			sink.edge(casePropertyTargetKey(term.caseType, term.property), slot);
			return;
		case "prop": {
			if (term.caseType !== undefined)
				sink.edge(caseTypeTargetKey(term.caseType), slot);
			if (
				term.readReached &&
				term.via?.kind === "ancestor" &&
				term.caseType !== undefined
			) {
				for (const name of columnPropertyBindings(
					{ field: term.property, via: term.via.via },
					term.caseType,
					relationTypes(),
				)) {
					sink.edge(caseTypeTargetKey(name), slot);
					sink.edge(casePropertyTargetKey(name, term.property), slot);
				}
				return;
			}
			const destination = resolveRelationDestination(
				term.via,
				term.caseType,
				term.via === undefined || term.via.kind === "self"
					? (doc.caseTypes ?? [])
					: relationTypes(),
			);
			if (destination.ok)
				sink.edge(
					casePropertyTargetKey(destination.caseType, term.property),
					slot,
				);
			return;
		}
		case "choice":
			sink.edge(entityTargetKey(term.field), slot);
			for (const option of term.options)
				sink.edge(entityTargetKey(option), slot);
			return;
		case "case-type":
			sink.edge(caseTypeTargetKey(term.caseType), slot);
			return;
		case "case-index":
			if (term.caseType !== undefined)
				sink.edge(caseTypeTargetKey(term.caseType), slot);
			return;
		case "selected-case-row-id":
			return;
		case "session-datum":
			datumEdges(sink, slot, term.datum, ctx);
			return;
		case "location-level":
			sink.edge(entityTargetKey(term.levelUuid), slot);
			return;
		case "worker-group-field":
			break;
		case "location-field":
			if (typeof term.field !== "string")
				sink.edge(
					entityTargetKey(
						"level" in term.field ? term.field.level : term.field.property,
					),
					slot,
				);
			return;
		case "session-context":
		case "session-context-nodes":
		case "table-column":
		case "literal":
		case "restored-links":
		case "choice-row-node":
		case "restored-property":
		case "search-result-field":
		case "case-row-type":
			return;
		default: {
			const _exhaustive: never = term;
			break;
		}
	}
}

/** The walk a search filter's target takes to the record it matches, if any. */
function searchFilterWalk(filter: SearchFilter): RelationPath | undefined {
	if (!("target" in filter)) return undefined;
	const target = filter.target;
	return "ancestors" in target && target.ancestors !== undefined
		? { kind: "ancestor", via: target.ancestors }
		: undefined;
}

function relationHintEdges(
	sink: EdgeSink,
	slot: string,
	via: RelationPath | undefined,
): void {
	if (via === undefined || via.kind === "self") return;
	sink.edge(RELATION_CATALOG_TARGET, slot);
	if (via.kind === "ancestor") {
		for (const step of via.via)
			if (step.throughCaseType)
				sink.edge(caseTypeTargetKey(step.throughCaseType), slot);
		return;
	}
	if (via.ofCaseType) sink.edge(caseTypeTargetKey(via.ofCaseType), slot);
}

/* Reducers remain total over malformed historical shapes. Both rebuild and
 * incremental extraction use this same guard; admission owns shape errors. */
function expressionEdges(
	sink: EdgeSink,
	slot: string,
	expression: Expression,
	doc: BlueprintDoc,
	ctx: CarrierContext,
	relationTypes: RelationTypes,
): void {
	try {
		walkExpression(expression, {
			visitTerm: (term) => termEdges(sink, slot, term, doc, ctx, relationTypes),
			visitRelation: (relation) => relationHintEdges(sink, slot, relation),
			visitExpression: (node) => {
				switch (node.kind) {
					case "id-of":
						sink.edge(entityTargetKey(node.opUuid), slot);
						break;
					case "choice-name":
						sink.edge(entityTargetKey(node.field), slot);
						break;
					case "itext":
						sink.edge(entityTargetKey(node.unit.field), slot);
						if (node.unit.role === "select-option-label")
							sink.edge(entityTargetKey(node.unit.option), slot);
						break;
					case "case-list-lookup-count":
					case "selected-cases":
						sink.edge(entityTargetKey(node.module), slot);
						break;
					case "cases":
						if (
							node.source === "search-results" &&
							ctx.moduleUuid !== undefined
						) {
							sink.markCtx();
							sink.edge(entityTargetKey(node.supplier ?? ctx.moduleUuid), slot);
						}
						break;
				}
			},
		});
	} catch (error) {
		console.warn(
			`referenceIndex: couldn't read references in "${slot}" because its stored expression has an unrecognized shape. Inspect the slot before editing its referenced entities.`,
			error,
		);
	}
}

// ── Prose extraction ────────────────────────────────────────────────

/**
 * Edges for one canonical prose template. Text parts are always inert,
 * including hashtag-looking text; only typed parts are references.
 */
function extractProseRefs(
	sink: EdgeSink,
	template: ProseTemplate,
	slot: string,
): void {
	if (!template || !Array.isArray(template.parts)) return;
	for (const part of template.parts) {
		switch (part.kind) {
			case "text":
			// A calculated value's reads are the expression enumeration's,
			// under this same prose slot.
			case "value":
				break;
			case "user-ref":
				sink.edge(workerFieldNameTargetKey(part.property), slot);
				break;
			case "field-ref":
				sink.edge(entityTargetKey(part.uuid), slot);
				break;
			case "case-ref":
				sink.edge(caseTypeTargetKey(part.caseType), slot);
				sink.edge(casePropertyTargetKey(part.caseType, part.property), slot);
				break;
			case "user-property-ref":
				sink.edge(userPropertyTargetKey(part.userPropertyUuid), slot);
				break;
			default: {
				const _exhaustive: never = part;
				break;
			}
		}
	}
}

// ── Builders + accessors ────────────────────────────────────────────

/**
 * Derive the whole index from the doc alone — the hydration builder
 * AND the oracle the incremental maintenance is fuzz-proven against.
 * Two phases: declarations first (every form's case-operation
 * writes), then edges — same order the maintenance pass keeps,
 * so the two builders settle identical structures.
 */
export function buildReferenceIndex(given: BlueprintDoc): ReferenceIndex {
	// Settled, so the app-wide answers each carrier's extraction asks for are
	// derived once (`settled.ts::settledCopyOf`).
	const doc = settledCopyOf(given);
	const index = emptyReferenceIndex();
	const placement = documentPlacement(doc);
	const contexts = new Map<string, CarrierContext>();
	const relationTypes = relationTypesForPass(doc);
	const carriers = [
		...Object.keys(doc.modules),
		...Object.keys(doc.forms),
		...Object.keys(doc.fields),
		...Object.keys(organizationLevelsOf(doc)),
		...Object.keys(locationPropertiesOf(doc)),
		...Object.keys(personasOf(doc)),
		...Object.keys(automationsOf(doc)),
	];
	for (const carrier of carriers) {
		contexts.set(carrier, carrierContext(doc, carrier, placement));
	}
	for (const carrier of Object.keys(doc.forms)) {
		registerFormDeclarations(index, doc, carrier, placement, relationTypes);
	}
	for (const carrier of carriers) {
		extractCarrierEdges(
			index,
			doc,
			carrier,
			contexts.get(carrier) ?? {},
			relationTypes,
		);
	}
	return index;
}

function nestedSetBucketIsOwn(bucket: SetBucket): boolean {
	if (!isOwnRecord(bucket)) return false;
	return Object.values(bucket).every((members) => isOwnRecord(members));
}

function referenceIndexRootsAreOwn(index: ReferenceIndex): boolean {
	return (
		isOwnRecord(index.in) &&
		isOwnRecord(index.out) &&
		isOwnRecord(index.decl) &&
		isOwnRecord(index.ctx)
	);
}

/**
 * A reference index can survive HMR or be supplied by a test fixture even
 * though it is never persisted. Reject an old ordinary-object shape at the
 * accessor boundary so incremental writes never consult inherited carriers.
 */
function referenceIndexIsOwn(index: ReferenceIndex): boolean {
	if (
		!referenceIndexRootsAreOwn(index) ||
		!nestedSetBucketIsOwn(index.decl) ||
		!nestedSetBucketIsOwn(index.ctx)
	) {
		return false;
	}
	for (const byCarrier of Object.values(index.in)) {
		if (!isOwnRecord(byCarrier)) return false;
		for (const slots of Object.values(byCarrier)) {
			if (!isOwnRecord(slots)) return false;
		}
	}
	for (const entry of Object.values(index.out)) {
		if (!isOwnRecord(entry.edges)) return false;
		for (const slots of Object.values(entry.edges)) {
			if (!isOwnRecord(slots)) return false;
		}
	}
	return true;
}

/**
 * The index of each settled document that holds none of its own, built on the
 * first question and frozen. A settled document cannot change, so its index
 * cannot either; without this every reference question about a hydrated
 * document would build the whole index again.
 */
const settledIndexes = new WeakMap<BlueprintDoc, ReferenceIndex>();

/** The index `doc` holds or the one already derived for it; none where it
 * has neither. Never builds one, so the build itself can ask. */
function heldIndex(doc: BlueprintDoc): ReferenceIndex | undefined {
	return doc.refIndex ?? settledIndexes.get(documentValue(doc));
}

function derivedReferenceIndex(given: BlueprintDoc): ReferenceIndex {
	const doc = documentValue(given);
	const known = settledIndexes.get(doc);
	if (known !== undefined) return known;
	const index = buildReferenceIndex(doc);
	if (isDeeplySettled(doc)) settledIndexes.set(doc, freeze(index, true));
	return index;
}

/**
 * The live index of `doc`, seeded when absent (every apply entry point calls
 * this). A draft and an open document take the index as their `refIndex`,
 * which the batch's increments then write to. A frozen document cannot take
 * one, so its index is the remembered one and nothing is written.
 */
export function ensureReferenceIndex(doc: BlueprintDoc): ReferenceIndex {
	if (doc.refIndex !== undefined && referenceIndexIsOwn(doc.refIndex))
		return doc.refIndex;
	if (!isDraft(doc) && Object.isFrozen(doc)) return derivedReferenceIndex(doc);
	doc.refIndex = buildReferenceIndex(doc);
	return doc.refIndex;
}

/**
 * A settled document that carries its reference index as a key, for a
 * consumer that reads `refIndex` off the document itself (the doc store's
 * overlay, a committed document handed back to a writer). `doc` must be
 * settled; the document returned shares every part of it.
 */
export function withReferenceIndex(doc: BlueprintDoc): BlueprintDoc {
	if (doc.refIndex !== undefined && referenceIndexIsOwn(doc.refIndex))
		return doc;
	return freeze({ ...doc, refIndex: buildReferenceIndex(doc) }, true);
}

/**
 * The index for a doc a caller cannot (or must not) mutate. A document
 * without one gets the derived index: remembered where the document is
 * settled, a fresh build per question where it is still open (a one-off
 * O(doc) cost, for read-only widenings and test fixtures).
 */
function getReferenceIndex(doc: BlueprintDoc): ReferenceIndex {
	// Queries enumerate nested buckets through Object.keys/entries and perform
	// own reads at their roots, so the five root prototypes are the constant-time
	// safety gate. `ensureReferenceIndex` performs the recursive validation once
	// before any incremental mutation is allowed.
	if (doc.refIndex !== undefined && referenceIndexRootsAreOwn(doc.refIndex))
		return doc.refIndex;
	return derivedReferenceIndex(doc);
}

// ── Queries ─────────────────────────────────────────────────────────

/** Carrier uuids holding ≥1 edge to `targetKey` ("who references X?"). */
export function referencingCarrierUuids(
	doc: BlueprintDoc,
	targetKey: string,
): string[] {
	return Object.keys(
		ownRecordValue(getReferenceIndex(doc).in, targetKey) ?? {},
	);
}

/**
 * The slot-level flavor of `referencingCarrierUuids`: carrier uuid →
 * the registry slot ids its edges to `targetKey` live on. For
 * consumers that dispatch on WHERE a reference sits, not just who
 * holds it — the unwritten-property derivation
 * (`unwrittenProperties.ts`) reads a property's read edges through
 * this to phrase each one by its slot.
 */
export function referencingSlotsOf(
	doc: BlueprintDoc,
	targetKey: string,
): ReadonlyMap<string, readonly string[]> {
	const byCarrier = ownRecordValue(getReferenceIndex(doc).in, targetKey) ?? {};
	const result = new Map<string, readonly string[]>();
	for (const [carrier, slots] of Object.entries(byCarrier)) {
		result.set(carrier, Object.keys(slots));
	}
	return result;
}

/** Every custom worker-information UUID referenced by any indexed AST slot. */
export function referencedUserPropertyUuids(doc: BlueprintDoc): string[] {
	const incoming = getReferenceIndex(doc).in;
	/* A batch drops the records it emptied only at its end. */
	return Object.keys(incoming)
		.filter(
			(key) =>
				key.startsWith(USER_PROPERTY_TARGET_PREFIX) &&
				!isEmptyRecord(incoming[key] ?? {}),
		)
		.map((key) => key.slice(USER_PROPERTY_TARGET_PREFIX.length));
}

/** Form uuids whose case operations write the `(caseType, property)` pair.
 *  A field writes nothing itself; the fields a form saves to the pair are
 *  `lib/domain/caseWriteViews.ts::formCaseWriteViews` of each form. */
export function declarersOf(
	doc: BlueprintDoc,
	caseType: string,
	property: string,
): string[] {
	return Object.keys(
		ownRecordValue(
			getReferenceIndex(doc).decl,
			casePropertyDeclKey(caseType, property),
		) ?? {},
	);
}

// ── Per-mutation maintenance ────────────────────────────────────────

/**
 * The carriers a mutation can change, captured BEFORE the reducer runs —
 * removed subtrees and re-keyed-edge carriers are only knowable from pre-state.
 *
 * Every carrier is nameable here because every mutation names its own targets:
 * a duplicate arrives as ordinary `addField`s carrying the clone uuids, so
 * there is nothing left that the reducer discovers on the way past.
 */
export interface ReferenceIndexMaintenance {
	carriers: Set<string>;
	previousRelationEvidence?: Map<string, string>;
}

// A shared entry owns its destinations, while its parent supplies the
// questions and case changes that determine what can be passed on. An
// intervening entry can change a queued case even without links of its own.
function carryingEntries(doc: BlueprintDoc, form: Form): Uuid[] {
	if (!declaresAndroid(doc)) return [];
	const entries = hasAndroidCarry(doc, form.uuid) ? [form.uuid] : [];
	const index = heldIndex(doc);
	if (form.shadowOf || !index) return entries;
	const inbound = ownRecordValue(index.in, entityTargetKey(form.uuid));
	for (const [uuid, slots] of Object.entries(inbound ?? {})) {
		if (!slots.shared_form) continue;
		const entry = ownRecordValue(doc.forms, uuid);
		if (entry?.shadowOf?.form === form.uuid && hasAndroidCarry(doc, entry.uuid))
			entries.push(entry.uuid);
	}
	return entries;
}

function layoutAffectsRelations(doc: BlueprintDoc, form: Form): boolean {
	return (
		(!!form.caseOperations && linkTypesDependOnLayout(form.caseOperations)) ||
		carryingEntries(doc, form).length > 0
	);
}

/** A queued ID can have a narrower set of types than the intervening
 * form normally accepts. Compare what reaches the waiting choice even if
 * the intervening form's overall set of submitted types stays the same. */
function queuedReceivers(doc: BlueprintDoc, entry: Uuid) {
	const targets = waitingForEntry(doc, entry);
	if (!targets?.size) return;
	return [...targets].map((target) => {
		const received = automaticCarriedTypes(doc, target);
		return [
			target,
			Array.from(received ?? [], ([id, types]) => [id, ...types]),
		];
	});
}

function relationEvidence(
	doc: BlueprintDoc,
	carrier: string,
	batch: ReferenceIndexBatch,
): string {
	const index = heldIndex(doc);
	if (carrier === FIRST_MENU_SUPPLIER) return firstMenuCaseSupplier(doc) ?? "";
	const uuid = uuidSchema.safeParse(carrier);
	if (!uuid.success) return "";
	const form = ownRecordValue(doc.forms, carrier);
	const module = form && batch.moduleOf(doc, uuid.data);
	const origin =
		module === undefined
			? undefined
			: ownRecordValue(doc.modules, module)?.caseType;
	const relations = carrierCaseRelations(doc, uuid.data, origin);
	// On Android a destination can receive a selected case without
	// browsing again. Compare the sources even when they write no links.
	if (form) {
		const supplies = carryingEntries(doc, form)
			.map((entry) => {
				const source = automaticCarryInputs(doc, entry);
				const queued = queuedReceivers(doc, entry);
				return queued ? [source, queued] : source;
			})
			.filter((source) => source !== undefined);
		if (supplies.length) return JSON.stringify([relations, supplies]);
	}
	// Compare the kind once per menu. This avoids deriving the layout of
	// every sibling for every edit.
	if (
		ownRecordValue(doc.modules, carrier) &&
		index &&
		ownRecordValue(index.in, menuKindTarget(uuid.data))
	)
		return JSON.stringify([
			relations,
			advancedKindTriggers(doc, uuid.data).length > 0,
		]);
	return JSON.stringify(relations);
}

/** A parent selection can follow a link written anywhere in the app
 * (`appCaseRelations.ts::parentSelectionIndex`). An after-submit link
 * can also make its source menu Advanced when its destination changes. */
function relationMenus(doc: BlueprintDoc): Uuid[] {
	const index = heldIndex(doc);
	return doc.moduleOrder.filter(
		(uuid) =>
			ownRecordValue(doc.modules, uuid)?.parentCaseModuleUuid ||
			(index && ownRecordValue(index.in, menuKindTarget(uuid))),
	);
}

function previousRelations(
	doc: BlueprintDoc,
	batch: ReferenceIndexBatch,
	carriers: Iterable<string> = [],
	related: readonly Uuid[] = relationMenus(doc),
): Map<string, string> {
	return new Map(
		[...new Set([...carriers, ...related])].map((uuid) => [
			uuid,
			relationEvidence(doc, uuid, batch),
		]),
	);
}

/** Case conditions belong to the form. A display condition controlling
 * a submitted change belongs to its group, even when another group
 * tests the same answer. Follow just the indexed readers of that answer
 * or choice, including when the question has not arrived yet. */
function readsCaseCondition(
	doc: BlueprintDoc,
	formUuid: Uuid,
	readers: ReferenceIndex["in"][string],
): boolean {
	// A link can survive a later change of type. Both a separate type
	// assignment and a registration's own open can test the same choice.
	const form = ownRecordValue(readers, formUuid);
	if (
		form?.case_operation_condition ||
		form?.case_operation_retype_condition ||
		form?.form_open_condition
	)
		return true;
	for (const [uuid, slots] of Object.entries(readers)) {
		if (!slots.relevant) continue;
		const group = ownRecordValue(doc.fields, uuid);
		if (
			group?.kind === "group" &&
			findContainingForm(doc, group.uuid) === formUuid
		)
			return true;
	}
	return false;
}

/** A Hidden Value or starting value may pass a newly allocated ID through
 * several answers before a case change uses it. A document diff can add
 * the source last. Follow only the indexed calculations that read it. */
function suppliesCaseTarget(
	index: ReferenceIndex,
	formUuid: Uuid,
	fieldUuid: Uuid,
): boolean {
	const pending = new Set<string>([fieldUuid]);
	for (const uuid of pending) {
		const readers = ownRecordValue(index.in, entityTargetKey(uuid));
		if (!readers) continue;
		const form = ownRecordValue(readers, formUuid);
		if (
			form?.case_operation_target_expression ||
			form?.case_operation_target_id_from ||
			form?.form_link_datum_xpath
		)
			return true;
		for (const [reader, slots] of Object.entries(readers))
			if (slots.calculate || slots.default_value) pending.add(reader);
	}
	return false;
}

/** Even with case order unchanged, an answer can make two changes
 * mutually exclusive, or move a guarded change onto an Advanced load.
 * A sibling can also affect it:
 * an after-submit link can carry a new case whose basic slot depends on
 * a question the form names or a free subcase block name
 * (`advancedEntryDatums.ts::givesBasicDatum`). */
function relationsAffectedByNewQuestion(
	doc: BlueprintDoc,
	index: ReferenceIndex,
	batch: ReferenceIndexBatch,
	formUuid: Uuid,
	field: Field,
): Uuid[] {
	const menuUuid = batch.moduleOf(doc, formUuid);
	if (menuUuid === undefined) return [];
	const writers = ownRecordValue(index.in, menuKindTarget(menuUuid));
	const readers = ownRecordValue(index.in, entityTargetKey(field.uuid));
	const reads = readers && ownRecordValue(readers, formUuid);
	const form = doc.forms[formUuid];
	const affected: Uuid[] = [];
	// Text and Single choice answers can show whether two changes run
	// together or rule out a shared ID.
	const condition =
		readers &&
		(field.kind === "text" || field.kind === "single_select") &&
		form &&
		readsCaseCondition(doc, formUuid, readers) &&
		layoutAffectsRelations(doc, form);
	// Case Management needs every answer from the update, including
	// the selected case's name, before it can take the guarded writes.
	const guard =
		(reads?.case_operation_name ||
			reads?.case_operation_rename ||
			reads?.case_operation_owner ||
			reads?.case_operation_write_value) &&
		form &&
		((writers &&
			ownRecordValue(writers, formUuid)?.case_operation_link_target_type) ||
			(carryingEntries(doc, form).length > 0 &&
				form.caseOperations?.some(isUnplacedSessionGuard)));
	// The supplying row determines whether two changes always address
	// the same case. During a form diff the target question can arrive
	// after both changes and the list column that follows their link.
	const target =
		readers &&
		form &&
		suppliesCaseTarget(index, formUuid, field.uuid) &&
		layoutAffectsRelations(doc, form);
	if (condition || guard || target) affected.push(formUuid);
	const menu = doc.modules[menuUuid];
	if (
		form &&
		!form.shadowOf &&
		(menu?.parentCaseModuleUuid || writers) &&
		menu?.heldKind !== "advanced" &&
		formLinkEntries(form).length &&
		(reads ||
			form.caseOperations?.some((_, i) => field.id === subcaseBlockName(i)))
	)
		affected.push(menuUuid);
	return affected;
}

// Only a root question can reserve a generated load's block name. Held
// tags keep their spelling even if another name is available.
function reservesLoadName(id: string | undefined): boolean {
	return (
		id !== undefined &&
		(id.startsWith(advancedCaseBlockName("load_")) ||
			id.startsWith(advancedCaseBlockName("autoload_")))
	);
}

function hasHeldAction(form: Form): boolean {
	return (
		form.caseOperations?.some((op) => op.placement?.kind === "advanced") ===
		true
	);
}

/** A form arrives before its fields. A case change positions an operation,
 * a container can restore a missing placement parent or repeat, and even
 * an ordinary question can be a saved group's anchor. For other questions
 * avoid walking the growing form once for every field added. */
function additionCanChangeCaseOrder(
	doc: BlueprintDoc,
	formUuid: Uuid,
	{ field, parentUuid, after }: Extract<Mutation, { kind: "addField" }>,
): boolean {
	if (
		field.kind === "case_change" ||
		isContainer(field) ||
		field.submissionPlacement ||
		ownRecordValue(doc.fields, field.uuid) ||
		doc.forms[formUuid]?.caseChangeGroups?.some(
			(group) => group.beforeDataField === field.uuid,
		)
	)
		return true;
	if (after === null || submitsWithoutQuestion(field.kind)) return false;
	// submissionLayout moves data-only items behind the questions when an
	// answer placed elsewhere precedes one that stays. If the last question
	// already stays, adding another cannot turn that rule on or off.
	const last = doc.fieldOrder[parentUuid]?.findLast((uuid) => {
		const sibling = doc.fields[uuid];
		return sibling && !submitsWithoutQuestion(sibling.kind);
	});
	return (
		last !== undefined && doc.fields[last].submissionPlacement !== undefined
	);
}

const NO_MAINTENANCE: ReferenceIndexMaintenance = { carriers: new Set() };

/** `batch` is the batch `mut` is applied in; a caller that plans one mutation
 *  outside a batch passes none, and its forms' menus are read from `doc`. */
export function planReferenceIndexMaintenance(
	doc: BlueprintDoc,
	mut: Mutation,
	batch: ReferenceIndexBatch = new ReferenceIndexBatch(),
): ReferenceIndexMaintenance {
	// A frozen document that holds no index is planned over its derived one:
	// planning nothing for it would report that a mutation touches nothing.
	const index =
		heldIndex(doc) ??
		(!isDraft(doc) && Object.isFrozen(doc)
			? derivedReferenceIndex(doc)
			: undefined);
	if (!index) return NO_MAINTENANCE;
	const carriers = new Set<string>();
	/* The modules whose case list registration slot names the form: the
	 * reducers of `removeForm` and `removeModule` delete those slots. */
	const addRegistrationHosts = (formUuid: string): void => {
		for (const carrier of Object.keys(
			ownRecordValue(index.in, entityTargetKey(formUuid)) ?? {},
		)) {
			if (ownRecordValue(doc.modules, carrier) !== undefined)
				carriers.add(carrier);
		}
	};
	// A route may precede its source in a read, undo, or whole-document diff.
	// Source births, removals and type changes re-key the route's own columns.
	const addRoutesOf = (source: Uuid): void => {
		const inbound = ownRecordValue(index.in, entityTargetKey(source));
		for (const [uuid, slots] of Object.entries(inbound ?? {}))
			if (ownRecordValue(slots, "listed_forms_source")) carriers.add(uuid);
	};
	const addParentMenuDependents = (moduleUuid: Uuid): void => {
		for (const [carrier, slots] of Object.entries(
			ownRecordValue(index.in, entityTargetKey(moduleUuid)) ?? {},
		))
			if (slots.module_case_parent) carriers.add(carrier);
	};
	const addFieldSubtree = (uuid: Uuid): void => {
		carriers.add(uuid);
		for (const descendant of walkFormFieldUuids(doc, uuid)) {
			carriers.add(descendant);
		}
	};
	switch (mut.kind) {
		case "addEntryPoint":
			if (
				mut.target.kind === "form" &&
				doc.modules[mut.target.moduleUuid]?.formsFromMenu
			)
				carriers.add(mut.target.moduleUuid);
			else return NO_MAINTENANCE;
			break;
		case "updateEntryPoint":
			return NO_MAINTENANCE;
		case "removeEntryPoint": {
			const target = entryPointByUuid(doc, mut.entryPointUuid)?.target;
			if (
				target?.kind !== "form" ||
				!doc.modules[target.moduleUuid]?.formsFromMenu
			)
				return NO_MAINTENANCE;
			carriers.add(target.moduleUuid);
			break;
		}
		// App-level slots are never indexed (the case-type catalog is
		// root-level data the planner reads directly), so the granular catalog
		// kinds are no-ops here.
		case "setAppName":
		case "setConnectRoles":
		case "setAppLogo":
		case "setAppSettings":
		case "relabelSourceLanguage":
		case "addLanguage":
		case "rebindLanguageCodes":
		case "setProjectLanguageDirection":
		case "moveLanguage":
		case "setDefaultLanguage":
		case "addCaseProperty":
		case "setCaseProperty":
		case "moveCaseProperty":
		case "removeCaseProperty":
			break;
		case "setTranslation":
		case "reviewTranslation": {
			const previous =
				doc.localization?.translations[mut.language]?.[mut.unitId];
			if (
				previous?.valueMode === undefined &&
				(mut.kind === "reviewTranslation" || mut.entry?.valueMode === undefined)
			)
				break;
			const unit = translationUnitsById(doc).get(mut.unitId);
			if (unit === undefined) break;
			const owner = unit.owner;
			if (owner.kind === "field" || owner.kind === "select-option")
				carriers.add(owner.fieldUuid);
			break;
		}
		case "removeLanguage":
			for (const field of Object.values(doc.fields))
				if (
					translatedFieldProse(doc.localization, field).some(
						(entry) => entry.language === mut.code,
					)
				)
					carriers.add(field.uuid);
			break;
		// A language with its own values can become the source, writing its
		// references into the field; the former source then becomes a
		// translation with its own values.
		case "rebaseSourceLanguage":
			for (const field of Object.values(doc.fields))
				if (translatedFieldProse(doc.localization, field).length > 0)
					carriers.add(field.uuid);
			break;
		case "declareCaseType":
		case "retireCaseType":
			for (const uuid of Object.keys(doc.modules)) carriers.add(uuid);
			for (const uuid of Object.keys(doc.forms)) carriers.add(uuid);
			for (const uuid of Object.keys(doc.fields)) carriers.add(uuid);
			break;
		case "setCaseTypeMeta":
			if ("parent_type" in mut || mut.relationChange !== undefined) {
				for (const uuid of Object.keys(doc.modules)) carriers.add(uuid);
				for (const uuid of Object.keys(doc.forms)) carriers.add(uuid);
				for (const uuid of Object.keys(doc.fields)) carriers.add(uuid);
			}
			// Parent/host automation edges resolve through the source case type's
			// current ancestry metadata. Re-extract only automations authored on
			// that source so incremental maintenance stays identical to a rebuild.
			for (const automation of Object.values(automationsOf(doc))) {
				if (automation.caseType === mut.caseType) carriers.add(automation.uuid);
			}
			break;
		case "addAutomation":
			carriers.add(mut.automation.uuid);
			break;
		case "updateAutomation":
		case "removeAutomation":
		case "moveAutomation":
		case "setAutomationSchedule":
		case "updateAutomationSchedule":
			carriers.add(mut.uuid);
			break;
		case "editAutomationItem":
			carriers.add(mut.automationUuid);
			break;
		case "renameCaseProperties":
			for (const uuid of Object.keys(doc.modules)) carriers.add(uuid);
			for (const uuid of Object.keys(doc.forms)) carriers.add(uuid);
			for (const uuid of Object.keys(doc.fields)) carriers.add(uuid);
			for (const uuid of Object.keys(automationsOf(doc))) carriers.add(uuid);
			break;
		case "addModule":
			carriers.add(mut.module.uuid);
			addRoutesOf(mut.module.uuid);
			break;
		case "removeModule":
			carriers.add(mut.uuid);
			addRoutesOf(mut.uuid);
			addParentMenuDependents(mut.uuid);
			for (const form of Object.values(doc.forms))
				if (
					(entrySelectionSettings(form) ?? []).some(
						({ automaticDetailsMenu }) =>
							automaticDetailsMenu?.kind === "menu" &&
							automaticDetailsMenu.module === mut.uuid,
					)
				)
					carriers.add(form.uuid);
			for (const formUuid of ownRecordValue(doc.formOrder, mut.uuid) ?? []) {
				carriers.add(formUuid);
				addRegistrationHosts(formUuid);
				for (const fieldUuid of walkFormFieldUuids(doc, formUuid)) {
					carriers.add(fieldUuid);
				}
			}
			break;
		case "moveModule":
			// Reparenting changes the module_parent entity edge.
			carriers.add(mut.uuid);
			break;
		case "renameModule":
		case "setModuleMedia":
		case "setCaseListMenuItem":
			// Nothing indexed changes (module ids and media aren't
			// references), but a uniform named-entity re-extract is cheap
			// and keeps the maintenance shape unconditional.
			carriers.add(mut.uuid);
			break;
		case "updateModule": {
			carriers.add(mut.uuid);
			// A case-type change re-keys every context-dependent ref in the
			// module's forms and module-owned contextual property slots.
			if ("caseType" in mut.patch) {
				const previous = ownRecordValue(doc.modules, mut.uuid)?.caseType;
				if (mut.patch.caseType !== previous) {
					addRoutesOf(mut.uuid);
					addParentMenuDependents(mut.uuid);
					// A form's own-case operations take the module's type as the
					// origin of their links and walks, so their relation evidence
					// moves with it; a form with no such operation keeps its own.
					for (const uuid of ownRecordValue(doc.formOrder, mut.uuid) ?? [])
						if (
							ownRecordValue(doc.forms, uuid)?.caseOperations?.some(
								(operation) => operation.action === "own",
							)
						)
							carriers.add(uuid);
					for (const carrier of Object.keys(
						ownRecordValue(index.ctx, mut.uuid) ?? {},
					)) {
						carriers.add(carrier);
					}
				}
			}
			break;
		}
		case "addForm":
			carriers.add(mut.form.uuid);
			break;
		case "removeForm": {
			carriers.add(mut.uuid);
			for (const fieldUuid of walkFormFieldUuids(doc, mut.uuid)) {
				carriers.add(fieldUuid);
			}
			// The reducer deletes every module's case list registration slot
			// that names this form, so those modules' edges re-extract.
			addRegistrationHosts(mut.uuid);
			break;
		}
		case "moveForm": {
			carriers.add(mut.uuid);
			// A move out of its module deletes that module's case list
			// registration slot when it names this form.
			const sourceModule = batch.moduleOf(doc, mut.uuid);
			if (sourceModule !== undefined && sourceModule !== mut.toModuleUuid) {
				carriers.add(sourceModule);
			}
			// Crossing modules changes the case-type context the form's
			// subtree extracted under.
			const oldModule = batch.moduleOf(doc, mut.uuid);
			if (oldModule !== undefined && oldModule !== mut.toModuleUuid) {
				const subtree = new Set<string>([
					mut.uuid,
					...walkFormFieldUuids(doc, mut.uuid),
				]);
				for (const carrier of Object.keys(
					ownRecordValue(index.ctx, oldModule) ?? {},
				)) {
					if (subtree.has(carrier)) carriers.add(carrier);
				}
				// The reducer rewrites every inbound form target's moduleUuid
				// to the new module, a destination's or an otherwise link's, so
				// each source form's `form_link_target` edges re-extract.
				for (const [sourceUuid, source] of Object.entries(doc.forms)) {
					if (
						formLinkEntries(source).some(
							(entry) =>
								entry.link.target.type === "form" &&
								entry.link.target.formUuid === mut.uuid,
						)
					) {
						carriers.add(sourceUuid);
					}
				}
			} else if (oldModule === undefined) {
				// An unowned form (degenerate) gains a module — every carrier
				// in its subtree may now resolve context it couldn't before.
				for (const fieldUuid of walkFormFieldUuids(doc, mut.uuid)) {
					carriers.add(fieldUuid);
				}
			}
			break;
		}
		case "renameForm":
		case "updateForm":
		case "setFormMedia":
			carriers.add(mut.uuid);
			break;
		// After-submit links and the otherwise are form-owned; the form
		// carrier re-extracts its link condition / target / datum edges.
		case "addFormLink":
		case "updateFormLink":
		case "removeFormLink":
		case "moveFormLink":
		case "setFormOtherwise":
			carriers.add(mut.formUuid);
			break;
		case "addField":
			carriers.add(mut.field.uuid);
			break;
		case "removeField":
			addFieldSubtree(mut.uuid);
			break;
		case "moveField":
			// Parent/path changes re-project UUID references at read time. The
			// carrier is cheap to re-extract and its id stays unchanged.
			carriers.add(mut.uuid);
			break;
		case "convertField":
		case "setFieldMedia":
			carriers.add(mut.kind === "setFieldMedia" ? mut.fieldUuid : mut.uuid);
			break;
		// Case-list collection edits re-derive the OWNING MODULE's reference
		// slots exactly as `updateModule` does — the module's calc-column /
		// search-input AST edges + the always-on filter live on the module
		// carrier, so a re-extract of the module keeps the index current (a
		// later rename must find these edges, so they cannot be stubbed away).
		case "addCalculatedSort":
		case "updateCalculatedSort":
		case "removeCalculatedSort":
		case "addColumn":
		case "updateColumn":
		case "removeColumn":
		case "moveColumn":
		case "addSearchInput":
		case "updateSearchInput":
		case "removeSearchInput":
		case "moveSearchInput":
			carriers.add(mut.moduleUuid);
			break;
		case "setCaseListMeta":
			carriers.add(mut.uuid);
			break;
		// Option edits re-derive the OWNING FIELD's reference slots exactly as
		// `updateField` does — an option label's `#<type>/<prop>` prose edges
		// live on the field carrier.
		case "addOption":
		case "updateOption":
		case "removeOption":
		case "moveOption":
			carriers.add(mut.fieldUuid);
			break;
		case "updateField": {
			carriers.add(mut.uuid);
			break;
		}
		// User properties and user types register NO edges. The
		// index carries only structure a query consumes, and the two questions
		// these collections raise — which value bags name a property, which
		// personas name a user type — are answered by scanning collections
		// bounded at tens of entries, not the whole doc. A bucket maintained on
		// every mutation to save that scan would be pure cost.
		case "addUserProperty":
		case "updateUserProperty":
		case "removeUserProperty":
		case "addUserType":
		case "updateUserType":
		case "removeUserType":
			break;
		case "addPersona":
			carriers.add(mut.persona.uuid);
			break;
		case "updatePersona":
		case "removePersona":
		case "updateOrganizationLevel":
		case "removeOrganizationLevel":
		case "updateLocationProperty":
		case "removeLocationProperty":
			carriers.add(mut.uuid);
			break;
		case "addOrganizationLevel":
			carriers.add(mut.level.uuid);
			break;
		case "addLocationProperty":
			carriers.add(mut.property.uuid);
			break;
		case "holdPlacements":
			// Saved guards and placement parents are form references. Held
			// group positions can also reorder changes to a newly created case.
			for (const hold of mut.holds)
				if (
					hold.target === "case-operation" ||
					hold.target === "case-change-groups" ||
					hold.target === "own-close"
				)
					carriers.add(hold.formUuid);
			break;
		default: {
			const _exhaustive: never = mut;
			break;
		}
	}
	for (const carrier of [...carriers]) {
		const shared = ownRecordValue(doc.forms, carrier)?.shadowOf;
		if (shared) carriers.add(shared.form);
	}
	const dependents = ownRecordValue(index.in, RELATION_CATALOG_TARGET);
	if (dependents === undefined) return { carriers };
	if (mut.kind === "setAppSettings") {
		// Only Android can carry a scalar ID past the destination's picker
		// or use standalone Search to widen an Advanced choice.
		const platform = mut.settings.runsOnlyOn;
		if (
			platform !== undefined &&
			declaresAndroid(doc) !==
				declaresAndroid({
					appSettings: {
						...doc.appSettings,
						runsOnlyOn: platform ?? undefined,
					},
				})
		)
			for (const uuid of Object.keys(dependents)) carriers.add(uuid);
		return { carriers };
	}
	switch (mut.kind) {
		case "addCaseProperty":
		case "setCaseProperty":
		case "moveCaseProperty":
		case "removeCaseProperty":
		case "declareCaseType":
		case "retireCaseType":
		case "setCaseTypeMeta":
		case "renameCaseProperties":
			for (const uuid of Object.keys(dependents)) carriers.add(uuid);
			return { carriers };
	}
	let addedTo: Uuid | undefined;
	let canChangeLoadTag = false;
	if (mut.kind === "addField") {
		addedTo = ownRecordValue(doc.forms, mut.parentUuid)
			? mut.parentUuid
			: findContainingForm(doc, mut.parentUuid);
		if (addedTo && declaresAndroid(doc)) {
			// A held action can recover its tag when its answer arrives.
			const readers = ownRecordValue(index.in, entityTargetKey(mut.field.uuid));
			canChangeLoadTag =
				(addedTo === mut.parentUuid && reservesLoadName(mut.field.id)) ||
				!!(
					readers &&
					ownRecordValue(readers, addedTo) &&
					hasHeldAction(doc.forms[addedTo])
				);
		}
		if (
			addedTo &&
			!canChangeLoadTag &&
			!additionCanChangeCaseOrder(doc, addedTo, mut)
		) {
			// Keep the new question's own relation hints without walking
			// every form through each parent selection for each addition.
			const affected = relationsAffectedByNewQuestion(
				doc,
				index,
				batch,
				addedTo,
				mut.field,
			);
			return {
				carriers,
				previousRelationEvidence: previousRelations(
					doc,
					batch,
					carriers,
					affected,
				),
			};
		}
	}
	const before = previousRelations(doc, batch, carriers);
	// A group can hide an intervening type change, or submitted order can
	// move it past a link to the new case. The form supplies that evidence
	// even though only the edited field needs its own edges re-extracted.
	const watchLayout = (uuid: Uuid | undefined) => {
		if (uuid === undefined || before.has(uuid)) return;
		const form = ownRecordValue(doc.forms, uuid);
		if (form && layoutAffectsRelations(doc, form))
			before.set(uuid, relationEvidence(doc, uuid, batch));
	};
	// A shared entry chooses the list and the types it offers. Its
	// parent can write a link on those types or follow one to save a
	// property. A typed step in that path also supplies a relation.
	const watchEntry = (entry: Uuid | undefined) => {
		if (entry === undefined) return;
		const uuid = formContentUuid(doc, entry);
		if (before.has(uuid)) return;
		if (ownRecordValue(dependents, uuid)?.case_operation_write_via)
			before.set(uuid, relationEvidence(doc, uuid, batch));
		else watchLayout(uuid);
	};
	// Back can keep Home's first choice for a form on a different screen.
	// Compare both the supplier and what it offers. A survey can break the
	// common prefix, and the first supplier can appear on this very edit.
	const watchHome = () => {
		if (!declaresAndroid(doc) || before.has(FIRST_MENU_SUPPLIER)) return;
		const supplier = firstMenuCaseSupplier(doc);
		before.set(FIRST_MENU_SUPPLIER, supplier ?? "");
		watchEntry(supplier);
	};
	// Previous keeps the choices common to the forms on this screen.
	// An entry that writes nothing can shorten that prefix or restore it
	// when removed or given the same first choice.
	const screens = new Set<string>();
	const watchScreen = (menu: Uuid) => {
		if (!declaresAndroid(doc)) return;
		if (doc.modules[menu]?.formsInMenuAbove) watchHome();
		const screen = menuScreenOf(doc, menu);
		const key = menuScreenKey(screen);
		if (screens.has(key)) return;
		screens.add(key);
		for (const row of menuScreenEntries(doc, screen))
			if (row.kind === "form") watchEntry(row.formUuid);
	};
	// A condition comparing an answer with a choice uses that choice's
	// current value. A reorder keeps it, as does editing another choice.
	const watchChoice = (fieldUuid: Uuid, target = fieldUuid) => {
		const readers = ownRecordValue(index.in, entityTargetKey(target));
		if (!readers || doc.fields[fieldUuid]?.kind !== "single_select") return;
		const form = findContainingForm(doc, fieldUuid);
		if (form && readsCaseCondition(doc, form, readers)) watchLayout(form);
	};
	// A form can use this list directly, choose it explicitly from a
	// different menu, or inherit it through a parent or listing menu.
	const roots = new Set<Uuid>();
	const watchSelections = (menu: Uuid | undefined, entryChanged = false) => {
		if (menu === undefined) return;
		const pending = new Set<Uuid>();
		// A root's first form aligns its children's choice IDs. Reordering
		// forms can change an automatic match without changing the list.
		const watchChildren = (owner: Uuid | undefined) => {
			if (owner === undefined || roots.has(owner)) return;
			roots.add(owner);
			const inbound = ownRecordValue(index.in, entityTargetKey(owner));
			for (const [uuid, slots] of Object.entries(inbound ?? {})) {
				if (!slots.module_parent && !slots.listed_forms_source) continue;
				const child = ownRecordValue(doc.modules, uuid);
				if (child) pending.add(child.uuid);
			}
		};
		if (entryChanged) {
			watchScreen(menu);
			watchChildren(menu);
		} else pending.add(menu);
		for (const source of pending) {
			if (doc.modules[source]?.formsInMenuAbove) watchScreen(source);
			for (const uuid of ownRecordValue(doc.formOrder, source) ?? [])
				watchEntry(uuid);
			watchChildren(source);
			const inbound = ownRecordValue(index.in, entityTargetKey(source));
			for (const [uuid, slots] of Object.entries(inbound ?? {})) {
				if (slots.module_case_parent) {
					const child = ownRecordValue(doc.modules, uuid);
					if (child) pending.add(child.uuid);
				}
				if (!slots.form_selection_source && !slots.form_link_target) continue;
				const entry = ownRecordValue(doc.forms, uuid);
				if (!entry) continue;
				watchEntry(entry.uuid);
				if (slots.form_selection_source)
					watchChildren(batch.moduleOf(doc, entry.uuid));
			}
		}
	};
	// A shared entry can also be the first form on a root menu. Its
	// replacement choices inherit the tags of the original form.
	const watchAlignedChildren = (form: Uuid) => {
		watchSelections(batch.moduleOf(doc, form), true);
		const inbound = ownRecordValue(index.in, entityTargetKey(form));
		for (const [uuid, slots] of Object.entries(inbound ?? {})) {
			if (!slots.shared_form) continue;
			const entry = ownRecordValue(doc.forms, uuid);
			if (entry) watchSelections(batch.moduleOf(doc, entry.uuid), true);
		}
	};
	const watchLoadTags = (uuid: Uuid | undefined) => {
		if (uuid === undefined || !declaresAndroid(doc)) return;
		const form = ownRecordValue(doc.forms, uuid);
		if (!form || form.caseSelections !== undefined) return;
		watchEntry(uuid);
		watchAlignedChildren(uuid);
	};
	// An Advanced choice can reach the other types through standalone
	// Search. The first prompt or filter can enable Search without saved
	// settings, and removing the last one can turn it off again.
	const watchSearch = (menu: Uuid, change: "add" | "remove" | "settings") => {
		const list = menuWithInheritedCaseSettings(doc, menu)?.caseListConfig;
		if (!list?.additionalCaseTypes?.length) return;
		const rows = list.searchInputs.length + (list.searchFilters?.length ?? 0);
		if (change === "settings" || rows === (change === "add" ? 0 : 1))
			watchSelections(menu);
	};
	switch (mut.kind) {
		// A shared entry can supply the same ID for two choices that are
		// distinct on the original form. The old parent is already a carrier.
		// Compare the incoming parent's links before the new route exists.
		case "addForm":
			watchEntry(mut.form.shadowOf?.form);
			watchSelections(mut.moduleUuid, true);
			watchAlignedChildren(mut.form.uuid);
			break;
		case "moveForm":
			watchSelections(mut.toModuleUuid, true);
			watchAlignedChildren(mut.uuid);
			break;
		case "removeForm":
			watchAlignedChildren(mut.uuid);
			break;
		case "updateForm":
			if (mut.entryChange?.operation === "change-shared-form")
				watchEntry(mut.entryChange.parentFormUuid);
			if (mut.entryChange || "type" in mut.patch)
				watchAlignedChildren(mut.uuid);
			else if (mut.caseOperationChange || mut.caseOperationPatch)
				watchLoadTags(mut.uuid);
			break;
		case "holdPlacements":
			for (const hold of mut.holds) {
				if (hold.target === "module-kind") watchSelections(hold.moduleUuid);
				else if (
					hold.target === "form-selection" ||
					hold.target === "case-operation" ||
					hold.target === "own-close" ||
					hold.target === "basic-opening"
				)
					watchLoadTags(hold.formUuid);
			}
			break;
		case "addField":
			watchLayout(addedTo);
			if (canChangeLoadTag) watchLoadTags(addedTo);
			break;
		case "addOption":
			watchChoice(mut.fieldUuid, mut.option.uuid);
			break;
		case "removeOption":
		case "updateOption":
			watchChoice(mut.fieldUuid, mut.uuid);
			break;
		case "updateField":
			if ("optionsSource" in mut.patch) watchChoice(mut.uuid);
			if (
				"id" in mut.patch &&
				(reservesLoadName(mut.patch.id) ||
					reservesLoadName(doc.fields[mut.uuid]?.id))
			)
				watchLoadTags(findContainingForm(doc, mut.uuid));
			if (
				"submissionPlacement" in mut.patch ||
				"operationUuid" in mut.patch ||
				"answerType" in mut.patch ||
				"calculate" in mut.patch ||
				"default_value" in mut.patch ||
				"askForConfirmation" in mut.patch ||
				"banner" in mut.patch ||
				((mut.targetKind === "group" ||
					mut.targetKind === "hidden" ||
					mut.targetKind === "repeat") &&
					"relevant" in mut.patch)
			)
				watchLayout(findContainingForm(doc, mut.uuid));
			break;
		case "removeField":
		case "moveField":
		case "convertField": {
			const form = findContainingForm(doc, mut.uuid);
			watchLayout(form);
			if (
				form &&
				(reservesLoadName(doc.fields[mut.uuid]?.id) ||
					hasHeldAction(doc.forms[form]))
			)
				watchLoadTags(form);
			break;
		}
		case "addModule":
			if (mut.module.formsInMenuAbove) watchHome();
			watchSelections(mut.module.uuid);
			break;
		case "removeModule":
		case "moveModule":
			if (
				mut.kind === "moveModule" &&
				mut.parentModuleUuid &&
				doc.modules[mut.uuid]?.formsInMenuAbove
			)
				watchScreen(mut.parentModuleUuid);
			watchSelections(mut.uuid);
			break;
		case "addSearchInput":
			watchSearch(mut.moduleUuid, "add");
			break;
		case "removeSearchInput":
			watchSearch(mut.moduleUuid, "remove");
			break;
		case "updateModule": {
			const parent = doc.modules[mut.uuid]?.parentModuleUuid;
			if (mut.patch.formsInMenuAbove) watchHome();
			if (parent && mut.patch.formsInMenuAbove) watchScreen(parent);
			if (
				mut.listedForm ||
				"caseListRegistrationForm" in mut.patch ||
				"autoSelectSingle" in mut.patch ||
				"caseType" in mut.patch ||
				"parentCaseModuleUuid" in mut.patch ||
				"hiddenFromMenu" in mut.patch ||
				"formsInMenuAbove" in mut.patch ||
				"caseSearchConfig" in mut.patch ||
				mut.caseSearchConfigPatch?.formsReadSearch !== undefined ||
				"formsFromMenu" in mut.patch ||
				"caseListConfig" in mut.patch
			)
				watchSelections(mut.uuid);
			else if (mut.caseSearchConfigOperation || mut.caseSearchConfigPatch)
				watchSearch(mut.uuid, "settings");
			break;
		}
		case "setCaseListMeta":
			if ("additionalCaseTypes" in mut.patch || "selection" in mut.patch)
				watchSelections(mut.uuid);
			else if (
				"filter" in mut.patch ||
				"listCondition" in mut.patch ||
				"searchCondition" in mut.patch
			)
				watchSearch(mut.uuid, "settings");
			else {
				const change = mut.patch.searchFilterEdit?.operation;
				if (change === "add" || change === "remove")
					watchSearch(mut.uuid, change);
			}
			break;
	}
	return { carriers, previousRelationEvidence: before };
}

/** The parent (form or container) whose order lists `uuid`. */
function _findParentOf(doc: BlueprintDoc, uuid: Uuid): string | undefined {
	for (const [parentUuid, order] of Object.entries(doc.fieldOrder)) {
		if (order.includes(uuid)) return parentUuid;
	}
	return undefined;
}

/**
 * Re-derive the planned carriers against post-reducer state: resolve
 * contexts, un-index, re-register declarations (all of them, before
 * any edge extraction — same phase order as the rebuild), then extract
 * edges. A carrier the reducer deleted simply extracts to nothing.
 */
export function applyReferenceIndexMaintenance(
	doc: BlueprintDoc,
	plan: ReferenceIndexMaintenance,
	batch: ReferenceIndexBatch,
): void {
	const index = doc.refIndex;
	if (!index) return;
	const carriers = new Set(plan.carriers);
	if (plan.previousRelationEvidence !== undefined) {
		for (const [uuid, before] of plan.previousRelationEvidence) {
			if (before === relationEvidence(doc, uuid, batch)) continue;
			for (const dependent of Object.keys(
				ownRecordValue(index.in, RELATION_CATALOG_TARGET) ?? {},
			))
				carriers.add(dependent);
			break;
		}
	}
	if (carriers.size === 0) return;
	for (const carrier of [...carriers]) {
		const shared = ownRecordValue(doc.forms, carrier)?.shadowOf;
		if (shared) carriers.add(shared.form);
	}
	const placement = batch.placement(doc);
	const contexts = new Map<string, CarrierContext>();
	const relationTypes = relationTypesForPass(doc);
	for (const carrier of carriers) {
		contexts.set(carrier, carrierContext(doc, carrier, placement));
	}
	for (const carrier of carriers) unindexCarrier(index, carrier, batch.emptied);
	for (const carrier of carriers) {
		registerFormDeclarations(index, doc, carrier, placement, relationTypes);
	}
	for (const carrier of carriers) {
		extractCarrierEdges(
			index,
			doc,
			carrier,
			contexts.get(carrier) ?? {},
			relationTypes,
		);
	}
}

// ── Dev-mode parity tripwire ────────────────────────────────────────

let lastParityCheckAt = 0;

/**
 * Development-only batch-end assertion that the incrementally
 * maintained index still deep-equals a from-scratch rebuild. The
 * load-bearing proof is the CI fuzz; this tripwire catches live-editing
 * shapes the fuzz alphabet doesn't reach. Throttled because a rebuild
 * is O(doc) and agent streams apply hundreds of batches — a once-per-
 * second sample still surfaces any real divergence within a session.
 * Reports, never throws: a divergence means lookups may be stale, not
 * that the doc is wrong.
 */
export function devAssertReferenceIndexParity(doc: BlueprintDoc): void {
	if (process.env.NODE_ENV !== "development") return;
	if (!doc.refIndex) return;
	const now = Date.now();
	if (now - lastParityCheckAt < 1000) return;
	lastParityCheckAt = now;
	const rebuilt = buildReferenceIndex(doc);
	if (!plainDeepEqual(doc.refIndex, rebuilt)) {
		console.error(
			"referenceIndex: the incrementally maintained index diverged from a from-scratch rebuild, a maintenance bug. Reference lookups (rename cascades, retirement checks, peer scans) may be stale until the next full load. Compare the two structures to find the missing/extra edges.",
			{ incremental: doc.refIndex, rebuilt },
		);
	}
}

/** Structural equality over plain JSON records (the index holds no
 *  arrays), insertion-order-insensitive — incremental maintenance and a
 *  rebuild legitimately insert keys in different orders. */
function plainDeepEqual(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (
		typeof a !== "object" ||
		typeof b !== "object" ||
		a === null ||
		b === null
	) {
		return false;
	}
	const aKeys = Object.keys(a);
	const bKeys = Object.keys(b);
	if (aKeys.length !== bKeys.length) return false;
	for (const key of aKeys) {
		if (
			!plainDeepEqual(
				(a as Record<string, unknown>)[key],
				(b as Record<string, unknown>)[key],
			)
		) {
			return false;
		}
	}
	return true;
}
