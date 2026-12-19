import type { Draft } from "immer";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import type { CaseType, PropertyColumn, Uuid } from "@/lib/domain";
import {
	type Automation,
	type AutomationContent,
	type AutomationMessageTemplate,
	type BlueprintDoc,
	type BlueprintDocShape,
	CASE_SCALAR_PROPERTY_NAMES,
	casePropertyOptionTranslationUnitId,
	caseTypeIn,
	caseWriteKeyOf,
	mapCasePropertiesInProse,
	materializableCaseTypes,
	menuRecordTypes,
	sameCaseWriteKey,
	snapshotTranslationUnits,
	type TranslationUnit,
	translationUnitsById,
} from "@/lib/domain";
import { caseTypesWithRelations } from "@/lib/domain/appCaseRelations";
import { followsRestoredWritePath } from "@/lib/domain/caseWriteViews";
import {
	columnPropertyScope,
	nameAfterReachedPropertyRename,
} from "@/lib/domain/columnRelation";
import { columnCaseScopes } from "@/lib/domain/expression/detailRowScope";
import {
	type CaseEffectPropertyNameResolver,
	mapCasePropertiesInExpression,
} from "@/lib/domain/expression/rewrite";
import { formNodeKey } from "@/lib/domain/expression/types";
import { walkExpressionTerms } from "@/lib/domain/expression/walk";
import { openingAssignmentPropertyType } from "@/lib/domain/formOpeningAssignments";
import { generatedWordingId } from "@/lib/domain/generatedWording";
import { menuWithInheritedCaseSettings } from "@/lib/domain/listedForms";
import {
	makeTranslationUnitId,
	type TranslationEntry,
	translationSourceFingerprintsEqual,
	translationUnitIdSegments,
} from "@/lib/domain/localization";
import { expressionSlotValues } from "@/lib/domain/referenceSlots";
import { settledCopyOf } from "@/lib/domain/settled";
import {
	hasRestoredCaseFallback,
	RESTORED_CASE_ATTRIBUTE_FALLBACKS,
} from "@/lib/domain/standardCaseProperties";
import {
	moduleCaseProperties,
	unplacedTileOrigins,
} from "./moduleCaseProperties";
import {
	renamedCaseOperationProperty,
	rewriteFieldReferenceSlots,
	rewriteFormReferenceSlots,
	rewriteModuleCaseRefs,
} from "./mutations/referenceRewrites";
import type { Mutation } from "./types";

const COMPARISON_SENTINEL = "\0case-property\0";

export type CasePropertyRenamePlanIssueReason =
	| "self-rename"
	| "duplicate-source"
	| "duplicate-destination"
	| "standard-scalar-property"
	| "source-missing"
	| "occupied-destination"
	| "related-read-changes-meaning"
	| "restored-read-changes-meaning"
	| "incompatible-property-name"
	| "shared-write-changes-meaning"
	| "earlier-reference-scope"
	| "shared-menu-property";

export interface CasePropertyRenamePlanIssue {
	readonly mutationIndex: 0;
	readonly renameIndex: number;
	readonly caseType: string;
	readonly from: string;
	readonly to: string;
	readonly reason: CasePropertyRenamePlanIssueReason;
	readonly dependent?: string;
	readonly linkedProperty?: string;
}

/** The same repair reaches the rename review and an undo refused by the gate. */
export function casePropertyRenameMessage(
	issue: CasePropertyRenamePlanIssue,
): string {
	switch (issue.reason) {
		case "self-rename":
			return "Choose a different new name.";
		case "duplicate-source":
			return "Each property can appear once in this rename.";
		case "duplicate-destination":
			return "Two properties cannot end with the same name.";
		case "standard-scalar-property":
			return "Nova-managed case properties cannot be renamed.";
		case "incompatible-property-name":
			return `A setting that uses “${issue.from}” can’t use the name “${issue.to}”. You can change that setting first or choose another name.`;
		case "source-missing":
			return "This property is no longer in the app. Refresh the list.";
		case "earlier-reference-scope":
			return "This edit came from an earlier version of Nova. You can reload the app and rename the property again.";
		case "shared-write-changes-meaning":
			return `A linked write in ${issue.dependent} saves “${issue.linkedProperty}” on whichever case the link reaches. You can review that write first.`;
		case "related-read-changes-meaning":
			return `This would change ${issue.dependent}. You can review which related cases it reads first.`;
		case "restored-read-changes-meaning":
			return `“${issue.dependent}” reads “${issue.linkedProperty}” across case types. This rename could change which values it finds. You can review that setting first.`;
		case "shared-menu-property":
			if (issue.dependent)
				return `This rename could change which value ${issue.dependent} shows. You can add the field back in Results or Details first.`;
			return `Renaming “${issue.from}” to “${issue.to}” would change what a menu reads across record types. You can review the menu field or choose another name.`;
		case "occupied-destination":
			return `“${issue.to}” already exists. Add it as another property to rename so no data is overwritten.`;
	}
}

