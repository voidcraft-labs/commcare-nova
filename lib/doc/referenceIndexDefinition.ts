/**
 * The definition of the reference index (`buildReferenceIndex`): who
 * references X, and who declares X, derived from the document alone. Every
 * question of it is asked through `lib/doc/referenceIndex.ts`, which builds
 * the index once for each settled document value; nothing else builds one.
 *
 * ## Extraction discipline
 *
 * All expression slots share the domain Expression tree; prose slots keep
 * typed templates. Identity leaves edge directly, and relation property reads
 * use the current catalog's resolved destination, exactly as rename does.
 *
 * Everything here is total: malformed shapes, unresolvable references, and
 * unparseable expressions extract to fewer edges (or none), never to a
 * throw.
 */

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
	type LocationProperty,
	locationPropertiesOf,
	locationTargetKey,
	MODULE_REFERENCE_SLOTS,
	type Module,
	type OrganizationLevel,
	organizationLevelsOf,
	ownRecordValue,
	type Persona,
	type ProseTemplate,
	personasOf,
	readSlotStrings,
	readSlotValues,
	recordFromEntries,
	type SearchFilter,
	type Uuid,
	userPropertyTargetKey,
	uuidSchema,
	workerFieldNameTargetKey,
} from "@/lib/domain";
import { caseTypesWithRelations } from "@/lib/domain/appCaseRelations";
import {
	followsRestoredWritePath,
	linkedWritePropertyScope,
} from "@/lib/domain/caseWriteViews";
import { columnPropertyBindings } from "@/lib/domain/columnRelation";
import { columnCaseScopes } from "@/lib/domain/expression/detailRowScope";
import { resolveRelationDestination } from "@/lib/domain/expression/relationDestination";
import type {
	DatumRef,
	Expression,
	FormNodeRef,
	RelationPath,
	Term,
} from "@/lib/domain/expression/types";
import { walkExpression } from "@/lib/domain/expression/walk";
import { entrySelectionSettings } from "@/lib/domain/formEntryCases";
import { openingAssignmentPropertyType } from "@/lib/domain/formOpeningAssignments";
import { menuWithInheritedCaseSettings } from "@/lib/domain/listedForms";
import {
	expressionSlotValues,
	translatedFieldProse,
} from "@/lib/domain/referenceSlots";
import { settledCopyOf } from "@/lib/domain/settled";
import { moduleCaseProperties } from "./moduleCaseProperties";

// ── Index primitives ────────────────────────────────────────────────

/** The reference and declarations index of one document. */
export interface ReferenceIndex {
	/** targetKey → carrier uuid → slot ids: who references X. */
	in: Record<string, Record<string, Record<string, true>>>;
	/** `<caseType>/<property>` → the forms whose case operations write the
	 *  pair: who declares X. */
	decl: Record<string, Record<string, true>>;
}

function emptyReferenceIndex(): ReferenceIndex {
	return { in: recordFromEntries([]), decl: recordFromEntries([]) };
}

function addToBucket(
	bucket: ReferenceIndex["decl"],
	key: string,
	member: string,
): void {
	const members = ownRecordValue(bucket, key) ?? recordFromEntries<true>([]);
	members[member] = true;
	bucket[key] = members;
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
 * Where a carrier sits: the form holding a field (`fieldParent.ts::findFieldParent`'s
 * walk up) and the module holding a form (the first module in `formOrder`'s
 * entry order that lists it under a UUID key), derived once per build
 * (`documentPlacement`).
 */
interface CarrierPlacement {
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
 * effective property materialization and the mutation validator. */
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
	for (const declaration of declarations) {
		addToBucket(index.decl, declaration, carrier);
	}
}

// ── Edge sink ───────────────────────────────────────────────────────

interface EdgeSink {
	edge(targetKey: string, slot: string): void;
}

function makeSink(index: ReferenceIndex, carrier: string): EdgeSink {
	return {
		edge(targetKey, slot) {
			const byCarrier =
				ownRecordValue(index.in, targetKey) ?? recordFromEntries([]);
			index.in[targetKey] = byCarrier;
			const inSlots =
				ownRecordValue(byCarrier, carrier) ?? recordFromEntries<true>([]);
			inSlots[slot] = true;
			byCarrier[carrier] = inSlots;
		},
	};
}

// ── Per-carrier extraction ──────────────────────────────────────────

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
		const sink = makeSink(index, carrier);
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
		const sink = makeSink(index, carrier);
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
		const sink = makeSink(index, carrier);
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
		extractOrganizationLevelEdges(makeSink(index, carrier), level);
		return;
	}
	const property = ownRecordValue(locationPropertiesOf(doc), carrier);
	if (property) {
		extractLocationPropertyEdges(makeSink(index, carrier), property);
		return;
	}
	const persona = ownRecordValue(personasOf(doc), carrier);
	if (persona) {
		extractPersonaLocationEdges(makeSink(index, carrier), persona);
		return;
	}
	const automation = ownRecordValue(automationsOf(doc), carrier);
	if (automation) {
		extractAutomationEdges(makeSink(index, carrier), doc, automation);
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
						)
							sink.edge(entityTargetKey(node.supplier ?? ctx.moduleUuid), slot);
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

// ── Definition ──────────────────────────────────────────────────────

/**
 * The index of `given`, derived from the document alone. Two phases:
 * declarations first (every form's case-operation writes), then edges.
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
