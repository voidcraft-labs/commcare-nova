/** Registry-driven case-property renames over the one Expression tree. */
import {
	type BlueprintDoc,
	type CaseOperation,
	type CaseOperationWrite,
	type CaseType,
	type Field,
	FORM_REFERENCE_SLOTS,
	type Form,
	fieldReferenceSlotsFor,
	MODULE_REFERENCE_SLOTS,
	type Module,
	mapCasePropertiesInProse,
	type ProseTemplate,
	readSlotValues,
} from "@/lib/domain";
import {
	followsRestoredWritePath,
	linkedWritePropertyScope,
} from "@/lib/domain/caseWriteViews";
import { nameAfterReachedPropertyRename } from "@/lib/domain/columnRelation";
import { resolveRelationDestination } from "@/lib/domain/expression/relationDestination";
import {
	type CaseEffectPropertyNameResolver,
	type CasePropertyNameResolver,
	mapCasePropertiesInExpression,
} from "@/lib/domain/expression/rewrite";
import { isExpression } from "@/lib/domain/expression/types";
import { moduleCaseProperties } from "../moduleCaseProperties";

export interface FieldSlotRewriteOps {
	resolveCaseProperty: CasePropertyNameResolver;
	resolveCaseEffect?: CaseEffectPropertyNameResolver;
	caseTypes: readonly CaseType[];
}
export interface FormSlotRewriteContext extends FieldSlotRewriteOps {
	doc: BlueprintDoc;
	/** The case type of the form's module: the own arm's case type, which it
	 *  does not store. Absent for a form in a module without one. */
	moduleCaseType?: string;
}

function rewriteExpressions(
	entity: unknown,
	path: string,
	ops: FieldSlotRewriteOps,
): number {
	let changed = 0;
	for (const { value } of readSlotValues(entity, path)) {
		if (isExpression(value))
			changed += mapCasePropertiesInExpression(
				value,
				ops.resolveCaseProperty,
				ops.caseTypes,
				ops.resolveCaseEffect,
			);
	}
	return changed;
}

/** UUID-owned form reads keep their identity; only named property pairs change. */
export function rewriteFieldReferenceSlots(
	field: Field,
	ops: FieldSlotRewriteOps,
): number {
	let changed = 0;
	for (const slot of fieldReferenceSlotsFor(
		field.kind,
		field.kind === "repeat" ? field.repeat_mode : undefined,
	)) {
		switch (slot.kind) {
			case "expression":
				changed += rewriteExpressions(field, slot.path, ops);
				break;
			case "prose":
				// A calculated value's reads take the rewrite an expression
				// slot's tree takes.
				for (const { value } of readSlotValues(field, slot.path))
					changed += mapCasePropertiesInProse(
						value as ProseTemplate,
						ops.resolveCaseProperty,
						(expression) =>
							mapCasePropertiesInExpression(
								expression,
								ops.resolveCaseProperty,
								ops.caseTypes,
								ops.resolveCaseEffect,
							),
					);
				break;
			case "options-source":
				changed += rewriteExpressions(field, `${slot.path}.filter`, ops);
				if (
					(field.kind === "single_select" || field.kind === "multi_select") &&
					field.optionsSource.kind === "cases"
				) {
					const source = field.optionsSource;
					for (const key of ["labelProperty", "sortProperty"] as const) {
						const property = source[key];
						if (property === undefined) continue;
						const next = ops.resolveCaseProperty(source.caseType, property);
						if (next !== undefined && next !== property) {
							source[key] = next;
							changed++;
						}
					}
				}
				break;
			case "case-property-ref":
			case "case-type-ref":
			case "entity-uuid":
			case "relation-path":
			case "datum-ref":
			case "worker-property-ref":
				break;
			default: {
				const exhaustive: never = slot.kind;
				return exhaustive;
			}
		}
	}
	return changed;
}

export function renamedCaseOperationProperty(
	form: Form,
	operation: CaseOperation,
	write: CaseOperationWrite,
	ops: FormSlotRewriteContext,
): string {
	if (followsRestoredWritePath(write)) {
		const scope = linkedWritePropertyScope(
			ops.doc,
			form.uuid,
			operation,
			write,
			ops.caseTypes,
		);
		return nameAfterReachedPropertyRename(
			write.property,
			scope,
			ops.resolveCaseProperty,
		).name;
	}
	const operationCaseType =
		operation.action === "own"
			? ops.moduleCaseType
			: (operation.retype ?? operation.caseType);
	const destination = resolveRelationDestination(
		write.via === undefined ? undefined : { kind: "ancestor", via: write.via },
		operationCaseType,
		ops.caseTypes,
	);
	return destination.ok
		? (ops.resolveCaseProperty(destination.caseType, write.property) ??
				write.property)
		: write.property;
}

export function rewriteFormReferenceSlots(
	form: Form,
	ops: FormSlotRewriteContext,
): number {
	let changed = 0;
	for (const slot of FORM_REFERENCE_SLOTS) {
		if (slot.kind === "expression")
			changed += rewriteExpressions(form, slot.path, ops);
		if (slot.slot === "case_operation_write_property") {
			for (const operation of form.caseOperations ?? []) {
				for (const write of operation.writes ?? []) {
					const name = renamedCaseOperationProperty(
						form,
						operation,
						write,
						ops,
					);
					if (name !== write.property) {
						write.property = name;
						// The reading's mark holds the leaf CommCare HQ saves under
						// its own name; under another name the write is a new one
						// and the gate judges it as any author's.
						delete write.reservedName;
						changed++;
					}
				}
			}
		}
	}
	return changed;
}

export interface ModuleCaseRefRewrites {
	columnsRewritten: number;
	astRefsRewritten: number;
}

/** Rewrite `mod`'s case references. `doc` and `readRelations` give the
 * facts the module's property owners are read from; `mod` alone is written. */
export function rewriteModuleCaseRefs(
	mod: Module,
	resolveCaseProperty: CasePropertyNameResolver,
	doc: BlueprintDoc,
	readRelations: () => readonly CaseType[],
	original: boolean,
): ModuleCaseRefRewrites {
	const ops = {
		resolveCaseProperty,
		caseTypes: original ? (doc.caseTypes ?? []) : readRelations(),
	};
	let columnsRewritten = 0;
	let astRefsRewritten = 0;
	for (const slot of MODULE_REFERENCE_SLOTS) {
		if (slot.kind === "expression")
			astRefsRewritten += rewriteExpressions(mod, slot.path, ops);
		if (slot.kind === "options-source")
			astRefsRewritten += rewriteExpressions(mod, `${slot.path}.filter`, ops);
	}
	for (const property of moduleCaseProperties(
		doc,
		mod,
		readRelations,
		original,
	)) {
		const next = property.types
			.map((type) => resolveCaseProperty(type, property.name))
			.find((name) => name !== undefined);
		if (next === undefined || next === property.name) continue;
		property.rename(next);
		if (property.slot === "case_list_column_field") columnsRewritten++;
		else astRefsRewritten++;
	}
	return { columnsRewritten, astRefsRewritten };
}
