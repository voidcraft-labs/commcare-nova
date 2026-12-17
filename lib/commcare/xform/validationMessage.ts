// lib/commcare/xform/validationMessage.ts
//
// Which of a form's questions hold a validation message the XForm writes.
// The builder writes a question's message (its `jr:constraintMsg`, its
// `<alert>` and its itext entry) only where the question's bind carries a
// constraint (`constraintMessage.ts::bindCarriesConstraint`), and the case
// name or external id check that can be that constraint depends on where the
// form's case change is kept (`placement.ts::placedBasic`). Preview's text
// table and the gate's refusal of a read of an unwritten message read this one
// answer, so neither decides it again.

import { descendantFieldUuids } from "@/lib/doc/fieldWalk";
import { documentAnswerBy } from "@/lib/domain/answers";
import { expressionSlotValue } from "@/lib/domain/referenceSlots";
import type { Uuid } from "@/lib/domain/uuid";
import { placedCaseScalarText } from "../placement";
import { bindCarriesConstraint } from "./constraintMessage";

/**
 * The questions of `formUuid` whose bind carries a constraint: their own
 * validation condition, or the check of a case name or an external id a basic
 * or an advanced action reads from them, with the guards the builder reads.
 * Only these write a validation message, so only their message is a text a
 * `jr:itext` read finds on a device; a read of any other question's message
 * finds no entry and shows `[itext:<id>]` (commcare-core
 * `FormDef.java::initEvalContext`). One per document and form.
 */
export const constraintCarryingQuestions = documentAnswerBy(
	"constraint carrying questions",
	(formUuid: Uuid) => formUuid,
	(doc, formUuid): ReadonlySet<Uuid> => {
		const { guards } = placedCaseScalarText(doc, formUuid, false);
		const result = new Set<Uuid>();
		for (const uuid of descendantFieldUuids(doc, formUuid)) {
			const field = doc.fields[uuid];
			if (field === undefined) continue;
			const validate = expressionSlotValue(doc, {
				entity: "field",
				uuid,
				slot: "validate",
			});
			if (bindCarriesConstraint(field.kind, validate, guards.get(uuid)))
				result.add(uuid);
		}
		return result;
	},
);
