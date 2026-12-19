/**
 * Orphaned case-type-record retirement — what keeps "stop tracking this
 * case type" from leaving a stale record behind.
 *
 * Removing a case type's owning module — or retyping it via a module
 * case-type change — leaves the record with no owning module. When
 * nothing else in the doc references the type, the same batch retires
 * the record, since a record no module and no form uses would otherwise
 * linger as dead plan state. When references remain, the planner reports
 * them and the change is refused naming each place that still uses the
 * type, so the user can remove those uses first or keep the module.
 *
 * The cascade is emitted as EXPLICIT mutations by the batch-building
 * surfaces (the SA/MCP `removeModule` / `updateModule` tools and the
 * builder's mutation hook) — never as a `removeModule` reducer side
 * effect. Reducers replay historical event logs byte-for-byte: a
 * reducer-level cascade would make an old `removeModule` event reduce
 * to a different doc than the one its clients saw when it was written.
 *
 * "References" are the slots that NAME the case type:
 *   - another case-type record declaring it as `parent_type`;
 *   - a case operation's type, retype, link target type, or a write's
 *     `via` step that names it as the type it passes through;
 *   - an automation's target or related case-type references;
 *   - a typed `case-ref` atom in a prose slot or an explicitly named case
 *     identity in an Expression slot (the reference-slot registry enumerates them);
 *   - expression terms, collection restrictions and relation-walk hints
 *     (`throughCaseType` / `ofCaseType`) that name it,
 *     and a simple search input whose `via` hints name it.
 * Contextual property names (a case-list column's `field`, a simple
 * search input's `property`) follow the module's CURRENT case type and
 * never name a type themselves, so they are not retirement blockers —
 * the validator's own property rules adjudicate them on the same batch.
 */

import {
	orderedFieldUuids,
	orderedFormUuids,
	orderedModuleUuids,
} from "@/lib/doc/fieldWalk";
import {
	findContainingForm,
	findFieldParent,
} from "@/lib/doc/mutations/helpers";
import { referencingCarrierUuids } from "@/lib/doc/referenceIndex";
import type { Mutation } from "@/lib/doc/types";
import type { BlueprintDoc, Field, Form, Module, Uuid } from "@/lib/domain";
import {
	automationsOf,
	caseTypeTargetKey,
	expressionSlotValues,
	fieldReferenceSlotsFor,
	isOwnerOnlyCaseSearchConfig,
	MODULE_REFERENCE_SLOTS,
	optionsSourceFilter,
	ownRecordValue,
	type ProseTemplate,
	readSlotStrings,
	readSlotValues,
	searchInputDefault,
	searchInputOptions,
	uuidSchema,
} from "@/lib/domain";
import { caseTypeFormulaOutputs } from "@/lib/domain/caseTypeFormula";
import {
	type Expression,
	type FormExpressionSlotRef,
	isExpression,
	type RelationPath,
	type SlotContextRef,
	type Term,
} from "@/lib/domain/expression/types";
import { walkExpression } from "@/lib/domain/expression/walk";
import {
	fixedRetypeGuardType,
	skippedRetypeGuardType,
} from "@/lib/domain/forms";
import { languageDisplayLabel } from "@/lib/domain/languageRegistry";
import { translatedFieldProse } from "@/lib/domain/referenceSlots";

// ── Outcome shape ───────────────────────────────────────────────────────

/** A blocked retirement's reference site, rendered for TWO audiences:
 *  `verbose` keeps the canonical machine-facing spelling the SA self-corrects
 *  on (the literal `#<type>/…` hashtag);
 *  `concise` is the jargon-free line the builder toast shows. Equal for
 *  sites that never carried wire vocabulary (the case type name itself is
 *  a user concept). */
interface RetirementReference {
	verbose: string;
	concise: string;
}

/** A reference site whose description is identical for both audiences. */
const sameRef = (line: string): RetirementReference => ({
	verbose: line,
	concise: line,
});

/** Friendly names for the reference-slot registry keys, for the CONCISE
 *  (builder-toast) reference lines only. The verbose SA line keeps the raw
 *  slot key (`repeat_count`, `validate_msg`, …); the user never sees those
 *  wire-internal names. Any key not mapped falls back to its spaced form so
 *  a new slot can't leak an underscored key into the toast. */
const SLOT_LABEL: Readonly<Record<string, string>> = {
	relevant: "display condition",
	validate: "validation rule",
	validate_msg: "validation message",
	calculate: "calculation",
	default_value: "default value",
	required: "required rule",
	repeat_count: "repeat count",
	ids_query: "list of records",
	label: "label",
	hint: "hint",
	help: "help text",
	option_label: "option label",
	form_display_condition: "display condition",
	module_display_condition: "display condition",
	form_badge: "badge",
	module_badge: "badge",
	form_link_condition: "after-submit link condition",
	form_link_datum_xpath: "after-submit link value",
	assessment_user_score: "Connect score",
	deliver_entity_id: "Connect entity ID",
	deliver_entity_name: "Connect entity name",
};

const slotLabel = (slot: string): string =>
	SLOT_LABEL[slot] ?? slot.replace(/_/g, " ");

