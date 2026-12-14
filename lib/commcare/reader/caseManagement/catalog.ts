/**
 * The case catalog a reading writes. A document's catalog is a seed: a
 * property's type is "declared, else the one type its writers agree on"
 * (`lib/domain/effectiveCaseTypes.ts`), so the reader declares little and
 * lets the writers speak: case types in menu order, each child type's
 * parent where every link out of it agrees, one property per name the app
 * writes, loads or reads, choices where select questions write a property,
 * and a type only where a reader needs it to write the same wire, or, for an
 * app Nova holds, where its document declares one (`ReaderInput.held.caseTypes`).
 */

import { type Draft, produce } from "immer";
import { caseTypeSourcesAtCaseChanges } from "@/lib/doc/caseOperationOrder";
import {
	type CasePropertyDataType,
	caseDataTypeForFieldKind,
	caseListColumnTextShows,
	fixedRetypeGuardType,
	type Module,
	type Uuid,
} from "@/lib/domain";
import { entryOperationCaseType } from "@/lib/domain/advancedEntryDatums";
import { caseChoiceRelations } from "@/lib/domain/appCaseRelations";
import type { BlueprintDoc } from "@/lib/domain/blueprint";
import {
	caseOperationsWithLinkTypes,
	linkTypesDependOnLayout,
	type UnboundCaseConditions,
} from "@/lib/domain/caseLinkOwners";
import { casePropertyShowsOptionLabels } from "@/lib/domain/caseListOrder";
import { declaredTypeHolds } from "@/lib/domain/casePropertyTypes";
import {
	CaseRelationCatalog,
	relationMetadata,
} from "@/lib/domain/caseRelations";
import {
	caseTypeFormulaOutputs,
	possibleCaseOperationResultTypes,
	possibleCaseOperationWriteTypes,
	possibleCaseTypeFormulaOutputs,
	textHeldBesideNumber,
} from "@/lib/domain/caseTypeFormula";
import {
	caseWriteCalendarDayRead,
	caseWriteValueField,
} from "@/lib/domain/caseWriteViews";
import { columnPropertyCaseType } from "@/lib/domain/columnRelation";
import {
	effectiveCaseTypes,
	materializableCaseTypes,
} from "@/lib/domain/effectiveCaseTypes";
import { dateCoerce, formField, term } from "@/lib/domain/expression";
import { slotContext } from "@/lib/domain/expression/context";
import { columnCaseScopes } from "@/lib/domain/expression/detailRowScope";
import { formNodeGraph } from "@/lib/domain/expression/formNodes";
import { formStructure } from "@/lib/domain/expression/formStructure";
import {
	hiddenWriterVerdicts,
	inferExpressionTypes,
} from "@/lib/domain/expression/inference";
import { repeatHasAtMostOneRow } from "@/lib/domain/expression/openingRepeat";
import { resolveRelationDestination } from "@/lib/domain/expression/relationDestination";
import {
	agreedStorageType,
	isWriteAssignable,
	joinsAsText,
} from "@/lib/domain/expression/ruleSets";
import { textWritesHeldBesideNumber } from "@/lib/domain/expression/textHeldBesideNumber";
import { typeOf } from "@/lib/domain/expression/typeChecker";
import {
	CASE_TYPE_PATTERN,
	type Expression,
	isRelationPath,
	type RelationPath,
} from "@/lib/domain/expression/types";
import { walkExpressionNodes } from "@/lib/domain/expression/walk";
import { entrySelectionSettings } from "@/lib/domain/formEntryCases";
import { openingAssignmentPropertyType } from "@/lib/domain/formOpeningAssignments";
import {
	guardTypeExpressionOf,
	operationGuardKinds,
	savedSkippedGuardType,
	skippedRetypeGuardType,
} from "@/lib/domain/forms";
import { menuWithInheritedCaseSettings } from "@/lib/domain/listedForms";
import { type ProseTemplate, proseText } from "@/lib/domain/prose";
import {
	type ExpressionCarrierRef,
	type ExpressionSlotValue,
	expressionSlotValues,
} from "@/lib/domain/referenceSlots";
import {
	CASE_OPENED_DAY_PROPERTY,
	CASE_SCALAR_PROPERTY_NAMES,
	isStandardCaseListProperty,
} from "@/lib/domain/standardCaseProperties";
import { USERCASE_CASE_TYPE } from "@/lib/domain/usercase";
import { planPlacements } from "../../placement";
import { chargeWork, rethrowWorkStop } from "../../workMeter";
import { VELLUM_NS } from "../../xmlNamespaces";
import { withCandidate } from "../candidate";
import { additionalListTypesOf } from "../caseList/sourceRecordTypes";
import { defineClaims, take } from "../claims";
import type { DraftApp, DraftForm, ReadContext } from "../context";
import { readerDefect } from "../defects";
import {
	agreedComparedTypes,
	type ComparedEvidence,
	type ComparedType,
	comparedTypes,
} from "../expressions/comparedTypes";
import type { ScannedReads } from "../expressions/scanReads";
import { appPlace } from "../place";
import { provisionalDocument } from "../provisional";
import type { ReaderKnownCaseTypes } from "../types";
import type { DraftField } from "../xform";
import { attributeNameIn } from "../xform/model";
import { advancedCaseReading } from "./advancedActions";
import { basicCaseReading, boundDateTime } from "./basicActions";
import { directTargetTypesOf, knownCaseTypesOf } from "./knownCaseTypes";
import {
	isCatalogTypeName,
	linkFormulaTypes,
	namedCaseTypesOf,
	type ProposedBlock,
	proposedLinkTypes,
	saveToCaseReading,
} from "./saveToCase";

type Catalog = NonNullable<BlueprintDoc["caseTypes"]>;
type CatalogType = Catalog[number];

/** System-owned schemas do not become authored case-type declarations. A menu
 *  that lists worker records reads the derived worker schema. */
const NOT_CATALOGUED: ReadonlySet<string> = new Set([
	USERCASE_CASE_TYPE,
	"user-owner-mapping-case",
]);

/** Adds `(caseType, name)` to `caseTypes` where the type holds no such
 *  property and the name is no standard property: label the name, placed in
 *  name order by code unit, with the `data_type` `told` says the document Nova
 *  holds declares for it (`ReaderInput.held.caseTypes`) and none otherwise. A
 *  no-op otherwise, and where the catalog holds no case type of that name: a
 *  property is declared on a type the app has, never on one an expression
 *  names alone. It reads and writes the catalog it is given and nothing else. */
export function noteProperty(
	caseTypes: Draft<NonNullable<BlueprintDoc["caseTypes"]>>,
	caseType: string,
	name: string,
	told?: ReaderKnownCaseTypes,
): void {
	if (isStandardCaseListProperty(name)) return;
	const type = caseTypes.find((candidate) => candidate.name === caseType);
	if (type === undefined) return;
	if (type.properties.some((property) => property.name === name)) return;
	const at = type.properties.findIndex((property) => property.name > name);
	// Untold, no `data_type`: unknown is honest until a writer types the property.
	const dataType = told?.declaredTypeOf(caseType, name);
	const declared = {
		name,
		label: proseText(name),
		...(dataType !== undefined && { data_type: dataType }),
	};
	if (at === -1) type.properties.push(declared);
	else type.properties.splice(at, 0, declared);
}

/** Adds a case type where the catalog holds none of that name and the name
 *  is one a menu may hold. */
function noteType(caseTypes: Catalog, name: string | undefined): void {
	if (name === undefined || name === "" || NOT_CATALOGUED.has(name)) return;
	if (!CASE_TYPE_PATTERN.test(name)) return;
	if (caseTypes.some((type) => type.name === name)) return;
	caseTypes.push({ name, properties: [] });
}

/** One link out of a case type, by its identifier. */
interface ReadLink {
	readonly children: readonly string[];
	readonly source?: { readonly form: Uuid; readonly operation: Uuid };
	readonly identifier: string;
	readonly parent: string;
	readonly relationship: "child" | "extension";
}

interface SelectedRelation {
	readonly child: string;
	readonly parent: string;
	/** A manual Advanced load fixes the connection name, not its kind. */
	readonly identifier?: string;
}

function noteFormSelections(
	selections: SelectedRelation[],
	choices: ReturnType<typeof entrySelectionSettings>,
): void {
	for (const { origin, edge } of caseChoiceRelations(choices))
		selections.push({
			child: origin,
			parent: edge.targetType,
			identifier: edge.identifier,
		});
}

/** Bind the declared catalog after all case writers and selections have been
 * read. HQ's index name is scoped to the source type and can reach several
 * different target types, including child and extension relationships. */
function noteParents(
	caseTypes: Catalog,
	links: readonly ReadLink[],
	selections: readonly SelectedRelation[],
	known: ReaderKnownCaseTypes | undefined,
): void {
	const graph = new CaseRelationCatalog([]);
	for (const link of links)
		for (const child of link.children)
			graph.note(child, {
				identifier: link.identifier,
				targetType: link.parent,
				relationship: link.relationship,
			});
	for (const selected of selections) {
		if (selected.identifier !== undefined) {
			graph.note(selected.child, {
				identifier: selected.identifier,
				targetType: selected.parent,
			});
			continue;
		}
		const existing = graph.edges(selected.child, "parent");
		if (!existing.some((edge) => edge.targetType === selected.parent))
			graph.note(selected.child, {
				identifier: "parent",
				targetType: selected.parent,
				relationship: "child",
			});
	}
	for (let at = 0; at < caseTypes.length; at++) {
		const type = caseTypes[at];
		for (const edge of known?.relationsOf?.(type.name) ?? [])
			graph.note(type.name, edge);
		if (
			known?.relationsOf === undefined &&
			graph.edges(type.name, "parent").length === 0
		) {
			const parent = known?.targetOf(type.name, "parent");
			if (parent !== undefined)
				graph.note(type.name, {
					identifier: "parent",
					targetType: parent.caseType,
					...(parent.relationship !== undefined && {
						relationship: parent.relationship,
					}),
				});
		}
		const edges = graph.edges(type.name);
		for (const edge of edges) noteType(caseTypes, edge.targetType);
		const held = edges.filter((edge) =>
			caseTypes.some((one) => one.name === edge.targetType),
		);
		Object.assign(type, relationMetadata(held));
	}
}

/** The inline choices a select question offers, by value, first label kept. */
function noteChoices<
	O extends { readonly value: string; readonly label: ProseTemplate },
>(
	property: Draft<CatalogType["properties"][number]>,
	options: readonly O[],
): void {
	const known = property.options ?? [];
	for (const option of options)
		if (!known.some((one) => one.value === option.value))
			known.push({
				value: option.value,
				label: structuredClone(option.label) as never,
			});
	if (known.length > 0) property.options = known;
}

function inlineOptions(field: Readonly<Record<string, unknown>> | undefined) {
	const source = field?.optionsSource as
		| {
				kind: string;
				options?: { uuid?: Uuid; value: string; label: ProseTemplate }[];
		  }
		| undefined;
	return source?.kind === "inline" ? (source.options ?? []) : [];
}

function isSelect(kind: unknown): boolean {
	return kind === "single_select" || kind === "multi_select";
}

/** Each property's select type, where every writer of it a reading reads is
 *  a select question: the type its writers agree on, which the
 *  translations of its choices and a case list's labels of them are keyed
 *  by. A property any other writer writes is left untyped. */
function selectTypes(
	writers: readonly {
		readonly caseType: string;
		readonly property: string;
		readonly kind: string;
	}[],
): Map<string, "single_select" | "multi_select"> {
	const kinds = new Map<string, Set<string>>();
	for (const one of writers) {
		const key = `${one.caseType}\u0000${one.property}`;
		const set = kinds.get(key) ?? new Set<string>();
		set.add(one.kind);
		kinds.set(key, set);
	}
	const out = new Map<string, "single_select" | "multi_select">();
	for (const [key, set] of kinds) {
		if (![...set].every(isSelect)) continue;
		// One choice and several join on several, a list holding one choice
		// as the text a device stores for it (`ruleSets.ts::agreedStorageType`).
		out.set(key, set.has("multi_select") ? "multi_select" : "single_select");
	}
	return out;
}