export class CasePropertyRenamePlanError extends Error {
	constructor(readonly issue: CasePropertyRenamePlanIssue) {
		super(
			issue.reason === "restored-read-changes-meaning"
				? casePropertyRenameMessage(issue)
				: issue.reason === "shared-write-changes-meaning"
					? `A linked write in ${issue.dependent} saves ${issue.linkedProperty} on whichever case the link reaches. Review that write before renaming the property.`
					: issue.dependent
						? `Renaming ${issue.from} would change ${issue.dependent}. Choose which linked cases it should read before renaming the property.`
						: `The case-property rename does not define one lossless partial bijection (${issue.reason}).`,
		);
		this.name = "CasePropertyRenamePlanError";
	}
}

export interface CasePropertyRenamePlanEntry {
	readonly caseType: string;
	readonly from: string;
	readonly to: string;
}

export interface CasePropertyRenamePlan {
	readonly entries: readonly CasePropertyRenamePlanEntry[];
	readonly referenceScope: "original" | "all";
}

export type RenameCasePropertiesMutation = Extract<
	Mutation,
	{ kind: "renameCaseProperties" }
>;

function pairKey(caseType: string, property: string): string {
	return `${caseType}\0${property}`;
}

function issue(
	entry: CasePropertyRenamePlanEntry,
	renameIndex: number,
	reason: CasePropertyRenamePlanIssueReason,
): { readonly ok: false; readonly issue: CasePropertyRenamePlanIssue } {
	return {
		ok: false,
		issue: {
			mutationIndex: 0,
			renameIndex,
			caseType: entry.caseType,
			from: entry.from,
			to: entry.to,
			reason,
		},
	};
}

/**
 * Validate the explicit app-wide rename against the batch-start Blueprint.
 *
 * The command is the only mutation of its batch, at wire admission and in
 * `appliedBatch` itself, so the batch-start Blueprint is the document just
 * before it. This planner proves the remaining document-local facts: the
 * relation is a lossless partial bijection over materializable JSON
 * properties, and an occupied destination moves away in the same relation. Authoritative row and parked-value
 * vacancy is re-proved inside the persistence transaction.
 */
export function casePropertyRenameRelation(
	doc: BlueprintDoc,
	mutation: RenameCasePropertiesMutation,
) {
	const sources = new Map<string, number>();
	const firstChangeByName = new Map<string, number>();
	const destinations = new Map<string, number>();
	for (const [renameIndex, entry] of mutation.renames.entries()) {
		if (entry.from === entry.to)
			return issue(entry, renameIndex, "self-rename");
		if (
			CASE_SCALAR_PROPERTY_NAMES.has(entry.from) ||
			CASE_SCALAR_PROPERTY_NAMES.has(entry.to)
		) {
			return issue(entry, renameIndex, "standard-scalar-property");
		}
		const sourceKey = pairKey(entry.caseType, entry.from);
		if (sources.has(sourceKey)) {
			return issue(entry, renameIndex, "duplicate-source");
		}
		sources.set(sourceKey, renameIndex);
		for (const name of [entry.from, entry.to])
			if (!firstChangeByName.has(name))
				firstChangeByName.set(name, renameIndex);
		const destinationKey = pairKey(entry.caseType, entry.to);
		if (destinations.has(destinationKey)) {
			return issue(entry, renameIndex, "duplicate-destination");
		}
		destinations.set(destinationKey, renameIndex);
	}

	const existingProperties = new Set<string>();
	for (const caseType of materializableCaseTypes(doc)) {
		for (const property of caseType.properties) {
			existingProperties.add(pairKey(caseType.name, property.name));
		}
	}
	for (const [renameIndex, entry] of mutation.renames.entries()) {
		const sourceKey = pairKey(entry.caseType, entry.from);
		if (!existingProperties.has(sourceKey)) {
			return issue(entry, renameIndex, "source-missing");
		}
		const destinationKey = pairKey(entry.caseType, entry.to);
		if (
			existingProperties.has(destinationKey) &&
			!sources.has(destinationKey)
		) {
			return issue(entry, renameIndex, "occupied-destination");
		}
	}

	const plan: CasePropertyRenamePlan = {
		referenceScope: mutation.referenceScope ?? "original",
		entries: mutation.renames
			.map(({ caseType, from, to }) => ({ caseType, from, to }))
			.toSorted(
				(a, b) =>
					a.caseType.localeCompare(b.caseType) ||
					a.from.localeCompare(b.from) ||
					a.to.localeCompare(b.to),
			),
	};
	return {
		ok: true as const,
		plan,
		sources,
		destinations,
		firstChangeByName,
		existingProperties,
	};
}

