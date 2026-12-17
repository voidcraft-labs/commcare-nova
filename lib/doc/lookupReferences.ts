import type { LookupTypeIndex } from "@/lib/domain/expression/context";
import {
	EMPTY_LOOKUP_TYPES,
	lookupTypeSnapshot,
} from "@/lib/domain/expression/lookupTypes";
import { choiceTableColumns } from "@/lib/domain/fields/selectOptionsSource";
import {
	type LookupRead,
	readColumnId,
	readMemberIds,
} from "@/lib/domain/lookupRead";
/**
 * Structural lookup-reference extraction.
 *
 * Lookup rows live outside `BlueprintDoc`, while domain carriers store stable
 * lookup table/column identities in the doc. This module is the
 * client-safe seam between those structural carriers, validation, and the
 * normalized reference-edge writer. The frozen production registry covers
 * every schema-owned lookup carrier.
 *
 * Extractors are explicit immutable values. Tests may inject a synthetic
 * registry; production validation imports the frozen registry below. There is no
 * mutable global registration API, so test order, module evaluation order, and
 * long-lived server instances cannot change what a document means.
 */

import {
	asUuid,
	type BlueprintDoc,
	type Field,
	type Form,
	type Module,
	type SearchInputDef,
	searchInputOptions,
	type Uuid,
} from "@/lib/domain";
import {
	documentAnswer,
	documentAnswerBy,
	partAnswer,
} from "@/lib/domain/answers";
import {
	datumRefKey,
	type Expression,
	isProseSlotRef,
	type SlotContextRef,
} from "@/lib/domain/expression/types";
import { walkExpression } from "@/lib/domain/expression/walk";
import { entrySelectionSettings } from "@/lib/domain/formEntryCases";
import { firstSortedModuleListingForm } from "@/lib/domain/formMembership";
import type { LookupOptionsSource } from "@/lib/domain/lookupCarriers";
import type {
	LookupColumnId,
	LookupMemberId,
	LookupTableId,
} from "@/lib/domain/lookupIds";
import {
	type ExpressionCarrierRef,
	type ExpressionSlotValue,
	expressionSlotValues,
	FIELD_REFERENCE_SLOTS,
	FORM_REFERENCE_SLOTS,
	MODULE_REFERENCE_SLOTS,
} from "@/lib/domain/referenceSlots";
import type {
	LookupDataType,
	LookupRevision,
	LookupTableDefinition,
} from "@/lib/lookup/types";

/** External lookup definitions available to one pure validation run. */
export type LookupValidationContext =
	| {
			readonly kind: "available";
			readonly projectId: string;
			readonly projectRevision: LookupRevision;
			readonly definitions: readonly LookupTableDefinition[];
	  }
	| { readonly kind: "unavailable" };

/**
 * Materialize one immutable table -> column -> scalar-type index
 * from the exact rows-free snapshot the structural validator received.
 *
 * An unavailable context intentionally becomes an empty index: the structural
 * validator emits `LOOKUP_CONTEXT_UNAVAILABLE` per occurrence, while semantic
 * checks that do not need a column type (field order, repeat scope, nested
 * lookup rejection) still run.
 */
export function lookupTypeIndex(
	context: LookupValidationContext,
): LookupTypeIndex {
	return context.kind === "unavailable" || context.definitions.length === 0
		? EMPTY_LOOKUP_TYPES
		: definitionTypes(context.definitions);
}

const definitionTypes = partAnswer(
	"expression lookup types",
	(definitions: readonly LookupTableDefinition[]) =>
		lookupTypeSnapshot(definitions),
);

/** The explicit context for a client/test that has no definition snapshot. */
export const LOOKUP_CONTEXT_UNAVAILABLE: LookupValidationContext =
	Object.freeze({
		kind: "unavailable",
	});

export type LookupReferenceValidationScope =
	| "app"
	| "module"
	| "form"
	| "field";

/**
 * Validator provenance copied at extraction time. Names are display-only;
 * UUIDs plus `field` are the stable anchors used by validator locations.
 */
export interface LookupReferenceValidationLocation {
	readonly scope: LookupReferenceValidationScope;
	readonly moduleUuid?: Uuid;
	readonly moduleName?: string;
	readonly formUuid?: Uuid;
	readonly formName?: string;
	readonly fieldUuid?: Uuid;
	readonly fieldId?: string;
	readonly field?: string;
}

export type LookupReferencePathSegment = string | number;

