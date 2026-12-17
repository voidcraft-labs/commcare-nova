// lib/domain/caseScalarTextGuard.ts
//
// The questions a form's case names, external ids and locations come from
// (and `hq_user_id`, which HQ copies into the external id). Core trims
// the submitted text and caps it at 255 UTF-16 code units. HQ's SQL case
// processor keeps the submitted text and caps it at 255 Unicode code points.
// Nova writes Core's trimmed value into the form submission and requires a
// nonblank case name. A visible question carries the check so the worker
// sees the refusal there. A Basic update reading a number, date or time
// directly needs neither trimming nor a length or whitespace check. The emitter
// and Preview's form engine both read this one derivation.

import { partsAnswer, partsAnswerBy } from "./answers";
import type { BlueprintDoc } from "./blueprint";
import { type FormViewInputs, formViewInputs, viewsOf } from "./caseWriteViews";
import {
	type Field,
	type FieldKind,
	fieldKindCarriesValidation,
} from "./fields";
import type { Uuid } from "./uuid";

/**
 * How a question's value is checked: a case name may not be blank
 * (`reject`), an external id may (`allow`). Both are refused past 255.
 */
export type CaseScalarTextGuard = "reject" | "allow";

type GuardDoc = Pick<
	BlueprintDoc,
	"forms" | "fields" | "fieldOrder" | "modules" | "formOrder" | "caseTypes"
>;

/** A case property Nova trims before submitting it to CommCare: the case's
 *  name, its external id, its location, and `hq_user_id`, which HQ copies
 *  into the external id. HQ keeps each of the last three in a 255-character
 *  column it fills without a length check (`update_strategy.py::
 *  SqlCaseUpdateStrategy._apply_update_action`), so the form holds them to
 *  that bound. */
export function isCaseScalarTextProperty(property: string): boolean {
	return (
		property === "case_name" ||
		property === "external_id" ||
		property === "location_id" ||
		property === "hq_user_id"
	);
}

/**
 * Whether a guarded question of this kind carries the guard as its
 * constraint: exactly the kinds that carry a validation. A Hidden Value is
 * not among them: HQ's form builder refuses a validation condition on one,
 * and no runtime checks it. The XForm emitter writes the constraint by this
 * and Preview's form engine checks the answer by it.
 */
export function caseScalarTextGuardIsChecked(kind: FieldKind): boolean {
	return fieldKindCarriesValidation(kind);
}

/** An imported case-name question uses the validation the source held. */
export function caseNameUsesSavedValidation(field: Field): boolean {
	return (
		"caseNameUsesSavedValidation" in field &&
		field.caseNameUsesSavedValidation === true
	);
}

export function caseNameUsesSavedRequired(field: Field): boolean {
	return (
		"caseNameUsesSavedRequired" in field &&
		field.caseNameUsesSavedRequired === true
	);
}

/** One form's guarded questions, its create-name questions and the
 *  questions whose trimmed sibling its source holds. */
export interface FormCaseScalarText {
	readonly guards: ReadonlyMap<Uuid, CaseScalarTextGuard>;
	readonly createNames: ReadonlySet<Uuid>;
	readonly siblings: ReadonlySet<Uuid>;
}

/**
 * Which of a form's operations a basic action carries, where the caller knows
 * (`lib/commcare/placement.ts::placedBasic`). Without it, every save but the
 * worker's record counts, the candidates a basic or an advanced action may
 * carry, as the generated-node names are reserved.
 */
export interface CaseScalarTextOptions {
	readonly placedBasic?: (operationUuid: Uuid) => boolean;
	/**
	 * Which of those read the value from the question's trimmed sibling
	 * (`lib/commcare/placement.ts::readsTrimmedSibling`): all of them where it
	 * is absent. A Save to Case block of the own case trims and checks its own
	 * values, while the question keeps its check.
	 */
	readonly readsSibling?: (operationUuid: Uuid) => boolean;
}

/**
 * Every question of `formUuid` a case name or an external id reads through a
 * basic or an advanced action, mapped to its check. A basic action covers the
 * form's own case (a create, a rename or an update, a several-case update
 * included) and every child case it creates beneath it; an advanced action
 * covers the case it opens or loads; the worker's own record keeps neither
 * value. A Hidden
 * Value is among them: it takes the trimmed sibling, and no runtime checks a
 * constraint on it.
 *
 * An app brought in from CommCare HQ gains the check and any required
 * trimmed sibling at its first publish, a change the
 * first-publish register declares (`case-names-checked`).
 */
export function caseScalarTextGuards(
	doc: GuardDoc,
	formUuid: Uuid,
	options: CaseScalarTextOptions = {},
): ReadonlyMap<Uuid, CaseScalarTextGuard> {
	return formCaseScalarText(doc, formUuid, options).guards;
}

/**
 * The questions of `formUuid` that name a case the form creates: its own on
 * a registration form, and each child case. CommCare requires an answer to
 * each.
 */
export function caseCreateNameFields(
	doc: GuardDoc,
	formUuid: Uuid,
	options: CaseScalarTextOptions = {},
): ReadonlySet<Uuid> {
	return formCaseScalarText(doc, formUuid, options).createNames;
}

/**
 * The questions of `formUuid` whose trimmed sibling the form's source holds:
 * those a change `options.readsSibling` names reads a case name or an
 * external id from.
 */
export function caseScalarTextSiblings(
	doc: GuardDoc,
	formUuid: Uuid,
	options: CaseScalarTextOptions = {},
): ReadonlySet<Uuid> {
	return formCaseScalarText(doc, formUuid, options).siblings;
}