/** The cascade decision for a batch that displaces a module's case type. */
export type CaseTypeRetirement =
	/** No record is being orphaned — the batch needs no cascade. */
	| { kind: "none" }
	/** The displaced type's record is orphaned and unreferenced — append
	 *  `mutations` to the same batch to retire it. */
	| { kind: "retire"; caseType: string; mutations: Mutation[] }
	/** The displaced type's record is orphaned but still referenced —
	 *  the batch must not run. `message` names every reference and the
	 *  repair for the SA (wire spelling intact); `userMessage` is the same
	 *  frame in the concise builder voice. */
	| {
			kind: "blocked";
			caseType: string;
			references: string[];
			message: string;
			userMessage: string;
	  };

/**
 * The cascade decision for removing `moduleUuid` wholesale. The removed
 * module's own subtree goes with it, so its contents never count as
 * references.
 */
export function planCaseTypeRetirementOnRemove(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
): CaseTypeRetirement {
	const mod = doc.modules[moduleUuid];
	if (!mod) return { kind: "none" };
	return planRetirement(doc, moduleUuid, mod, {
		excludeModuleContent: true,
		action: `Removing module "${mod.name}"`,
	});
}

/**
 * The cascade decision for changing `moduleUuid`'s case type to
 * `nextCaseType` (`undefined` clears it). The module and its forms
 * REMAIN, so their references to the displaced type block the
 * retirement (they'd dangle).
 */
export function planCaseTypeRetirementOnRetype(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	nextCaseType: string | undefined,
): CaseTypeRetirement {
	const mod = doc.modules[moduleUuid];
	if (!mod || mod.caseType === nextCaseType) return { kind: "none" };
	return planRetirement(doc, moduleUuid, mod, {
		excludeModuleContent: false,
		action:
			nextCaseType !== undefined
				? `Changing module "${mod.name}" to case type "${nextCaseType}"`
				: `Clearing module "${mod.name}"'s case type`,
	});
}

function planRetirement(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	mod: Module,
	opts: { excludeModuleContent: boolean; action: string },
): CaseTypeRetirement {
	const displaced = mod.caseType;
	if (!displaced) return { kind: "none" };
	const record = doc.caseTypes?.find((ct) => ct.name === displaced);
	if (!record) return { kind: "none" };

	/* Another module still manages the type → the record keeps its owner
	 * and nothing is orphaned. */
	const otherOwner = doc.moduleOrder.some(
		(uuid) => uuid !== moduleUuid && doc.modules[uuid]?.caseType === displaced,
	);
	if (otherOwner) return { kind: "none" };

	const references = findCaseTypeReferences(doc, displaced, {
		excludeModuleUuid: opts.excludeModuleContent ? moduleUuid : undefined,
	});
	if (references.length > 0) {
		return {
			kind: "blocked",
			caseType: displaced,
			// The field keeps the verbose strings (SA / introspection); the
			// two renderings differ only in the per-reference lines.
			references: references.map((r) => r.verbose),
			message: blockedRetirementMessage(
				opts.action,
				displaced,
				references.map((r) => r.verbose),
			),
			userMessage: userBlockedRetirementMessage(
				opts.action,
				displaced,
				references.map((r) => r.concise),
			),
		};
	}

	return {
		kind: "retire",
		caseType: displaced,
		// Granular `retireCaseType` keyed by name (the reducer canonicalizes an
		// emptied catalog to `null`), so a concurrent edit to a DIFFERENT type
		// merges rather than being clobbered by a whole-catalog replacement.
		mutations: [{ kind: "retireCaseType", caseType: displaced }],
	};
}

/** The SA / introspection rejection — what was tried, why it can't run,
 *  and the repair, in the verbose voice (the reference lines keep their
 *  wire spelling). */
function blockedRetirementMessage(
	action: string,
	caseType: string,
	references: string[],
): string {
	const lines = references.map((r) => `  • ${r}`).join("\n");
	return (
		`${action} would retire its case type "${caseType}", no other module manages it, ` +
		`but ${references.length === 1 ? "something still references" : `${references.length} things still reference`} "${caseType}":\n` +
		`${lines}\n` +
		`Remove or retarget ${references.length === 1 ? "that reference" : "those references"} first, or keep a module that manages "${caseType}".`
	);
}

/** The builder-toast twin of {@link blockedRetirementMessage}: the same
 *  facts and the same concise reference list, framed in plain English —
 *  no "retire" / "manages" / "retarget", which read as internal jargon to
 *  a person. */
function userBlockedRetirementMessage(
	action: string,
	caseType: string,
	references: string[],
): string {
	const lines = references.map((r) => `  • ${r}`).join("\n");
	const one = references.length === 1;
	return (
		`${action} would leave the "${caseType}" case type with no module. ` +
		`${one ? "Something" : `${references.length} things`} still ${one ? "uses" : "use"} it:\n` +
		`${lines}\n` +
		`${one ? "Update or remove that first" : "Update or remove those first"}, or keep a module for "${caseType}".`
	);
}

// ── Reference scan ──────────────────────────────────────────────────────

/**
 * Every site in the doc that names `caseType`, as person-readable
 * descriptions. `excludeModuleUuid` skips one module's whole subtree
 * (forms + fields + case-list/search config) — the module a removal is
 * deleting, whose contents go with it.
 *
 * The carriers come from ONE reference-index lookup on the case type's
 * name — never a doc walk. The index's `t:` bucket holds exactly the
 * type-NAMING reference classes this planner adjudicates (case operations'
 * types, typed expression/prose case atoms, AST origin types and
 * relation-walk hints, a write's `via` among them) and deliberately excludes contextual shapes that follow
 * a module's current type (column `field`s, simple search-input properties). The
 * per-entity collectors below then re-derive each carrier's
 * person-readable descriptions by walking only the named carrier's typed
 * slots, and the module's own `case_type` slot edge contributes
 * nothing because the module collector treats ownership as the
 * planner's other-owner check's concern, not a reference.
 *
 * The catalog's `parent_type` links stay a direct read of the
 * root-level `doc.caseTypes` array — the registry's owning entities
 * are field / form / module / automation, so the catalog has no carrier
 * uuid to index under.
 */