/**
 * Canonical, typed JSON-pointer-like path for a nested reference inside one
 * registry slot. Key and index segments have different prefixes so `"0"` and
 * `0` cannot alias; RFC 6901 escaping keeps separators unambiguous.
 */
export function canonicalLookupReferenceSubpath(
	segments: readonly LookupReferencePathSegment[],
): string {
	if (segments.length === 0) return "";
	return segments
		.map((segment) => {
			if (typeof segment === "number") {
				if (!Number.isSafeInteger(segment) || segment < 0) {
					throw new Error(
						"Lookup reference path indices must be nonnegative safe integers.",
					);
				}
				return `/i:${segment}`;
			}
			return `/k:${segment.replaceAll("~", "~0").replaceAll("/", "~1")}`;
		})
		.join("");
}

/** One exact structural occurrence in a future lookup-bearing carrier. */
export interface LookupReferenceOccurrence {
	readonly carrierUuid: Uuid;
	/** Stable registry-owned slot id, never an array position or display name. */
	readonly registrySlot: string;
	/** Canonical path below the registry slot; empty string means the slot root. */
	readonly subpath: string;
	readonly tableId: LookupTableId;
	readonly columnId?: LookupColumnId;
	readonly memberId?: LookupMemberId;
	/**
	 * Extractor-owned type contract for a column-bearing occurrence. Absent means
	 * the carrier accepts every lookup data type; a supplied set is nonempty.
	 */
	readonly acceptedColumnTypes?: readonly LookupDataType[];
	readonly location: LookupReferenceValidationLocation;
}

/** Candidate shape returned by one registry entry before slot/path stamping. */
export interface ExtractedLookupReference {
	readonly carrierUuid: Uuid;
	readonly subpath: readonly LookupReferencePathSegment[];
	readonly tableId: LookupTableId;
	readonly read?: LookupRead;
	readonly columnId?: LookupColumnId;
	readonly memberId?: LookupMemberId;
	readonly acceptedColumnTypes?: readonly LookupDataType[];
	readonly location: LookupReferenceValidationLocation;
}

/** One reference per column and value detail a read names. Extractors record
 * the read; every consumer of a column or member target expands it here. */
export function readReferences(
	input: ExtractedLookupReference,
): ExtractedLookupReference[] {
	const read = input.read;
	if (read === undefined) return [input];
	const { read: _, ...base } = input;
	const columnId = readColumnId(read);
	const members = readMemberIds(read);
	if (!members.length) return [{ ...base, columnId }];
	return members.map((memberId) => ({
		...base,
		columnId,
		memberId,
		subpath: [...base.subpath, memberId],
	}));
}
export interface LookupReferenceExtractor {
	readonly registrySlot: string;
	readonly extract: (doc: BlueprintDoc) => readonly ExtractedLookupReference[];
}

export type LookupReferenceExtractorRegistry =
	readonly LookupReferenceExtractor[];

/**
 * Collect lookup table and column identities from one canonical expression.
 * The path follows the canonical expression edges, not
 * a traversal counter, so edits in a sibling branch cannot rename an existing
 * occurrence. A caller may prefix that path with a semantic member anchor for
 * an array member that has no UUID. Walking object structure inside a
 * schema-owned AST also means a new recursive operator arm cannot silently
 * hide nested lookup identities.
 */
export function extractAstLookupReferences(input: {
	readonly carrierUuid: Uuid;
	readonly ast: Expression;
	readonly subpath?: readonly LookupReferencePathSegment[];
	readonly location: LookupReferenceValidationLocation;
}): ExtractedLookupReference[] {
	return readsOfExpression(input.ast).map((read) => ({
		...read,
		carrierUuid: input.carrierUuid,
		location: input.location,
		subpath: [...(input.subpath ?? []), ...read.subpath],
	}));
}

// A move or rename can change the owner, path or location without changing
// the expression. Only the paths inside that tree travel with it.
const readsOfExpression = partAnswer(
	"lookup reads in expression",
	(ast: Expression) => {
		const references: Omit<
			ExtractedLookupReference,
			"carrierUuid" | "location"
		>[] = [];

		walkExpression(ast, {
			visitTerm(term, path) {
				if (term.kind !== "table-column") return;
				references.push({
					subpath: [...path, "columnId"],
					tableId: term.tableId,
					read: term.columnId,
				});
			},
			visitExpression(expression, path) {
				if (expression.kind === "table-lookup")
					references.push({
						subpath: [...path, "resultColumnId"],
						tableId: expression.tableId,
						read: expression.resultColumnId,
					});
				if (expression.kind === "table-rows")
					references.push({
						subpath: [...path, "tableId"],
						tableId: expression.tableId,
					});
			},
		});
		return references;
	},
);

