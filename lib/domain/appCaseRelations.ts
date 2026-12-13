import { menuEmittedAdvanced } from "./advancedEntryDatums";
import { advancedMenuChainIndex } from "./advancedModule";
import type { BlueprintDoc, PersistableDoc } from "./blueprint";
import {
	type CaseRelation,
	CaseRelationCatalog,
	relationMetadata,
} from "./caseRelations";
import { caseOperationLinkTypes } from "./caseTypeFormula";
import type { RelationPath, RelationStep } from "./expression/types";
import { walkExpression } from "./expression/walk";
import { entrySelectionSettings } from "./formEntryCases";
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
export function carrierCaseRelations(
	doc: PersistableDoc,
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
					identifier: parentSelectionIndex(
						doc as BlueprintDoc,
						uuid,
						module.caseType,
						parent,
					),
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
		for (const operation of form.caseOperations ?? []) {
			const initial =
				operation.action === "own" ? moduleCaseType : operation.caseType;
			// A later read sees the type left by the last guard. A write
			// through an index still runs at the main block's own position.
			if (initial !== undefined && operation.links?.length) {
				const origins = caseOperationLinkTypes(
					operation,
					directTargetTypes?.get(operation.uuid) ?? initial,
				);
				for (const link of operation.links) {
					if (link.target === null) continue;
					for (const origin of origins)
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
			}
			for (const write of operation.writes ?? [])
				if (write.via !== undefined)
					steps(operation.retype ?? initial, write.via);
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
	doc: PersistableDoc,
	visit: (one: OwnedRelation) => void,
	directTargetTypes?: DirectTargetTypesByForm,
): void {
	const formTypes = new Map<string, string | undefined>();
	for (const [module, forms] of Object.entries(doc.formOrder))
		for (const form of forms)
			if (!formTypes.has(form))
				formTypes.set(form, ownRecordValue(doc.modules, module)?.caseType);
	for (const owners of [doc.modules, doc.forms, doc.fields])
		for (const uuid of Object.keys(owners))
			for (const one of carrierCaseRelations(
				doc,
				uuid as Uuid,
				formTypes.get(uuid),
				directTargetTypes?.get(uuid as Uuid),
			))
				visit(one);
}

export function appCaseRelationCatalog(
	doc: PersistableDoc,
): CaseRelationCatalog {
	const graph = new CaseRelationCatalog(doc.caseTypes ?? []);
	visitAppRelations(doc, ({ origin, edge }) => graph.note(origin, edge));
	return graph;
}

/** HQ supplies the current targets of its own link writers and parent menus.
 * Carry only the destinations that the prior app could not tell HQ. This
 * also removes a prior catalog copy of a writer that has since disappeared. */
export function caseRelationsForReadBack(
	doc: PersistableDoc,
	directTargetTypes?: DirectTargetTypesByForm,
): CaseRelationCatalog {
	const incoming = new CaseRelationCatalog([]);
	const retained = new CaseRelationCatalog(doc.caseTypes ?? []);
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

export function caseTypesWithRelations(doc: PersistableDoc) {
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
}