function findCaseTypeReferences(
	doc: BlueprintDoc,
	caseType: string,
	opts: { excludeModuleUuid?: Uuid } = {},
): RetirementReference[] {
	const references: RetirementReference[] = [];

	for (const ct of doc.caseTypes ?? []) {
		for (const edge of ct.relations ?? [])
			if (ct.name !== caseType && edge.targetType === caseType)
				references.push(
					sameRef(
						`case type "${ct.name}" uses the "${edge.identifier}" link to "${caseType}"`,
					),
				);
		if (ct.name !== caseType && ct.parent_type === caseType) {
			references.push(
				sameRef(`case type "${ct.name}" declares "${caseType}" as its parent`),
			);
		}
	}

	/* The blocked-verdict list reads in document order (modules in
	 * `moduleOrder`, a module's own config before its forms, forms in
	 * order, fields depth-first), so the looked-up carriers are placed
	 * and sorted before their descriptions render. A carrier that can't
	 * be placed (not reachable through the order arrays) is skipped —
	 * the walk this lookup replaced never visited those either. */
	const scanIndex = buildCarrierScanIndex(doc);
	const placed: CarrierPlacement[] = [];
	const automationReferences: RetirementReference[] = [];
	for (const carrierUuid of referencingCarrierUuids(
		doc,
		caseTypeTargetKey(caseType),
	)) {
		const automation = ownRecordValue(automationsOf(doc), carrierUuid);
		if (automation !== undefined) {
			automationReferences.push(
				sameRef(
					`automation "${automation.name}" uses the "${caseType}" case type`,
				),
			);
			continue;
		}
		const parsedCarrierUuid = uuidSchema.safeParse(carrierUuid);
		if (!parsedCarrierUuid.success) continue;
		const placement = placeCarrier(doc, parsedCarrierUuid.data, scanIndex);
		if (!placement) continue;
		if (placement.moduleUuid === opts.excludeModuleUuid) continue;
		placed.push(placement);
	}
	placed.sort((a, b) => compareRanks(a.rank, b.rank));

	for (const { uuid, moduleUuid } of placed) {
		const mod = doc.modules[moduleUuid];
		if (!mod) continue;
		if (uuid === moduleUuid) {
			collectModuleConfigReferences(mod, caseType, references);
			continue;
		}
		const field = doc.fields[uuid];
		if (field) {
			const formUuid = findContainingForm(doc, uuid);
			const form = formUuid !== undefined ? doc.forms[formUuid] : undefined;
			if (!form) continue;
			const where = `form "${form.name}" (module "${mod.name}")`;
			collectFieldReferences(
				field,
				caseType,
				where,
				references,
				doc.localization,
			);
			continue;
		}
		const form = doc.forms[uuid];
		if (form) {
			const where = `form "${form.name}" (module "${mod.name}")`;
			collectFormSlotReferences(doc, form, caseType, where, references);
		}
	}
	references.push(...automationReferences);

	return references;
}

/** One looked-up carrier, placed in document order. `rank` compares
 *  lexicographically: `[moduleIndex, -1]` for the module's own config,
 *  `[moduleIndex, formIndex, -1]` for a form's wiring, and
 *  `[moduleIndex, formIndex, ...childIndices]` for a field — so a
 *  module's config precedes its forms, a form's wiring precedes its
 *  fields, and fields read depth-first (a container before its
 *  children), exactly the order the doc walk used to produce. */
interface CarrierPlacement {
	uuid: Uuid;
	moduleUuid: Uuid;
	rank: number[];
}

function compareRanks(a: readonly number[], b: readonly number[]): number {
	const len = Math.min(a.length, b.length);
	for (let i = 0; i < len; i++) {
		if (a[i] !== b[i]) return a[i] - b[i];
	}
	return a.length - b.length;
}

/** A form's DISPLAY position within the app: its owning module's uuid +
 *  sorted module index + the form's sorted index within that module. */
interface FormPosition {
	moduleUuid: Uuid;
	moduleIndex: number;
	formIndex: number;
}

/** Sequence-position lookups built once per scan and threaded through every
 * `placeCarrier` call. */
interface CarrierScanIndex {
	moduleIndex: ReadonlyMap<Uuid, number>;
	formPosition: ReadonlyMap<Uuid, FormPosition>;
}

/** Walk the module + form membership sequences once, indexing every display
 * position. */
function buildCarrierScanIndex(doc: BlueprintDoc): CarrierScanIndex {
	const moduleIndex = new Map<Uuid, number>();
	const formPosition = new Map<Uuid, FormPosition>();
	const moduleUuids = orderedModuleUuids(doc);
	for (let mi = 0; mi < moduleUuids.length; mi++) {
		const moduleUuid = moduleUuids[mi];
		moduleIndex.set(moduleUuid, mi);
		const formUuids = orderedFormUuids(doc, moduleUuid);
		for (let fi = 0; fi < formUuids.length; fi++) {
			formPosition.set(formUuids[fi], {
				moduleUuid,
				moduleIndex: mi,
				formIndex: fi,
			});
		}
	}
	return { moduleIndex, formPosition };
}