function byUuid<T extends { readonly uuid: Uuid }>(left: T, right: T): number {
	return left.uuid.localeCompare(right.uuid);
}

const sortedModules = partAnswer(
	"lookup sorted modules",
	(record: BlueprintDoc["modules"]) => Object.values(record).sort(byUuid),
);

const sortedForms = partAnswer(
	"lookup sorted forms",
	(record: BlueprintDoc["forms"]) => Object.values(record).sort(byUuid),
);

const sortedFields = partAnswer(
	"lookup sorted fields",
	(record: BlueprintDoc["fields"]) => Object.values(record).sort(byUuid),
);

function moduleLocation(module: Module): LookupReferenceValidationLocation {
	return {
		scope: "module",
		moduleUuid: module.uuid,
		moduleName: module.name,
	};
}

function owningModule(doc: BlueprintDoc, formUuid: Uuid): Module | undefined {
	const moduleUuid = firstSortedModuleListingForm(doc.formOrder, formUuid);
	return moduleUuid === undefined ? undefined : doc.modules[moduleUuid];
}

function formLocation(
	doc: BlueprintDoc,
	form: Form,
): LookupReferenceValidationLocation {
	const module = owningModule(doc, form.uuid);
	return {
		scope: "form",
		...(module !== undefined && {
			moduleUuid: module.uuid,
			moduleName: module.name,
		}),
		formUuid: form.uuid,
		formName: form.name,
	};
}

function parentByField(
	fieldOrder: BlueprintDoc["fieldOrder"],
): ReadonlyMap<Uuid, Uuid> {
	const parents = new Map<Uuid, Uuid>();
	for (const parentUuid of Object.keys(fieldOrder).sort()) {
		for (const childUuid of fieldOrder[parentUuid] ?? []) {
			if (!parents.has(childUuid)) parents.set(childUuid, asUuid(parentUuid));
		}
	}
	return parents;
}

function owningForm(
	doc: BlueprintDoc,
	fieldUuid: Uuid,
	parents: ReadonlyMap<Uuid, Uuid>,
): Form | undefined {
	const visited = new Set<Uuid>();
	let current = fieldUuid;
	while (!visited.has(current)) {
		visited.add(current);
		const parent = parents.get(current);
		if (parent === undefined) return undefined;
		const form = doc.forms[parent];
		if (form !== undefined) return form;
		current = parent;
	}
	return undefined;
}

function fieldLocation(
	doc: BlueprintDoc,
	field: Field,
	parents: ReadonlyMap<Uuid, Uuid>,
): LookupReferenceValidationLocation {
	const form = owningForm(doc, field.uuid, parents);
	const module = form === undefined ? undefined : owningModule(doc, form.uuid);
	return {
		scope: "field",
		...(module !== undefined && {
			moduleUuid: module.uuid,
			moduleName: module.name,
		}),
		...(form !== undefined && {
			formUuid: form.uuid,
			formName: form.name,
		}),
		fieldUuid: field.uuid,
		fieldId: field.id,
		field: "optionsSource",
	};
}

/**
 * What owns one persisted lookup-backed choice list: a select question, or a
 * Search prompt whose `select` / `multi-select` widget reads its choices from
 * the same kind of source.
 */
export type LookupOptionsSourceOwner =
	| {
			readonly kind: "field";
			readonly fieldUuid: Uuid;
			readonly fieldId: string;
	  }
	| {
			readonly kind: "search-input";
			readonly moduleUuid: Uuid;
			readonly inputUuid: Uuid;
			readonly inputName: string;
			readonly inputLabel: string;
	  };

/** One persisted lookup-backed choice list with its extraction-time provenance. */
export interface LookupOptionsSourceCarrier {
	readonly owner: LookupOptionsSourceOwner;
	readonly androidSpinner?: true;
	readonly predicates: readonly Expression[];
	readonly projections?: Partial<
		Record<"value" | "label" | "sort", Expression>
	>;
	readonly source: LookupOptionsSource & { sortColumnId?: LookupRead };
	readonly location: LookupReferenceValidationLocation;
}

/** The owner as a finding names it: `Field "status"` or `Search field "Status"`. */
export function describeLookupOptionsSourceOwner(
	owner: LookupOptionsSourceOwner,
): string {
	return owner.kind === "field"
		? `Field "${owner.fieldId}"`
		: `Search field "${owner.inputLabel || owner.inputName}"`;
}