/** Declares each property's select type `selectTypes` gives. */
function declareSelectTypes(
	draft: Draft<Catalog>,
	selects: ReadonlyMap<string, "single_select" | "multi_select">,
): void {
	for (const type of draft)
		for (const property of type.properties) {
			const select = selects.get(`${type.name}\u0000${property.name}`);
			if (select !== undefined) property.data_type = select;
		}
}

/** A question added in HQ can contradict a declaration Nova held at
 * publish (`FIELD_KIND_PROPERTY_TYPE_MISMATCH`). Include linked updates
 * even where only a later list column or expression names the property. */
function contradictedDeclarations(
	told: ReaderKnownCaseTypes | undefined,
	writes: readonly CatalogWrite[],
	convertedDays: ReadonlySet<CalendarDayWriter>,
): ReadonlySet<string> {
	const conflicts = new Set<string>();
	if (told === undefined) return conflicts;
	for (const one of writes) {
		if (one.read || !one.field) continue;
		const declared = told.declaredTypeOf(one.caseType, one.property);
		if (declared === undefined) continue;
		const given = caseDataTypeForFieldKind(one.field.kind);
		// A block can choose its own type or receive a case whose earlier
		// conversion was skipped. Keep the alternate number declaration
		// so the reader can check the two declarations together.
		if (
			given === "text" &&
			one.severalTypes !== undefined &&
			textHeldBesideNumber(
				one.severalTypes.map((type) => told.declaredTypeOf(type, one.property)),
			)
		)
			continue;
		// A date-and-time question saves its moment through its sibling,
		// which only a `datetime` property holds, or its day straight. An
		// explicit day conversion also fits a text annotation, as it does
		// in fieldKindMatchesPropertyType.
		if (declared === "text" && projectsDay(one, convertedDays)) continue;
		if (
			one.day
				? declared !== "date"
				: one.field.kind === "datetime"
					? declared !== "datetime"
					: given !== undefined && !declaredTypeHolds(given, declared)
		)
			conflicts.add(JSON.stringify([one.caseType, one.property]));
	}
	return conflicts;
}

/** Keep the previous declaration where today's questions still fit it.
 * No print states the type, but a sort or comparison can lower by it. */
function declareToldTypes(
	draft: Draft<Catalog>,
	told: ReaderKnownCaseTypes | undefined,
	contradicted: ReadonlySet<string>,
): void {
	if (!told) return;
	for (const type of draft)
		for (const property of type.properties) {
			const declared = told.declaredTypeOf(type.name, property.name);
			if (
				declared !== undefined &&
				!contradicted.has(JSON.stringify([type.name, property.name]))
			)
				property.data_type = declared;
		}
}

/**
 * Every type a Save to Case block's own writes may reach, as the gate's
 * `caseTypeFormula.ts::possibleCaseOperationWriteTypes` counts them: each
 * type a calculation of the block names, declared in the document or not.
 * Empty where a calculation's result is open, as the gate then counts no
 * bounded set.
 */
function possibleBlockWriteTypes(
	block: ProposedBlock,
	caseType: string | undefined,
): readonly string[] {
	const initial =
		block.directTargetTypes ??
		(block.typeExpression !== undefined
			? namedCaseTypesOf(block.typeExpression.text)
			: caseType
				? block.typeChoice === undefined || block.typeChoice.reapplyPrimaryAtEnd
					? [caseType]
					: [caseType, block.typeChoice.otherwise]
				: []);
	const changed =
		block.retypeExpression !== undefined
			? namedCaseTypesOf(block.retypeExpression.text)
			: block.retype !== undefined
				? [block.retype]
				: undefined;
	if (changed === undefined) return initial;
	if (block.retypeCondition === undefined) return changed;
	return initial.length === 0 || changed.length === 0
		? []
		: [...new Set([...initial, ...changed])];
}

interface CalendarDayWriter {
	readonly form: DraftForm;
	readonly operation: Uuid;
	readonly field: Uuid;
	readonly path: string;
}

interface CatalogWrite {
	readonly caseType: string;
	readonly property: string;
	readonly field?: DraftField;
	/** The source Hidden Value's answer bind is xsd:dateTime. */
	readonly dateTime?: true;
	/** The case write stores the day of a date-and-time answer. */
	readonly day?: true;
	readonly retainedDay?: CalendarDayWriter;
	readonly explicitDay?: true;
	readonly linked?: true;
	/** A preload reads the property and writes nothing. */
	readonly read?: true;
	/** The types a direct ID or this block's type change can give the
	 *  written case, where there are several. */
	readonly severalTypes?: readonly string[];
}

/** A shadow replaces the selection for a parent tag, retaining that
 * load's case_properties (HQ ShadowForm._merge_actions). Resolve the
 * inherited operations by the same entry identities as writer inference.
 * Group by the physical form and operation so reading another entry
 * neither duplicates the operation nor changes its original destination. */
function replacementTypes(doc: BlueprintDoc) {
	const result = new Map<Uuid, Map<Uuid, Set<string>>>();
	for (const entry of Object.values(doc.forms)) {
		if (!entry.shadowOf) continue;
		const parent = doc.forms[entry.shadowOf.form];
		if (!parent || parent.shadowOf) continue;
		for (const op of parent.caseOperations ?? []) {
			chargeWork("visit", 1);
			// A Save to Case close can update properties in its final transaction.
			if (op.action === "create" || !op.writes?.length) continue;
			const target = entryOperationCaseType(doc, entry.uuid, op);
			if (
				target === undefined ||
				NOT_CATALOGUED.has(target) ||
				target === entryOperationCaseType(doc, parent.uuid, op)
			)
				continue;
			const byOperation =
				result.get(parent.uuid) ?? new Map<Uuid, Set<string>>();
			const types = byOperation.get(op.uuid) ?? new Set<string>();
			types.add(target);
			byOperation.set(op.uuid, types);
			result.set(parent.uuid, byOperation);
		}
	}
	return result;
}

/** All entries share the physical question and operation, including
 * any day projection. Writes through a link already name the reached
 * type and do not write directly to the replaced selection. */
function noteEntryWrite(
	writes: CatalogWrite[],
	write: CatalogWrite,
	replacements: ReadonlySet<string> | undefined,
): void {
	writes.push(write);
	if (write.linked || !replacements) return;
	for (const caseType of replacements) {
		chargeWork("visit", 1);
		writes.push({ ...write, caseType });
	}
}

/** Each entry has its own starting type. Only alternatives within that
 * entry's block count as types a single change can reach. */
function* entryBlocks(
	form: DraftForm,
	menuType: string | undefined,
	replacements: ReadonlyMap<Uuid, ReadonlySet<string>> | undefined,
) {
	for (const block of saveToCaseReading(form)?.proposals ?? []) {
		yield {
			block,
			caseType: block.action === "own" ? menuType : block.caseType,
		};
		for (const caseType of replacements?.get(block.uuid) ?? []) {
			chargeWork("visit", 1);
			yield { block: { ...block, directTargetTypes: [caseType] }, caseType };
		}
	}
}

/** The writers of `write`'s property, preloads left out. */
function writersOf(
	writes: readonly CatalogWrite[],
	write: CatalogWrite,
): CatalogWrite[] {
	return writes.filter(
		(other) =>
			other.read !== true &&
			other.caseType === write.caseType &&
			other.property === write.property,
	);
}

/** Whether a writer gives a property a day: a date-and-time question's
 *  answer saved straight, or a date question's. */
function writesDay(write: CatalogWrite): boolean {
	return write.day === true || write.field?.kind === "date";
}

/**
 * Declares `date` on each property a date-and-time question's answer is
 * saved straight to, where every writer of it gives a day: HQ's build binds
 * the case block's leaf with no type, so Core keeps the answer's day
 * (`Recalculate.wrapData`), and Nova saves a date-and-time question to a
 * `date` property straight (`ruleSets.ts::isAnswerWriteAssignable`). A
 * property another writer gives something else is `mixedDays`'s.
 */
function declareDays(
	draft: Draft<Catalog>,
	writes: readonly CatalogWrite[],
): void {
	for (const one of writes) {
		if (one.day !== true) continue;
		if (!writersOf(writes, one).every(writesDay)) continue;
		const property = draft
			.find((type) => type.name === one.caseType)
			?.properties.find((candidate) => candidate.name === one.property);
		if (property !== undefined && property.data_type === undefined)
			property.data_type = "date";
	}
}

/** A projection belongs to the physical write. A later shared entry can
 * require one even if the parent's other writers all give days. */
function projectsDay(
	write: CatalogWrite,
	converted: ReadonlySet<CalendarDayWriter>,
): boolean {
	return (
		write.explicitDay === true ||
		(write.retainedDay !== undefined && converted.has(write.retainedDay))
	);
}

/** A direct Date and Time write contributes the device's calendar day.
 * Make that conversion explicit when any other writer is not itself a date
 * and time saved straight (a date question among them: a date question gives
 * a day, while the bare date-and-time answer the gate would compare with it
 * gives a moment). A prior text declaration needs the same conversion
 * even when only the day writer remains. */
function retainMixedDays(
	ctx: ReadContext,
	writes: readonly CatalogWrite[],
): ReadonlySet<CalendarDayWriter> {
	const projected = new Set<CalendarDayWriter>();
	const told = ctx.input.held?.caseTypes;
	for (const write of writes) {
		const day = write.retainedDay;
		if (day === undefined || projectsDay(write, projected)) continue;
		if (
			told?.declaredTypeOf(write.caseType, write.property) !== "text" &&
			writersOf(writes, write).every((other) => other.day === true)
		)
			continue;
		const operation = day.form.form.caseOperations?.find(
			({ uuid }) => uuid === day.operation,
		);
		if (!operation?.writes) continue;
		const matching = operation.writes.filter((one) => {
			const source = caseWriteValueField(one.value);
			return (
				one.property === write.property &&
				(one.via?.map(({ identifier }) => identifier).join("/") ?? "") ===
					day.path &&
				source?.field === day.field &&
				!source.link
			);
		});
		const [row] = matching;
		if (!row || matching.length !== 1) continue;
		ctx.writeDraft(() => {
			row.value = dateCoerce(term(formField(day.field)));
		});
		projected.add(day);
	}
	return projected;
}

/** A direct answer in a mixed property must have been converted to its
 * submitted day. Failing to locate the source row loses that projection. */
function mixedDays(
	writes: readonly CatalogWrite[],
	converted: ReadonlySet<CalendarDayWriter>,
): { readonly caseType: string; readonly property: string }[] {
	const mixed = new Map<string, { caseType: string; property: string }>();
	for (const one of writes) {
		if (
			one.day !== true ||
			projectsDay(one, converted) ||
			writersOf(writes, one).every(writesDay)
		)
			continue;
		mixed.set(JSON.stringify([one.caseType, one.property]), {
			caseType: one.caseType,
			property: one.property,
		});
	}
	return [...mixed.values()];
}

/** Types already settled by Case Management, before the provisional
 * declarations made for binding expressions. The authored catalog omits
 * some real writers, including updates through a link alone. Resolve the
 * complete set of destinations from the bound operations instead. */
export interface InitialWriterDeclarations {
	readonly fixed: ReadonlySet<string>;
	readonly contradicted: ReadonlySet<string>;
	readonly clocks: ReadonlySet<string>;
}

const INITIAL_DECLARATIONS = new WeakMap<
	ReadContext,
	InitialWriterDeclarations