/** Only a new edit (including Undo) has to satisfy today's dependency
 * checks. Reconstructing a saved batch still requires a bijection. */
export function planCasePropertyRenames(
	doc: BlueprintDoc,
	mutation: RenameCasePropertiesMutation,
):
	| { readonly ok: true; readonly plan: CasePropertyRenamePlan }
	| { readonly ok: false; readonly issue: CasePropertyRenamePlanIssue } {
	const relation = casePropertyRenameRelation(doc, mutation);
	if (!relation.ok) return relation;
	if (!mutation.referenceScope)
		return issue(mutation.renames[0], 0, "earlier-reference-scope");
	const { plan, sources, destinations, firstChangeByName, existingProperties } =
		relation;
	const relations = caseTypesWithRelations(doc);
	// A literal child of a restored row can belong to any case type,
	// including one outside the catalog. Moving either endpoint would
	// drop a value or fill a previously blank read. Two optional metadata
	// attributes also depend on properties, including their legacy aliases.
	const restoredRead = (
		name: string,
		dependent: string,
	): CasePropertyRenamePlanIssue | undefined => {
		const index = firstChangeByName.get(name);
		if (index === undefined) return undefined;
		return {
			...issue(mutation.renames[index], index, "restored-read-changes-meaning")
				.issue,
			dependent,
			linkedProperty: name,
		};
	};
	const newName = (type: string, field: string) => {
		const index = sources.get(pairKey(type, field));
		return index === undefined ? undefined : mutation.renames[index]?.to;
	};
	// A read of a missing property must stay blank. If the name is
	// moving away too, the reference follows its source (including swaps).
	const captured = (types: readonly string[], field: string) => {
		for (const type of types) {
			const key = pairKey(type, field);
			if (!sources.has(key) && destinations.has(key))
				return destinations.get(key);
		}
		return undefined;
	};
	const affected = (
		column: Pick<PropertyColumn, "via" | "field">,
		origin: string,
		dependent: string,
	): CasePropertyRenamePlanIssue | undefined => {
		const scope = columnPropertyScope(column, origin, relations);
		// An open link can reach both a property known only through a
		// write and older cases whose property name cannot change.
		let index = scope.open
			? firstChangeByName.get(column.field)
			: captured(scope.types, column.field);
		if (
			index === undefined &&
			!scope.open &&
			nameAfterReachedPropertyRename(column.field, scope, newName).conflict
		) {
			for (const type of scope.types) {
				index = sources.get(pairKey(type, column.field));
				if (index !== undefined) break;
			}
		}
		if (index === undefined) return undefined;
		return {
			...issue(mutation.renames[index], index, "related-read-changes-meaning")
				.issue,
			dependent,
		};
	};
	for (const module of Object.values(doc.modules)) {
		const listing = menuWithInheritedCaseSettings(doc, module.uuid, module);
		if (!listing?.caseType) continue;
		const results = menuRecordTypes(listing.caseType, listing.caseListConfig);
		for (const col of module.caseListConfig?.columns ?? []) {
			if (col.kind === "calculated" || col.readFrom) continue;
			if (col.via) {
				// A records tab starts the walk at its own row. A shared menu
				// starts Results at the case supplied by its source menu.
				for (const origin of columnCaseScopes(doc, module, col, results)) {
					const conflict = affected(
						col,
						origin,
						`the ${col.via.map((step) => step.identifier).join(" → ")} → ${col.field} column in ${module.name}`,
					);
					if (conflict !== undefined) return { ok: false, issue: conflict };
				}
			}

			if (!firstChangeByName.has(col.field)) continue;
			const possible = unplacedTileOrigins(doc, module, col, results);
			if (!possible) continue;
			const scopes = possible.map((origin) =>
				columnPropertyScope(col, origin, relations),
			);
			const types = scopes
				.flatMap((scope) => scope.types)
				.filter((owner) => existingProperties.has(pairKey(owner, col.field)));
			const open = scopes.some((scope) => scope.open);
			const projected = nameAfterReachedPropertyRename(
				col.field,
				{ types, open },
				newName,
			);
			if (!open && !projected.conflict) continue;
			const index = open
				? firstChangeByName.get(col.field)
				: types
						.map((type) => sources.get(pairKey(type, col.field)))
						.find((i) => i !== undefined);
			if (index === undefined) continue;
			const entry = mutation.renames[index];
			return {
				ok: false,
				issue: {
					...issue(entry, index, "shared-menu-property").issue,
					dependent: `“${col.header || col.field}” in “${module.name}”`,
				},
			};
		}
	}
	for (const form of Object.values(doc.forms)) {
		for (const op of form.caseOperations ?? []) {
			for (const write of op.writes ?? []) {
				if (!followsRestoredWritePath(write)) continue;
				// HQ follows a restored link even to a case outside the
				// catalog. Its literal write cannot follow either move.
				const i = firstChangeByName.get(write.property);
				if (i !== undefined)
					return {
						ok: false,
						issue: {
							...issue(mutation.renames[i], i, "shared-write-changes-meaning")
								.issue,
							dependent: form.name,
							linkedProperty: write.property,
						},
					};
			}
		}
	}
	for (const [entity, owners] of [
		["field", doc.fields],
		["form", doc.forms],
		["module", doc.modules],
	] as const) {
		for (const [id, owner] of Object.entries(owners)) {
			if (
				"optionsSource" in owner &&
				owner.optionsSource.kind === "available-cases"
			) {
				const source = owner.optionsSource;
				for (const name of [
					source.labelProperty,
					source.sortProperty,
					source.propertyMatch?.property,
					source.propertyMatch?.alternateProperty,
				]) {
					if (name === undefined) continue;
					const conflict = restoredRead(name, owner.id);
					if (conflict) return { ok: false, issue: conflict };
				}
			}
			for (const slot of expressionSlotValues(doc, {
				entity,
				uuid: id as Uuid,
			})) {
				let conflict: CasePropertyRenamePlanIssue | undefined;
				walkExpressionTerms(slot.expression, (term) => {
					if (!conflict && term.kind === "restored-property") {
						const dependent = "name" in owner ? owner.name : owner.id;
						if (!term.attribute) conflict = restoredRead(term.name, dependent);
						else if (hasRestoredCaseFallback(term.name))
							conflict =
								restoredRead(term.name, dependent) ??
								restoredRead(
									RESTORED_CASE_ATTRIBUTE_FALLBACKS[term.name],
									dependent,
								);
					}
					if (
						!conflict &&
						term.kind === "prop" &&
						term.readReached &&
						term.caseType !== undefined &&
						term.via?.kind === "ancestor"
					)
						conflict = affected(
							{ field: term.property, via: term.via.via },
							term.caseType,
							`the ${term.property} read in ${"name" in owner ? owner.name : owner.id}`,
						);
				});
				if (conflict !== undefined) return { ok: false, issue: conflict };
			}
		}
	}
	for (const menu of Object.values(doc.modules)) {
		for (const property of moduleCaseProperties(doc, menu)) {
			const capture = captured(property.types, property.name);
			if (capture !== undefined)
				return issue(
					mutation.renames[capture],
					capture,
					"shared-menu-property",
				);
			if (property.types.length < 2) continue;
			const indexes = property.types.map((type) =>
				sources.get(pairKey(type, property.name)),
			);
			const first = indexes.find((index) => index !== undefined);
			if (
				first !== undefined &&
				indexes.some(
					(index) =>
						index === undefined ||
						mutation.renames[index].to !== mutation.renames[first].to,
				)
			) {
				return issue(mutation.renames[first], first, "shared-menu-property");
			}
		}
	}

	return { ok: true, plan };
}