/**
 * Enumerate every persisted lookup-backed choice list in extraction order —
 * complete normalized maps, so a detached carrier cannot hide. Select fields
 * come first, then Search prompts by module. The compile boundary's
 * row-dependent option validity consumes this list against the same fixture
 * snapshot the emitters use.
 */
export function collectLookupOptionsSourceCarriers(
	doc: BlueprintDoc,
): readonly LookupOptionsSourceCarrier[] {
	const carriers: LookupOptionsSourceCarrier[] = [];
	const parents = walkParents(doc.fieldOrder);
	for (const field of sortedFields(doc.fields)) {
		if (field.kind !== "single_select" && field.kind !== "multi_select") {
			continue;
		}
		const source = choiceTableColumns(field.optionsSource);
		if (!source) continue;
		const query =
			field.optionsSource.kind === "query" ? field.optionsSource : undefined;
		const projections = query && {
			...(query.rowLabel.kind === "filtered-nodes" && {
				label: query.rowLabel,
			}),
			...(query.rowValue.kind === "filtered-nodes" && {
				value: query.rowValue,
			}),
			...(query.rowSort?.kind === "filtered-nodes" && { sort: query.rowSort }),
		};
		carriers.push({
			...(projections && Object.keys(projections).length && { projections }),
			owner: { kind: "field", fieldUuid: field.uuid, fieldId: field.id },
			predicates:
				field.optionsSource.kind === "query" &&
				field.optionsSource.rows.kind === "table-rows"
					? field.optionsSource.rows.where
					: source.filter
						? [source.filter]
						: [],
			source,
			location: fieldLocation(doc, field, parents),
		});
	}
	for (const module of sortedModules(doc.modules)) {
		for (const input of module.caseListConfig?.searchInputs ?? []) {
			const query =
				"options" in input && input.options.kind === "query"
					? input.options
					: undefined;
			const options = query
				? choiceTableColumns(query)
				: searchInputOptions(input);
			if (options === undefined) continue;
			const projections = query && {
				...(query.rowLabel.kind === "filtered-nodes" && {
					label: query.rowLabel,
				}),
				...(query.rowValue.kind === "filtered-nodes" && {
					value: query.rowValue,
				}),
				...(query.rowSort?.kind === "filtered-nodes" && {
					sort: query.rowSort,
				}),
			};
			carriers.push({
				...(projections && Object.keys(projections).length && { projections }),
				owner: {
					kind: "search-input",
					moduleUuid: module.uuid,
					inputUuid: input.uuid,
					inputName: input.name,
					inputLabel: input.label,
				},
				source: options,
				...(doc.appSettings.runsOnlyOn !== "web-apps" &&
					input.kind !== "hidden" &&
					input.type === "select" && { androidSpinner: true as const }),
				predicates:
					query?.rows.kind === "table-rows"
						? query.rows.where
						: options.filter
							? [options.filter]
							: [],
				location: searchInputOptionsLocation(module, input),
			});
		}
	}
	return carriers;
}

function searchInputOptionsLocation(
	module: Module,
	input: SearchInputDef,
): LookupReferenceValidationLocation {
	return {
		...moduleLocation(module),
		field: `caseListConfig.searchInputs[${input.uuid}].options`,
	};
}

/**
 * A `select` / `multi-select` Search prompt's choice list: the same three
 * identities a select field's source carries (value column, label column, and
 * the row filter's table-column leaves), plus the sort column when one is
 * chosen, owned by the search input's uuid.
 */
function extractSearchInputOptions(
	doc: BlueprintDoc,
): ExtractedLookupReference[] {
	const references: ExtractedLookupReference[] = [];
	for (const module of sortedModules(doc.modules)) {
		for (const input of module.caseListConfig?.searchInputs ?? []) {
			const location = searchInputOptionsLocation(module, input);
			if (
				"options" in input &&
				(input.options.kind === "restored-case-names" ||
					input.options.kind === "query")
			) {
				references.push({
					carrierUuid: input.uuid,
					subpath: ["tableId"],
					tableId: input.options.tableId,
					location,
				});
				continue;
			}
			const source = searchInputOptions(input);
			if (source === undefined) continue;
			references.push(
				{
					carrierUuid: input.uuid,
					subpath: ["valueColumnId"],
					tableId: source.tableId,
					read: source.valueColumnId,
					location,
				},
				{
					carrierUuid: input.uuid,
					subpath: ["labelColumnId"],
					tableId: source.tableId,
					read: source.labelColumnId,
					location,
				},
			);
			if (source.sortColumnId !== undefined) {
				references.push({
					carrierUuid: input.uuid,
					subpath: ["sortColumnId"],
					tableId: source.tableId,
					read: source.sortColumnId,
					location,
				});
			}
		}
	}
	return references;
}

