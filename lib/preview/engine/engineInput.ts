import { planFormCaseWire } from "@/lib/commcare/casePlacementPlan";
import { placedBasic, planPlacements } from "@/lib/commcare/placement";
import { planGeneratedNodes } from "@/lib/commcare/xform/generatedNodes";
import { caseOperationsInSubmissionOrder } from "@/lib/doc/caseOperationOrder";
import {
	type BlueprintDoc,
	CASE_LOADING_FORM_TYPES,
	type CasePlacement,
	caseOperationRunsPerSelectedCase,
	caseScalarTextGuards,
	caseSelectionCardinality,
	isContainer,
	type LanguageTag,
	moduleUuidOfForm,
	orderedCaseOperations,
	projectLocalizedFields,
	resolveAppLanguage,
	type Uuid,
} from "@/lib/domain";
import { formEntryRecord } from "@/lib/domain/advancedEntryDatums";
import {
	caseCreateNameFields,
	caseNameUsesSavedValidation,
} from "@/lib/domain/caseScalarTextGuard";
import { entryCaseTypes } from "@/lib/domain/effectiveCaseTypes";
import { formStructure } from "@/lib/domain/expression/formStructure";
import { formContentUuid } from "@/lib/domain/formEntryCases";
import { formWireName } from "@/lib/domain/formWireName";
import type { FormEngineInput } from "./formEngine";

/** Prepare the ready-time sources only for forms with a root authored ID.
 * A root exact ID can read an earlier generated or session-named create. */
function rootCaseCreates(
	doc: BlueprintDoc,
	formUuid: Uuid,
	selectsSeveral: boolean,
): FormEngineInput["rootCaseCreates"] {
	const form = doc.forms[formUuid];

	const operations = orderedCaseOperations(form).filter(
		(operation) =>
			!selectsSeveral || !caseOperationRunsPerSelectedCase(operation),
	);
	if (
		!operations.some(
			(op) =>
				op.action === "create" &&
				op.forEach === undefined &&
				op.target.kind === "new" &&
				op.target.expr !== undefined,
		)
	)
		return undefined;
	const datums = new Map(
		planFormCaseWire(doc, formUuid).datums.map(({ operationUuid, id }) => [
			operationUuid,
			id,
		]),
	);
	const placements = planPlacements(doc, formUuid).placements;
	const physical = new Map<Uuid, CasePlacement>();
	for (const { uuid } of operations) {
		const placement = placements.get(uuid)?.placement;
		if (placement !== undefined) physical.set(uuid, placement);
	}
	const sequence = caseOperationsInSubmissionOrder(
		doc,
		formUuid,
		operations,
		physical,
	);
	const physicalFields = new Map<Uuid, Uuid>();
	const structure = formStructure(doc, formUuid);
	for (const [fieldUuid, field] of structure?.fields ?? []) {
		const stored = doc.fields[fieldUuid];
		if (field.kind === "case_change" && stored?.kind === "case_change")
			physicalFields.set(stored.operationUuid, fieldUuid);
	}
	const afterSubtree = (uuid: Uuid): Uuid | "end" => {
		const parent = structure?.fields.get(uuid)?.parent;
		if (parent === undefined) return "end";
		const siblings = structure?.fieldOrder.get(parent) ?? [];
		const index = siblings.indexOf(uuid);
		return (
			(index === -1 ? undefined : siblings[index + 1]) ?? afterSubtree(parent)
		);
	};
	return sequence.flatMap((op) => {
		if (
			op.action !== "create" &&
			!(op.action === "own" && form.type === "registration")
		)
			return [];
		if (
			op.forEach ||
			(op.target?.kind === "new" && op.target.idFrom !== undefined)
		)
			return [];
		const datum = datums.get(op.uuid);
		const placement = physical.get(op.uuid);
		const saved = placement?.kind === "save-to-case" ? placement : undefined;
		const parent = saved?.parent;
		const group = form.caseChangeGroups?.find(
			(position) =>
				position.parent === parent && position.group === saved?.path[0],
		);
		const position = group?.beforeDataField;
		const atField =
			physicalFields.get(op.uuid) ??
			(position === "end" || (parent !== undefined && position === undefined)
				? parent === undefined
					? "end"
					: afterSubtree(parent)
				: position);
		return [
			{
				uuid: op.uuid,
				...(datum !== undefined && { datum }),
				...(atField === "end"
					? { atEnd: true as const }
					: atField !== undefined && { atField }),
				...(op.target?.kind === "new" &&
					op.target.expr !== undefined && { exact: true as const }),
			},
		];
	});
}