/**
 * Build the exact inverse command for undo history: the inverse relation,
 * and each write whose reading's mark (`CaseOperationWrite.reservedName`)
 * `mutation` dropped on its way from `before` to `after`
 * (`mutations/referenceRewrites.ts` drops it from a held write the rename
 * renames), named by its key in `before`, which is its key once the inverse
 * has renamed it back. The mark is no editor's to state, so the inverse
 * carries it, and the undo leaves the write as the reading held it. A write
 * keeps its place in its operation across a rename, so it is found by its
 * operation and position.
 */
export function invertCasePropertyRenameMutation(
	mutation: RenameCasePropertiesMutation,
	before: BlueprintDoc,
	after: BlueprintDoc,
): RenameCasePropertiesMutation {
	const reservedNameWrites: NonNullable<
		RenameCasePropertiesMutation["reservedNameWrites"]
	>[number][] = [];
	for (const [formUuid, form] of Object.entries(before.forms)) {
		for (const operation of form.caseOperations ?? []) {
			const writes = operation.writes ?? [];
			if (!writes.some((write) => write.reservedName)) continue;
			const later = after.forms[formUuid]?.caseOperations?.find(
				({ uuid }) => uuid === operation.uuid,
			)?.writes;
			for (const [index, write] of writes.entries()) {
				if (!write.reservedName) continue;
				const now = later?.[index];
				if (now === undefined || now.reservedName) continue;
				reservedNameWrites.push({
					formUuid: form.uuid,
					operationUuid: operation.uuid,
					key: caseWriteKeyOf(write),
					...(write.reservedName === "lookup" && { lookup: true as const }),
				});
			}
		}
	}
	return {
		kind: "renameCaseProperties",
		referenceScope: "all",
		renames: mutation.renames.map(({ caseType, from, to }) => ({
			caseType,
			from: to,
			to: from,
		})),
		...(reservedNameWrites.length > 0 && { reservedNameWrites }),
	};
}