function extractLookupOptionsSources(
	doc: BlueprintDoc,
): ExtractedLookupReference[] {
	const references: ExtractedLookupReference[] = [];
	const parents = walkParents(doc.fieldOrder);

	for (const field of sortedFields(doc.fields)) {
		if (field.kind !== "single_select" && field.kind !== "multi_select") {
			continue;
		}
		const source = field.optionsSource;
		if (source.kind === "inline") continue;
		const location = fieldLocation(doc, field, parents);
		if (source.kind === "lookup")
			references.push(
				{
					carrierUuid: field.uuid,
					subpath: ["valueColumnId"],
					tableId: source.tableId,
					read: source.valueColumnId,
					location,
				},
				{
					carrierUuid: field.uuid,
					subpath: ["labelColumnId"],
					tableId: source.tableId,
					read: source.labelColumnId,
					location,
				},
				...(source.sortColumnId === undefined
					? []
					: [
							{
								carrierUuid: field.uuid,
								subpath: ["sortColumnId"],
								tableId: source.tableId,
								read: source.sortColumnId,
								location,
							},
						]),
			);
	}

	return references;
}

/** One walk of every owner of a kind: each owner's expression values grouped
 *  by slot, owners in uuid order and each owner's values in its own order. */
interface RegisteredWalk {
	readonly parents: ReadonlyMap<Uuid, Uuid>;
	readonly bySlot: ReadonlyMap<
		SlotContextRef["slot"],
		readonly {
			readonly owner: { readonly uuid: Uuid };
			readonly values: readonly ExpressionSlotValue[];
		}[]
	>;
}

function walkRegistered(
	doc: BlueprintDoc,
	ownerKind: ExpressionCarrierRef["entity"],
	parents: ReadonlyMap<Uuid, Uuid>,
): RegisteredWalk {
	const owners =
		ownerKind === "field"
			? sortedFields(doc.fields)
			: ownerKind === "form"
				? sortedForms(doc.forms)
				: sortedModules(doc.modules);
	const bySlot = new Map<
		SlotContextRef["slot"],
		{ owner: { readonly uuid: Uuid }; values: ExpressionSlotValue[] }[]
	>();
	for (const owner of owners) {
		const held = new Map<SlotContextRef["slot"], ExpressionSlotValue[]>();
		for (const value of expressionSlotValues(doc, {
			entity: ownerKind,
			uuid: owner.uuid,
		})) {
			if (!readsOfExpression(value.expression).length) continue;
			let values = held.get(value.ref.slot);
			if (values === undefined) {
				values = [];
				held.set(value.ref.slot, values);
				let rows = bySlot.get(value.ref.slot);
				if (rows === undefined) {
					rows = [];
					bySlot.set(value.ref.slot, rows);
				}
				rows.push({ owner, values });
			}
			values.push(value);
		}
	}
	return { parents, bySlot };
}

/** Each field's parent, shared by every walk with this field order. */
const walkParents = partAnswer("lookup walk field parents", parentByField);

/**
 * One walk of every owner of a kind, an answer of the document per kind
 * (`lib/domain/answers.ts`): every registry entry of one kind reads the same
 * walk, so an extraction walks each owner once rather than once per slot.
 */
const registeredWalk = documentAnswerBy(
	"lookup registered walk",
	(ownerKind: ExpressionCarrierRef["entity"]) => ownerKind,
	(doc, ownerKind: ExpressionCarrierRef["entity"]) =>
		walkRegistered(doc, ownerKind, walkParents(doc.fieldOrder)),
);

