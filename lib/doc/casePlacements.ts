// lib/doc/casePlacements.ts
//
// Where CommCare HQ keeps each case change of a form, as the builder and the
// tools read it: a slot of the form's Case Management settings or a Save to
// Case block. The placement itself is decided by
// `lib/commcare/placement.ts::planPlacements`, which the wire reads too, so
// what the builder says is what the export writes. This is one of the
// allowlisted `lib/doc` consumers of `lib/commcare` in `biome.json`.
//
// Derived once per document object and form: documents are replaced, never
// changed in place.

import {
	appendedRootCaseOperations,
	planFormCaseWire,
} from "@/lib/commcare/casePlacementPlan";
import {
	type PlannedPlacement,
	planPlacements,
} from "@/lib/commcare/placement";
import { rethrowWorkStop } from "@/lib/commcare/workMeter";
import {
	type BlueprintDoc,
	type CasePlacement,
	operationCaseType,
	orderedCaseOperations,
	placementLine,
	type Uuid,
} from "@/lib/domain";
import { NUMERIC_DATA_TYPES } from "@/lib/domain/casePropertyTypes";
import { severalTypesOfBlockWrites } from "@/lib/domain/caseTypeFormula";
import { textWritesHeldBesideNumber } from "@/lib/domain/expression/textHeldBesideNumber";
import {
	analyzeCaseOperationTargetOrder,
	type CaseChangeTypesMet,
	type CaseEffectOrderDifference,
	caseEffectOrderDifferences,
} from "./caseOperationOrder";

/** Which of HQ's two homes holds a case change. */
export type CasePlacementHome = "case-management" | "save-to-case";

export interface CasePlacementEntry {
	readonly placement: CasePlacement;
	readonly home: CasePlacementHome;
	/** The placement a published app recorded, kept because it still
	 *  expresses the change. */
	readonly held: boolean;
	/** The one line the builder shows under the change
	 *  (`placementCopy.ts::placementLine`). */
	readonly line: string;
	/** The operation whose place a close shares: a child case's close kept in
	 *  its create's subcase, or the own close kept with the own case. */
	readonly sharesWith?: Uuid;
}

export interface FormCasePlacementView {
	readonly formUuid: Uuid;
	/** Every case change of the form, in operation order, the own case
	 *  first. */
	readonly operations: readonly {
		readonly operationUuid: Uuid;
		readonly entry: CasePlacementEntry;
	}[];
	/** The form's own case. */
	readonly own?: CasePlacementEntry;
	/** The own close, only when it has a block of its own; a close kept with
	 *  the own case reads the own case's entry. */
	readonly ownClose?: CasePlacementEntry;
}

const views = new WeakMap<BlueprintDoc, Map<Uuid, FormCasePlacementView>>();

function entryOf(planned: PlannedPlacement): CasePlacementEntry {
	return {
		placement: planned.placement,
		home:
			planned.placement.kind === "save-to-case"
				? "save-to-case"
				: "case-management",
		held: planned.held,
		line: placementLine(planned.placement),
		...(planned.sharesWith !== undefined && {
			sharesWith: planned.sharesWith,
		}),
	};
}

/** Where CommCare HQ keeps each case change of `formUuid`. */
export function formCasePlacementView(
	doc: BlueprintDoc,
	formUuid: Uuid,
): FormCasePlacementView {
	let forms = views.get(doc);
	if (forms === undefined) {
		forms = new Map();
		views.set(doc, forms);
	}
	const known = forms.get(formUuid);
	if (known !== undefined) return known;
	const view = deriveView(doc, formUuid);
	forms.set(formUuid, view);
	return view;
}

function deriveView(doc: BlueprintDoc, formUuid: Uuid): FormCasePlacementView {
	const form = Object.hasOwn(doc.forms, formUuid)
		? doc.forms[formUuid]
		: undefined;
	if (form === undefined) return { formUuid, operations: [] };
	const { placements } = planPlacements(doc, formUuid);
	const operations: FormCasePlacementView["operations"][number][] = [];
	let own: CasePlacementEntry | undefined;
	for (const operation of form.caseOperations ?? []) {
		const planned = placements.get(operation.uuid);
		if (planned === undefined) continue;
		const entry = entryOf(planned);
		operations.push({ operationUuid: operation.uuid, entry });
		if (operation.action === "own") own = entry;
	}
	const close = placements.get("own-close");
	return {
		formUuid,
		operations,
		...(own !== undefined && { own }),
		...(close !== undefined &&
			close.sharesWith === undefined && { ownClose: entryOf(close) }),
	};
}