/** The write `entry` names in `doc`, if its form and operation hold one. */
function reservedNameWriteOf(
	doc: BlueprintDocShape,
	entry: NonNullable<
		RenameCasePropertiesMutation["reservedNameWrites"]
	>[number],
) {
	return doc.forms[entry.formUuid]?.caseOperations
		?.find(({ uuid }) => uuid === entry.operationUuid)
		?.writes?.find((write) =>
			sameCaseWriteKey(caseWriteKeyOf(write), entry.key),
		);
}

/**
 * Give each write `mutation.reservedNameWrites` names the reading's mark,
 * once the rename has given every write its new key. Only the inverse an
 * undo records names any (`invertCasePropertyRenameMutation`). History
 * outlives the writes it names: a co-member's or the chat agent's edit may
 * have removed a named write, its case change or its form since the rename,
 * and an entry naming no write is nothing to restore, so the undo still
 * renames back what remains. A mark given to a write that turns out not to
 * need it goes in the same batch (`mutations/index.ts::caseWriteMarkClosing`).
 */
export function applyReservedNameWrites(
	draft: Draft<BlueprintDocShape>,
	mutation: RenameCasePropertiesMutation,
): void {
	for (const entry of mutation.reservedNameWrites ?? []) {
		const write = reservedNameWriteOf(draft, entry);
		if (write !== undefined)
			write.reservedName = entry.lookup ? "lookup" : true;
	}
}

/**
 * Apply a planned relation exactly once to every batch-start typed carrier.
 *
 * Every walker reads each leaf once, so chains, swaps, and cycles expose no
 * intermediate spelling. Field ids are form-node names and are never changed;
 * an operation's write keys and every typed read of the property, a field's
 * `form-case` default included, follow the global rename.
 */
export function applyCasePropertyRenamePlan(
	draft: Draft<BlueprintDocShape>,
	plan: CasePropertyRenamePlan,
	before: BlueprintDoc,
): void {
	const destinationBySource = new Map(
		plan.entries.map((entry) => [
			pairKey(entry.caseType, entry.from),
			entry.to,
		]),
	);
	const resolve = (caseType: string, property: string): string | undefined =>
		destinationBySource.get(pairKey(caseType, property));
	rewriteCasePropertyCarriers(draft, resolve, before, plan.referenceScope);
}

/** A column output keeps its column and role, but its slot identifies
 * the option. When the column is hidden the saved override may be the
 * only unit in the inventory, so read its base identity directly. */
function renamedOptionUnit(
	unit: TranslationUnit,
	resolve: (caseType: string, property: string) => string | undefined,
): string {
	const { owner, generated } = unit;
	if (owner.kind === "case-property-option") {
		const name = resolve(owner.caseType, owner.property);
		if (name === undefined) return unit.id;
		return casePropertyOptionTranslationUnitId(
			owner.caseType,
			name,
			owner.value,
			owner.occurrence,
		);
	}
	if (owner.kind !== "case-list-column" || !generated?.base) return unit.id;
	const parts = translationUnitIdSegments(generated.base);
	if (parts?.[0] !== "case-property-option") return unit.id;
	const [kind, type, property, ...option] = parts;
	const name = resolve(type, property);
	if (name === undefined) return unit.id;
	return generatedWordingId(
		owner.columnUuid,
		generated.role,
		makeTranslationUnitId(kind, type, name, ...option),
	);
}

/**
 * Rewrite every carrier of `doc` that names a property `resolve` renames.
 *
 * Every fact the rewrite reads (the relation catalog, each write's case,
 * each menu's property owners, the translation units the old names own) is
 * read from `before`, the document as it stood before the rename, which the
 * rewrite does not touch: settled, its answers are derived once and kept.
 * `doc` is only written to. Only the translation units the new names own are
 * read after the rewrite, from one settled copy of `doc` as it then stands.
 */
