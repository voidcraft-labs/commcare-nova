import type { BlueprintDoc } from "../blueprint";
import {
	severalTypesOfBlockWrites,
	textHeldBesideNumber,
	textHoldDeclaration,
} from "../caseTypeFormula";
import {
	type CaseOperation,
	operationCaseType,
	orderedCaseOperations,
} from "../forms";
import type { Uuid } from "../uuid";
import { type LookupTypeIndex, slotContext } from "./context";
import { assignmentHeldAsTextBesideNumber } from "./typeChecker";

/**
 * The direct writes of a form that stand only by the text-beside-a-number
 * hold of their own block (decided 2026-12-10): a block that may leave its
 * case under a type that declares the property a number beside one that
 * holds it as text, by its own type change or by the type a condition or a
 * calculation of its own create chooses
 * (`caseTypeFormula.ts::severalTypesOfBlockWrites`,
 * `caseTypeFormula.ts::textHeldBesideNumber`), writing a value whose check
 * lets text through only by that hold
 * (`typeChecker.ts::assignmentHeldAsTextBesideNumber`). Keyed by the block's
 * uuid, each with the properties it writes so.
 */
export function textWritesHeldBesideNumber(
	doc: BlueprintDoc,
	formUuid: Uuid,
	lookupTables: LookupTypeIndex = new Map(),
): ReadonlyMap<Uuid, ReadonlySet<string>> {
	const held = new Map<Uuid, Set<string>>();
	const form = doc.forms[formUuid];
	if (form === undefined) return held;
	for (const operation of orderedCaseOperations(form)) {
		if (
			severalTypesOfBlockWrites(
				operation,
				operationCaseType(doc, formUuid, operation),
			) === undefined
		)
			continue;
		for (const write of operation.writes ?? []) {
			if (write.via !== undefined) continue;
			const ctx = slotContext(
				doc,
				{
					entity: "form",
					uuid: formUuid,
					slot: "case_operation_write_value",
					member: { operationUuid: operation.uuid, property: write.property },
				},
				lookupTables,
			);
			if (
				ctx === undefined ||
				!assignmentHeldAsTextBesideNumber(write.value, ctx)
			)
				continue;
			const properties = held.get(operation.uuid) ?? new Set<string>();
			properties.add(write.property);
			held.set(operation.uuid, properties);
		}
	}
	return held;
}

/**
 * The indexes of `operation`'s direct writes whose property the block (its
 * own type change, or its create's chosen type) may leave under a type that
 * declares it a number beside one that holds it as text, by the catalog's
 * declarations
 * (`caseTypeFormula.ts::textHeldBesideNumber`). A text value such a write
 * saves stays the text it is on each type, as a device and CommCare HQ's
 * server save it (Core's `CaseXmlParser.updateCase`, HQ's
 * `update_strategy.py::_apply_update_action`).
 */
export function textHeldBesideNumberWriteIndexes(
	doc: BlueprintDoc,
	formUuid: Uuid,
	operation: CaseOperation,
): ReadonlySet<number> {
	const indexes = new Set<number>();
	const several = severalTypesOfBlockWrites(
		operation,
		operationCaseType(doc, formUuid, operation),
	);
	if (several === undefined) return indexes;
	for (const [index, write] of (operation.writes ?? []).entries()) {
		if (write.via !== undefined) continue;
		if (
			textHeldBesideNumber(
				[...several].map((caseType) =>
					textHoldDeclaration(
						doc.caseTypes
							?.find(({ name }) => name === caseType)
							?.properties.find(({ name }) => name === write.property),
					),
				),
			)
		)
			indexes.add(index);
	}
	return indexes;
}