function placeCarrier(
	doc: BlueprintDoc,
	uuid: Uuid,
	index: CarrierScanIndex,
): CarrierPlacement | undefined {
	if (doc.modules[uuid]) {
		const moduleIndex = index.moduleIndex.get(uuid);
		if (moduleIndex === undefined) return undefined;
		return { uuid, moduleUuid: uuid, rank: [moduleIndex, -1] };
	}
	if (doc.forms[uuid]) {
		const position = index.formPosition.get(uuid);
		if (!position) return undefined;
		return {
			uuid,
			moduleUuid: position.moduleUuid,
			rank: [position.moduleIndex, position.formIndex, -1],
		};
	}
	if (doc.fields[uuid]) {
		// Climb to the containing form collecting each level's membership-array
		// sibling index — the depth-first display rank within the form.
		const childIndices: number[] = [];
		let cursor: Uuid = uuid;
		const seen = new Set<Uuid>();
		while (!seen.has(cursor)) {
			seen.add(cursor);
			const parent = findFieldParent(doc, cursor);
			if (!parent) return undefined;
			childIndices.unshift(
				orderedFieldUuids(doc, parent.parentUuid).indexOf(cursor),
			);
			if (doc.forms[parent.parentUuid]) {
				const position = index.formPosition.get(parent.parentUuid);
				if (!position) return undefined;
				return {
					uuid,
					moduleUuid: position.moduleUuid,
					rank: [position.moduleIndex, position.formIndex, ...childIndices],
				};
			}
			cursor = parent.parentUuid;
		}
	}
	return undefined;
}

function collectFieldReferences(
	field: Field,
	caseType: string,
	where: string,
	out: RetirementReference[],
	localization: BlueprintDoc["localization"],
): void {
	/* A translation that shows values of its own names what it reads in its
	 * language, where the source may name nothing. */
	for (const { ref, template, language } of translatedFieldProse(
		localization,
		field,
	)) {
		if (!proseNamesCaseType(template, caseType)) continue;
		const name = languageDisplayLabel(language) ?? language;
		out.push({
			verbose: `field "${field.id}" in ${where} references #${caseType}/… in its "${ref.slot}" text in ${name}`,
			concise: `field "${field.id}" in ${where} mentions it in its ${slotLabel(ref.slot)} text in ${name}`,
		});
	}
	const repeatMode = field.kind === "repeat" ? field.repeat_mode : undefined;
	for (const slot of fieldReferenceSlotsFor(field.kind, repeatMode)) {
		switch (slot.kind) {
			case "expression": {
				// Identity leaves name their case type directly — a leaf walk,
				// never a re-parse.
				for (const entry of readSlotValues(field, slot.path)) {
					if (!isExpression(entry.value)) continue;
					const names = expressionRefsCaseType(entry.value, caseType);
					if (names) {
						out.push({
							verbose: `field "${field.id}" in ${where} references #${caseType}/… in its "${slot.slot}" expression`,
							concise: `field "${field.id}" in ${where} uses it in its ${slotLabel(slot.slot)}`,
						});
					}
				}
				break;
			}
			case "prose": {
				for (const entry of readSlotValues(field, slot.path)) {
					if (proseNamesCaseType(entry.value as ProseTemplate, caseType)) {
						out.push({
							verbose: `field "${field.id}" in ${where} references #${caseType}/… in its "${slot.slot}" text`,
							concise: `field "${field.id}" in ${where} mentions it in its ${slotLabel(slot.slot)} text`,
						});
					}
				}
				break;
			}
			case "options-source": {
				if (field.kind !== "single_select" && field.kind !== "multi_select")
					break;
				const source = field.optionsSource;
				const filter = optionsSourceFilter(source);
				if (
					(source.kind === "cases" && source.caseType === caseType) ||
					(filter !== undefined && expressionRefsCaseType(filter, caseType))
				) {
					out.push({
						verbose: `field "${field.id}" in ${where} reads a "${caseType}" property in its choice source`,
						concise: `field "${field.id}" in ${where} uses it in its choice source`,
					});
				}
				break;
			}
			case "case-type-ref":
			case "entity-uuid":
			case "case-property-ref":
			case "relation-path":
			case "datum-ref":
			case "worker-property-ref":
				// No field slot carries these kinds — kept explicit so
				// the registry's kind union stays exhaustively handled here,
				// the same contract the rename rewriters hold.
				break;
			default: {
				const _exhaustive: never = slot.kind;
				break;
			}
		}
	}
}

type OperationExpressionSlotRef = Extract<
	FormExpressionSlotRef,
	{ readonly member: { readonly operationUuid: Uuid } }
>;

function isOperationExpressionSlot(
	ref: SlotContextRef,
): ref is OperationExpressionSlotRef {
	return (
		ref.entity === "form" && "member" in ref && "operationUuid" in ref.member
	);
}