export function rewriteCasePropertyCarriers(
	doc: BlueprintDocShape,
	resolve: (caseType: string, property: string) => string | undefined,
	before: BlueprintDoc,
	mode: "all" | "original" | "project-names" = "all",
): void {
	const relationTypes = caseTypesWithRelations(before);
	// Snapshot the written names before rewriting any slot. A formula and
	// its bind follow the same write, even during a simultaneous rename.
	const caseEffectRenames = new Map<string, string>();
	for (const [module, formUuids] of Object.entries(before.formOrder)) {
		for (const formUuid of formUuids) {
			const form = before.forms[formUuid];
			if (form === undefined) continue;
			for (const operation of form.caseOperations ?? []) {
				for (const write of operation.writes ?? []) {
					const renamed = renamedCaseOperationProperty(form, operation, write, {
						doc: before,
						caseTypes: relationTypes,
						moduleCaseType: before.modules[module]?.caseType,
						resolveCaseProperty: resolve,
					});
					if (renamed === write.property) continue;
					caseEffectRenames.set(
						formNodeKey({
							kind: "form-case-effect",
							operation: operation.uuid,
							via: write.via?.map(({ identifier }) => identifier),
							facet: { role: "property", name: write.property },
						}),
						renamed,
					);
				}
			}
		}
	}
	const resolveCaseEffect: CaseEffectPropertyNameResolver | undefined =
		caseEffectRenames.size === 0
			? undefined
			: (node) => caseEffectRenames.get(formNodeKey(node));
	for (const field of Object.values(doc.fields)) {
		rewriteFieldReferenceSlots(field, {
			resolveCaseProperty: resolve,
			resolveCaseEffect,
			caseTypes: relationTypes,
		});
	}
	for (const [moduleUuid, formUuids] of Object.entries(doc.formOrder)) {
		const moduleCaseType = before.modules[moduleUuid]?.caseType;
		for (const formUuid of formUuids) {
			const form = doc.forms[formUuid];
			if (form === undefined) continue;
			for (const assignment of form.openingAssignments ?? []) {
				const type = openingAssignmentPropertyType(
					before,
					form.uuid,
					assignment,
				);
				const renamed = type && resolve(type, assignment.property);
				if (renamed) assignment.property = renamed;
			}
			rewriteFormReferenceSlots(form, {
				doc: before,
				resolveCaseProperty: resolve,
				resolveCaseEffect,
				caseTypes: relationTypes,
				...(moduleCaseType !== undefined && { moduleCaseType }),
			});
		}
	}
	// Earlier batches used only declared links outside forms. A form
	// can also supply a link. New batches follow it wherever it is read.
	const readRelations = () => relationTypes;
	const original = mode === "original";
	const expressionTypes = original ? (before.caseTypes ?? []) : relationTypes;
	for (const module of Object.values(doc.modules)) {
		rewriteModuleCaseRefs(module, resolve, before, readRelations, original);
	}
	for (const automation of Object.values(doc.automations ?? {})) {
		rewriteAutomationCaseProperties(() => expressionTypes, automation, resolve);
	}
	for (const caseType of doc.caseTypes ?? []) {
		for (const property of caseType.properties) {
			mapCasePropertiesInProse(property.label, resolve);
			if (property.hint !== undefined) {
				mapCasePropertiesInProse(property.hint, resolve);
			}
			for (const option of property.options ?? []) {
				mapCasePropertiesInProse(option.label, resolve);
			}
			const destination = resolve(caseType.name, property.name);
			if (destination !== undefined) property.name = destination;
		}
	}
	const localization = doc.localization;
	if (!localization) return;
	const targets = Object.values(localization.translations);
	const languages = original
		? targets
		: [...targets, localization.generatedSourceWording];
	if (!languages.some((entries) => entries && Object.keys(entries).length))
		return;
	// The impact projection needs stable paths to compare the typed leaves.
	// Its sentinel is not a rename and must not change keys or fingerprints.
	const units =
		mode !== "project-names" ? snapshotTranslationUnits(before) : undefined;
	// Unmarked commands only moved the catalog option itself. They read
	// fingerprints before they moved any of the language entries.
	const earlierUnits = original
		? translationUnitsById(settledCopyOf(doc))
		: undefined;
	const previous = new Map<string, TranslationUnit>();
	for (const translations of languages) {
		if (!translations) continue;
		// All sources move before any destination is filled, including swaps.
		const moved = new Map<string, TranslationEntry>();
		for (const [id, entry] of Object.entries(translations)) {
			const unit = units?.get(id);
			if (original && !unit) continue;
			for (const value of [entry.value, entry.workerFallback?.value]) {
				if (!value || typeof value === "string") continue;
				mapCasePropertiesInProse(value, resolve, (expression) =>
					mapCasePropertiesInExpression(
						expression,
						resolve,
						expressionTypes,
						resolveCaseEffect,
					),
				);
			}
			if (!unit || (original && unit.owner.kind !== "case-property-option"))
				continue;
			const destination = renamedOptionUnit(unit, resolve);
			if (destination === id) continue;
			previous.set(destination, unit);
			moved.set(destination, entry);
			delete translations[id];
		}
		for (const [id, entry] of moved) translations[id] = entry;
	}
	if (!units || !targets.length) return;
	// A customized original supplies the target fingerprint. A dormant
	// output exists only while its saved key is present in this inventory.
	const after = earlierUnits ?? translationUnitsById(settledCopyOf(doc));
	for (const translations of targets) {
		for (const [id, entry] of Object.entries(translations)) {
			const oldUnit = previous.get(id) ?? units.get(id);
			const newUnit = after.get(id);
			if (!oldUnit || !newUnit) continue;
			for (const saved of [entry, entry.workerFallback]) {
				if (
					saved &&
					saved.sourceFingerprint !== newUnit.sourceFingerprint &&
					translationSourceFingerprintsEqual(
						saved.sourceFingerprint,
						oldUnit.sourceFingerprint,
					)
				) {
					saved.sourceFingerprint = newUnit.sourceFingerprint;
				}
			}
		}
	}
}