>();

export function initialWriterDeclarations(
	ctx: ReadContext,
): InitialWriterDeclarations | undefined {
	return INITIAL_DECLARATIONS.get(ctx);
}

/** A Hidden Value's date-and-time bind can come from its destination or
 * from the question itself. Where no visible question types the property,
 * use that bind until the calculations can supply a type of their own. */
function declareHiddenDateTimes(
	draft: Draft<Catalog>,
	writes: readonly CatalogWrite[],
): void {
	for (const one of writes) {
		if (one.dateTime !== true || one.day === true) continue;
		if (
			writersOf(writes, one).some(
				(other) => other.field !== undefined && other.field.kind !== "hidden",
			)
		)
			continue;
		const property = draft
			.find((type) => type.name === one.caseType)
			?.properties.find((candidate) => candidate.name === one.property);
		if (property === undefined || property.data_type !== undefined) continue;
		property.data_type = "datetime";
	}
}

type DeclarationPredicate = (
	caseType: string,
	property: string,
	type: CasePropertyDataType,
) => boolean;

/** A property whose only evidence was a set of contradictory guesses
 * must not acquire those guesses again on a later projection. */
interface WriterSettlement {
	readonly protectedTypes: ReadonlySet<string>;
	readonly withdrawn: Set<string>;
	/** One writer may read a Hidden Value whose clock depends on another
	 * destination. Test each set of declarations with its own bindings. */
	readonly withSourceClocks: (doc: BlueprintDoc) => BlueprintDoc;
}

/** Try the bound writers without the declarations under consideration.
 * Keep every other property, including the types of any values the
 * calculations read. Where a type change supplies input values, project
 * them without the hints, before local copies can appear to type them. */
function withoutWriterTypedHints(
	doc: BlueprintDoc,
	temporary: DeclarationPredicate,
	settlement: WriterSettlement,
	test?: "retype" | "conflict",
	basis = doc,
): BlueprintDoc {
	const hints = new Set<string>();
	for (const type of doc.caseTypes ?? [])
		for (const { name, data_type } of type.properties)
			if (data_type !== undefined && temporary(type.name, name, data_type))
				hints.add(JSON.stringify([type.name, name]));
	if (hints.size === 0) return doc;
	const without = (source: BlueprintDoc) =>
		withCandidate(source, (draft) => {
			for (const type of draft.caseTypes ?? [])
				for (const property of type.properties)
					if (hints.has(JSON.stringify([type.name, property.name])))
						delete property.data_type;
		});
	const trial = without(basis);
	const projected =
		test === "retype" ? projectRetypedProperties(trial, settlement) : trial;
	const inferred = inferExpressionTypes(settlement.withSourceClocks(projected));
	const tested = hints.size;
	for (const type of doc.caseTypes ?? [])
		for (const property of type.properties) {
			const key = JSON.stringify([type.name, property.name]);
			if (!hints.has(key) || property.data_type === undefined) continue;
			const actual = inferred.propertyTypes
				.get(type.name)
				?.get(property.name)?.type;
			// An unresolved input normally needs its hint. When competing
			// hints were the *only* evidence behind a disagreement, copies of
			// previous case values remain untyped, as in an app without hints.
			const untyped =
				test !== undefined &&
				actual === undefined &&
				(test === "conflict" || settlement.withdrawn.has(key)) &&
				!settlement.protectedTypes.has(key) &&
				inferred.writerOpinions.get(type.name)?.get(property.name)?.size === 0;
			if (untyped) settlement.withdrawn.add(key);
			if (
				(actual === undefined && !untyped) ||
				(test === "conflict" && actual === property.data_type)
			)
				hints.delete(key);
		}
	if (hints.size === 0) return doc;
	if (basis === doc && hints.size === tested) return trial;
	return without(doc);
}

/** A calculated destination may be unknown when a Search field, sort
 * or clock bind first types its property. Judge assignments and settle
 * the final catalog with the same evidence from the bound writers. */
function writerDeclarationTrial(
	doc: BlueprintDoc,
	held: ReaderKnownCaseTypes | undefined,
	initial: InitialWriterDeclarations | undefined,
	withSourceClocks: WriterSettlement["withSourceClocks"],
) {
	const temporary: DeclarationPredicate = (caseType, property, type) => {
		const key = JSON.stringify([caseType, property]);
		return (
			initial !== undefined &&
			!initial.fixed.has(key) &&
			(held?.declaredTypeOf(caseType, property) !== type ||
				initial.contradicted.has(key)) &&
			inferExpressionTypes(doc).writerOpinions.get(caseType)?.has(property) ===
				true
		);
	};
	const settlement: WriterSettlement = {
		protectedTypes: new Set([
			...(initial?.fixed ?? []),
			...(initial?.clocks ?? []),
		]),
		withdrawn: new Set(),
		withSourceClocks,
	};
	const eligible: DeclarationPredicate = (caseType, property, type) =>
		held?.declaredTypeOf(caseType, property) === type ||
		temporary(caseType, property, type);
	return { temporary, eligible, settlement };
}

/** Retyping can supply missing inputs of a calculation. Reconsider the
 * remaining hints with those inputs, then propagate newly discovered
 * writer types along the same type changes. Every retry removes a hint. */
export function settleWriterDeclarations(
	ctx: ReadContext,
	doc: BlueprintDoc,
	withSourceClocks: WriterSettlement["withSourceClocks"],
): BlueprintDoc {
	const initial = initialWriterDeclarations(ctx);
	const { temporary, eligible, settlement } = writerDeclarationTrial(
		doc,
		ctx.input.held?.caseTypes,
		initial,
		withSourceClocks,
	);
	// Only an independently typed writer can supersede the clock bind.
	// Keep it in place while projecting the earlier case's properties.
	const provisional: DeclarationPredicate = (caseType, property, type) =>
		temporary(caseType, property, type) &&
		!settlement.protectedTypes.has(JSON.stringify([caseType, property]));
	let source = initial?.clocks.size
		? withoutWriterTypedHints(doc, temporary, settlement)
		: doc;
	for (;;) {
		source = withoutWriterTypedHints(source, provisional, settlement, "retype");
		const carried = projectRetypedProperties(source, settlement);
		// A calculation can depend on an input that still needs a hint
		// (for instance, a form that copies a property back to itself).
		// Retry only the incompatible destinations with those inputs restored.
		const next = reconcileKnownWriterTypes(
			source,
			carried,
			eligible,
			settlement,
		);
		if (next === source) return carried;
		source = next;
	}
}

/** Before rejecting an assignment against a provisional type or a previous
 * publish, try the bound writers together. Only conflicting destinations
 * change here. The final catalog also settles type changes and copies. */
export function withKnownWriterTypes(
	doc: BlueprintDoc,
	known: ReaderKnownCaseTypes | undefined,
	initial: InitialWriterDeclarations | undefined,
	withSourceClocks: WriterSettlement["withSourceClocks"] = (source) => source,
): BlueprintDoc {
	if (!known && !initial) return withSourceClocks(doc);
	const { eligible, settlement } = writerDeclarationTrial(
		doc,
		known,
		initial,
		withSourceClocks,
	);
	let source = doc;
	for (;;) {
		const next = reconcileKnownWriterTypes(
			source,
			source,
			eligible,
			settlement,
		);
		if (next === source) return withSourceClocks(source);
		source = next;
	}
}

/**
 * A previous publish or an input used in a calculation can still supply
 * a type. Re-infer storage only where writers contradict that type. A
 * compatible input keeps its declaration throughout this trial.
 */
function reconcileKnownWriterTypes(
	doc: BlueprintDoc,
	basis: BlueprintDoc,
	eligible: DeclarationPredicate,
	settlement: WriterSettlement,
): BlueprintDoc {
	const hints = new Map<string, CasePropertyDataType>();
	for (const type of doc.caseTypes ?? [])
		for (const { name, data_type } of type.properties)
			if (data_type !== undefined && eligible(type.name, name, data_type))
				hints.set(JSON.stringify([type.name, name]), data_type);
	if (hints.size === 0) return doc;
	const conflicts = new Set<string>();
	const note = (caseType: string, property: string) => {
		const key = JSON.stringify([caseType, property]);
		if (hints.has(key)) conflicts.add(key);
	};
	const typed = settlement.withSourceClocks(basis);
	const inference = inferExpressionTypes(withoutTextHeldBesideNumber(typed));
	for (const [caseType, byProperty] of inference.writerOpinions)
		for (const [property, types] of byProperty) {
			const previous = hints.get(JSON.stringify([caseType, property]));
			// Each writer that fits the current destination already gives
			// that destination as its opinion. A differing text opinion can
			// stand for several results, such as a number or a note, so
			// testing the combined type again would lose the number.
			const destination = inference.propertyTypes
				.get(caseType)
				?.get(property)?.type;
			if (
				previous !== undefined &&
				[...types].some((type) =>
					destination === previous
						? type !== previous
						: !isWriteAssignable(type, previous, false),
				)
			)
				note(caseType, property);
		}
	for (const { writer, findings } of hiddenWriterVerdicts(typed))
		if (
			findings.some(
				({ reason }) => reason === "type" || reason === "clock-lost",
			)
		)
			note(writer.caseType, writer.property);
	if (conflicts.size === 0) return doc;

	return withoutWriterTypedHints(
		doc,
		(caseType, property) => conflicts.has(JSON.stringify([caseType, property])),
		settlement,
		"conflict",
		basis,
	);
}

/**
 * `doc` without the writes its declarations hold as text beside a number in
 * their own block (`expression/textHeldBesideNumber.ts`): such a write's text
 * is no writer's opinion against the number its type declares, since the
 * gate holds it there as written.
 */
function withoutTextHeldBesideNumber(doc: BlueprintDoc): BlueprintDoc {
	const held = new Map<Uuid, ReadonlyMap<Uuid, ReadonlySet<string>>>();
	for (const formUuid of Object.keys(doc.forms) as Uuid[]) {
		const writes = textWritesHeldBesideNumber(doc, formUuid);
		if (writes.size > 0) held.set(formUuid, writes);
	}
	if (held.size === 0) return doc;
	return produce(doc, (draft) => {
		for (const [formUuid, writes] of held)
			for (const operation of draft.forms[formUuid]?.caseOperations ?? []) {
				const properties = writes.get(operation.uuid);
				if (properties === undefined || operation.writes === undefined)
					continue;
				operation.writes = operation.writes.filter(
					(write) => write.via !== undefined || !properties.has(write.property),
				);
			}
	});
}

/**
 * Core and HQ keep each property of the addressed case on a type change.
 * Follow the same possible types as the form's ordered effects. A destination
 * writer or declaration types its new writes. Untyped destinations take all
 * incoming types, including chains, independently of form order.
 */
export function carryRetypedProperties(doc: BlueprintDoc): BlueprintDoc {
	return projectRetypedProperties(doc, {
		protectedTypes: new Set(),
		withdrawn: new Set(),
		withSourceClocks: (source) => source,
	});
}

