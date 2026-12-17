import {
	type BlueprintDoc,
	caseWriteValueField,
	moduleUuidOfForm,
	orderedCaseOperations,
	type Uuid,
} from "@/lib/domain";
import { documentAnswerBy } from "@/lib/domain/answers";
import type { PlannedLoad } from "./advancedSelections";
import type { PlannedNewCaseDatum } from "./casePlacementPlan";
import { validateCaseType } from "./identifierValidation";
import { planBasicSubcases, planPlacements } from "./placement";

/** Entry identities depend on placement and topology, never on whether a
 * private form's names and write expressions are complete enough to emit. */
export interface FormCaseEntryPlan {
	readonly kind: "basic" | "advanced";
	readonly loads: readonly PlannedLoad[];
	readonly datums: readonly PlannedNewCaseDatum[];
	readonly writesWorker: boolean;
}

/** The entry plan of `formUuid`, planned as a basic form where `moduleKind`
 * says so, with capture link writes counted where `captures` is set. */
export function formCaseEntryPlan(
	doc: BlueprintDoc,
	formUuid: Uuid,
	moduleKind?: "basic",
	captures = false,
): FormCaseEntryPlan {
	return keptEntryPlan(doc, formUuid, moduleKind, captures);
}

const keptEntryPlan = documentAnswerBy(
	"form case entry plan",
	(formUuid: Uuid, moduleKind: "basic" | undefined, captures: boolean) => [
		formUuid,
		moduleKind,
		captures,
	],
	deriveEntryPlan,
);

function deriveEntryPlan(
	doc: BlueprintDoc,
	formUuid: Uuid,
	moduleKind: "basic" | undefined,
	captures: boolean,
): FormCaseEntryPlan {
	const form = doc.forms[formUuid];
	if (form === undefined)
		throw new Error(`Entry metadata names missing form ${formUuid}.`);
	const operations = orderedCaseOperations(form);
	const byUuid = new Map(operations.map((op) => [op.uuid, op]));
	const { formKind, placements, advanced } = planPlacements(
		doc,
		formUuid,
		moduleKind === undefined ? undefined : { moduleKind },
	);
	const datums: PlannedNewCaseDatum[] = [];
	const loads = advanced?.loads ?? [];
	if (formKind === "advanced") {
		if (advanced === undefined)
			throw new Error(`Advanced entry ${formUuid} has no placement plan.`);
		advanced.opens.forEach((open, index) => {
			const op = byUuid.get(open.operationUuid);
			if (!op)
				throw new Error(
					`Advanced entry ${formUuid} names missing operation ${open.operationUuid}.`,
				);
			if (open.repeat === undefined)
				datums.push({
					operationUuid: op.uuid,
					id: `case_id_new_${validateCaseType(open.caseType)}_${index}`,
					caseType: open.caseType,
					ref:
						op.action === "own"
							? { kind: "new-case" }
							: { kind: "new-child-case", caseType: open.caseType },
				});
		});
	} else {
		const module = moduleUuidOfForm(doc, formUuid);
		const caseType =
			module === undefined ? undefined : doc.modules[module]?.caseType;
		const own = operations.find((op) => op.action === "own");
		const opens =
			form.type === "registration" &&
			own !== undefined &&
			placements.get(own.uuid)?.placement.kind === "basic" &&
			!!caseType;
		if (opens && own && caseType)
			datums.push({
				operationUuid: own.uuid,
				id: `case_id_new_${validateCaseType(caseType)}_0`,
				caseType,
				ref: { kind: "new-case" },
			});
		for (const subcase of planBasicSubcases(doc, formUuid, moduleKind)) {
			const op = byUuid.get(subcase.operationUuid);
			if (op?.action !== "create" || op.forEach !== undefined) continue;
			datums.push({
				operationUuid: op.uuid,
				id: `case_id_new_${validateCaseType(op.caseType)}_${subcase.index + (opens ? 1 : 0)}`,
				caseType: op.caseType,
				ref: { kind: "new-child-case", caseType: op.caseType },
			});
		}
	}
	const writesWorker = operations.some((op) => {
		const place = placements.get(op.uuid)?.placement;
		if (place?.kind !== "basic" || place.slot !== "usercase") return false;
		return (
			op.rename !== undefined ||
			op.owner !== undefined ||
			(op.writes ?? []).some(
				(write) => captures || !caseWriteValueField(write.value)?.link,
			)
		);
	});
	const parent = form.shadowOf && doc.forms[form.shadowOf.form];
	const opens =
		parent && !parent.shadowOf
			? formCaseEntryPlan(doc, parent.uuid).datums
			: datums;
	return { kind: formKind, loads, datums: opens, writesWorker };
}
