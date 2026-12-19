import { menuEmittedAdvanced } from "./advancedEntryDatums";
import { advancedMenuChainIndex } from "./advancedModule";
import { documentAnswer } from "./answers";
import type { BlueprintDoc, CaseType } from "./blueprint";
import { caseEntryTypes, caseOperationsWithLinkTypes } from "./caseLinkOwners";
import {
	type CaseRelation,
	CaseRelationCatalog,
	compareCaseRelations,
	declaredCaseRelations,
	type ReadonlyCaseRelationCatalog,
	relationMetadata,
} from "./caseRelations";
import {
	possibleCaseOperationResultTypes,
	possibleCaseOperationWriteTypes,
} from "./caseTypeFormula";
import type { RelationPath, RelationStep } from "./expression/types";
import { walkExpression } from "./expression/walk";
import { entrySelectionSettings } from "./formEntryCases";
import { firstModulesListingForms } from "./formMembership";
import {
	fixedRetypeGuardType,
	guardTypeExpressionOf,
	savedSkippedGuardType,
} from "./forms";
import { ownRecordValue } from "./records";
import {
	type ExpressionCarrierRef,
	expressionSlotValues,
} from "./referenceSlots";
import type { Uuid } from "./uuid";

interface OwnedRelation {
	origin: string;
	edge: CaseRelation;
	/** Evidence that the receiving HQ editor can independently change. */
	written?: true;
}

/** Manual choices prove the type selected at either end. The named index
 * in the built entry does not test its stored relationship kind. */
export function caseChoiceRelations(
	choices: ReturnType<typeof entrySelectionSettings>,
): OwnedRelation[] {
	const result: OwnedRelation[] = [];
	const chosen = new Map<Uuid, string>();
	for (const choice of choices ?? []) {
		if (choice.source.kind !== "choose") continue;
		const under = choice.source.under;
		const parent = under && chosen.get(under.selection);
		if (under && parent)
			result.push({
				origin: choice.caseType,
				edge: { identifier: under.identifier, targetType: parent },
				written: true,
			});
		chosen.set(choice.uuid, choice.caseType);
	}
	return result;
}

/** The index a menu's parent selection follows from its case to the parent
 * menu's. An advanced menu's loads follow the one its print names
 * (`advancedEntryDatums.ts::advancedLoadChain`); any other menu names its
 * held link, or `parent`. */
function parentSelectionIndex(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	childType: string,
	parentType: string,
): string {
	if (menuEmittedAdvanced(doc, moduleUuid)) {
		const index = advancedMenuChainIndex(
			doc,
			moduleUuid,
			childType,
			parentType,
		);
		if (index.kind === "one") return index.identifier;
	}
	return doc.modules[moduleUuid]?.parentCaseLink?.identifier ?? "parent";
}

/** Each observation names both ends of an index. A qualifier after an
 * unqualified hop names its result without proving which case wrote it. */