function projectRetypedProperties(
	doc: BlueprintDoc,
	settlement: WriterSettlement,
): BlueprintDoc {
	const changes = new Map<string, Set<string>>();
	const guardedWrites: {
		readonly from: ReadonlySet<string> | undefined;
		readonly to: string;
		readonly property: string;
		readonly expression: Expression;
		readonly form: Uuid;
		readonly operation: Uuid;
	}[] = [];
	const connect = (
		from: ReadonlySet<string> | undefined,
		to: ReadonlySet<string> | undefined,
	) => {
		for (const earlier of from ?? []) {
			const destinations = changes.get(earlier) ?? new Set<string>();
			for (const later of to ?? []) {
				chargeWork("visit", 1);
				if (earlier !== later) destinations.add(later);
			}
			if (destinations.size > 0) changes.set(earlier, destinations);
		}
	};
	for (const form of Object.values(doc.forms)) {
		const operations = form.caseOperations ?? [];
		if (
			!operations.some(
				(operation) =>
					operation.retype !== undefined ||
					operation.retypeExpression !== undefined ||
					guardTypeExpressionOf(operation) !== undefined ||
					operationGuardKinds(operation).some(
						(kind) => fixedRetypeGuardType(operation, kind) !== undefined,
					) ||
					skippedRetypeGuardType(operation) !== undefined,
			)
		)
			continue;
		const sources = caseTypeSourcesAtCaseChanges(doc, form.uuid, operations);
		for (const operation of operations) {
			if (operation.action !== "update" && operation.action !== "create")
				continue;
			if (
				operation.target.kind === "worker-record" ||
				operation.condition?.kind === "match-none"
			)
				continue;
			const initial =
				operation.action === "create" && operation.typeExpression !== undefined
					? possibleCaseTypeFormulaOutputs(operation.typeExpression)
					: new Set([
							operation.caseType,
							...(operation.action === "create" && operation.typeChoice
								? [operation.typeChoice.otherwise]
								: []),
						]);
			const source = sources.get(operation.uuid) ?? initial;
			// The same record reaches the last guard, even if an earlier type
			// calculation is open. Temporary types in this block do not lend
			// the record properties from other cases of those types.
			const guardExpression = guardTypeExpressionOf(operation);
			const fixed = fixedRetypeGuardType(operation);
			const final =
				guardExpression !== undefined
					? caseTypeFormulaOutputs(guardExpression).names
					: fixed === undefined
						? undefined
						: new Set([fixed]);
			if (
				operation.action !== "create" ||
				operation.target.kind !== "new" ||
				operation.target.idFrom !== undefined ||
				operation.target.expr !== undefined
			) {
				connect(
					source,
					possibleCaseOperationResultTypes(
						operation,
						operation.action === "create" ? initial : source,
					),
				);
				if (guardExpression !== undefined) connect(source, final);
				const skipped = skippedRetypeGuardType(operation);
				if (final === undefined && skipped !== undefined)
					connect(source, new Set([skipped]));
				if (
					final === undefined &&
					operation.retypeExpression !== undefined &&
					operation.retypeCondition?.kind !== "match-none"
				) {
					const { names, open } = caseTypeFormulaOutputs(
						operation.retypeExpression,
					);
					if (open) connect(source, names);
				}
			}
			if (final === undefined) continue;
			const writingTypes = possibleCaseOperationWriteTypes(
				operation,
				operation.action === "create" ? initial : source,
			);
			for (const write of operation.writes ?? []) {
				if (
					write.via ||
					write.condition?.kind === "match-none" ||
					CASE_SCALAR_PROPERTY_NAMES.has(write.property)
				)
					continue;
				for (const to of final)
					guardedWrites.push({
						from: writingTypes,
						to,
						property: write.property,
						expression: write.value,
						form: form.uuid,
						operation: operation.uuid,
					});
			}
		}
	}
	if (changes.size === 0 && guardedWrites.length === 0) return doc;

	type PossibleStoredType = CasePropertyDataType | undefined;
	const typed = settlement.withSourceClocks(doc);
	const localWrites = inferExpressionTypes(typed).writerOpinions;
	const own = new Map(
		materializableCaseTypes(typed).map((type) => [
			type.name,
			new Map(
				type.properties.flatMap((property) =>
					CASE_SCALAR_PROPERTY_NAMES.has(property.name)
						? []
						: [[property.name, property.data_type] as const],
				),
			),
		]),
	);
	const inferredWrites = new Map<
		(typeof guardedWrites)[number],
		CasePropertyDataType
	>();
	const resolveGuardedWriters = (basis: BlueprintDoc): boolean => {
		let learned = false;
		for (const write of guardedWrites) {
			if (inferredWrites.has(write)) continue;
			const context = slotContext(
				basis,
				{
					entity: "form",
					uuid: write.form,
					slot: "case_operation_write_value",
					member: { operationUuid: write.operation, property: write.property },
				},
				new Map(),
			);
			const data = context && typeOf(write.expression, context)?.data;
			if (
				typeof data === "string" &&
				data !== "boolean" &&
				data !== "_any" &&
				data !== "sequence"
			) {
				inferredWrites.set(write, data);
				learned = true;
			}
		}
		return learned;
	};
	const project = () => {
		const inherited = new Map<string, Map<string, Set<PossibleStoredType>>>();
		const work: {
			caseType: string;
			property: string;
			dataType: PossibleStoredType;
		}[] = [];
		const retain = (
			to: string,
			property: string,
			incoming: PossibleStoredType,
		) => {
			chargeWork("visit", 1);
			if (own.get(to)?.get(property) !== undefined) return;
			// A later type receives the property, but cannot inherit the
			// rejected declaration through this intermediate case type.
			const dataType = settlement.withdrawn.has(JSON.stringify([to, property]))
				? undefined
				: incoming;
			const inheritedTypes =
				inherited.get(to) ?? new Map<string, Set<PossibleStoredType>>();
			const choices =
				inheritedTypes.get(property) ?? new Set<PossibleStoredType>();
			if (choices.has(dataType)) return;
			choices.add(dataType);
			inheritedTypes.set(property, choices);
			inherited.set(to, inheritedTypes);
			work.push({ caseType: to, property, dataType });
		};
		for (const [caseType, properties] of own)
			if (changes.has(caseType))
				for (const [property, dataType] of properties)
					work.push({ caseType, property, dataType });
		for (const write of guardedWrites) {
			const { from, to, property } = write;
			const inferred = inferredWrites.get(write);
			if (from === undefined) retain(to, property, inferred);
			else
				for (const type of from)
					retain(to, property, own.get(type)?.get(property) ?? inferred);
		}
		for (const { caseType, property, dataType } of work)
			for (const to of changes.get(caseType) ?? [])
				retain(to, property, dataType);
		const materialized = [...inherited].filter(([type]) => own.has(type));
		if (materialized.length === 0) return doc;
		const projected = withCandidate(doc, (draft) => {
			const catalog = draft.caseTypes ?? [];
			for (const [caseType, properties] of materialized) {
				for (const [property, choices] of properties) {
					noteProperty(catalog, caseType, property);
					const declared = catalog
						.find(({ name }) => name === caseType)
						?.properties.find(({ name }) => name === property);
					if (!declared) continue;
					const types = [...choices].filter(
						(type): type is CasePropertyDataType => type !== undefined,
					);
					const joined =
						agreedStorageType(types) ??
						(joinsAsText(types) ? "text" : undefined);
					if (joined !== undefined) declared.data_type = joined;
				}
			}
		});
		// A local writer may read a property that only this projection
		// supplied. Keep such inputs available while testing whether the
		// local writer now decides its destination independently.
		const carried = (caseType: string, property: string) =>
			own.get(caseType)?.get(property) === undefined &&
			localWrites.get(caseType)?.has(property) === true;
		const updated = withoutWriterTypedHints(projected, carried, settlement);
		return reconcileKnownWriterTypes(updated, updated, carried, settlement);
	};
	const stableProjection = () => {
		// A withdrawal can invalidate a downstream copy in this pass.
		// Reproject before learning any facts from those copies. Each
		// retry rules out at least one more case type and property pair.
		for (;;) {
			const before = settlement.withdrawn.size;
			const candidate = project();
			if (before === settlement.withdrawn.size) return candidate;
		}
	};
	resolveGuardedWriters(typed);
	let current = stableProjection();
	while (current !== doc) {
		const bound = settlement.withSourceClocks(current);
		let learned = resolveGuardedWriters(bound);
		for (const { name, properties } of materializableCaseTypes(bound)) {
			const starting = own.get(name);
			if (!starting) continue;
			const projected = current.caseTypes?.find((type) => type.name === name);
			for (const { name: property, data_type } of properties) {
				if (
					data_type === undefined ||
					starting.get(property) !== undefined ||
					projected?.properties.some(
						(entry) => entry.name === property && entry.data_type !== undefined,
					)
				)
					continue;
				starting.set(property, data_type);
				learned = true;
			}
		}
		// Each pass only adds facts inferred from actual writers. Carried
		// declarations are recalculated from their original contributors.
		if (!learned) break;
		current = stableProjection();
	}
	return current;
}

/**
 * The catalog of the reading, written into the draft from what the
 * structure and case readers read: every menu's case type, every child
 * case's, open action's and Save to Case block's, in menu order; each child
 * type's parent; one property per property written or preloaded; and each
 * select-written property's choices. A property a case list column, a sort
 * element or a simple Search field reads is noted by the list and search
 * readers, and one an expression reads by the expression stage, each through
 * `noteProperty`.
 */
export function readCaseCatalog(ctx: ReadContext, app: DraftApp): void {
	// A type a block's type calculation names is a destination of the block's
	// writes where the catalog holds the type: by the document a reading is
	// told (what Nova writes, Nova reads) or by anything else of the app (a
	// menu, another change), as `catalogAsRead` filters by the document's
	// catalog. The second pass gives such a type, found only after the block,
	// the block's writes at the block's place, as a re-read told the
	// catalog gives them.
	const told = ctx.input.held?.caseTypes;
	const isTold = (type: string) => told?.hasType?.(type) === true;
	const replacements = app.modules.some((module) =>
		module.forms.some((form) => form.form.shadowOf !== undefined),
	)
		? replacementTypes(provisionalDocument(ctx))
		: undefined;
	const first = collectCatalogFacts(app, isTold, replacements);
	const held = new Set([
		...first.caseTypes.map(({ name }) => name),
		...first.links.map(({ parent }) => parent),
	]);
	const { caseTypes, links, writes, linkedWrites } = [
		...first.unheldNamed,
	].some((type) => held.has(type))
		? collectCatalogFacts(
				app,
				(type) => isTold(type) || held.has(type),
				replacements,
			)
		: first;
	finishCaseCatalog(ctx, app, caseTypes, links, writes, linkedWrites);
}

/** What the catalog's menus, case changes and preloads give, before the
 *  catalog is settled: the types in menu order, the links, and the writes.
 *  `heldNamed` says which type a block's type calculation names the catalog
 *  holds; `unheldNamed` gathers the named types it did not. */