/** Registered expressions keep one path/address vocabulary across all carriers. */
function extractRegisteredExpressions(
	doc: BlueprintDoc,
	ownerKind: ExpressionCarrierRef["entity"],
	registrySlot: SlotContextRef["slot"],
): ExtractedLookupReference[] {
	const references: ExtractedLookupReference[] = [];
	const walk = registeredWalk(doc, ownerKind);
	const parents = walk.parents;
	for (const { owner, values } of walk.bySlot.get(registrySlot) ?? []) {
		for (const { ref, expression, path } of values) {
			let carrierUuid = owner.uuid;
			let subpath: readonly LookupReferencePathSegment[] = [];
			// A calculated value in prose: one of any number in its text, so
			// its part's place is its anchor below the slot.
			if (isProseSlotRef(ref)) {
				const parts = path.lastIndexOf("parts");
				subpath = ["parts", Number(path[parts + 1])];
			}
			let location: LookupReferenceValidationLocation;
			if (ref.entity === "field")
				location = {
					...fieldLocation(doc, doc.fields[ref.uuid], parents),
					field:
						ref.slot === "lookup_options_source" ? "optionsSource" : ref.slot,
				};
			else if (ref.entity === "form")
				location = formLocation(doc, doc.forms[ref.uuid]);
			else location = moduleLocation(doc.modules[ref.uuid]);
			if ("member" in ref) {
				const member = ref.member;
				if ("operationUuid" in member) {
					carrierUuid = member.operationUuid;
					if ("property" in member) subpath = ["property", member.property];
					else if ("identifier" in member)
						subpath = ["identifier", member.identifier];
				} else if ("linkUuid" in member) {
					carrierUuid = member.linkUuid;
					if ("datum" in member) subpath = ["datum", datumRefKey(member.datum)];
				} else if ("columnUuid" in member) carrierUuid = member.columnUuid;
				else if ("sortUuid" in member) carrierUuid = member.sortUuid;
				else if ("extraUuid" in member) carrierUuid = member.extraUuid;
				else if ("tabUuid" in member) carrierUuid = member.tabUuid;
				else if ("optionUuid" in member) carrierUuid = member.optionUuid;
				else if ("filterUuid" in member) carrierUuid = member.filterUuid;
				else if ("supplyUuid" in member) carrierUuid = member.supplyUuid;
				else if ("parameterUuid" in member) carrierUuid = member.parameterUuid;
				else if ("name" in member)
					subpath = ["send", member.name, String(member.occurrence)];
				else carrierUuid = member.searchInputUuid;
			}
			if (
				ref.slot === "lookup_options_source" ||
				ref.slot === "search_input_options"
			) {
				subpath = [...subpath, "filter"];
				if (ref.slot === "search_input_options")
					location = {
						...location,
						field: `caseListConfig.searchInputs[${carrierUuid}].options`,
					};
			}
			references.push(
				...extractAstLookupReferences({
					carrierUuid,
					ast: expression,
					subpath,
					location,
				}),
			);
		}
	}
	return references;
}

/** A record taken from a lookup table reads its real Project column on entry. */
function extractFormEntryTableSources(
	doc: BlueprintDoc,
): ExtractedLookupReference[] {
	return Object.values(doc.forms).flatMap((form) =>
		(entrySelectionSettings(form) ?? []).flatMap((choice) => {
			const source = choice.source;
			return source.kind === "table"
				? [
						{
							carrierUuid: form.uuid,
							subpath: [
								form.shadowOf ? "sharedChoice" : "choice",
								choice.uuid,
								"source",
								"column",
							],
							tableId: source.table,
							columnId: source.column,
							location: {
								...formLocation(doc, form),
								field: `caseSelections[${choice.uuid}].source`,
							},
						},
					]
				: [];
		}),
	);
}

function productionExtractor(
	registrySlot: string,
	extract: LookupReferenceExtractor["extract"],
): LookupReferenceExtractor {
	return Object.freeze({ registrySlot, extract });
}

/**
 * Production registry. Each entry names one immutable domain slot; array
 * members without their own UUID (operation writes/links) retain the owning
 * operation UUID and use their validator-enforced unique property/identifier
 * as a semantic member anchor below the slot.
 */
export const PRODUCTION_LOOKUP_REFERENCE_EXTRACTORS: LookupReferenceExtractorRegistry =
	Object.freeze(
		[
			...FIELD_REFERENCE_SLOTS,
			...FORM_REFERENCE_SLOTS,
			...MODULE_REFERENCE_SLOTS,
		]
			.filter(
				(entry, index, all) =>
					(entry.kind === "expression" ||
						entry.kind === "options-source" ||
						// A field's prose slots hold calculated values.
						(entry.kind === "prose" && entry.entity === "field")) &&
					// A slot held at two paths (a destination's and the otherwise
					// link's carried values) is one extractor: it reads every path.
					all.findIndex(
						(other) =>
							other.entity === entry.entity && other.slot === entry.slot,
					) === index,
			)
			.map((entry) =>
				productionExtractor(entry.slot, (doc) => [
					...(entry.slot === "lookup_options_source"
						? extractLookupOptionsSources(doc)
						: entry.slot === "search_input_options"
							? extractSearchInputOptions(doc)
							: []),
					...(entry.slot === "form_selection_source"
						? extractFormEntryTableSources(doc)
						: []),
					...extractRegisteredExpressions(
						doc,
						entry.entity,
						entry.slot as SlotContextRef["slot"],
					),
				]),
			),
	);