/** The same form, localization and runtime catalogs for every engine host.
 * In a language, each field's worker-facing text is what a device shows:
 * the form builder's fill for a blank translation applied. */
export function buildEngineInput(
	doc: BlueprintDoc,
	entryUuid: Uuid,
	language: LanguageTag | null,
): FormEngineInput | undefined {
	const formUuid = formContentUuid(doc, entryUuid);
	const form = doc.forms[formUuid];
	if (!form) return;
	const moduleUuid = moduleUuidOfForm(doc, entryUuid);
	const module = moduleUuid ? doc.modules[moduleUuid] : undefined;
	const record = formEntryRecord(doc, entryUuid);
	const basicPlacement = placedBasic(doc, formUuid);
	const resolved =
		language === null
			? undefined
			: resolveAppLanguage(doc.localization, language);
	return {
		doc,
		form,
		formUuid,
		entryUuid,
		entryRecordType: record.caseType,
		requiresSelectedRecord: record.requiresCase,
		wireName: formWireName(doc, formUuid),
		repeatCountNames: repeatCountNamesOf(doc, formUuid),
		rootCaseCreates: rootCaseCreates(
			doc,
			formUuid,
			CASE_LOADING_FORM_TYPES.has(form.type) &&
				module !== undefined &&
				caseSelectionCardinality(module) === "multiple",
		),
		caseScalarTextGuards: Object.fromEntries(
			[
				...caseScalarTextGuards(doc, formUuid, {
					placedBasic: basicPlacement,
				}),
			].filter(([uuid, guard]) => {
				const field = doc.fields[uuid];
				return (
					field !== undefined &&
					(guard !== "reject" || !caseNameUsesSavedValidation(field))
				);
			}),
		),
		caseCreateNames: caseCreateNameFields(doc, formUuid, {
			placedBasic: basicPlacement,
		}),
		...(resolved === undefined ? {} : { language: resolved }),
		fields:
			resolved === undefined
				? doc.fields
				: projectLocalizedFields(doc, resolved, { filled: true }),
		fieldOrder: doc.fieldOrder,
		caseTypes: entryCaseTypes(doc),
		caseSelectionCardinality: record.menu
			? caseSelectionCardinality(record.menu)
			: "single",
		userProperties: doc.userProperties,
		...(module?.caseListConfig
			? {
					searchInputs: module.caseListConfig.searchInputs.map(
						({ uuid, name }) => ({ uuid, name }),
					),
				}
			: {}),
	};
}

/** Each count-bound repeat's count node name, from the form's plan of
 * generated nodes, the allocator the emitter reads. */
export function repeatCountNamesOf(
	doc: BlueprintDoc,
	formUuid: Uuid,
): Record<string, string> {
	if (doc.forms[formUuid] === undefined) return {};
	const repeats: Uuid[] = [];
	const stack = [...(doc.fieldOrder[formUuid] ?? [])];
	for (let uuid = stack.pop(); uuid !== undefined; uuid = stack.pop()) {
		const field = doc.fields[uuid];
		if (field === undefined) continue;
		if (field.kind === "repeat" && field.repeat_mode === "count_bound")
			repeats.push(uuid);
		if (isContainer(field)) stack.push(...(doc.fieldOrder[uuid] ?? []));
	}
	if (repeats.length === 0) return {};
	const plan = planGeneratedNodes(doc, formUuid);
	return Object.fromEntries(repeats.map((uuid) => [uuid, plan.count(uuid)]));
}