function collectCatalogFacts(
	app: DraftApp,
	heldNamed: (type: string) => boolean,
	replacements: ReturnType<typeof replacementTypes> | undefined,
): {
	readonly caseTypes: Catalog;
	readonly links: ReadLink[];
	readonly writes: CatalogWrite[];
	readonly linkedWrites: CatalogWrite[];
	readonly unheldNamed: ReadonlySet<string>;
} {
	const unheldNamed = new Set<string>();
	const caseTypes: Catalog = [];
	for (const module of app.modules) {
		const stored = module.module.caseType ?? module.json.peek("case_type");
		noteType(caseTypes, typeof stored === "string" ? stored : undefined);
	}
	for (const module of app.modules)
		for (const type of additionalListTypesOf(module.json.peek("search_config")))
			noteType(caseTypes, type);
	const links: ReadLink[] = [];
	const writes: CatalogWrite[] = [];
	const linkedWrites: CatalogWrite[] = [];
	for (const module of app.modules) {
		const menuType = module.module.caseType;
		for (const form of module.forms) {
			const inherited = replacements?.get(form.uuid);
			for (const op of basicCaseReading(form)?.operations ?? []) {
				const caseType = op.action === "own" ? menuType : op.caseType;
				if (caseType === undefined) continue;
				noteType(caseTypes, caseType);
				for (const write of op.writes) {
					if (write.fromLinkedRecord) continue;
					const reached = write.via?.at(-1)?.throughCaseType;
					const collection = reached === undefined ? writes : linkedWrites;
					collection.push({
						caseType: reached ?? caseType,
						property: write.property,
						field: write.value.field,
						...(!write.value.untypedAnswer &&
							boundDateTime(form, write.value.field) && { dateTime: true }),
						...(write.value.day === true && { day: true }),
						...(write.dayProjection && { explicitDay: true }),
						...(write.value.day === true &&
							!write.dayProjection &&
							write.value.field.uuid !== undefined && {
								retainedDay: {
									form,
									operation: op.uuid,
									field: write.value.field.uuid,
									path:
										write.via?.map(({ identifier }) => identifier).join("/") ??
										"",
								},
							}),
						...(reached !== undefined && { linked: true }),
					});
				}
				if (
					op.linksOwn === true &&
					menuType !== undefined &&
					op.action === "create"
				)
					links.push({
						children: [caseType],
						identifier: op.linkIdentifier ?? "parent",
						parent: menuType,
						relationship: "child",
					});
			}
			const advanced = advancedCaseReading(form);
			for (const op of advanced?.operations ?? []) {
				const caseType = op.action === "own" ? menuType : op.caseType;
				if (caseType === undefined) continue;
				noteType(caseTypes, caseType);
				const additional = inherited?.get(op.uuid);
				for (const type of additional ?? []) noteType(caseTypes, type);
				for (const write of op.writes) {
					if (write.fromLinkedRecord) continue;
					const reached = write.via?.at(-1)?.throughCaseType;
					const collection = reached === undefined ? writes : linkedWrites;
					noteEntryWrite(
						collection,
						{
							caseType: reached ?? caseType,
							property: write.property,
							field: write.value.field,
							...(!write.value.untypedAnswer &&
								boundDateTime(form, write.value.field) && { dateTime: true }),
							...(write.value.day === true && { day: true }),
							...(write.value.day === true &&
								(write.via !== undefined ||
									write.value.field.kind === "hidden" ||
									op.target?.kind === "worker-record") && {
									explicitDay: true,
								}),
							...(write.value.day === true &&
								write.value.field.uuid !== undefined && {
									retainedDay: {
										form,
										operation: op.uuid,
										field: write.value.field.uuid,
										path:
											write.via
												?.map(({ identifier }) => identifier)
												.join("/") ?? "",
									},
								}),
							...(reached !== undefined && { linked: true }),
						},
						additional,
					);
				}
				for (const link of op.links) {
					const relationships =
						link.relationshipQuestion === undefined
							? [link.relationship]
							: (["child", "extension"] as const);
					for (const relationship of relationships)
						links.push({
							children: [caseType],
							identifier: link.identifier,
							parent: link.targetType,
							relationship,
						});
				}
			}
			for (const { block, caseType } of entryBlocks(
				form,
				menuType,
				inherited,
			)) {
				noteType(caseTypes, caseType);
				noteType(caseTypes, block.fixedRetypeGuardType);
				for (const type of Object.values(block.fixedGuardTypes ?? {}))
					noteType(caseTypes, type);
				noteType(caseTypes, block.skippedRetypeGuardType);
				for (const type of Object.values(block.skippedGuardTypes ?? {}))
					noteType(caseTypes, type);
				for (const { text } of block.guardTypeExpressions ?? [])
					for (const type of linkFormulaTypes(text, []))
						if (isCatalogTypeName(type)) noteType(caseTypes, type);
				// The types a calculation of the block names that the catalog
				// holds (`heldNamed`): what Nova writes, Nova reads, so a type
				// only such a calculation names in the document a reading is
				// told keeps its place in the catalog with the writes the block
				// gives it, and a type the app holds otherwise takes the block's
				// writes, as the catalog Nova derives gives both
				// (`catalogAsRead`). A reading of an app made in CommCare HQ
				// declares no type a calculation alone names.
				const heldType = (type: string) => {
					if (heldNamed(type)) return true;
					unheldNamed.add(type);
					return false;
				};
				const heldNamedOf = (text: string) =>
					namedCaseTypesOf(text).filter(heldType);
				const initial =
					block.directTargetTypes ??
					(block.typeExpression !== undefined
						? heldNamedOf(block.typeExpression.text)
						: caseType
							? block.typeChoice === undefined ||
								block.typeChoice.reapplyPrimaryAtEnd
								? [caseType]
								: [caseType, block.typeChoice.otherwise]
							: []);
				const destinations =
					block.retypeExpression !== undefined
						? block.retypeCondition === undefined
							? heldNamedOf(block.retypeExpression.text)
							: [
									...new Set([
										...initial,
										...heldNamedOf(block.retypeExpression.text),
									]),
								]
						: block.retype === undefined
							? initial
							: block.retypeCondition === undefined
								? [block.retype]
								: [...new Set([...initial, block.retype])];
				for (const type of destinations) noteType(caseTypes, type);
				// Include every type a direct ID can already have at this
				// block, as well as every type its own calculation names.
				// An undeclared type can hold the text beside a told number.
				// An open calculation gives no bounded set.
				const possible = possibleBlockWriteTypes(block, caseType);
				const severalTypes = possible.length > 1 ? possible : undefined;
				for (const write of block.writes) {
					// A value that is one question's answer is that question's write.
					const field =
						write.value.kind === "text"
							? write.value.readsField
							: write.value.field;
					for (const type of destinations)
						writes.push({
							caseType: type,
							property: write.property,
							...(severalTypes !== undefined && { severalTypes }),
							...(field !== undefined && { field }),
							...(!(
								write.value.kind === "answer" && write.value.untypedAnswer
							) &&
								boundDateTime(form, field) && { dateTime: true }),
							...(write.value.kind === "answer" &&
								write.value.calendarDay && { day: true, explicitDay: true }),
						});
				}
				// A guard's later type assignment moves the case and its
				// connections together. The property's writer above stays put.
				const owners =
					caseType !== undefined &&
					block.links.some((link) => link.target !== null)
						? proposedLinkTypes(block, caseType)
						: [];
				if (block.typeExpression || block.retypeExpression)
					for (const type of owners)
						if (heldType(type)) noteType(caseTypes, type);
				for (const link of block.links) {
					noteType(caseTypes, link.targetType);
					if (link.target === null) continue;
					links.push({
						children: [...owners],
						source: { form: form.uuid, operation: block.uuid },
						identifier: link.identifier,
						parent: link.targetType,
						relationship: link.relationship,
					});
				}
			}
			// A preload is a default reading the case's property.
			const xform = form.xform;
			if (xform !== null)
				for (const field of fieldsOf(xform.childrenOf, null)) {
					// A case choices nodeset names the type it lists even when no menu owns it.
					const choices = xform.caseChoices.get(field);
					if (choices?.caseType !== undefined) {
						noteType(caseTypes, choices.caseType);
						for (const property of [
							choices.labelProperty,
							choices.sortProperty,
						])
							if (property !== undefined)
								writes.push({
									caseType: choices.caseType,
									property,
									read: true,
								});
					}
					const read = field.field.default_value as
						| {
								kind?: string;
								term?: { kind?: string; caseType?: string; property?: string };
						  }
						| undefined;
					if (
						read?.kind === "term" &&
						read.term?.kind === "form-case" &&
						read.term.caseType !== undefined &&
						read.term.property !== undefined
					)
						writes.push({
							caseType: read.term.caseType,
							property: read.term.property,
							read: true,
						});
				}
		}
	}
	return { caseTypes, links, writes, linkedWrites, unheldNamed };
}

/** Collect direct writers first, whatever the menu order. A linked answer
 * contributes its type and choices where another writer names the property.
 * A saved calendar day needs a declaration even on its own. */
function appendLinkedWriters<
	T extends Pick<CatalogWrite, "caseType" | "property" | "read" | "day">,
>(caseTypes: Catalog, writes: T[], linkedWrites: readonly T[]): void {
	if (linkedWrites.length === 0) return;
	const cataloguedDestinations = new Set(
		[
			...writes.filter((write) => write.read !== true),
			...linkedWrites.filter((write) => write.day === true),
		].map(({ caseType, property }) => JSON.stringify([caseType, property])),
	);
	for (const write of linkedWrites) {
		if (
			!cataloguedDestinations.has(
				JSON.stringify([write.caseType, write.property]),
			)
		)
			continue;
		noteType(caseTypes, write.caseType);
		writes.push(write);
	}
}

/** The catalog settled from what `collectCatalogFacts` gave, written into the draft. */
function finishCaseCatalog(
	ctx: ReadContext,
	app: DraftApp,
	caseTypes: Catalog,
	links: ReadLink[],
	writes: CatalogWrite[],
	linkedWrites: readonly CatalogWrite[],
): void {
	const allWrites = [...writes, ...linkedWrites];
	const told = ctx.input.held?.caseTypes;
	appendLinkedWriters(caseTypes, writes, linkedWrites);
	const selections: SelectedRelation[] = [];
	for (const module of app.modules) {
		const parent = app.modules.find(
			(one) => one.uuid === module.module.parentCaseModuleUuid,
		);
		const child = module.module.caseType;
		const parentType = parent?.module.caseType;
		if (child !== undefined && parentType !== undefined)
			selections.push({
				child,
				parent: parentType,
				identifier: module.module.parentCaseLink?.identifier,
			});
		for (const form of module.forms)
			noteFormSelections(selections, entrySelectionSettings(form.form));
	}
	// A link names its target's type, which the catalog declares, as the gate
	// holds every link's (`CASE_OPERATION_UNKNOWN_CASE_TYPE`): an unlink's too,
	// whose type no other change may name. After every type a change names, so
	// a type some change names keeps its place.
	for (const link of links) noteType(caseTypes, link.parent);
	noteParents(caseTypes, links, selections, ctx.input.held?.caseTypes);
	if (links.some((link) => link.source))
		PROVISIONAL_LINKS.set(ctx, { links, selections, inferred: new Map() });
	const selects = selectTypes(
		writes.flatMap((one) =>
			one.read === true
				? []
				: [{ ...one, kind: one.field?.kind ?? "expression" }],
		),
	);
	const convertedDays = retainMixedDays(ctx, writes);
	const contradicted = contradictedDeclarations(told, allWrites, convertedDays);
	const next = produce(caseTypes, (draft) => {
		for (const write of writes) {
			noteProperty(draft, write.caseType, write.property);
			const field = write.field;
			if (field === undefined || !isSelect(field.kind)) continue;
			const property = draft
				.find((type) => type.name === write.caseType)
				?.properties.find((one) => one.name === write.property);
			if (property === undefined) continue;
			noteChoices(property, inlineOptions(field.field));
		}
		declareSelectTypes(draft, selects);
		declareDays(draft, writes);
		const fixed = new Set<string>();
		for (const type of draft)
			for (const property of type.properties) {
				const key = JSON.stringify([type.name, property.name]);
				if (property.data_type !== undefined) fixed.add(key);
			}
		const clocks = new Set(
			allWrites
				.filter((one) => one.dateTime)
				.map(({ caseType, property }) => JSON.stringify([caseType, property])),
		);
		INITIAL_DECLARATIONS.set(ctx, { fixed, contradicted, clocks });
		declareToldTypes(draft, told, contradicted);
		declareHiddenDateTimes(draft, writes);
	});
	DAY_PROPERTIES.set(
		ctx,
		new Set(
			writes
				.filter((one) => writersOf(writes, one).every(writesDay))
				.map((one) => JSON.stringify([one.caseType, one.property])),
		),
	);
	for (const mixed of mixedDays(writes, convertedDays)) {
		const key = JSON.stringify([mixed.caseType, mixed.property]);
		reportedPairs(ctx).add(key);
		const menu = app.modules.find(
			(module) => module.module.caseType === mixed.caseType,
		);
		const place = menu?.place ?? appPlace();
		ctx.accounting.defect(
			place,
			"schema:Form.actions",
			readerDefect.unsettledCaseWriters(place),
		);
	}
	/* An app with no case type holds no catalog, as a new app does
	 * (`emptyBlueprintDoc`): an empty one prints the same bytes, and the
	 * document a birth builds from the construction batch holds none. */
	ctx.writeDraft(() => {
		app.caseTypes = next.length === 0 ? null : (next as Catalog);
	});
}