/** The sentence the builder shows under a case change that sets something
 *  of a case another change of the form sets too. */
export interface CaseChangeOrderNote {
	/** `after-sync` where the worker's device and CommCare HQ keep different
	 *  results, `same-order` where both keep the later change's, and
	 *  `another-type` where an earlier change may give the case another type
	 *  before this change saves to it, or this change's own type change, or
	 *  the type its own create chooses, may leave its text in a property
	 *  another type keeps as a number. */
	readonly kind: "after-sync" | "same-order" | "another-type";
	readonly text: string;
}

const orderNotes = new WeakMap<
	BlueprintDoc,
	Map<Uuid, ReadonlyMap<Uuid, CaseChangeOrderNote>>
>();

function facetPhrase(facet: string): string {
	if (facet === "case_name") return "the case name";
	if (facet === "owner_id") return "the owner";
	if (facet === "case_type") return "the case type";
	if (facet.startsWith("index:")) return `the “${facet.slice(6)}” link`;
	return `“${facet}”`;
}

function listPhrase(parts: readonly string[]): string {
	if (parts.length <= 1) return parts.join("");
	return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

function throughPhrase(links: readonly string[]): string {
	const quoted = links.map((link) => `“${link}”`);
	return quoted.length === 1
		? `its ${quoted[0]} link`
		: `its links ${quoted.join(" then ")}`;
}

function orderNote(
	difference: CaseEffectOrderDifference,
	idOf: (uuid: Uuid) => string,
): string {
	const what = listPhrase(difference.facets.map(facetPhrase));
	const earlier = `“${idOf(difference.earlier)}”`;
	const later = `“${idOf(difference.later)}”`;
	// A write through `via` saves to the case above its change's own.
	const where =
		difference.through === undefined
			? "this case"
			: `the case “${idOf(difference.through.change)}” reaches through ${throughPhrase(difference.through.links)}`;
	if (difference.kind === "same-order")
		return `${earlier} and ${later} both save ${what} to ${where}. The worker’s device and CommCare HQ apply ${later} after ${earlier}, so the case keeps ${what} from ${later} whenever ${later} saves it.`;
	const rows = difference.acrossRows ? " in a later row" : "";
	return `The worker’s device saves ${earlier} first and ${later}${rows} after it, so until the worker syncs, the case keeps ${what} from ${later}. CommCare HQ applies ${later} first, so after sync the case keeps ${what} from ${earlier}.`;
}

function typePhrase(types: readonly string[]): string {
	const quoted = types.map((type) => `“${type}”`);
	if (quoted.length <= 1) return quoted.join("");
	return `${quoted.slice(0, -1).join(", ")} or ${quoted[quoted.length - 1]}`;
}

function anotherTypeNote(
	uuid: Uuid,
	met: CaseChangeTypesMet,
	idOf: (uuid: Uuid) => string,
	caseTypeOf: (uuid: Uuid) => string | undefined,
): string {
	const earlier = listPhrase(met.changes.map((one) => `“${idOf(one)}”`));
	const own = caseTypeOf(uuid);
	const others = [...met.types].filter((type) => type !== own).sort();
	return `${earlier} may give this case the type ${typePhrase(others)} before this change saves to it, when both name the same case. The worker’s device and CommCare HQ then save this change to the case as that type, and a text answer saved to a property that type keeps as a number stays the text it is.`;
}

/** The sentence under a change whose own type change, or whose create's
 *  calculated type, may leave its case under a type that keeps a property it
 *  writes as a number, where the change saves text there
 *  (`expression/textHeldBesideNumber.ts`). */
function textBesideNumberNote(
	doc: BlueprintDoc,
	formUuid: Uuid,
	operationUuid: Uuid,
	properties: ReadonlySet<string>,
): string | undefined {
	const operation = doc.forms[formUuid]?.caseOperations?.find(
		(one) => one.uuid === operationUuid,
	);
	if (operation === undefined) return undefined;
	const several = severalTypesOfBlockWrites(
		operation,
		operationCaseType(doc, formUuid, operation),
	);
	if (several === undefined) return undefined;
	const named = [...properties].sort();
	const numberTypes = [...several]
		.filter((type) =>
			doc.caseTypes
				?.find(({ name }) => name === type)
				?.properties.some(
					({ name, data_type }) =>
						properties.has(name) &&
						data_type !== undefined &&
						NUMERIC_DATA_TYPES.has(data_type),
				),
		)
		.sort();
	if (numberTypes.length === 0) return undefined;
	const what = listPhrase(named.map((one) => `“${one}”`));
	const keeps = numberTypes.length === 1 ? "keeps" : "keep";
	const may =
		operation.action === "create" &&
		operation.retype === undefined &&
		operation.retypeExpression === undefined
			? "may create the case as"
			: "may leave the case as";
	return `This change ${may} ${typePhrase([...several].sort())}. ${listPhrase(numberTypes.map((type) => `“${type}”`))} ${keeps} ${what} as a number, so text this change saves there stays as written on the worker’s device and in CommCare HQ, and reads as no number while the case has that type.`;
}

/**
 * Each case change of `formUuid` that sets something of a case another change
 * of the form sets too, with the sentence the builder shows under it
 * (`caseEffectOrderDifferences`): where the worker's device and CommCare HQ's
 * server keep different results (`after-sync`), what each keeps, and
 * otherwise (`same-order`) which change's value the case keeps. A change in
 * both kinds of pair shows its `after-sync` sentence. The blocks stand in the
 * order the form submits them, Case Management's root blocks after the
 * authored content as HQ's build appends them.
 */
export function caseChangeOrderNotes(
	doc: BlueprintDoc,
	formUuid: Uuid,
): ReadonlyMap<Uuid, CaseChangeOrderNote> {
	let forDoc = orderNotes.get(doc);
	const cached = forDoc?.get(formUuid);
	if (cached !== undefined) return cached;
	const notes = new Map<Uuid, CaseChangeOrderNote>();
	const form = doc.forms[formUuid];
	const operations = form === undefined ? [] : orderedCaseOperations(form);
	if (operations.length > 1) {
		try {
			const { placements } = planPlacements(doc, formUuid);
			const appendedRoot = appendedRootCaseOperations(
				doc,
				formUuid,
				operations,
				planFormCaseWire(doc, formUuid),
				placements,
			);
			const byUuid = new Map(operations.map((one) => [one.uuid, one.id]));
			const idOf = (uuid: Uuid) => byUuid.get(uuid) ?? uuid;
			const differences = caseEffectOrderDifferences(
				doc,
				formUuid,
				operations,
				appendedRoot,
				new Map(
					operations.flatMap(({ uuid }) => {
						const placement = placements.get(uuid)?.placement;
						return placement === undefined ? [] : [[uuid, placement] as const];
					}),
				),
			);
			for (const kind of ["after-sync", "same-order"] as const)
				for (const difference of differences) {
					if (difference.kind !== kind) continue;
					const note = { kind, text: orderNote(difference, idOf) };
					for (const uuid of [difference.earlier, difference.later])
						if (!notes.has(uuid)) notes.set(uuid, note);
				}
			const caseTypes = new Map(
				operations.flatMap((one) =>
					one.action === "own" ? [] : [[one.uuid, one.caseType] as const],
				),
			);
			const { typeChangesMet } = analyzeCaseOperationTargetOrder(
				doc,
				formUuid,
				operations,
				placements,
			);
			for (const [uuid, met] of typeChangesMet)
				if (!notes.has(uuid))
					notes.set(uuid, {
						kind: "another-type",
						text: anotherTypeNote(uuid, met, idOf, (one) => caseTypes.get(one)),
					});
		} catch (error) {
			rethrowWorkStop(error);
		}
	}
	for (const [uuid, properties] of textWritesHeldBesideNumber(doc, formUuid)) {
		if (notes.has(uuid)) continue;
		const text = textBesideNumberNote(doc, formUuid, uuid, properties);
		if (text !== undefined) notes.set(uuid, { kind: "another-type", text });
	}
	if (forDoc === undefined) {
		forDoc = new Map();
		orderNotes.set(doc, forDoc);
	}
	forDoc.set(formUuid, notes);
	return notes;
}