function carrierCaseRelations(
	doc: BlueprintDoc,
	uuid: Uuid,
	moduleCaseType?: string,
	directTargetTypes?: ReadonlyMap<Uuid, ReadonlySet<string>>,
): OwnedRelation[] {
	const edges: OwnedRelation[] = [];
	const steps = (origin: string | undefined, via: readonly RelationStep[]) => {
		let source = origin;
		for (const step of via) {
			if (source !== undefined && step.throughCaseType !== undefined)
				edges.push({
					origin: source,
					edge: {
						identifier: step.identifier,
						targetType: step.throughCaseType,
					},
				});
			source = step.throughCaseType;
		}
	};
	const path = (origin: string | undefined, via: RelationPath | undefined) => {
		if (via?.kind === "ancestor") steps(origin, via.via);
		else if (
			origin !== undefined &&
			via?.kind === "subcase" &&
			via.ofCaseType !== undefined
		)
			edges.push({
				origin: via.ofCaseType,
				edge: { identifier: via.identifier, targetType: origin },
			});
	};
	const module = ownRecordValue(doc.modules, uuid);
	const form = ownRecordValue(doc.forms, uuid);
	let entity: ExpressionCarrierRef["entity"];
	if (module !== undefined) {
		entity = "module";
		const parent =
			module.parentCaseModuleUuid === undefined
				? undefined
				: ownRecordValue(doc.modules, module.parentCaseModuleUuid)?.caseType;
		if (module.caseType !== undefined && parent !== undefined)
			edges.push({
				origin: module.caseType,
				edge: {
					identifier: parentSelectionIndex(doc, uuid, module.caseType, parent),
					targetType: parent,
					...(module.heldKind !== "advanced" && {
						relationship: "child" as const,
					}),
				},
				written: true,
			});
		for (const column of module.caseListConfig?.columns ?? [])
			if (column.kind !== "calculated" && column.via !== undefined)
				steps(module.caseType, column.via);
		for (const input of module.caseListConfig?.searchInputs ?? [])
			if (input.kind === "simple") path(module.caseType, input.via);
	} else if (form !== undefined) {
		entity = "form";
		edges.push(...caseChoiceRelations(entrySelectionSettings(form)));
		let entries: ReturnType<typeof caseEntryTypes> | undefined;
		for (const { operation, declared, types } of caseOperationsWithLinkTypes(
			doc,
			uuid,
			moduleCaseType,
			directTargetTypes,
		)) {
			// A later read sees the type left by the last guard. A write
			// through an index still runs at the main block's own position.
			for (const link of operation.links ?? []) {
				if (link.target === null || link.targetType === "") continue;
				for (const origin of types)
					edges.push({
						origin,
						written: true,
						edge: {
							identifier: link.identifier,
							targetType: link.targetType,
							relationship: link.relationship,
						},
					});
			}
			for (const write of operation.writes ?? []) {
				if (write.via === undefined) continue;
				// A shared entry can start this walk at a replacement
				// selection. Its guard runs after the property write.
				entries ??= caseEntryTypes(doc, uuid);
				const starts =
					operation.retype === undefined
						? entries.get(operation.uuid)
						: undefined;
				for (const start of starts ?? [operation.retype ?? declared])
					steps(start, write.via);
			}
		}
	} else if (ownRecordValue(doc.fields, uuid) !== undefined) {
		entity = "field";
	} else return edges;
	for (const slot of expressionSlotValues(doc, { entity, uuid }))
		walkExpression(slot.expression, {
			visitTerm(term) {
				if (term.kind === "prop") path(term.caseType, term.via);
			},
		});
	return edges;
}

/** Operation identities are scoped to their form. */
export type DirectTargetTypesByForm = ReadonlyMap<
	Uuid,
	ReadonlyMap<Uuid, ReadonlySet<string>>
>;

function visitAppRelations(
	doc: BlueprintDoc,
	visit: (one: OwnedRelation) => void,
	directTargetTypes?: DirectTargetTypesByForm,
): void {
	const ownerOf = firstModulesListingForms(doc.formOrder);
	function formType(uuid: string) {
		const owner = ownerOf(uuid);
		return owner === undefined
			? undefined
			: ownRecordValue(doc.modules, owner)?.caseType;
	}
	for (const owners of [doc.modules, doc.forms, doc.fields])
		for (const uuid of Object.keys(owners))
			for (const one of carrierCaseRelations(
				doc,
				uuid as Uuid,
				formType(uuid),
				directTargetTypes?.get(uuid as Uuid),
			))
				visit(one);
}

/** Every case link the app declares or writes, by origin type: a whole-app
 * walk, one answer per document (`answers.ts`). The catalog comes back
 * sealed (`CaseRelationCatalog.seal`), since the table does not freeze a
 * class instance and every asker shares it. */
export const appCaseRelationCatalog: (
	doc: BlueprintDoc,
) => ReadonlyCaseRelationCatalog = documentAnswer(
	"app case relation catalog",
	(doc) => {
		const graph = new CaseRelationCatalog(doc.caseTypes ?? []);
		visitAppRelations(doc, ({ origin, edge }) => graph.note(origin, edge));
		return graph.seal();
	},
);

/** Earlier readings copied a Save to Case link onto the types receiving
 * property writes, even when a later guard moved the case to another type.
 * There is no provenance on a stored relation. Recognize only the exact
 * earlier set of copies. Once a new owner has the link, a declaration on
 * the former owner is independent and must survive an HQ edit. */