function collectFormSlotReferences(
	doc: BlueprintDoc,
	form: Form,
	caseType: string,
	where: string,
	out: RetirementReference[],
): void {
	const expressions = expressionSlotValues(doc, {
		entity: "form",
		uuid: form.uuid,
	});
	const operationExpressions = new Map<
		Uuid,
		{ ref: OperationExpressionSlotRef; expression: Expression }[]
	>();
	for (const { ref, expression } of expressions) {
		if (!isOperationExpressionSlot(ref)) continue;
		const entries = operationExpressions.get(ref.member.operationUuid) ?? [];
		entries.push({ ref, expression });
		operationExpressions.set(ref.member.operationUuid, entries);
	}
	for (const operation of form.caseOperations ?? []) {
		const operationLabel = `case operation "${operation.id || operation.uuid}"`;
		if (
			operation.caseType === caseType ||
			(operation.action === "create" &&
				operation.typeChoice?.otherwise === caseType)
		) {
			out.push(sameRef(`${operationLabel} in ${where} targets "${caseType}"`));
		}
		if (
			operation.retype === caseType ||
			fixedRetypeGuardType(operation) === caseType ||
			(operation.placement?.kind === "save-to-case" &&
				(Object.values(operation.placement.fixedGuardTypes ?? {}).includes(
					caseType,
				) ||
					Object.values(operation.placement.skippedGuardTypes ?? {}).includes(
						caseType,
					))) ||
			skippedRetypeGuardType(operation) === caseType ||
			operation.guardTypeExpressions?.some(({ value }) =>
				caseTypeFormulaOutputs(value).names.has(caseType),
			)
		) {
			out.push(
				sameRef(`${operationLabel} in ${where} retypes to "${caseType}"`),
			);
		}
		for (const { ref, expression } of operationExpressions.get(
			operation.uuid,
		) ?? []) {
			if (!expressionRefsCaseType(expression, caseType)) continue;
			switch (ref.slot) {
				case "case_operation_target_expression":
					out.push(
						sameRef(
							`${operationLabel} in ${where} resolves a "${caseType}" case`,
						),
					);
					break;
				case "case_operation_condition":
				case "case_operation_close_condition":
				case "case_operation_type_condition":
				case "case_operation_retype_condition":
				case "case_operation_rename_condition":
				case "case_operation_owner_condition":
				case "case_operation_later_owner_condition":
					out.push(
						sameRef(
							`${operationLabel} in ${where} has a condition using "${caseType}"`,
						),
					);
					break;
				case "case_operation_type_expression":
				case "case_operation_retype_expression":
				case "case_operation_guard_type_expression":
					out.push(
						sameRef(
							`${operationLabel} in ${where} derives its case type from "${caseType}"`,
						),
					);
					break;
				case "case_operation_name":
				case "case_operation_owner":
				case "case_operation_later_owner":
				case "case_operation_modified_at":
				case "case_operation_modified_by":
				case "case_operation_rename":
					out.push(
						sameRef(
							`${operationLabel} in ${where} derives its ${ref.slot.slice("case_operation_".length)} from "${caseType}"`,
						),
					);
					break;
				case "case_operation_write_value":
					out.push(
						sameRef(
							`${operationLabel} in ${where} derives "${ref.member.property}" from "${caseType}"`,
						),
					);
					break;
				case "case_operation_write_condition":
					out.push(
						sameRef(
							`${operationLabel} in ${where} conditionally writes "${ref.member.property}" using "${caseType}"`,
						),
					);
					break;
				case "case_operation_link_target_expression":
					out.push(
						sameRef(
							`${operationLabel} in ${where} resolves link "${ref.member.identifier}" from "${caseType}"`,
						),
					);
					break;
				default: {
					const _exhaustive: never = ref;
					break;
				}
			}
		}
		for (const write of operation.writes ?? []) {
			if (write.via?.some((step) => step.throughCaseType === caseType))
				out.push(
					sameRef(
						`${operationLabel} in ${where} saves "${write.property}" through a "${caseType}" case`,
					),
				);
		}
		for (const link of operation.links ?? []) {
			if (
				typeof link.nativeIndex === "object" &&
				link.nativeIndex.lookupType === caseType
			)
				out.push(
					sameRef(
						`${operationLabel} in ${where} looks up a "${caseType}" case for "${link.identifier}"`,
					),
				);
			if (link.targetType === caseType) {
				out.push(
					sameRef(
						`${operationLabel} in ${where} links to "${caseType}" as "${link.identifier}"`,
					),
				);
			}
		}
	}
	for (const { ref, expression } of expressions) {
		if (
			ref.entity !== "form" ||
			isOperationExpressionSlot(ref) ||
			!expressionRefsCaseType(expression, caseType)
		)
			continue;
		if (ref.slot === "form_display_condition") {
			out.push({
				verbose: `${where} reads a "${caseType}" property in its "${ref.slot}" condition`,
				concise: `${where} uses it in its ${slotLabel(ref.slot)}`,
			});
			continue;
		}
		out.push({
			verbose: `${where} references #${caseType}/… in its "${ref.slot}" expression`,
			concise: `${where} uses it in its ${slotLabel(ref.slot)}`,
		});
	}
}

/**
 * Self-encoded case-type references in a module's case-list + case-search
 * config: `PropertyRef` AST leaves carry their case type (origin plus
 * optional relation-walk hints), and a simple search input's `via` can
 * hint a type.
 *
 * Iterates `MODULE_REFERENCE_SLOTS` with an exhaustive switch on the slot
 * id — the same registry-driven contract the field/form scans hold — so a
 * future module slot fails this function at COMPILE time (the `never` arm)
 * until someone decides how the planner reads it, rather than silently
 * missing the retirement scan. The deliberately-skipped arms record their
 * reasons: the module's own `case_type` is OWNERSHIP, adjudicated by the
 * planner's other-owner check before this scan runs; contextual property
 * names (`columns[].field`, a simple input's `property`) follow the
 * module's current type and never name one themselves — the validator's
 * property rules adjudicate them on the same batch.
 */