const LOOKUP_DATA_TYPE_ORDER: Readonly<Record<LookupDataType, number>> = {
	text: 0,
	int: 1,
	decimal: 2,
	date: 3,
	time: 4,
	datetime: 5,
};

function normalizeAcceptedColumnTypes(
	types: readonly LookupDataType[] | undefined,
): readonly LookupDataType[] | undefined {
	if (types === undefined) return undefined;
	const normalized = [...new Set(types)].sort(
		(a, b) => LOOKUP_DATA_TYPE_ORDER[a] - LOOKUP_DATA_TYPE_ORDER[b],
	);
	return Object.freeze(normalized);
}

function compareStrings(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function compareOccurrences(
	a: LookupReferenceOccurrence,
	b: LookupReferenceOccurrence,
): number {
	return (
		compareStrings(a.registrySlot, b.registrySlot) ||
		compareStrings(a.carrierUuid, b.carrierUuid) ||
		compareStrings(a.subpath, b.subpath) ||
		compareStrings(a.tableId, b.tableId) ||
		compareStrings(a.columnId ?? "", b.columnId ?? "")
	);
}

/** Extract deterministic occurrences through an explicit immutable registry. */
export function extractLookupReferenceOccurrences(
	doc: BlueprintDoc,
	registry: LookupReferenceExtractorRegistry,
): readonly LookupReferenceOccurrence[] {
	return registry === PRODUCTION_LOOKUP_REFERENCE_EXTRACTORS
		? productionOccurrences(doc)
		: extractOccurrences(doc, registry);
}

const productionOccurrences = documentAnswer(
	"production lookup occurrences",
	(doc) => extractOccurrences(doc, PRODUCTION_LOOKUP_REFERENCE_EXTRACTORS),
);

function extractOccurrences(
	doc: BlueprintDoc,
	registry: LookupReferenceExtractorRegistry,
): readonly LookupReferenceOccurrence[] {
	const seenSlots = new Set<string>();
	const occurrences: LookupReferenceOccurrence[] = [];

	for (const extractor of registry) {
		if (extractor.registrySlot.length === 0) {
			throw new Error("Lookup reference registry slots must not be empty.");
		}
		if (seenSlots.has(extractor.registrySlot)) {
			throw new Error(
				`Duplicate lookup reference registry slot: ${extractor.registrySlot}`,
			);
		}
		seenSlots.add(extractor.registrySlot);

		for (const extracted of extractor.extract(doc).flatMap(readReferences)) {
			if (
				extracted.acceptedColumnTypes !== undefined &&
				extracted.columnId === undefined
			) {
				throw new Error(
					`Lookup reference extractor ${extractor.registrySlot} declared accepted column types without a column target.`,
				);
			}
			if (extracted.acceptedColumnTypes?.length === 0) {
				throw new Error(
					`Lookup reference extractor ${extractor.registrySlot} supplied an empty accepted column type set; omit it to accept every type.`,
				);
			}
			occurrences.push({
				carrierUuid: extracted.carrierUuid,
				registrySlot: extractor.registrySlot,
				subpath: canonicalLookupReferenceSubpath(extracted.subpath),
				tableId: extracted.tableId,
				...(extracted.memberId !== undefined && {
					memberId: extracted.memberId,
				}),
				...(extracted.columnId !== undefined && {
					columnId: extracted.columnId,
				}),
				...(extracted.acceptedColumnTypes !== undefined && {
					acceptedColumnTypes: normalizeAcceptedColumnTypes(
						extracted.acceptedColumnTypes,
					),
				}),
				location: extracted.location,
			});
		}
	}

	return Object.freeze(occurrences.sort(compareOccurrences));
}

export interface LookupColumnReferenceTarget {
	readonly tableId: LookupTableId;
	readonly columnId: LookupColumnId;
}

/** Exact normalized app-to-resource edge set. */
export interface LookupMemberReferenceTarget {
	readonly tableId: LookupTableId;
	readonly columnId?: LookupColumnId;
	readonly memberId: LookupMemberId;
}

export interface LookupReferenceTargetSet {
	readonly memberTargets?: readonly LookupMemberReferenceTarget[];
	readonly tableIds: readonly LookupTableId[];
	readonly columnTargets: readonly LookupColumnReferenceTarget[];
}

const EMPTY_LOOKUP_TABLE_IDS: readonly LookupTableId[] = Object.freeze([]);
const EMPTY_LOOKUP_COLUMN_TARGETS: readonly LookupColumnReferenceTarget[] =
	Object.freeze([]);

export const EMPTY_LOOKUP_REFERENCE_TARGETS: LookupReferenceTargetSet =
	Object.freeze({
		tableIds: EMPTY_LOOKUP_TABLE_IDS,
		columnTargets: EMPTY_LOOKUP_COLUMN_TARGETS,
	});

export interface LookupReferenceTargetSetInput {
	readonly memberTargets?: Iterable<LookupMemberReferenceTarget>;
	readonly tableIds?: Iterable<LookupTableId>;
	readonly columnTargets?: Iterable<LookupColumnReferenceTarget>;
}

/**
 * Sort and deduplicate exact targets. A column target always contributes its
 * parent table target, matching the database FK/materialization contract.
 */
export function normalizeLookupReferenceTargetSet(
	input: LookupReferenceTargetSetInput,
): LookupReferenceTargetSet {
	const tableIds = new Set(input.tableIds ?? []);
	const columnsByKey = new Map<string, LookupColumnReferenceTarget>();

	const membersByKey = new Map<string, LookupMemberReferenceTarget>();
	for (const target of input.memberTargets ?? []) {
		tableIds.add(target.tableId);
		if (target.columnId !== undefined) {
			columnsByKey.set(`${target.tableId}\0${target.columnId}`, {
				tableId: target.tableId,
				columnId: target.columnId,
			});
		}
		membersByKey.set(
			`${target.tableId}\0${target.columnId ?? ""}\0${target.memberId}`,
			target,
		);
	}
	for (const target of input.columnTargets ?? []) {
		tableIds.add(target.tableId);
		columnsByKey.set(`${target.tableId}\0${target.columnId}`, {
			tableId: target.tableId,
			columnId: target.columnId,
		});
	}

	if (tableIds.size === 0 && columnsByKey.size === 0) {
		return EMPTY_LOOKUP_REFERENCE_TARGETS;
	}

	const normalizedTableIds = Object.freeze([...tableIds].sort(compareStrings));
	const normalizedColumnTargets = Object.freeze(
		[...columnsByKey.values()].sort(
			(a, b) =>
				compareStrings(a.tableId, b.tableId) ||
				compareStrings(a.columnId, b.columnId),
		),
	);

	return Object.freeze({
		tableIds: normalizedTableIds,
		columnTargets: normalizedColumnTargets,
		...(membersByKey.size
			? {
					memberTargets: Object.freeze(
						[...membersByKey]
							.sort(([a], [b]) => compareStrings(a, b))
							.map(([, target]) => target),
					),
				}
			: {}),
	});
}

/** Project structural occurrences to the exact persisted target sets. */
export function lookupReferenceTargetsFromOccurrences(
	occurrences: readonly LookupReferenceOccurrence[],
): LookupReferenceTargetSet {
	return normalizeLookupReferenceTargetSet({
		memberTargets: occurrences.flatMap(({ tableId, columnId, memberId }) =>
			memberId === undefined
				? []
				: [{ tableId, ...(columnId !== undefined && { columnId }), memberId }],
		),
		tableIds: occurrences.map((occurrence) => occurrence.tableId),
		columnTargets: occurrences.flatMap((occurrence) =>
			occurrence.columnId === undefined
				? []
				: [
						{
							tableId: occurrence.tableId,
							columnId: occurrence.columnId,
						},
					],
		),
	});
}

/**
 * Extract the complete normalized target set for one doc. Production callers
 * omit the registry and therefore use the immutable production registry;
 * synthetic tests/races may pass an explicit registry.
 */
export function extractLookupReferenceTargets(
	doc: BlueprintDoc,
	registry: LookupReferenceExtractorRegistry = PRODUCTION_LOOKUP_REFERENCE_EXTRACTORS,
): LookupReferenceTargetSet {
	return lookupReferenceTargetsFromOccurrences(
		extractLookupReferenceOccurrences(doc, registry),
	);
}

/** Normalized set union used by seeded races and future carrier partitions. */
export function unionLookupReferenceTargetSets(
	...sets: readonly LookupReferenceTargetSet[]
): LookupReferenceTargetSet {
	return normalizeLookupReferenceTargetSet({
		memberTargets: sets.flatMap((set) => [...(set.memberTargets ?? [])]),
		tableIds: sets.flatMap((set) => [...set.tableIds]),
		columnTargets: sets.flatMap((set) => [...set.columnTargets]),
	});
}