/**
 * The three sets, derived in one pass. Without a caller's predicates they are
 * one answer per form, of the document parts the pass reads (`answers.ts`).
 * Predicates are sampled on every ask. Only their answers for operations
 * that write questions enter the key, in the stable order of the views.
 */
export function formCaseScalarText(
	doc: GuardDoc,
	formUuid: Uuid,
	options: CaseScalarTextOptions = {},
): FormCaseScalarText {
	const inputs = formViewInputs(doc, formUuid);
	if (inputs === undefined) return NO_SCALAR_TEXT;
	if (options.placedBasic === undefined && options.readsSibling === undefined)
		return candidateCaseScalarText(inputs);
	const operations = writtenOperations(inputs);
	return selectedCaseScalarText(
		inputs,
		options.placedBasic && operations.filter(options.placedBasic),
		options.readsSibling && operations.filter(options.readsSibling),
	);
}

/** A form the document does not hold has no case changes. */
const NO_SCALAR_TEXT: FormCaseScalarText = {
	guards: new Map(),
	createNames: new Set(),
	siblings: new Set(),
};

/** One answer per form slice and the two values beside it, the inputs of
 * the form's write views (`caseWriteViews.ts::FormViewInputs`). */
const candidateCaseScalarText = partsAnswer(
	"form case scalar text",
	{ slice: true, ownCaseType: true, caseTypes: true },
	(inputs: FormViewInputs) => deriveFormCaseScalarText(inputs),
);

const writtenOperations = partsAnswer(
	"operations writing questions",
	{ slice: true, ownCaseType: true, caseTypes: true },
	(inputs: FormViewInputs) => [
		...new Set(
			[...viewsOf(inputs)].flatMap(([, views]) =>
				views.map((view) => view.operationUuid),
			),
		),
	],
);

const selectedCaseScalarText = partsAnswerBy(
	"case scalar text by selected operations",
	{ slice: true, ownCaseType: true, caseTypes: true },
	(
		placed: readonly Uuid[] | undefined,
		reading: readonly Uuid[] | undefined,
	) => [placed?.join(","), reading?.join(",")],
	deriveFormCaseScalarText,
);

function deriveFormCaseScalarText(
	inputs: FormViewInputs,
	basic?: readonly Uuid[],
	sibling?: readonly Uuid[],
): FormCaseScalarText {
	const placed = basic && new Set(basic);
	const readingSibling = sibling && new Set(sibling);
	const guards = new Map<Uuid, CaseScalarTextGuard>();
	const createNames = new Set<Uuid>();
	const siblings = new Set<Uuid>();
	const { form, fields } = inputs.slice;
	const creates = new Set(
		(form.caseOperations ?? [])
			.filter(
				(operation) =>
					operation.action === "create" ||
					(operation.action === "own" && form.type === "registration"),
			)
			.map((operation) => operation.uuid),
	);
	// The creates a held basic or advanced action names its case in: HQ's
	// build marks the name's question required there, a calendar day's too
	// (`xform.py::XFormCaseBlock.add_create_block`).
	const actionCreates = new Set(
		(form.caseOperations ?? []).flatMap((operation) =>
			creates.has(operation.uuid) &&
			(operation.placement?.kind === "basic" ||
				operation.placement?.kind === "advanced")
				? [operation.uuid]
				: [],
		),
	);
	const retainedNameSiblings = new Set(
		(form.caseOperations ?? []).flatMap((operation) =>
			operation.action === "create" &&
			operation.placement?.kind === "save-to-case" &&
			operation.placement.createScalars?.nameFromTrimmedAnswer
				? [operation.uuid]
				: [],
		),
	);
	for (const [fieldUuid, views] of viewsOf(inputs)) {
		for (const view of views) {
			// Only a basic or an advanced action reads the trimmed sibling. Any
			// other operation is a Save to Case block, which trims and checks its
			// own values (`nova_guard_<operation id>_text`). The worker's record
			// keeps neither value, and a capture's link is refused as either
			// (`CAPTURE_CASE_WRITE_STANDARD_PROPERTY`). Where the caller knows
			// the placement it decides; otherwise every operation that could
			// take an action is a candidate: a basic action carries only the own
			// case and a child under it, and an advanced form's open and load
			// actions carry a case of any destination.
			if (view.destination === "worker-record") continue;
			if (
				view.property === "case_name" &&
				retainedNameSiblings.has(view.operationUuid)
			)
				siblings.add(fieldUuid);
			if (placed !== undefined && !placed.has(view.operationUuid)) continue;
			if (view.link) continue;
			// A calendar day is read from the question itself, which takes no
			// trimmed sibling and no text check; a held action still requires
			// the question that names the case it creates.
			if (view.calendarDay) {
				const field = fields[fieldUuid];
				if (
					view.property === "case_name" &&
					actionCreates.has(view.operationUuid) &&
					(field === undefined || !caseNameUsesSavedRequired(field))
				)
					createNames.add(fieldUuid);
				continue;
			}
			if (!isCaseScalarTextProperty(view.property)) continue;
			// A bounded answer needs no trim. Comparing the original
			// question keeps the numeric comparison for edited answers.
			if (view.basicScalar === "direct") continue;
			if (readingSibling?.has(view.operationUuid) ?? true)
				siblings.add(fieldUuid);
			if (view.property === "case_name") {
				guards.set(fieldUuid, "reject");
				const field = fields[fieldUuid];
				if (
					creates.has(view.operationUuid) &&
					(field === undefined || !caseNameUsesSavedRequired(field))
				)
					createNames.add(fieldUuid);
			} else if (!guards.has(fieldUuid)) {
				guards.set(fieldUuid, "allow");
			}
		}
	}
	return { guards, createNames, siblings };
}