function collectModuleConfigReferences(
	mod: Module,
	caseType: string,
	out: RetirementReference[],
): void {
	const where = `module "${mod.name}"`;
	const list = mod.caseListConfig;
	const search = mod.caseSearchConfig;
	const inputName = (name: string) => `search input "${name}" on ${where}`;
	const searchField = (input: { name: string; label: string }) =>
		`search field "${input.label || input.name || "Untitled field"}" on ${where}`;

	for (const slot of MODULE_REFERENCE_SLOTS) {
		switch (slot.slot) {
			case "module_parent":
			case "case_form_context_menu":
			case "module_case_parent":
			case "advanced_case_link_parent":
			case "listed_forms_source":
			case "unlisted_source_form":
			case "listed_form_link":
			case "module_case_list_registration_form":
			case "case_list_action_created_case":
			case "case_list_action_chosen_parent":
			case "case_list_result_detail_input":
				// Entity identities are unrelated to the case-type catalog.
				break;
			case "module_badge":
				if (
					mod.badge?.kind === "calculation" &&
					expressionRefsCaseType(mod.badge.expression, caseType)
				)
					out.push(
						sameRef(`the badge on ${where} uses "${caseType}" information`),
					);
				break;
			case "case_list_icon_action":
				// An icon names a form's deep link by identity; whether that form
				// takes the list's cases is the gate's question
				// (`CASE_LIST_ICON_ACTION_INVALID`), not the catalog's.
				break;
			case "module_display_condition": {
				if (
					mod.displayCondition &&
					expressionRefsCaseType(mod.displayCondition, caseType)
				) {
					out.push({
						verbose: `the display condition on ${where} reads a "${caseType}" property`,
						concise: `the display condition on ${where} uses "${caseType}" information`,
					});
				}
				break;
			}
			case "case_type":
				// Ownership, not a reference — `planRetirement`'s other-owner
				// check already returned `none` when another module manages
				// the type, so this slot has nothing left to say here.
				break;
			case "case_list_column_field":
			case "case_tile_group_field":
				// A column's property name follows the type it reads, which is
				// the module's own or the one its walk reaches.
				break;
			case "case_list_column_worker_information":
				// A worker information identity names the worker's own record,
				// never a case type a menu manages.
				break;
			case "case_list_column_via": {
				// A column read through a relation names the types its walk
				// passes through.
				for (const col of list?.columns ?? []) {
					if (
						col.kind !== "calculated" &&
						col.via !== undefined &&
						viaNamesCaseType({ kind: "ancestor", via: col.via }, caseType)
					) {
						out.push({
							verbose: `the case-list column "${col.header}" on ${where} reads through "${caseType}"`,
							concise: `"${col.header || col.field}" in the case list on ${where} shows information through the "${caseType}" case type`,
						});
					}
				}
				break;
			}
			case "search_order_property":
			case "search_filter_order_property":
			case "search_input_property":
				// Contextual property names — they follow the module's own
				// type and never name a type.
				break;
			case "device_lookup_extra_value": {
				for (const extra of list?.deviceLookup?.extras ?? [])
					if (
						"formula" in extra &&
						expressionRefsCaseType(extra.formula, caseType)
					)
						out.push(
							sameRef(
								`the Android lookup value "${extra.name}" on ${where} uses "${caseType}" information`,
							),
						);
				break;
			}
			case "device_lookup_result_key": {
				const formula = list?.deviceLookup?.resultFormula;
				if (formula && expressionRefsCaseType(formula, caseType))
					out.push(
						sameRef(
							`the Android lookup key on ${where} uses "${caseType}" information`,
						),
					);
				break;
			}
			case "case_list_sort_expression": {
				for (const rule of list?.calculatedSorts ?? []) {
					if (expressionRefsCaseType(rule.expression, caseType)) {
						out.push({
							verbose: `a default order calculation on ${where} reads a "${caseType}" property`,
							concise: `the default order on ${where} uses "${caseType}" information`,
						});
					}
				}
				break;
			}
			case "case_list_mapping_condition": {
				for (const col of list?.columns ?? []) {
					if (
						(col.kind === "image-map" || col.kind === "id-mapping") &&
						col.mapping.some(
							(row) => row.when && expressionRefsCaseType(row.when, caseType),
						)
					)
						out.push({
							verbose: `a mapping condition in "${col.header}" on ${where} reads a "${caseType}" property`,
							concise: `a rule in "${col.header}" on ${where} uses "${caseType}" information`,
						});
				}
				break;
			}
			case "case_detail_tab_child_type":
			case "case_detail_tab_search_child_type": {
				for (const tab of list?.detailTabs ?? []) {
					const source = tab.rowSource;
					const type =
						slot.slot === "case_detail_tab_child_type" &&
						source?.kind === "children"
							? source.caseType
							: slot.slot === "case_detail_tab_search_child_type" &&
									source?.kind === "records"
								? source.includeChildrenOfType
								: undefined;
					if (type === caseType)
						out.push(
							sameRef(
								`the Details tab "${tab.title}" on ${where} uses child cases of type "${caseType}"`,
							),
						);
				}
				break;
			}
			case "case_form_context_line":
			case "case_detail_tab_rows":
			case "case_detail_tab_filter":
			case "case_detail_tab_condition": {
				for (const { value } of readSlotValues(mod, slot.path))
					if (value && expressionRefsCaseType(value as Expression, caseType))
						out.push(
							sameRef(
								`a Details setting on ${where} uses "${caseType}" information`,
							),
						);
				break;
			}
			case "case_list_column_expression": {
				for (const { value, indices } of readSlotValues(mod, slot.path)) {
					const col = list?.columns[indices[0]];
					if (
						col?.kind === "calculated" &&
						value &&
						expressionRefsCaseType(value as Expression, caseType)
					) {
						out.push({
							verbose: `a calculated case-list column ("${col.header}") on ${where} reads a "${caseType}" property`,
							concise: `calculated information "${col.header || "Calculated value"}" in Results on ${where} uses "${caseType}" information`,
						});
					}
				}
				break;
			}
			case "case_list_action_condition": {
				const slot = mod.caseListRegistrationForm;
				if (
					slot?.kind === "always" &&
					slot.showWhen?.kind === "condition" &&
					expressionRefsCaseType(slot.showWhen.condition, caseType)
				) {
					out.push({
						verbose: `the form offered on ${where} uses "${caseType}" information in its condition`,
						concise: `the form offered on ${where} uses "${caseType}" information in its condition`,
					});
				}
				break;
			}
			case "case_list_filter": {
				if (list?.filter && expressionRefsCaseType(list.filter, caseType)) {
					out.push({
						verbose: `the case-list filter on ${where} reads a "${caseType}" property`,
						concise: `the Cases available setting on ${where} uses "${caseType}" information`,
					});
				}
				break;
			}
			case "search_request_type":
			case "case_list_additional_type":
				if (
					readSlotStrings(mod, slot.path).some(
						(value) => value.text === caseType,
					)
				)
					out.push({
						verbose: `the record list on ${where} uses "${caseType}"`,
						concise: `the record list uses "${caseType}"`,
					});
				break;
			case "case_list_lookup_result_property":
			case "search_request_related_property":
			case "search_related_property":
				break;
			case "search_filter_property":
			case "search_filter_ancestor_type": {
				if (
					slot.slot === "search_filter_ancestor_type" &&
					list?.searchFilters?.some(
						(filter) =>
							"target" in filter &&
							"ancestors" in filter.target &&
							filter.target.ancestors?.some(
								(step) => step.throughCaseType === caseType,
							),
					)
				)
					out.push({
						verbose: `a search filter follows a link to "${caseType}"`,
						concise: `a search filter uses "${caseType}" information`,
					});
				break;
			}
			case "search_filter_value": {
				for (const filter of list?.searchFilters ?? []) {
					if (
						"value" in filter &&
						expressionRefsCaseType(filter.value, caseType)
					)
						out.push({
							verbose: `a search filter reads a "${caseType}" property`,
							concise: `a search filter uses "${caseType}" information`,
						});
				}
				break;
			}
			case "case_search_filter": {
				if (
					list?.searchCondition &&
					expressionRefsCaseType(list.searchCondition, caseType)
				) {
					out.push({
						verbose: `the search condition on ${where} reads a "${caseType}" property`,
						concise: `the Search condition on ${where} uses "${caseType}" information`,
					});
				}
				break;
			}
			case "search_input_via": {
				for (const input of list?.searchInputs ?? []) {
					if (
						input.kind === "simple" &&
						viaNamesCaseType(input.via, caseType)
					) {
						out.push({
							verbose: `${inputName(input.name)} walks through "${caseType}"`,
							concise: `${searchField(input)} follows a connection through the "${caseType}" case type`,
						});
					}
				}
				break;
			}
			case "search_input_default": {
				for (const input of list?.searchInputs ?? []) {
					const defaultValue = searchInputDefault(input);
					if (
						defaultValue !== undefined &&
						expressionRefsCaseType(defaultValue, caseType)
					) {
						out.push({
							verbose: `${inputName(input.name)} defaults from a "${caseType}" property`,
							concise: `the starting value for ${searchField(input)} uses "${caseType}" information`,
						});
					}
				}
				break;
			}
			case "search_input_predicate": {
				for (const input of list?.searchInputs ?? []) {
					if (
						input.kind === "advanced" &&
						expressionRefsCaseType(input.predicate, caseType)
					) {
						out.push({
							verbose: `${inputName(input.name)} reads a "${caseType}" property`,
							concise: `the condition for ${searchField(input)} uses "${caseType}" information`,
						});
					}
				}
				break;
			}
			// The Search-screen slots evaluate before any case exists, so the
			// gate refuses a case read in them; the walk still runs so retirement
			// stays total over the registry rather than trusting that.
			case "search_input_options": {
				for (const input of list?.searchInputs ?? []) {
					const filter = searchInputOptions(input)?.filter;
					if (
						filter !== undefined &&
						expressionRefsCaseType(filter, caseType)
					) {
						out.push({
							verbose: `${inputName(input.name)} narrows its choices with a "${caseType}" property`,
							concise: `the row rule for ${searchField(input)} uses "${caseType}" information`,
						});
					}
				}
				break;
			}
			case "search_choice_rows":
			case "search_choice_label":
			case "search_choice_value":
			case "search_choice_sort": {
				for (const input of list?.searchInputs ?? []) {
					const source = "options" in input ? input.options : undefined;
					if (source?.kind !== "query") continue;
					const expression = {
						search_choice_rows: source.rows,
						search_choice_label: source.rowLabel,
						search_choice_value: source.rowValue,
						search_choice_sort: source.rowSort,
					}[slot.slot];
					if (
						expression !== undefined &&
						expressionRefsCaseType(expression, caseType)
					)
						out.push(
							sameRef(
								`the choice query for ${searchField(input)} reads "${caseType}" information`,
							),
						);
				}
				break;
			}
			case "search_input_required_when": {
				for (const input of list?.searchInputs ?? []) {
					if (
						input.kind !== "hidden" &&
						input.required?.when !== undefined &&
						expressionRefsCaseType(input.required.when, caseType)
					) {
						out.push({
							verbose: `${inputName(input.name)} is required under a "${caseType}" property`,
							concise: `the required condition for ${searchField(input)} uses "${caseType}" information`,
						});
					}
				}
				break;
			}
			case "search_input_validation_rule": {
				for (const input of list?.searchInputs ?? []) {
					if (
						input.kind !== "hidden" &&
						input.validation !== undefined &&
						expressionRefsCaseType(input.validation.rule, caseType)
					) {
						out.push({
							verbose: `${inputName(input.name)} is checked against a "${caseType}" property`,
							concise: `the check on ${searchField(input)} uses "${caseType}" information`,
						});
					}
				}
				break;
			}
			case "project_search":
				break;
			case "project_search_parameter": {
				if (search && !isOwnerOnlyCaseSearchConfig(search)) {
					for (const parameter of search.projectSearch?.defaults ?? []) {
						if (expressionRefsCaseType(parameter.value, caseType))
							out.push(
								sameRef(
									`the search value “${parameter.name}” on ${where} uses "${caseType}" information`,
								),
							);
					}
				}
				break;
			}
			case "search_input_hidden_value": {
				for (const input of list?.searchInputs ?? []) {
					if (
						input.kind === "hidden" &&
						input.value !== undefined &&
						expressionRefsCaseType(input.value, caseType)
					) {
						out.push({
							verbose: `${inputName(input.name)} is worked out from a "${caseType}" property`,
							concise: `the hidden value ${searchField(input)} uses "${caseType}" information`,
						});
					}
				}
				break;
			}
			case "search_button_display_condition": {
				if (
					search !== undefined &&
					!isOwnerOnlyCaseSearchConfig(search) &&
					search.searchButtonDisplayCondition &&
					expressionRefsCaseType(search.searchButtonDisplayCondition, caseType)
				) {
					out.push({
						verbose: `the search-button display condition on ${where} reads a "${caseType}" property`,
						concise: `the condition for showing the Search button on ${where} uses "${caseType}" information`,
					});
				}
				break;
			}
			case "excluded_owner_ids": {
				if (
					search?.excludedOwnerIds &&
					expressionRefsCaseType(search.excludedOwnerIds, caseType)
				) {
					out.push(
						sameRef(
							`the assigned cases setting on ${where} reads "${caseType}" information`,
						),
					);
				}
				break;
			}
			default: {
				const _exhaustive: never = slot;
				break;
			}
		}
	}
}