/** The first pass needs links to bind expressions. Keep their sources
 * separate until generated conditions and calculated case IDs are bound.
 * A tentative copy in the catalog is not an independent declaration. */
const PROVISIONAL_LINKS = new WeakMap<
	ReadContext,
	{
		readonly links: readonly ReadLink[];
		readonly selections: readonly SelectedRelation[];
		readonly inferred: Map<string, string>;
	}
>();

type ScannedParent = ScannedReads["parentLinks"][number];

function validReadParent({ child, parent }: ScannedParent): boolean {
	return (
		CASE_TYPE_PATTERN.test(child) &&
		CASE_TYPE_PATTERN.test(parent) &&
		child !== USERCASE_CASE_TYPE &&
		parent !== USERCASE_CASE_TYPE
	);
}

/** A typed walk through `parent` supplies a default only where no other
 * source gave the child a parent. Search rows and expressions agree. */
export function declareScannedParent(
	catalog: Draft<Catalog>,
	link: ScannedParent,
): void {
	if (!validReadParent(link)) return;
	let child = catalog.find((type) => type.name === link.child);
	if (child?.parent_type !== undefined) return;
	if (child === undefined) {
		child = { name: link.child, properties: [] };
		catalog.push(child);
	}
	if (!catalog.some((type) => type.name === link.parent))
		catalog.push({ name: link.parent, properties: [] });
	child.parent_type = link.parent;
	child.relationship = "child";
}

/** Remember the first valid walk even when a provisional writer already
 * supplies its parent. The writer may belong to another type after binding. */
export function rememberReadParents(
	ctx: ReadContext,
	links: ScannedReads["parentLinks"],
): void {
	const inferred = PROVISIONAL_LINKS.get(ctx)?.inferred;
	if (inferred === undefined) return;
	for (const link of links)
		if (!inferred.has(link.child) && validReadParent(link))
			inferred.set(link.child, link.parent);
}

export function settleLinkOwners(
	ctx: ReadContext,
	doc: BlueprintDoc,
	bound: BlueprintDoc = doc,
	unbound?: UnboundCaseConditions,
): BlueprintDoc {
	const prior = PROVISIONAL_LINKS.get(ctx);
	if (!prior || !doc.caseTypes) return doc;
	const sources = new Set(prior.links.map((link) => link.source?.form));
	const owners = new Map<Uuid, Map<Uuid, ReadonlySet<string>>>();
	for (const menu of bound.moduleOrder) {
		for (const uuid of bound.formOrder[menu] ?? []) {
			chargeWork("visit", 1);
			if (
				!sources.has(uuid) ||
				!linkTypesDependOnLayout(bound.forms[uuid]?.caseOperations ?? [])
			)
				continue;
			const byOperation = new Map<Uuid, ReadonlySet<string>>();
			owners.set(uuid, byOperation);
			for (const { operation, types } of caseOperationsWithLinkTypes(
				bound,
				uuid,
				bound.modules[menu]?.caseType,
				undefined,
				unbound,
			))
				if (operation.links?.length) byOperation.set(operation.uuid, types);
		}
	}
	const affected = new Set<string>();
	const links = prior.links.map((link) => {
		chargeWork("visit", 1);
		const types =
			link.source && owners.get(link.source.form)?.get(link.source.operation);
		if (
			!types ||
			(link.children.length === types.size &&
				link.children.every((name) => types.has(name)))
		)
			return link;
		for (const name of link.children) affected.add(name);
		for (const name of types) affected.add(name);
		return { ...link, children: [...types] };
	});
	if (!affected.size) return doc;

	// Rebuild from every writer, menu and retained declaration. Removing a
	// single edge would also remove an identical link from another source.
	const revised: Catalog = doc.caseTypes.map(({ name }) => ({
		name,
		properties: [],
	}));
	noteParents(revised, links, prior.selections, ctx.input.held?.caseTypes);
	// A condition that only now binds can restore an earlier owner. Compare
	// against the catalog we just installed, including at final placement.
	PROVISIONAL_LINKS.set(ctx, { ...prior, links });
	return withCandidate(doc, (draft) => {
		const catalog = draft.caseTypes;
		if (!catalog) return;
		for (const [index, type] of catalog.entries()) {
			if (!affected.has(type.name)) continue;
			const { name: _name, properties: _properties, ...next } = revised[index];
			delete type.parent_type;
			delete type.relationship;
			delete type.relations;
			Object.assign(type, next);
		}
		for (const [child, parent] of prior.inferred)
			if (affected.has(child)) declareScannedParent(catalog, { child, parent });
	});
}

/** The properties each of whose writers gives a day (`writesDay`), by type
 *  and property, as the reading's catalog found them. */
const DAY_PROPERTIES = new WeakMap<ReadContext, ReadonlySet<string>>();

/** Whether every writer of `caseType`'s `property` the reading's catalog
 *  found gives it a day: a date-and-time answer saved straight, or a date
 *  question's. False before the catalog is read. */
export function everyWriterGivesADay(
	ctx: ReadContext,
	caseType: string,
	property: string,
): boolean {
	return (
		DAY_PROPERTIES.get(ctx)?.has(JSON.stringify([caseType, property])) === true
	);
}

/** The properties whose writers a reading already found agree on no type. */
const REPORTED_PAIRS = new WeakMap<ReadContext, Set<string>>();

function reportedPairs(ctx: ReadContext): Set<string> {
	let reported = REPORTED_PAIRS.get(ctx);
	if (reported === undefined) {
		reported = new Set();
		REPORTED_PAIRS.set(ctx, reported);
	}
	return reported;
}

const BLOCK_ROLE = "vellum-markup:model/instance//*@vellum:role";
const WRITER_CLAIMS = defineClaims("caseManagement.catalog", {
	mixedNumberOpening: take(
		"forms-and-case-writes/whole-number-starting-answer-from-free-text",
		"schema:Form.actions",
	),
	mixedOpening: take(
		"forms-and-case-writes/any-other-mixed-writer-pair",
		BLOCK_ROLE,
	),
});

/** The date the selected record opened keeps its standard type. Its
 * separate, untyped updates retain the answers that supplied each one.
 * Account for the relation on both source blocks beside their own claims. */
function claimMixedOpeningWriters(
	ctx: ReadContext,
	app: DraftApp,
	doc: BlueprintDoc,
): void {
	const byType = new Map<
		string,
		{ kind: "int" | "text"; claim: () => void }[]
	>();
	for (const module of app.modules) {
		const type = module.module.caseType;
		if (
			module.docType !== "Module" ||
			type === undefined ||
			module.module.caseListConfig?.selection?.kind === "multiple"
		)
			continue;
		for (const form of module.forms) {
			const xform = form.xform;
			const proposals = saveToCaseReading(form)?.proposals;
			if (
				form.docType !== "Form" ||
				(form.form.type !== "followup" && form.form.type !== "close") ||
				!xform ||
				!proposals?.length
			)
				continue;
			// Each block has its own role. Match it to its bound operation,
			// then find the opening date among that operation's other writes.
			const operations = new Map(
				doc.forms[form.uuid]?.caseOperations?.map(
					(op) => [op.uuid, op] as const,
				),
			);
			for (const proposal of proposals) {
				if (
					proposal.block.repeat !== null ||
					// A possible or open-ended retype can leave the editor's
					// label intact without establishing the type of this write.
					proposal.selectedCaseType !== type ||
					(proposal.editorCaseType ?? proposal.caseType) !== type ||
					proposal.closes ||
					proposal.links.length ||
					proposal.emptyIndex ||
					proposal.retype !== undefined ||
					proposal.retypeExpression !== undefined
				)
					continue;
				const op = operations.get(proposal.uuid);
				if (op?.action !== "update" || op.target.kind !== "session") continue;
				const row = op.writes?.find(
					(write) =>
						write.property === CASE_OPENED_DAY_PROPERTY && !write.via?.length,
				);
				if (!row?.reservedName || row.condition !== undefined) continue;
				const source = caseWriteValueField(row.value);
				if (!source || source.link) continue;
				const field = doc.fields[source.field];
				// The callout itself has an intent bind. Only its other
				// questions can supply a string or integer bind here.
				if (field?.kind === "text" && field.androidApp?.kind === "open-app")
					continue;
				const kind = field?.kind;
				if (kind !== "int" && kind !== "text") continue;
				// A root update needs a single answer across every repeat
				// it crosses, even when the update itself is outside them.
				const structure = formStructure(doc, form.uuid);
				if (!structure) continue;
				const path = formNodeGraph(structure).path(formField(source.field));
				if (
					!path ||
					path.some(
						(step) =>
							step.kind === "field" &&
							step.role === undefined &&
							structure.fields.get(step.uuid)?.kind === "repeat" &&
							!repeatHasAtMostOneRow(structure, step.uuid),
					)
				)
					continue;
				const { element } = proposal.block;
				const attribute = attributeNameIn(
					element,
					xform.parsed,
					VELLUM_NS,
					"role",
				);
				if (attribute === undefined) continue;
				const group = byType.get(type) ?? [];
				group.push({
					kind,
					claim: () =>
						ctx.accounting.claimEntryClass(
							{ element, attribute },
							WRITER_CLAIMS.mixedOpening.entry,
							BLOCK_ROLE,
							proposal.place,
						),
				});
				byType.set(type, group);
			}
		}
	}
	for (const group of byType.values())
		if (
			group.some((row) => row.kind === "int") &&
			group.some((row) => row.kind === "text")
		)
			for (const row of group) row.claim();
}

/**
 * The writers of each property judged over the bound document
 * (`concreteCasePropertyWriterTypes`): writers that agree on one stored type
 * (`agreedStorageType`: `int` with `decimal` on `decimal`, `text` with
 * `single_select` on `text`, `single_select` with `multi_select` on
 * `multi_select`), or that are saved as text
 * (`ruleSets.ts::joinsAsText`, which adds the one type `text`), are one type
 * Nova holds. Any unresolved type after the catalog and calendar-day
 * projections settle means the reader failed to construct a valid document.
 * Stop at the first menu of the case type, once per property.
 */
export function settleWriterTypes(
	ctx: ReadContext,
	app: DraftApp,
	doc: BlueprintDoc,
): void {
	let inference: ReturnType<typeof inferExpressionTypes>;
	let verdicts: ReturnType<typeof hiddenWriterVerdicts>;
	try {
		inference = inferExpressionTypes(doc);
		verdicts = hiddenWriterVerdicts(doc);
	} catch (error) {
		rethrowWorkStop(error);
		return;
	}
	claimMixedOpeningWriters(ctx, app, doc);
	const found = reportedPairs(ctx);
	const finding = (caseType: string, property: string): void => {
		const key = JSON.stringify([caseType, property]);
		if (found.has(key)) return;
		found.add(key);
		const menu = app.modules.find(
			(module) => module.module.caseType === caseType,
		);
		const place = menu?.place ?? appPlace();
		ctx.accounting.defect(
			place,
			"schema:Form.actions",
			readerDefect.unsettledCaseWriters(place),
		);
	};
	for (const [caseType, byProperty] of inference.writerOpinions) {
		if (NOT_CATALOGUED.has(caseType)) continue;
		for (const [property, types] of byProperty) {
			if (types.size < 2 || agreedStorageType(types) !== undefined) continue;
			const agreement = inference.propertyTypes.get(caseType)?.get(property);
			if (agreement?.origin?.kind === "joined") continue;
			finding(caseType, property);
		}
	}
	for (const module of app.modules)
		for (const form of module.forms) {
			if (form.docType !== "Form") continue;
			for (const assignment of doc.forms[form.uuid]?.openingAssignments ?? []) {
				if (doc.fields[assignment.field]?.kind !== "int") continue;
				const caseType = openingAssignmentPropertyType(
					doc,
					form.uuid,
					assignment,
				);
				if (caseType === undefined) continue;
				const agreement = inference.propertyTypes
					.get(caseType)
					?.get(assignment.property);
				const origin = agreement?.origin;
				if (
					origin?.kind !== "joined" ||
					!origin.types.includes("text") ||
					!origin.types.includes("int")
				)
					continue;
				form.json.takePart(
					"actions",
					assignment.field,
					WRITER_CLAIMS.mixedNumberOpening,
				);
			}
		}
	for (const verdict of verdicts) {
		const { caseType, property } = verdict.writer;
		if (NOT_CATALOGUED.has(caseType)) continue;
		if (
			verdict.findings.some(
				(one) => one.reason === "type" || one.reason === "hidden-disagreement",
			)
		)
			finding(caseType, property);
	}
}