/** Conditions and updates use the parent link, including one that only
 * a form writes. The reference index and the rename use the same owner. */
export function automationScopeCaseType(
	readRelations: () => readonly CaseType[],
	automation: Automation,
	scope: "case" | "parent" | "host",
): string | undefined {
	if (scope === "case") return automation.caseType;
	const source = caseTypeIn(readRelations(), automation.caseType);
	if (source?.parent_type === undefined) return undefined;
	if (scope === "host" && source.relationship !== "extension") {
		return undefined;
	}
	return source.parent_type;
}

function rewriteAutomationTemplate(
	template: AutomationMessageTemplate,
	resolve: (caseType: string, property: string) => string | undefined,
): void {
	for (const part of template.parts) {
		if (part.kind !== "case-property") continue;
		const destination = resolve(part.caseType, part.property);
		if (destination !== undefined) part.property = destination;
	}
}

function rewriteAutomationContent(
	content: AutomationContent,
	resolve: (caseType: string, property: string) => string | undefined,
): void {
	const rewrite = (value: AutomationMessageTemplate): void =>
		rewriteAutomationTemplate(value, resolve);
	switch (content.kind) {
		case "sms":
		case "connect-message":
		case "sms-callback":
			rewrite(content.message);
			break;
		case "email":
			rewrite(content.subject);
			if (content.body.kind === "plain-text") {
				rewrite(content.body.message);
			} else {
				rewrite(content.body.html);
			}
			break;
		case "sms-survey":
		case "ivr":
		case "connect-survey":
		case "custom":
			break;
	}
}

function rewriteAutomationCaseProperties(
	readRelations: () => readonly CaseType[],
	automation: Automation,
	resolve: (caseType: string, property: string) => string | undefined,
): void {
	const rewriteScoped = (target: {
		scope: "case" | "parent" | "host";
		property: string;
	}): void => {
		const caseType = automationScopeCaseType(
			readRelations,
			automation,
			target.scope,
		);
		if (caseType === undefined) return;
		const destination = resolve(caseType, target.property);
		if (destination !== undefined) target.property = destination;
	};
	for (const criterion of automation.criteria) {
		if (criterion.kind !== "match-property") continue;
		rewriteScoped(criterion);
	}
	if (automation.kind === "case-update") {
		for (const update of automation.updates) {
			rewriteScoped(update.target);
			if (update.value.kind === "case-property") {
				rewriteScoped(update.value.source);
			}
		}
		return;
	}
	for (const recipient of automation.recipients) {
		if (
			recipient.kind === "case-property-username" ||
			recipient.kind === "case-property-user-id" ||
			recipient.kind === "case-property-email"
		) {
			const destination = resolve(automation.caseType, recipient.property);
			if (destination !== undefined) recipient.property = destination;
		}
	}
	for (const filter of automation.userDataFilters) {
		for (const value of filter.values) {
			if (value.kind !== "case-property") continue;
			const destination = resolve(value.caseType, value.property);
			if (destination !== undefined) value.property = destination;
		}
	}
	for (const key of ["resetCaseProperty", "stopDateCaseProperty"] as const) {
		const property = automation[key];
		if (property === undefined) continue;
		const destination = resolve(automation.caseType, property);
		if (destination !== undefined) automation[key] = destination;
	}
	if (
		automation.schedule.kind === "timed" &&
		automation.schedule.start.kind === "case-property"
	) {
		const destination = resolve(
			automation.caseType,
			automation.schedule.start.property,
		);
		if (destination !== undefined) {
			automation.schedule.start.property = destination;
		}
	}
	if (automation.schedule.kind === "timed") {
		for (const event of automation.schedule.events) {
			if (event.timing.kind !== "case-property-time") continue;
			const destination = resolve(automation.caseType, event.timing.property);
			if (destination !== undefined) event.timing.property = destination;
		}
	}
	for (const event of automation.schedule.events) {
		rewriteAutomationContent(event.content, resolve);
	}
}