// ── Leaf matchers ───────────────────────────────────────────────────────

function termRefsCaseType(term: Term, caseType: string): boolean {
	switch (term.kind) {
		case "owner-location-at-level":
			return term.ownerCaseType === caseType;
		case "form-case":
		case "case-type":
		case "case-index":
		case "prop":
			return term.caseType === caseType;
		case "session-datum":
			return (
				term.datum.kind === "new-child-case" && term.datum.caseType === caseType
			);
		case "literal":
		case "input":
		case "session-user":
		case "session-user-property":
		case "session-context":
		case "session-context-nodes":
		case "field":
		case "capture-link":
		case "table-column":
		case "fixed-location":
		case "choice":
		case "form-node":
		case "restored-links":
		case "choice-row-node":
		case "search-field-nodes":
		case "restored-property":
		case "search-result-field":
		case "case-row-type":
		case "repeat-row":
		case "selected-case-row-id":
		case "location-level":
		case "worker-group-field":
		case "location-field":
			return false;
		default: {
			const _exhaustive: never = term;
			return _exhaustive;
		}
	}
}

function viaNamesCaseType(
	via: RelationPath | undefined,
	caseType: string,
): boolean {
	if (via === undefined || via.kind === "self") return false;
	if (via.kind === "ancestor") {
		return via.via.some((step) => step.throughCaseType === caseType);
	}
	return via.ofCaseType === caseType;
}

/** One walk covers conditions, values, collection scopes and form-path filters.
 * Selected-case identities name their module and follow its current type; only
 * explicitly named case types belong in the retirement index's type bucket. */
function expressionRefsCaseType(
	expression: Expression,
	caseType: string,
): boolean {
	let found = false;
	walkExpression(expression, {
		visitTerm: (term) => {
			if (termRefsCaseType(term, caseType)) found = true;
		},
		visitRelation: (relation) => {
			if (viaNamesCaseType(relation, caseType)) found = true;
		},
	});
	return found;
}

/** Whether a canonical prose template names a case type. Literal text is inert. */
function proseNamesCaseType(
	template: ProseTemplate,
	caseType: string,
): boolean {
	return (
		Array.isArray(template?.parts) &&
		template.parts.some(
			(part) =>
				(part.kind === "case-ref" && part.caseType === caseType) ||
				(part.kind === "value" &&
					expressionRefsCaseType(part.expression, caseType)),
		)
	);
}
