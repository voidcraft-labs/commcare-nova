import { withCandidate } from "@/lib/commcare/reader/candidate";
import { lookupTypes } from "@/lib/commcare/reader/expressions/readExpression";
import { projectOpeningDayBindings } from "@/lib/commcare/reader/xform/afterBinding";
import { deepEqual } from "@/lib/doc/deepEqual";
import type { BlueprintDoc, Uuid } from "@/lib/domain";
import { openingDayInputs } from "@/lib/domain/caseWriteMark";
import { lookupReadTypes } from "@/lib/domain/lookupRead";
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
	const after = new Map(before);
	for (const { standing } of reviewed.data.gathered.tables) {
		if (standing?.kind === "choice" && selected.has(standing.table.id))
			after.set(standing.table.id, lookupReadTypes(standing.table));
	}
	let expected = reviewed.doc;
	for (const { uuid, caseOperations } of Object.values(reviewed.doc.forms)) {
		let readsSelection = false;
		for (const operation of caseOperations ?? []) {
			if (operation.placement?.kind !== "save-to-case") continue;
			for (const write of operation.writes ?? []) {
				if (write.property !== CASE_OPENED_DAY_PROPERTY) continue;
				openingDayInputs(reviewed.doc, write.value, before, (id) => {
					if (selected.has(id)) readsSelection = true;
				});
			}
		}
		if (!readsSelection) continue;
		const prior = projectOpeningDayBindings(expected, uuid, before);
		const chosen = projectOpeningDayBindings(expected, uuid, after);
		expected =
			prior === expected
				? chosen
				: changedBindings(expected, uuid, prior, chosen);
	}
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
	form: Uuid,
	before: BlueprintDoc,
	after: BlueprintDoc,
): BlueprintDoc {
	return withCandidate(doc, (draft) => {
		for (const [i, operation] of (
			draft.forms[form].caseOperations ?? []
		).entries()) {
			const prior = before.forms[form].caseOperations?.[i].writes;
			const chosen = after.forms[form].caseOperations?.[i].writes;
			for (const [j, write] of (operation.writes ?? []).entries()) {
				const from = prior?.[j];
				const to = chosen?.[j];
				if (!from || !to || deepEqual(from, to) || !deepEqual(write, from))
					continue;
				if (to.reservedName) write.reservedName = to.reservedName;
				else delete write.reservedName;
				if (to.untypedAnswer) write.untypedAnswer = true;
				else delete write.untypedAnswer;
			}
		}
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