export interface CasePropertyCarrierName {
	readonly path: string;
	readonly value: string;
}

/**
 * Exact name-bearing projection used by endpoint-only diff admission.
 *
 * The registry-driven entity walkers plus the explicit root-catalog walker
 * normalize every property-name carrier to an impossible sentinel. Comparing
 * the original and normalized trees then records only those string leaves,
 * keyed by structural JSON path. Generic endpoint diff may compare these
 * projections, but it may never infer semantic rename intent from them.
 */
export function casePropertyCarrierNames(
	doc: BlueprintDoc,
): readonly CasePropertyCarrierName[] {
	// A caller's document may carry keys the schema does not persist
	// (`fieldParent`): the inventory walks the persisted keys alone.
	// We deliberately do not parse here: carrier inventory is also used by
	// commit diagnostics while a candidate is being evaluated, and diagnostics
	// must inventory that exact candidate rather than reject or normalize it.
	// Every fact the rewrite reads is read from `doc` itself, which it does
	// not write.
	const original = toPersistableDoc(doc);
	const normalized: BlueprintDocShape = {
		...structuredClone(original),
		fieldParent: doc.fieldParent,
	};
	rewriteCasePropertyCarriers(
		normalized,
		() => COMPARISON_SENTINEL,
		doc,
		"project-names",
	);
	const names: CasePropertyCarrierName[] = [];
	const walk = (before: unknown, after: unknown, path: string): void => {
		if (before === after) return;
		if (
			typeof before !== "object" ||
			before === null ||
			typeof after !== "object" ||
			after === null
		) {
			if (typeof before !== "string" || after !== COMPARISON_SENTINEL) {
				throw new Error(
					`casePropertyCarrierNames normalized an unexpected value at ${path || "/"}.`,
				);
			}
			names.push({ path, value: before });
			return;
		}
		if (Array.isArray(before) || Array.isArray(after)) {
			if (!Array.isArray(before) || !Array.isArray(after)) {
				throw new Error(
					`casePropertyCarrierNames changed container shape at ${path || "/"}.`,
				);
			}
			for (let index = 0; index < before.length; index += 1) {
				walk(before[index], after[index], `${path}/${index}`);
			}
			return;
		}
		for (const key of Object.keys(before).toSorted((a, b) =>
			a.localeCompare(b),
		)) {
			walk(
				(before as Record<string, unknown>)[key],
				(after as Record<string, unknown>)[key],
				`${path}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`,
			);
		}
	};
	walk(original, normalized, "");
	return names;
}

/**
 * Whether two endpoint catalogs contain a valid app-wide case-property
 * rename-shaped subdelta.
 *
 * This is a refusal detector, never a command synthesizer. Property
 * declarations have no UUID of their own, so a same-length catalog whose
 * names changed in place is the endpoint evidence from which a rename-shaped
 * relation can be proposed. We run that relation through the real planner but
 * never return it as a command.
 *
 * Granular edits stay granular: adding/removing a writer or catalog property,
 * or retargeting or changing one case-operation write (a question's "Saves
 * to" included), does not change an existing declaration name in place. Conversely, once a
 * valid declaration relation is present, unrelated endpoint changes do not
 * make its saved-row effects inferable. Generic diff must still refuse it:
 * masking the app name or an unrelated label cannot turn semantic provenance
 * into snapshot evidence.
 */
export function isCasePropertyRenameShapedEndpointDelta(
	prev: BlueprintDoc,
	next: BlueprintDoc,
): boolean {
	const nextTypesByName = new Map(
		(next.caseTypes ?? []).map((caseType) => [caseType.name, caseType]),
	);
	const renames: RenameCasePropertiesMutation["renames"][number][] = [];
	for (const previousType of prev.caseTypes ?? []) {
		const nextType = nextTypesByName.get(previousType.name);
		if (nextType === undefined) continue;
		const sharedLength = Math.min(
			previousType.properties.length,
			nextType.properties.length,
		);
		for (let index = 0; index < sharedLength; index += 1) {
			const from = previousType.properties[index]?.name;
			const to = nextType.properties[index]?.name;
			if (from === undefined || to === undefined) return false;
			if (from !== to) {
				renames.push({ caseType: previousType.name, from, to });
			}
		}
	}
	if (renames.length === 0) return false;

	const mutation: RenameCasePropertiesMutation = {
		kind: "renameCaseProperties",
		referenceScope: "all",
		renames,
	};
	const planned = planCasePropertyRenames(prev, mutation);
	return planned.ok;
}