function fieldsOf(
	childrenOf: (parent: DraftField | null) => readonly DraftField[],
	parent: DraftField | null,
): DraftField[] {
	return childrenOf(parent).flatMap((field) => [
		field,
		...fieldsOf(childrenOf, field),
	]);
}

/** The properties a menu's case list and its simple Search fields name, each
 *  on the case type it is a property of: a column's and a field's with no
 *  `via` on the menu's, a column's with a `via` on the type its walk reaches,
 *  whose read the list's field prints, and a field's with a `via` on the type
 *  the relation reaches, whose read the search's own filter prints. */
function listProperties(
	doc: BlueprintDoc,
	module: Module,
	caseType: string,
	caseTypes: Parameters<typeof resolveRelationDestination>[2],
): { caseType: string; property: string }[] {
	const out: { caseType: string; property: string }[] = [];
	const config = module.caseListConfig;
	for (const column of config?.columns ?? []) {
		if (column.kind === "calculated") continue;
		// The worker's own record is no case type the app declares: a column
		// reads its property as the record holds it, declared or not.
		if (column.readFrom === "worker-record") continue;
		for (const origin of columnCaseScopes(doc, module, column)) {
			const type = columnPropertyCaseType(column, origin, caseTypes);
			if (type !== undefined)
				out.push({ caseType: type, property: column.field });
		}
	}
	for (const input of config?.searchInputs ?? []) {
		if (input.kind !== "simple" || typeof input.property !== "string") continue;
		if (input.via === undefined) {
			out.push({ caseType, property: input.property });
			continue;
		}
		const destination = resolveRelationDestination(
			input.via,
			caseType,
			caseTypes,
		);
		if (destination.ok)
			out.push({ caseType: destination.caseType, property: input.property });
	}
	return out;
}

/** Every property reference a document's expressions and texts hold, by
 *  structure: a record read (`prop`), on the type its relation reaches from the
 *  type it starts from, a form's read of its case (`form-case`), or a text's
 *  reference to a case property (`case-ref`). */
function expressionReads(
	value: unknown,
	out: { caseType: string; property: string }[],
	caseTypes: Parameters<typeof resolveRelationDestination>[2],
): void {
	if (Array.isArray(value)) {
		for (const one of value) expressionReads(one, out, caseTypes);
		return;
	}
	if (typeof value !== "object" || value === null) return;
	const record = value as Readonly<Record<string, unknown>>;
	// A text's reference to a case property (`case-ref`) prints as the read of that property
	// (`lib/domain/proseExpression.ts::proseReferenceExpression`, a `form-case` term), which the
	// reader declares as any read's.
	if (
		(record.kind === "prop" ||
			record.kind === "form-case" ||
			record.kind === "case-ref") &&
		typeof record.caseType === "string" &&
		typeof record.property === "string"
	) {
		const destination =
			record.kind === "prop"
				? resolveRelationDestination(
						record.via as Parameters<typeof resolveRelationDestination>[0],
						record.caseType,
						caseTypes,
					)
				: undefined;
		const caseType =
			destination === undefined
				? record.caseType
				: destination.ok
					? destination.caseType
					: undefined;
		if (caseType !== undefined)
			out.push({ caseType, property: record.property });
	}
	for (const one of Object.values(record)) expressionReads(one, out, caseTypes);
}

/** Each expression slot of `doc`, with the case type its menu lists: the
 *  type a relation the slot walks starts from. */
function slotsWithOrigin(
	doc: BlueprintDoc,
): { readonly value: ExpressionSlotValue; readonly origin?: string }[] {
	const out: { value: ExpressionSlotValue; origin?: string }[] = [];
	const owned = (owner: ExpressionCarrierRef, origin: string | undefined) => {
		for (const value of expressionSlotValues(doc, owner))
			out.push({ value, ...(origin !== undefined && { origin }) });
	};
	for (const moduleUuid of doc.moduleOrder) {
		const origin = doc.modules[moduleUuid]?.caseType;
		owned({ entity: "module", uuid: moduleUuid }, origin);
		for (const formUuid of doc.formOrder[moduleUuid] ?? []) {
			owned({ entity: "form", uuid: formUuid }, origin);
			const walk = (parent: Uuid) => {
				for (const uuid of doc.fieldOrder[parent] ?? []) {
					owned({ entity: "field", uuid }, origin);
					walk(uuid);
				}
			};
			walk(formUuid);
		}
	}
	return out;
}

/**
 * Each child type a read of the cases under a case names, with the type it
 * stands under: a count, a presence or an absence of the cases indexed
 * `parent` to the case of the slot's row, of the type it reaches, which its
 * print tests. The reading
 * reads that walk's type test (`expressions/scanReads.ts`, its parent links)
 * and names the child type's parent where the catalog says none.
 */
function subcaseLinks(
	doc: BlueprintDoc,
	caseTypes: Parameters<typeof resolveRelationDestination>[2],
): { readonly child: string; readonly parent: string }[] {
	const out: { child: string; parent: string }[] = [];
	const walk = (value: unknown, origin: string | undefined): void => {
		if (Array.isArray(value)) {
			for (const one of value) walk(one, origin);
			return;
		}
		if (typeof value !== "object" || value === null) return;
		const record = value as Readonly<Record<string, unknown>>;
		const via = record.via as RelationPath | undefined;
		if (
			(record.kind === "count" ||
				record.kind === "exists" ||
				record.kind === "missing") &&
			isRelationPath(via)
		) {
			const destination = resolveRelationDestination(via, origin, caseTypes);
			if (
				via.kind === "subcase" &&
				via.identifier === "parent" &&
				destination.ok &&
				origin !== undefined
			)
				out.push({ child: destination.caseType, parent: origin });
			walk(record.where, destination.ok ? destination.caseType : undefined);
			return;
		}
		for (const one of Object.values(record)) walk(one, origin);
	};
	for (const { value, origin } of slotsWithOrigin(doc))
		walk(value.expression, origin);
	return out;
}

/**
 * The types the document's record slots give properties the catalog as read
 * holds untyped, as the reading types them before binding
 * (`expressions/comparedTypes.ts`): each property compared with a value of a
 * known type, measured as a distance or tested for the choices it holds;
 * and two such properties compared with each other where the document holds
 * both as dates and times, whose print is then the moments' comparison.
 */
function recordComparedTypes(
	doc: BlueprintDoc,
	untyped: (caseType: string, property: string) => boolean,
): ComparedType[] {
	const found: ComparedEvidence[] = [];
	const effective = effectiveCaseTypes(doc);
	const typeOfProperty = (caseType: string, property: string) =>
		effective
			.find((type) => type.name === caseType)
			?.properties.find((one) => one.name === property)?.data_type;
	const selfProperty = (side: Expression | undefined) =>
		side?.kind === "term" &&
		side.term.kind === "prop" &&
		side.term.caseType !== undefined &&
		(side.term.via === undefined || side.term.via.kind === "self")
			? { caseType: side.term.caseType, property: side.term.property }
			: undefined;
	for (const { value } of slotsWithOrigin(doc)) {
		let context: ReturnType<typeof slotContext>;
		try {
			context = slotContext(doc, value.ref, new Map());
		} catch (error) {
			rethrowWorkStop(error);
			context = undefined;
		}
		if (context?.ruleSet !== "record") continue;
		found.push(...comparedTypes(value.expression, context, untyped));
		walkExpressionNodes(value.expression, (node) => {
			if (
				node.kind !== "eq" &&
				node.kind !== "neq" &&
				node.kind !== "gt" &&
				node.kind !== "gte" &&
				node.kind !== "lt" &&
				node.kind !== "lte"
			)
				return;
			const sides = [selfProperty(node.left), selfProperty(node.right)];
			if (
				sides.every(
					(side) =>
						side !== undefined &&
						untyped(side.caseType, side.property) &&
						typeOfProperty(side.caseType, side.property) === "datetime",
				)
			)
				for (const side of sides)
					if (side !== undefined) found.push({ ...side, dataType: "datetime" });
		});
	}
	return agreedComparedTypes(found);
}

/** The catalog this section's rules give over the document's own menus,
 *  operations, preloads, columns, search fields and expression reads: types
 *  in menu order; `parent_type` and `relationship` where the document's
 *  links agree, and the document's own where no link and no parent selection
 *  gives a type one (a reading of its export is told them,
 *  `ReaderInput.held.caseTypes`); properties by `noteProperty`; `data_type`
 *  the document's own on each property it keeps (a reading of its export is
 *  told that too), else where every writer is a select question of one kind
 *  or a record slot's comparison gives one; choices where
 *  select questions write a property, and as each plain column states them;
 *  and each property a type holds carried onto each type a change of the
 *  document gives such a case (`carryRetypedProperties`). */