function declarationsForReadBack(
	doc: BlueprintDoc,
	directTargetTypes: DirectTargetTypesByForm | undefined,
): CaseRelationCatalog {
	const stored = new CaseRelationCatalog(doc.caseTypes ?? []);
	let copies: CaseRelationCatalog | undefined;
	let declared: Set<string> | undefined;
	for (const form of Object.values(doc.forms)) {
		for (const operation of form.caseOperations ?? []) {
			if (
				(operation.action !== "create" && operation.action !== "update") ||
				operation.placement?.kind !== "save-to-case" ||
				!operation.links?.length ||
				operation.links.some((link) => link.nativeIndex !== undefined) ||
				(fixedRetypeGuardType(operation) === undefined &&
					savedSkippedGuardType(operation) === undefined &&
					guardTypeExpressionOf(operation) === undefined)
			)
				continue;
			const initial =
				directTargetTypes?.get(form.uuid)?.get(operation.uuid) ??
				operation.caseType;
			const before = possibleCaseOperationWriteTypes(operation, initial);
			const after = possibleCaseOperationResultTypes(operation, initial);
			if (!before || !after) continue;
			const former = [...before].filter((name) => !after.has(name));
			const added = [...after].filter((name) => !before.has(name));
			if (!former.length || !added.length) continue;
			declared ??= new Set(doc.caseTypes?.map((type) => type.name));
			if (!added.every((name) => declared?.has(name))) continue;
			for (const link of operation.links) {
				if (link.target === null || link.targetType === "") continue;
				const copied = (name: string) =>
					stored
						.edges(name, link.identifier)
						.some((edge) => compareCaseRelations(edge, link) === 0);
				if (![...before].every(copied) || added.some(copied)) continue;
				copies ??= new CaseRelationCatalog([]);
				for (const origin of former) copies.note(origin, link);
			}
		}
	}
	if (!copies) return stored;
	const retained = new CaseRelationCatalog([]);
	for (const type of doc.caseTypes ?? [])
		for (const edge of declaredCaseRelations(type)) {
			const old = copies.edges(type.name, edge.identifier);
			if (!old.some((copy) => compareCaseRelations(copy, edge) === 0))
				retained.note(type.name, edge);
		}
	return retained;
}

/** HQ supplies the current targets of its own link writers and parent menus.
 * Carry only the destinations that the prior app could not tell HQ. This
 * also removes a prior catalog copy of a writer that has since disappeared. */
export function caseRelationsForReadBack(
	doc: BlueprintDoc,
	directTargetTypes?: DirectTargetTypesByForm,
): CaseRelationCatalog {
	const incoming = new CaseRelationCatalog([]);
	const retained = declarationsForReadBack(doc, directTargetTypes);
	visitAppRelations(
		doc,
		({ origin, edge, written }) => {
			if (written) incoming.note(origin, edge);
			else retained.note(origin, edge);
		},
		directTargetTypes,
	);
	const result = new CaseRelationCatalog([]);
	for (const type of doc.caseTypes ?? []) {
		for (const edge of retained.edges(type.name)) {
			const sent = incoming.edges(type.name, edge.identifier);
			if (
				!sent.some(
					(one) =>
						one.targetType === edge.targetType &&
						(edge.relationship === undefined ||
							one.relationship === edge.relationship),
				)
			)
				result.note(type.name, edge);
		}
	}
	return result;
}

/** The app's case types, each with the links its forms write folded into
 * its relation fields. One answer per document (`answers.ts`). */
export const caseTypesWithRelations: (
	doc: BlueprintDoc,
) => readonly CaseType[] = documentAnswer(
	"case types with relations",
	(doc): CaseType[] => {
		const graph = appCaseRelationCatalog(doc);
		return (doc.caseTypes ?? []).map((type) => {
			const { parent_type, relationship, relations, ...rest } = type;
			const derived = relationMetadata(graph.edges(type.name));
			// The absent relationship on an old default parent already means child.
			if (
				parent_type !== undefined &&
				derived.parent_type === parent_type &&
				relationship === undefined &&
				derived.relationship === "child"
			)
				delete derived.relationship;
			return { ...rest, ...derived };
		});
	},
);

/** A default parent can come from the app's writers. The XForm and
 * its shared entries must use the same catalog as expression inference.
 * It is `caseTypesWithRelations`, one answer per document, so one document
 * supplies every form read. */
export function formReadCaseTypes(doc: BlueprintDoc): readonly CaseType[] {
	if (!doc.caseTypes?.length) return [];
	return caseTypesWithRelations(doc);
}
