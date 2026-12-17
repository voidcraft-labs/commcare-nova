import { withCandidate } from "@/lib/commcare/reader/candidate";
import { lookupTypes } from "@/lib/commcare/reader/expressions/readExpression";
import { projectOpeningDayBindings } from "@/lib/commcare/reader/xform/afterBinding";
import { deepEqual } from "@/lib/doc/deepEqual";
import type { BlueprintDoc, Uuid } from "@/lib/domain";
import { lookupTypeSnapshot } from "@/lib/domain/expression/lookupTypes";
import { CASE_OPENED_DAY_PROPERTY } from "@/lib/domain/standardCaseProperties";
import type { ReadingProjectData } from "./projectData";

/**
 * The first pass has already verified the person's entire review. Keeping a
 * Project table can change an opening-day assignment: HQ has no column types,
 * but a Project Date can supply the day without a held write. The reader may
 * also need a different explicit Hidden Value type to keep the same bind.
 *
 * Predict that one change from the reviewed document, independently of the
 * second reading. Only if the entire answered document matches can the second
 * receipt use the original document digest. The published and provisional
 * media ids in the two documents are named by content in their own passes.
 */
export function lookupAnswerDigest(
	answered: string,
	data: ReadingProjectData,
	reviewed:
		| {
				readonly doc: BlueprintDoc;
				readonly data: ReadingProjectData;
				readonly digest: (doc: BlueprintDoc) => string;
		  }
		| undefined,
): string | null {
	if (!reviewed) return answered;
	const selected = new Set(
		data.gathered.tables.flatMap((table) =>
			table.choice === "use-project" && table.binding
				? [table.binding.tableId]
				: [],
		),
	);
	if (!selected.size) return answered;
	const before = lookupTypes({ lookup: reviewed.data.lookups.definitions });
	// Derive the prediction from exactly the alternatives on the review,
	// without trusting any column types in the second reader's catalog.
	const definitions = new Map(reviewed.data.lookups.definitions);
	for (const { standing } of reviewed.data.gathered.tables) {
		if (standing?.kind === "choice" && selected.has(standing.table.id))
			definitions.set(standing.table.id, standing.table);
	}
	// A selected table can supply a case property in a form that never
	// writes Date opened itself. Check all opening days in each proposal,
	// including those that see the table only through that property.
	const forms: Uuid[] = [];
	for (const { uuid, caseOperations } of Object.values(reviewed.doc.forms)) {
		if (
			caseOperations?.some(
				(operation) =>
					operation.placement?.kind === "save-to-case" &&
					operation.writes?.some(
						(write) => write.property === CASE_OPENED_DAY_PROPERTY,
					),
			)
		)
			forms.push(uuid);
	}
	if (!forms.length) return answered;
	const prior = projectOpeningDayBindings(reviewed.doc, forms, before);
	if (!prior) return null;
	const chosen = projectOpeningDayBindings(
		reviewed.doc,
		forms,
		lookupTypeSnapshot(definitions.values()),
	);
	if (!chosen) return null;
	const expected =
		prior === reviewed.doc
			? chosen
			: changedBindings(reviewed.doc, forms, prior, chosen);
	if (expected === reviewed.doc) return answered;
	return reviewed.digest(expected) === answered
		? reviewed.digest(reviewed.doc)
		: null;
}

/** A form can also hold an older, unmarked assignment. Project both
 * alternatives over exactly the same questions and writes. Copy only
 * changes caused by the answer, where the original matched the first
 * projection. This keeps unrelated historical spellings in the digest. */
function changedBindings(
	doc: BlueprintDoc,
	forms: readonly Uuid[],
	before: BlueprintDoc,
	after: BlueprintDoc,
): BlueprintDoc {
	return withCandidate(doc, (draft) => {
		for (const form of forms) {
			if (before.forms[form] === after.forms[form]) continue;
			const operations = doc.forms[form].caseOperations ?? [];
			for (const [i, operation] of operations.entries()) {
				const prior = before.forms[form].caseOperations?.[i].writes;
				const chosen = after.forms[form].caseOperations?.[i].writes;
				if (prior === chosen) continue;
				for (const [j, original] of (operation.writes ?? []).entries()) {
					const from = prior?.[j];
					const to = chosen?.[j];
					if (!from || !to || deepEqual(from, to) || !deepEqual(original, from))
						continue;
					const write = draft.forms[form].caseOperations?.[i].writes?.[j];
					if (!write) continue;
					if (to.reservedName) write.reservedName = to.reservedName;
					else delete write.reservedName;
					if (to.untypedAnswer) write.untypedAnswer = true;
					else delete write.untypedAnswer;
				}
			}
		}
		if (before.fields === after.fields) return;
		for (const id of Object.keys(doc.fields)) {
			const from = before.fields[id];
			const to = after.fields[id];
			if (
				from === to ||
				from.kind !== "hidden" ||
				to.kind !== "hidden" ||
				from.answerType === to.answerType
			)
				continue;
			const field = draft.fields[id];
			if (field.kind !== "hidden" || field.answerType !== from.answerType)
				continue;
			if (to.answerType) field.answerType = to.answerType;
			else delete field.answerType;
		}
	});
}