export function catalogAsRead(
	source: BlueprintDoc,
): NonNullable<BlueprintDoc["caseTypes"]> {
	// Before the first publish only the actual placement tells us whether
	// a rename or a link writes a final type check. The reader sees the
	// placed block. Derive that same placement here without changing source.
	const unplaced = Object.values(source.forms).filter((form) =>
		form.caseOperations?.some(
			(op) =>
				(op.action === "update" || op.action === "own") &&
				op.placement === undefined &&
				operationGuardKinds(op).length > 0,
		),
	);
	const doc =
		unplaced.length === 0
			? source
			: withCandidate(source, (draft) => {
					for (const form of unplaced) {
						const { placements } = planPlacements(source, form.uuid);
						for (const op of draft.forms[form.uuid].caseOperations ?? []) {
							if (
								op.placement !== undefined ||
								(op.action !== "update" && op.action !== "own")
							)
								continue;
							const placed = placements.get(op.uuid)?.placement;
							if (placed?.kind === "save-to-case") op.placement = placed;
						}
					}
				});
	const replacements = replacementTypes(doc);
	const caseTypes: Catalog = [];
	const directTargetTypes = directTargetTypesOf(doc);
	const links: ReadLink[] = [];
	const writes: {
		caseType: string;
		property: string;
		day?: true;
		options?: readonly { value: string; label: ProseTemplate }[];
		/** The writing question's kind, or `expression` for any other value. */
		kind: string;
	}[] = [];
	const linkedWrites: typeof writes = [];
	const selections: SelectedRelation[] = [];
	const reads: { caseType: string; property: string }[] = [];
	for (const uuid of doc.moduleOrder)
		noteType(caseTypes, doc.modules[uuid]?.caseType);
	// Match collectCatalogFacts. A type offered by another entry's list
	// may receive a connection even when it has no menu of its own.
	for (const uuid of doc.moduleOrder)
		for (const type of doc.modules[uuid]?.caseListConfig?.additionalCaseTypes ??
			[])
			noteType(caseTypes, type);
	for (const moduleUuid of doc.moduleOrder) {
		const module = doc.modules[moduleUuid];
		const menuType = module?.caseType;
		if (module?.parentCaseModuleUuid !== undefined && menuType !== undefined) {
			const parent = doc.modules[module.parentCaseModuleUuid]?.caseType;
			if (parent !== undefined)
				selections.push({
					child: menuType,
					parent,
					identifier: module.parentCaseLink?.identifier,
				});
		}
		for (const formUuid of doc.formOrder[moduleUuid] ?? []) {
			const form = doc.forms[formUuid];
			if (form === undefined) continue;
			noteFormSelections(selections, entrySelectionSettings(form));
			for (const opening of form.openingAssignments ?? []) {
				const caseType = openingAssignmentPropertyType(doc, formUuid, opening);
				if (caseType !== undefined)
					reads.push({ caseType, property: opening.property });
			}
			for (const { operation: op, types } of caseOperationsWithLinkTypes(
				doc,
				formUuid,
				menuType,
				directTargetTypes.get(formUuid),
			)) {
				const caseType = op.action === "own" ? menuType : op.caseType;
				noteType(caseTypes, caseType);
				// The draft declares each saved check in wire order, even if
				// another check later overwrites its type on the same case.
				if (op.placement?.kind === "save-to-case") {
					const guards = operationGuardKinds(op);
					for (const kind of guards)
						noteType(caseTypes, fixedRetypeGuardType(op, kind));
					if (op.retypeCondition !== undefined)
						for (const kind of guards)
							if (
								fixedRetypeGuardType(op, kind) === undefined &&
								guardTypeExpressionOf(op, kind) === undefined
							)
								noteType(caseTypes, savedSkippedGuardType(op, kind));
					for (const kind of guards) {
						const formula = guardTypeExpressionOf(op, kind);
						if (formula === undefined) continue;
						for (const type of caseTypeFormulaOutputs(formula).names)
							if (isCatalogTypeName(type)) noteType(caseTypes, type);
					}
				}
				const initial =
					directTargetTypes.get(formUuid)?.get(op.uuid) ?? caseType;
				const calculatesType =
					(op.action === "create" && op.typeExpression !== undefined) ||
					op.retypeExpression !== undefined;
				const additional = replacements.get(formUuid)?.get(op.uuid);
				const starting =
					additional === undefined
						? initial
						: new Set([
								...(typeof initial === "string" ? [initial] : (initial ?? [])),
								...additional,
							]);
				const destinations = [
					...(possibleCaseOperationWriteTypes(op, starting) ?? []),
				].filter(
					(type) =>
						!calculatesType || doc.caseTypes?.some(({ name }) => name === type),
				);
				for (const type of destinations) noteType(caseTypes, type);
				for (const write of op.writes ?? []) {
					if (write.fromLinkedRecord) continue;
					const value = write.value;
					const field =
						value.kind === "term" && value.term.kind === "field"
							? doc.fields[value.term.uuid]
							: undefined;
					let targets = destinations;
					let collection = writes;
					let day = false;
					if (write.via !== undefined) {
						const reached = resolveRelationDestination(
							{ kind: "ancestor", via: write.via },
							caseType,
							doc.caseTypes ?? [],
						);
						if (!reached.ok) continue;
						targets = [reached.caseType];
						collection = linkedWrites;
						day =
							caseWriteCalendarDayRead(doc, value) !== undefined ||
							((field?.kind === "datetime" ||
								(field?.kind === "hidden" &&
									field.answerType === "datetime")) &&
								!write.untypedAnswer &&
								doc.caseTypes
									?.find(({ name }) => name === reached.caseType)
									?.properties.find(({ name }) => name === write.property)
									?.data_type === "date");
					}
					for (const type of targets)
						collection.push({
							caseType: type,
							property: write.property,
							...(day && { day: true }),
							kind: field?.kind ?? "expression",
							...(field !== undefined &&
								isSelect(field.kind) && {
									options: inlineOptions(
										field as unknown as Readonly<Record<string, unknown>>,
									),
								}),
						});
				}
				const owners =
					initial !== undefined &&
					op.links?.some((link) => link.target !== null)
						? types
						: [];
				if (calculatesType)
					for (const type of owners)
						if (doc.caseTypes?.some(({ name }) => name === type))
							noteType(caseTypes, type);
				for (const link of op.links ?? []) {
					noteType(caseTypes, link.targetType);
					if (link.target === null) continue;
					const relationships =
						link.relationshipQuestion === undefined
							? [link.relationship]
							: (["child", "extension"] as const);
					for (const relationship of relationships)
						links.push({
							children: [...owners],
							identifier: link.identifier,
							parent: link.targetType,
							relationship,
						});
				}
			}
			for (const fieldUuid of formStructure(doc, formUuid)?.fields.keys() ??
				[]) {
				const field = doc.fields[fieldUuid];
				const choices =
					"optionsSource" in field ? field.optionsSource : undefined;
				if (choices?.kind !== "cases") continue;
				noteType(caseTypes, choices.caseType);
				for (const property of [choices.labelProperty, choices.sortProperty])
					if (property !== undefined)
						reads.push({ caseType: choices.caseType, property });
			}
		}
	}
	appendLinkedWriters(caseTypes, writes, linkedWrites);
	noteParents(
		caseTypes,
		links,
		selections,
		knownCaseTypesOf(doc, directTargetTypes),
	);
	const effectiveTypes = effectiveCaseTypes(doc);
	const subcases = subcaseLinks(doc, effectiveTypes);
	expressionReads(doc.fields, reads, effectiveTypes);
	expressionReads(doc.forms, reads, effectiveTypes);
	expressionReads(doc.modules, reads, effectiveTypes);
	const selects = selectTypes(writes);
	const readCatalog = produce(caseTypes, (draft) => {
		for (const write of writes) {
			noteProperty(draft, write.caseType, write.property);
			if (write.options === undefined) continue;
			const property = draft
				.find((type) => type.name === write.caseType)
				?.properties.find((one) => one.name === write.property);
			if (property !== undefined) noteChoices(property, write.options);
		}
		for (const uuid of doc.moduleOrder) {
			const module = doc.modules[uuid];
			const lookup = module?.caseListConfig?.deviceLookup?.resultProperty;
			if (lookup !== undefined) {
				const owner = menuWithInheritedCaseSettings(
					doc,
					uuid,
					module,
				)?.caseType;
				if (owner !== undefined) noteProperty(draft, owner, lookup);
			}
			if (module?.caseType === undefined) continue;
			for (const one of listProperties(
				doc,
				module,
				module.caseType,
				effectiveTypes,
			)) {
				// A column read through a relation names the type its walk reaches,
				// which the list reader declares where nothing else does
				// (`caseList/details.ts`).
				if (
					one.caseType !== module.caseType &&
					CASE_TYPE_PATTERN.test(one.caseType) &&
					!NOT_CATALOGUED.has(one.caseType) &&
					!draft.some((type) => type.name === one.caseType)
				)
					draft.push({ name: one.caseType, properties: [] });
				noteProperty(draft, one.caseType, one.property);
			}
			for (const filter of module.caseListConfig?.searchFilters ?? [])
				if ("kind" in filter && filter.kind === "request-record-type")
					noteType(draft, filter.caseType);
			const search = module.caseSearchConfig;
			if (
				search &&
				"relatedRecordIdProperty" in search &&
				search.relatedRecordIdProperty
			)
				noteProperty(draft, module.caseType, search.relatedRecordIdProperty);
			// A Details tab's child type, and the related type a search requests
			// beside a tab's own rows, are types the list reader declares
			// (`caseList/details.ts`).
			for (const tab of module.caseListConfig?.detailTabs ?? []) {
				const source = tab.rowSource;
				const named =
					source?.kind === "children"
						? source.caseType
						: source?.includeChildrenOfType;
				if (
					named !== undefined &&
					CASE_TYPE_PATTERN.test(named) &&
					!NOT_CATALOGUED.has(named) &&
					!draft.some((type) => type.name === named)
				)
					draft.push({ name: named, properties: [] });
			}
		}
		for (const read of reads) noteProperty(draft, read.caseType, read.property);
		// A walk to the cases under a case names the child type and its parent
		// where the catalog says neither.
		for (const link of subcases)
			if (!NOT_CATALOGUED.has(link.child) && !NOT_CATALOGUED.has(link.parent))
				declareScannedParent(draft, link);
		declareSelectTypes(draft, selects);
		// Every property kept keeps the type the document declares for it, as a
		// reading of its export is told it (`ReaderInput.held.caseTypes`) and
		// declares it (`noteProperty`, `declareToldTypes`): no print tells a
		// reading a declared type, and every print of a read of the property
		// lowers by it. The gate holds a declaration to the questions writing the
		// property (`FIELD_KIND_PROPERTY_TYPE_MISMATCH`), so none contradicts one.
		for (const type of doc.caseTypes ?? []) {
			const kept = draft.find((one) => one.name === type.name);
			if (kept === undefined) continue;
			for (const property of type.properties) {
				const entry = kept.properties.find((one) => one.name === property.name);
				if (entry !== undefined && property.data_type !== undefined)
					entry.data_type = property.data_type;
			}
		}
		// The writer supplies the ordinary choices. Only a column actually showing labels
		// states their catalog order and wording independently of the writer.
		const effective = effectiveCaseTypes(doc);
		const stated = new Set<string>();
		for (const uuid of doc.moduleOrder) {
			const module = doc.modules[uuid];
			const caseType = module?.caseType;
			if (caseType === undefined) continue;
			for (const column of module?.caseListConfig?.columns ?? []) {
				if (
					column.kind !== "plain" ||
					column.showChoice === "saved-value" ||
					!caseListColumnTextShows(column)
				)
					continue;
				// A column read through a relation states the reached type's choices.
				const owner = columnPropertyCaseType(
					column,
					caseType,
					doc.caseTypes ?? [],
				);
				if (owner === undefined) continue;
				const shown = effective
					.find((type) => type.name === owner)
					?.properties.find((one) => one.name === column.field);
				const entry = draft
					.find((type) => type.name === owner)
					?.properties.find((one) => one.name === column.field);
				if (shown === undefined || entry === undefined) continue;
				if (!casePropertyShowsOptionLabels(shown)) continue;
				const key = `${owner}\u0000${column.field}`;
				if (
					stated.has(key) ||
					(entry.data_type !== undefined && entry.data_type !== shown.data_type)
				)
					continue;
				stated.add(key);
				entry.data_type = shown.data_type;
				entry.options = (shown.options ?? []).map((option) => ({
					value: option.value,
					label: structuredClone(option.label) as never,
				}));
			}
		}
		// A property the record slots compare, still untyped, takes the type
		// the comparison gives it.
		const asRead = effectiveCaseTypes({
			...doc,
			caseTypes: draft as Catalog,
		} as BlueprintDoc);
		const compared = recordComparedTypes(doc, (caseType, property) => {
			const entry = asRead
				.find((type) => type.name === caseType)
				?.properties.find((one) => one.name === property);
			return (
				entry !== undefined &&
				entry.data_type === undefined &&
				draft
					.find((type) => type.name === caseType)
					?.properties.some((one) => one.name === property) === true
			);
		});
		for (const one of compared) {
			const property = draft
				.find((type) => type.name === one.caseType)
				?.properties.find((entry) => entry.name === one.property);
			if (property !== undefined && property.data_type === undefined)
				property.data_type = one.dataType;
		}
	}) as Catalog;
	// A changed case keeps its properties under its later type, as the
	// reading holds them (`settleCaseManagement`).
	return (carryRetypedProperties({
		...doc,
		caseTypes: readCatalog,
	} as BlueprintDoc).caseTypes ?? readCatalog) as Catalog;
}
