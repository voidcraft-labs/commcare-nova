/**
 * One expression of one slot judged on its own: HQ's text is bound to a
 * candidate `Expression` through the form parser's reading hook, the
 * candidate is printed for that slot by the production emitter's own calls,
 * and the two texts' syntax trees are compared under the closed table of
 * `syntaxCompare.ts`. Nothing here matches text: the print proves every
 * recognition.
 */

import { caseListActionCondition } from "@/lib/commcare/suite/case-list/actionCondition";
import {
	extractAstLookupReferences,
	readReferences,
} from "@/lib/doc/lookupReferences";
import { documentAnswerBy } from "@/lib/domain/answers";
import type { BlueprintDoc } from "@/lib/domain/blueprint";
import { fieldCaseWriteViews } from "@/lib/domain/caseWriteViews";
import { effectiveCaseTypes } from "@/lib/domain/effectiveCaseTypes";
import { alwaysUnpacksAbsentCompanionResult } from "@/lib/domain/expression/companionResult";
import {
	activeRowScope,
	caseListMemberOf,
	type ExpressionContext,
	type LookupDefinitionIndex,
	type LookupTypeIndex,
	slotContext,
} from "@/lib/domain/expression/context";
import { ordinaryDeviceCaseList } from "@/lib/domain/expression/directHostTextEquality";
import { formStructure } from "@/lib/domain/expression/formStructure";
import { lookupTypeSnapshot } from "@/lib/domain/expression/lookupTypes";
import type { RuleSet } from "@/lib/domain/expression/profiles";
import { expressionRowScope } from "@/lib/domain/expression/typeChecker";
import {
	type Expression,
	type FormNodeRef,
	formNodeKey,
	isProseSlotRef,
	isSearchChoiceSlot,
	type SlotContextRef,
} from "@/lib/domain/expression/types";
import { formOfField } from "@/lib/domain/fieldForm";
import { isCaptureFieldKind } from "@/lib/domain/fields";
import type { SelectOptionsSource } from "@/lib/domain/fields/selectOptionsSource";
import { CASE_LOADING_FORM_TYPES, operationCaseType } from "@/lib/domain/forms";
import {
	effectiveCaseSearchConfig,
	moduleFormsReadSearch,
} from "@/lib/domain/modules";
import { moduleUuidOfForm } from "@/lib/domain/postSubmit";
import { canonicalSearchAnswerColumn } from "@/lib/domain/searchResultDetail";
import { userPropertySlugsByUuid } from "@/lib/domain/users";
import type { Uuid } from "@/lib/domain/uuid";
import type { LookupTableDefinition } from "@/lib/lookup/types";
import { canonicalJsonText } from "@/lib/utils/canonicalJsonText";
import { entryValueWire } from "../../advancedEntryValues";
import { caseOptionsNodeset } from "../../caseOptions";
import {
	type ComparisonContext,
	type RewriteControl,
	rewriteWithheld,
} from "../../emissionRewrites";
import { moduleExpressionContexts } from "../../expressionContext";
import {
	caseListStepDatumId,
	entryDatumIdResolver,
	entryDatumIds,
	projectFormLinkSessionExpression,
	selectedCaseSessionDatum,
	sessionDataRef,
} from "../../formLinkProjection";
import {
	projectCaseListFilter,
	projectSearchButtonCondition,
} from "../../hqJson/caseList";
import {
	type HqInterpolation,
	type HqXPath,
	hqXPath,
	hqXPathText,
} from "../../hqJson/xpath";
import {
	type LookupWireNaming,
	lookupWireNaming,
	lookupXformInstanceId,
} from "../../lookup/naming";
import { lookupOptionsNodeset } from "../../lookupOptions";
import {
	isSearchChoiceFixture,
	searchChoiceFixtureSource,
} from "../../queriedChoices";
import {
	CASE_LIST_LOOKUP_COUNT_DATA_NAME,
	companionOpeningCanHaveResults,
} from "../../sessionContext";
import {
	bindCaseTextVariables,
	caseTextKeyVariants,
	caseTextWireKey,
} from "../../suite/case-list/calculationText";
import { detailBindings } from "../../suite/case-list/detailBindings";
import { detailTabConditionWire } from "../../suite/case-list/detailTabCondition";
import { detailRowExpressionWire } from "../../suite/case-list/detailTabRows";
import {
	deviceLookupExtraFormulaWire,
	deviceLookupResultFormulaWire,
} from "../../suite/case-list/deviceLookup";
import { mappingCondition } from "../../suite/case-list/mappingCondition";
import { emitNormalizedExcludedOwnerIdsExpression } from "../../suite/case-list/nodesetFilter";
import {
	hqCalculatedSortExpression,
	hqExpressionField,
} from "../../suite/case-list/orderPlanOptions";
import { resultCalculationExpressionWire } from "../../suite/case-list/resultDetailText";
import { emitSearchFilterValue } from "../../suite/case-search/nativeFilters";
import { projectSearchValue } from "../../suite/case-search/projectSearch";
import { searchPromptWire } from "../../suite/case-search/searchPrompts";
import { searchWireShape } from "../../suite/case-search/searchWireShape";
import { searchInputInstanceId } from "../../suite/case-search/types";
import {
	emitFormDisplayConditionForHq,
	emitModuleDisplayCondition,
	menuBadgeExpression,
} from "../../suite/displayConditions";
import { rethrowWorkStop } from "../../workMeter";
import { fieldBindType } from "../../xform/bindType";
import {
	type AttachmentUrlTarget,
	captureUrlCalculate,
} from "../../xform/captureUrlNode";
import {
	bindLookupFilterFieldPaths,
	buildCaseOperations,
	type CaseOperationPlaces,
	caseOperationPlaceKey,
	collectFieldLocations,
} from "../../xform/caseOps";
import { planConstraintCollections } from "../../xform/constraintCollections";
import { datetimeCaseValue } from "../../xform/datetimeCaseValue";
import { formEmission, linkContextOf } from "../../xform/documentFormEmission";
import { FormPath } from "../../xform/formPath";
import { planGeneratedNodes } from "../../xform/generatedNodes";
import { itextIdFor } from "../../xform/itextIds";
import { bindFormSyntax } from "../../xpath/expressionAst";
import {
	type FormNodeProjection,
	formBindCoordinate,
	formNodeProjection,
} from "../../xpath/formNodeProjection";
import {
	type FormParseIssue,
	FormParseRefusal,
} from "../../xpath/formParseIssues";
import type {
	FoldApi,
	FormParseScope,
	FormReadingHooks,
} from "../../xpath/formParseScope";
import {
	alwaysReadLookupInstances,
	type FormSyntax,
	formSyntaxKey,
	literalInstanceId,
	needsInstanceDeclaration,
} from "../../xpath/formSyntax";
import { JAVAROSA_NATIVE_FUNCTIONS } from "../../xpath/functionCapabilities";
import {
	instanceForRead,
	instanceSourcesAfterScan,
} from "../../xpath/instanceSources";
import { w } from "../../xpath/wire/builders";
import { toWire, type WireTermBindings } from "../../xpath/wire/fromExpression";
import { InstanceSink, sessionInstance } from "../../xpath/wire/instances";
import { serializeWire } from "../../xpath/wire/serialize";
import type { WireExpr } from "../../xpath/wire/tree";
import { bindCalculationText } from "../caseList/calculationText";
import { sameAtGeneratedBinds } from "../caseManagement/selectorPaths";
import {
	expandHqShortcuts,
	type HqInterpolationSlot,
	hqInterpolationSlot,
	interpolateHqXPath,
	syntaxOf,
} from "../hqInterpolation";
import { lookupNameRefusal, undiscoveredLookupName } from "../lookupNames";
import type { PendingExpression, ReadMode } from "../pendingExpressions";
import {
	type CompareOptions,
	firstDifference,
	sameSyntax,
	sameXPathText,
} from "../syntaxCompare";
import {
	readFormSyntax,
	readStoredNameSyntax,
	sharedFormSyntax,
} from "../syntaxRead";
import type { ReadSourceNames, SourceNodeRef } from "../xform";
import { attachmentTargetIn } from "../xform/attachmentAddress";
import { HOLE, matchesTemplateIn } from "../xform/generated";
import type { SlotPrint } from "./canonical";
import {
	emptyFingerprintBranches,
	readsFingerprintValue,
	visitSyntax,
} from "./findings";
import {
	core,
	EXPRESSION_FOLDS,
	type FoldEnv,
	type OperationPlaceReads,
	recordOnlyArm,
} from "./folds";
import type { ExpressionReadEnv } from "./index";
import { nativeInstancePaths } from "./nativeInstancePaths";
import {
	holdsUntypedTemporalLiteral,
	typedWhereRequired,
} from "./temporalLiterals";

// ── The mode a slot prints in ────────────────────────────────────────

/** The mode a slot's expression prints in: the XForm attribute it is, or the
 *  HQ JSON interpolation it carries. A search filter row is no slot's: it
 *  prints as CSQL, which `csqlRead.ts` compares. */
export type SlotPrintMode = Extract<
	ReadMode,
	{ readonly target: "xform" | "hq-json" }
>;

/** The mode the production emitter prints a slot in: the HQ JSON
 *  interpolation it carries, or the XForm attribute it is (a validation
 *  condition prints a predicate's own node as `.`). */
export function slotReadMode(
	doc: BlueprintDoc,
	ref: SlotContextRef,
): SlotPrintMode {
	if (ref.entity === "field")
		return { target: "xform", constraint: ref.slot === "validate" };
	if (ref.entity === "form") {
		switch (ref.slot) {
			case "form_display_condition": {
				const form = doc.forms[ref.uuid];
				return {
					target: "hq-json",
					interpolation:
						form !== undefined && CASE_LOADING_FORM_TYPES.has(form.type)
							? "case"
							: "no-case",
				};
			}
			case "form_badge":
			case "form_entry_value":
			case "form_selection_source":
			case "form_link_condition":
			case "form_link_datum_xpath":
				return { target: "hq-json", interpolation: "none" };
			default:
				return { target: "xform", constraint: false };
		}
	}
	return { target: "hq-json", ...moduleSlotMode(ref.slot) };
}

/** Whether two stored texts of an HQ JSON slot are one expression to a
 *  runtime: each interpolated as HQ's build interpolates the slot
 *  (`hqInterpolation.ts::interpolateHqXPath`, which writes `#session/` as
 *  `instance('commcaresession')/session/`), then compared as one tree. Where
 *  either text has no interpolation for the slot (a case shorthand on a slot
 *  that opens no case), the two are compared as stored. */
export function sameSlotText(
	doc: BlueprintDoc,
	ref: SlotContextRef,
	a: string,
	b: string,
): boolean {
	const mode = slotReadMode(doc, ref);
	const slot =
		mode.target === "hq-json" &&
		mode.interpolation !== "none" &&
		mode.interpolation !== "enum-key"
			? hqInterpolationSlot(doc, ref, mode.interpolation)
			: undefined;
	if (slot !== undefined) {
		const left = syntaxOf(a, slot);
		const right = syntaxOf(b, slot);
		if (left.ok && right.ok) return sameSyntax(left.syntax, right.syntax);
	}
	return sameXPathText(a, b);
}

function moduleSlotMode(
	slot: Extract<SlotContextRef, { entity: "module" }>["slot"],
): { readonly interpolation: HqInterpolation } {
	switch (slot) {
		case "module_display_condition":
		case "search_input_required_when":
		case "case_detail_tab_filter":
			return { interpolation: "no-case" };
		case "case_list_filter":
			return { interpolation: "case" };
		case "search_input_validation_rule":
			return { interpolation: "no-dots" };
		default:
			return { interpolation: "none" };
	}
}

// ── The scope ────────────────────────────────────────────────────────

/** The form whose answers a slot's context reads, if any. */
export function slotForm(
	doc: BlueprintDoc,
	ref: SlotContextRef,
): Uuid | undefined {
	if (ref.entity === "form") return ref.uuid;
	if (ref.entity === "field") return formOfField(doc, ref.uuid);
	return undefined;
}

/** Core's function names, with the handlers the parser admits: the only
 *  names an app's text may call. */
const READ_FUNCTIONS: ReadonlySet<string> = new Set([
	...JAVAROSA_NATIVE_FUNCTIONS,
	"jr:itext",
	"jr:choice-name",
	"here",
	"instance",
	"current",
]);

/** The source references a node of the graph may be named by, in the order
 *  a source is asked for them: a count placement's element, then model
 *  iteration's attribute. */
function sourceRefsOf(
	form: ReturnType<typeof formStructure>,
	node: FormNodeRef,
): readonly SourceNodeRef[] {
	switch (node.kind) {
		case "field": {
			const field = form?.fields.get(node.uuid);
			if (
				field?.kind === "repeat" &&
				field.repeatMode === "query_bound" &&
				node.role === undefined
			)
				return [{ kind: "query-row", repeat: node.uuid }];
			return [{ kind: "field", uuid: node.uuid }];
		}
		case "repeat-row":
			return [
				{
					kind: "generated",
					purpose: node.attribute === "id" ? "query-id" : "query-index",
					owner: node.repeat,
				},
				{
					kind: "repeat-attribute",
					repeat: node.repeat,
					attribute: node.attribute,
				},
			];
		case "repeat":
			if (node.role === "count-result")
				return [{ kind: "generated", purpose: "count", owner: node.repeat }];
			return [
				{ kind: "generated", purpose: node.role, owner: node.repeat },
				{
					kind: "repeat-attribute",
					repeat: node.repeat,
					attribute:
						node.role === "query-ids"
							? "ids"
							: node.role === "query-count"
								? "count"
								: "current_index",
				},
			];
		default:
			return [];
	}
}

/** The projection that names each node of `form` as the source named it
 *  (the form's own root, each field under its source name, and each
 *  generated node the form reader folded under the name the source gave
 *  it), and as the emitter names it where the source names it nothing. */
export function sourceNodeProjection(
	doc: BlueprintDoc,
	form: Uuid,
	names: ReadSourceNames,
): FormNodeProjection {
	const structure = formStructure(doc, form);
	if (structure === undefined)
		throw new Error(
			`The form ${form} has no complete structure to name. The reader builds a source projection only for a form the provisional document holds.`,
		);
	const wire = formNodeProjection(doc, structure, { surface: "wire" });
	const step: FormNodeProjection["step"] = (node) => {
		const own = wire.step(node);
		if (own === undefined) return undefined;
		if (node.kind === "form-root") return { name: names.root };
		for (const ref of sourceRefsOf(structure, node)) {
			const path = names.nodePath(ref);
			const name = path?.at(-1);
			// A source path spells an attribute's segment with its `@`.
			if (name !== undefined)
				return ref.kind === "repeat-attribute"
					? {
							name: name.startsWith("@") ? name.slice(1) : name,
							attribute: true,
						}
					: { name };
		}
		// A possible carrier in the canonical plan is no evidence a source
		// actually contains it. The repeat reader supplies its saved node.
		if (node.kind === "repeat" && node.role === "count-result")
			return undefined;
		return own;
	};
	return {
		graph: wire.graph,
		caseEffectChildren: wire.caseEffectChildren,
		step,
		path(node) {
			const coordinates = wire.graph.path(node);
			if (coordinates === undefined) return undefined;
			// A form path is rooted at `data`, the root every source Nova reads
			// holds; a source rooted elsewhere prints otherwise and reads as
			// unrecognized.
			let path = FormPath.root(structure.dataRootName);
			for (const coordinate of coordinates.slice(1)) {
				const projected = step(coordinate);
				if (projected === undefined || projected.wildcard) return undefined;
				path = projected.attribute
					? path.attr(projected.name)
					: path.child(projected.name);
			}
			return path;
		},
	};
}

/** A fold site recorder for one bind, and the nodes a fold is binding
 *  plainly, which are offered no fold. */
interface FoldSites {
	readonly used: Set<string>;
	readonly spans: Map<string, { readonly from: number; readonly to: number }>;
	readonly plain: Set<FormSyntax>;
	/** A recognized instant operation is still an instant operation when
	 * typing a literal in one of its operands changes the bound tree. */
	readonly lowered: WeakSet<Expression>;
	/** Set where the bind read the listed case inside another query of cases. */
	listedCaseInQuery?: true;
}

interface SuiteReadSources {
	readonly sources: ReadonlyMap<string, string>;
	readonly missingTable?: string;
	readonly missingSearchFixture?: string;
}

function readsSearchChoiceProjection(pending: PendingExpression): boolean {
	return (
		isSearchChoiceSlot(pending.ref.slot) &&
		pending.ref.slot !== "search_choice_rows"
	);
}

const requiredIds = new WeakMap<PendingExpression, ReadonlySet<string>>();
export function requiredInstanceIds(
	pending: PendingExpression,
): ReadonlySet<string> {
	const known = requiredIds.get(pending);
	if (known !== undefined) return known;
	const ids = new Set<string>();
	const wire = sharedFormSyntax(pending.text);
	const parsed =
		!wire.ok && pending.text.includes(".")
			? readStoredNameSyntax(pending.text)
			: wire;
	if (parsed.ok && parsed.node !== undefined)
		visitSyntax(parsed.node, (node) => {
			const id = literalInstanceId(node);
			if (
				id &&
				(pending.lookupUsesDeclaredInstances ||
					(readsSearchChoiceProjection(pending) &&
						isSearchChoiceFixture(id.value)) ||
					id.value.includes(".") ||
					needsInstanceDeclaration(node, pending.text))
			)
				ids.add(id.value);
		});
	requiredIds.set(pending, ids);
	return ids;
}

/** Core accepts a grouped literal ID. HQ adds a factory instance from a
 * scanner-visible spelling in one of the generated entry's actual texts. */
export function suiteReadSources(
	doc: BlueprintDoc,
	pending: PendingExpression,
	env: ExpressionReadEnv,
	invalidPreset?: (id: string) => void,
): SuiteReadSources | undefined {
	const mode = pending.mode;
	const text = pending.slotText ?? pending.text;
	if (
		mode.target !== "hq-json" ||
		(!text.includes("instance") && !text.includes("&"))
	)
		return undefined;
	const ids = requiredInstanceIds(pending);
	if (
		ids.size === 0 &&
		pending.navigationSources === undefined &&
		env.factories === undefined &&
		invalidPreset === undefined
	)
		return undefined;
	const slot =
		mode.interpolation !== "none" && mode.interpolation !== "enum-key"
			? hqInterpolationSlot(doc, pending.ref, mode.interpolation)
			: undefined;
	const runtime =
		slot === undefined
			? { ok: true as const, text }
			: interpolateHqXPath(text, slot);
	const projection = readsSearchChoiceProjection(pending);
	const scanned = projection
		? searchChoiceReadSources(doc, pending)
		: instanceSourcesAfterScan(
				pending.suiteSources ?? new Map(),
				{
					rendered: runtime.ok ? runtime.text : "",
				},
				undefined,
				env.factories,
				invalidPreset,
			);
	// An actual declaration is stronger than guessing from this slot's
	// spelling, including a declaration HQ did not put on this entry.
	let sources = scanned;
	if (pending.navigationSources) {
		const resolved = new Map(scanned);
		for (const [id, source] of pending.navigationSources) {
			if (source === null) resolved.delete(id);
			else resolved.set(id, source);
		}
		// Bind only the lookup's own arguments against the candidate. A
		// plain list must earn its generated column at assembly. A tile
		// keeps the typed lookup on Web Apps alone, where it never runs.
		// The observed routes and every other instance stay as HQ gave them.
		if (
			pending.ref.slot === "device_lookup_extra_value" &&
			pending.lookupNeedsSession
		) {
			const { id, src } = sessionInstance();
			if (pending.navigationSources.get(id) === null) resolved.set(id, src);
		}
		sources = resolved;
	}
	let definite = ids;
	const isFixture = projection
		? isSearchChoiceFixture
		: (id: string) => id.startsWith("item-list:");
	if (pending.lookupUsesDeclaredInstances || projection) {
		const parsed = sharedFormSyntax(pending.text);
		definite =
			parsed.ok && parsed.node
				? alwaysReadLookupInstances(parsed.node)
				: new Set();
		const potentiallyUnused = [...ids].filter(
			(id) => isFixture(id) && !definite.has(id) && !sources.has(id),
		);
		if (potentiallyUnused.length > 0)
			sources = new Map([
				...sources,
				...potentiallyUnused.map(
					(id) => [id, searchChoiceFixtureSource(id)] as const,
				),
			]);
	}
	const missing = [...definite].find((id) => isFixture(id) && !sources.has(id));
	return {
		sources,
		...(missing === undefined
			? {}
			: missing.startsWith("item-list:")
				? { missingTable: missing.slice("item-list:".length) }
				: { missingSearchFixture: missing }),
	};
}

function searchChoiceReadSources(
	doc: BlueprintDoc,
	pending: PendingExpression,
): ReadonlyMap<string, string> {
	const sources = new Map(pending.suiteSources);
	if (pending.ref.entity !== "module") return sources;
	const input = searchInstanceOf(doc.modules[pending.ref.uuid]);
	// The query manager installs both names when it evaluates the current
	// choices, even when no suite expression has declared these aliases.
	sources.set("search-input", "jr://instance/search-input");
	if (input !== undefined)
		sources.set(
			input,
			`jr://instance/search-input/${input.slice("search-input:".length)}`,
		);
	return sources;
}

/** Only an expression evaluated inside the XForm shares its local declarations.
 * A form's menu condition and return links run under the suite entry. */
export function instanceSourcesOf(
	doc: BlueprintDoc,
	pending: PendingExpression,
	env: ExpressionReadEnv,
): ReadonlyMap<string, string> | undefined {
	if (pending.mode.target !== "xform")
		return suiteReadSources(doc, pending, env)?.sources;
	const form = slotForm(doc, pending.ref);
	const sources =
		form === undefined ? undefined : env.formReadSources?.get(form);
	if (sources !== undefined) return sources;
	return instanceSourcesAfterScan(
		(form === undefined ? undefined : env.instanceSources.get(form)) ??
			new Map(),
		{ xmlValue: pending.text },
		undefined,
		env.factories,
	);
}

/** The scope a registration's text binds in: the slot of the real
 *  document, the lookup catalog, the source's own names and the reading
 *  hook. `withdrawn` holds the fold sites withdrawn so far in this slot,
 *  as `foldId:from:to`. */
export function readingScope(
	doc: BlueprintDoc,
	pending: PendingExpression,
	env: ExpressionReadEnv,
	withdrawn: ReadonlySet<string>,
	native?: ReturnType<typeof nativeInstancePaths>,
): FormParseScope {
	return scopeWith(
		doc,
		pending,
		env,
		withdrawn,
		{
			used: new Set(),
			spans: new Map(),
			plain: new Set(),
			lowered: new WeakSet(),
		},
		native?.syntax,
		native?.localIds,
	);
}

function scopeWith(
	doc: BlueprintDoc,
	pending: PendingExpression,
	env: ExpressionReadEnv,
	withdrawn: ReadonlySet<string>,
	sites: FoldSites,
	root?: FormSyntax,
	localIds?: ReadonlyMap<number, string>,
): FormParseScope {
	const form = slotForm(doc, pending.ref);
	const names = form === undefined ? undefined : env.sourceNames.get(form);
	const itextUnits = form === undefined ? undefined : env.itextUnits.get(form);
	const instanceSources = instanceSourcesOf(doc, pending, env);
	const generated =
		form === undefined ? undefined : env.generatedValues.get(form);
	const operationIdPaths =
		(form === undefined ? undefined : env.operationIdPaths.get(form)) ??
		new Map<string, Uuid>();
	const sourceProjection =
		form !== undefined && names !== undefined
			? sourceNodeProjection(doc, form, names)
			: undefined;
	const place =
		form !== undefined && caseOperationSlot(pending.ref)
			? operationPlaceReads(doc, form, pending.ref, env)
			: undefined;
	const bind =
		place?.targetPath === undefined || sourceProjection === undefined
			? undefined
			: formBindCoordinate(sourceProjection, place.targetPath);
	const reached = reachedSlot(doc, pending);
	const reading: FormReadingHooks = {
		functions: READ_FUNCTIONS,
		itextUnit: (id) => itextUnits?.get(id),
		instanceSource: (id, at) => {
			const localId = localIds?.get(at) ?? id;
			return { localId, source: instanceForRead(localId, instanceSources) };
		},
		generatedValue: (path) => generated?.get(path)?.calculate,
		fold: (node, context, api) =>
			proposeFold(node, context, api, {
				doc,
				operationIdPaths,
				withdrawn,
				sites,
				...(reached === undefined ? {} : { readsReached: reached }),
				...(place === undefined ? {} : { place }),
				...(root === undefined ? {} : { root }),
			}),
		// Core's casedb answers a `name` step with a blank node
		// (`CaseChildElement.getChildrenWithName`), so in an app's text it is
		// a read of the property called `name`, never the case's name.
		caseNameAlias: false,
		listedCaseInQuery: () => {
			sites.listedCaseInQuery = true;
		},
	};
	return {
		doc,
		slot: pending.ref,
		lookup: env.lookup,
		...(sourceProjection === undefined ? {} : { sourceProjection }),
		...bind,
		reading,
	};
}

/** A reached read describes the worker's case database. Search Results and
 * other details can have a different row population. */
function reachedSlot(
	doc: BlueprintDoc,
	pending: PendingExpression,
): FoldEnv["readsReached"] {
	const { ref, mode } = pending;
	if (ref.entity !== "module") return undefined;
	const module = doc.modules[ref.uuid];
	if (module === undefined || effectiveCaseSearchConfig(module) !== undefined)
		return undefined;
	if (ref.slot === "case_list_column_expression") return true;
	return ref.slot === "case_list_filter" &&
		ordinaryDeviceCaseList(doc, ref.uuid) &&
		mode.target === "hq-json" &&
		mode.interpolation === "case"
		? true
		: undefined;
}

/** The site key of one fold over one span of the source. */
export function foldSite(
	id: string,
	span: { readonly from: number; readonly to: number },
): string {
	return `${id}:${span.from}:${span.to}`;
}

/** The first proposal of the slot's rule set's folds, in table order, at a
 *  site not withdrawn. A proposal whose parts the binder refuses is no
 *  proposal: the node binds plainly. */
function proposeFold(
	node: FormSyntax,
	context: ExpressionContext,
	api: FoldApi,
	options: {
		readonly doc: BlueprintDoc;
		readonly operationIdPaths: ReadonlyMap<string, Uuid>;
		readonly withdrawn: ReadonlySet<string>;
		readonly sites: FoldSites;
		readonly readsReached?: FoldEnv["readsReached"];
		readonly place?: OperationPlaceReads;
		readonly root?: FormSyntax;
	},
): Expression | undefined {
	if (options.sites.plain.has(node)) return undefined;
	for (const fold of EXPRESSION_FOLDS) {
		if (!fold.ruleSets.includes(context.ruleSet)) continue;
		const own = foldSite(fold.id, node);
		if (options.withdrawn.has(own)) continue;
		const reported: string[] = [];
		let ownReading = false;
		const env: FoldEnv = {
			doc: options.doc,
			operationIdPaths: options.operationIdPaths,
			withdrawn: options.withdrawn,
			wasWithdrawn: (id, at) => options.withdrawn.has(foldSite(id, at)),
			...(options.readsReached === undefined
				? {}
				: { readsReached: options.readsReached }),
			...(options.place === undefined ? {} : { place: options.place }),
			...(options.root === undefined ? {} : { root: options.root }),
			bindPlain(at, context) {
				options.sites.plain.add(at);
				try {
					return api.bind(at, context);
				} finally {
					options.sites.plain.delete(at);
				}
			},
			use(span) {
				const site = foldSite(fold.id, span);
				if (options.withdrawn.has(site)) return false;
				reported.push(site);
				options.sites.spans.set(site, span);
				return true;
			},
			ownReading() {
				ownReading = true;
			},
		};
		let proposal: Expression | undefined;
		try {
			proposal = fold.propose(node, context, api, env);
		} catch (error) {
			rethrowWorkStop(error);
			if (error instanceof FormParseRefusal) continue;
			throw error;
		}
		if (proposal === undefined) continue;
		if (fold.id === "instant-comparison") options.sites.lowered.add(proposal);
		if (context.ruleSet === "form" && recordOnlyArm(proposal))
			throw new Error(
				`The fold ${fold.id} proposed a tree in a ${context.ruleSet} slot it isn't offered to. Check \`EXPRESSION_FOLDS\`: a fold names the rule sets whose slots can hold its arm.`,
			);
		// The node's own reading claims no site, as a plain binding claims none.
		if (ownReading) return proposal;
		if (reported.length === 0) {
			options.sites.used.add(own);
			options.sites.spans.set(own, node);
		} else for (const site of reported) options.sites.used.add(site);
		return proposal;
	}
	return undefined;
}

// ── The print ────────────────────────────────────────────────────────

/** The lookup naming of each catalog, one per catalog, so every answer
 *  kept by naming (`caseOperationPlaces`, the form link projection context)
 *  is kept once for a reading. */
const namings = new WeakMap<LookupDefinitionIndex, LookupWireNaming>();

/** The lookup naming a reading prints under: the catalog's tags and column
 *  names, one naming object for each catalog. The naming reads each
 *  definition's id, tag and columns alone, which the catalog's index holds.
 *  It is made from a copy of the definitions, so an answer that holds the
 *  naming, frozen as the answer is kept, freezes nothing of the catalog. */
export function catalogNaming(lookup: LookupDefinitionIndex): LookupWireNaming {
	let naming = namings.get(lookup);
	if (naming === undefined) {
		naming = lookupWireNaming(
			structuredClone([
				...lookup.values(),
			]) as unknown as readonly LookupTableDefinition[],
		);
		namings.set(lookup, naming);
	}
	return naming;
}

function namingOf(env: ExpressionReadEnv): LookupWireNaming {
	return catalogNaming(env.lookup);
}

/** The slots of a form the case operation emitter prints: a Save to Case
 *  block's expressions, and the form's own open and close conditions where
 *  a block of its own holds them. */
function caseOperationSlot(
	ref: SlotContextRef,
): ref is Extract<SlotContextRef, { entity: "form" }> {
	return (
		ref.entity === "form" &&
		(ref.slot.startsWith("case_operation_") ||
			ref.slot === "form_open_condition" ||
			ref.slot === "form_close_condition")
	);
}

/** Whether `expression`, a case write's whole value, is a literal the
 *  emitter writes as the text CommCare HQ stores for a moment: a write to a
 *  date-and-time property takes its value through `datetimeCaseValue`
 *  (`xform/caseOps.ts`), which folds a literal to that text and wraps every
 *  other value, a wrapper the case reader takes off before it registers the
 *  value, so only a literal is printed through it here. */
function writesStoredInstantLiteral(
	doc: BlueprintDoc,
	formUuid: Uuid,
	ref: Extract<SlotContextRef, { entity: "form" }>,
	expression: Expression,
	context: ExpressionContext,
): boolean {
	const expectation = context.profile.expectation;
	if (expectation.kind === "assignment" && expectation.submittedText)
		return false;
	if (
		ref.slot !== "case_operation_write_value" ||
		expression.kind !== "term" ||
		expression.term.kind !== "literal"
	)
		return false;
	const member = ref.member as {
		readonly operationUuid?: Uuid;
		readonly property?: string;
	};
	const operation = doc.forms[formUuid]?.caseOperations?.find(
		(candidate) => candidate.uuid === member.operationUuid,
	);
	if (operation === undefined) return false;
	const caseType =
		(operation as { readonly retype?: string }).retype ??
		operationCaseType(doc, formUuid, operation);
	return (
		effectiveCaseTypes(doc)
			.find((type) => type.name === caseType)
			?.properties.find((property) => property.name === member.property)
			?.data_type === "datetime"
	);
}

/** Where the production emitter prints each case operation expression of a
 *  form (`xform/caseOps.ts::buildCaseOperations`), per document, form and
 *  naming: the bindings of the node the expression's text stands in, or the
 *  error the emitter met building the form's blocks. The form's expression
 *  emission is the one the XForm builder prints under (`formEmission` with
 *  no print options); a throw while making it leaves nothing kept. */
const caseOperationPlacesOf = documentAnswerBy(
	"Save to Case places of a form",
	// The naming is a catalog's one naming (`catalogNaming`) or the shared
	// identity naming: an object that never changes while it is a key.
	(formUuid: Uuid, naming: LookupWireNaming) => [formUuid, naming],
	(
		doc,
		formUuid: Uuid,
		naming: LookupWireNaming,
	): CaseOperationPlaces | Error => {
		const emission = formEmission(doc, formUuid, naming, {}).emission;
		try {
			const found: CaseOperationPlaces = new Map();
			const moduleUuid = moduleUuidOfForm(doc, formUuid);
			const mod =
				moduleUuid === undefined ? undefined : doc.modules[moduleUuid];
			const own =
				moduleUuid === undefined
					? undefined
					: selectedCaseSessionDatum(
							doc,
							linkContextOf(doc, naming),
							moduleUuid,
							formUuid,
						);
			const several = own?.maxSelectValue !== undefined;
			buildCaseOperations(
				doc,
				formUuid,
				planGeneratedNodes(doc, formUuid),
				mod?.caseType || undefined,
				new InstanceSink(),
				emission,
				naming,
				own !== undefined && !several ? sessionDataRef(own.id) : undefined,
				several ? own?.id : undefined,
				null,
				found,
			);
			return found;
		} catch (error) {
			rethrowWorkStop(error);
			return error instanceof Error ? error : new Error(String(error));
		}
	},
);

function caseOperationPlaces(
	doc: BlueprintDoc,
	formUuid: Uuid,
	naming: LookupWireNaming,
): ReadonlyMap<string, WireTermBindings> {
	const places = caseOperationPlacesOf(doc, formUuid, naming);
	if (places instanceof Error) throw places;
	return places;
}

/** What the emitter prints through `current()` at the node a Save to Case
 *  block's expression stands in (its place, `caseOperationPlaces`), parsed
 *  and keyed by syntax; undefined where no block holds the slot. Per
 *  document, form, place and naming. */
const operationPlaceReadsOf = documentAnswerBy(
	"current() reads of a Save to Case place",
	// The naming is a catalog's one naming (`catalogNaming`): an object that
	// never changes while it is a key.
	(formUuid: Uuid, placeKey: string, naming: LookupWireNaming) => [
		formUuid,
		placeKey,
		naming,
	],
	(
		doc,
		formUuid: Uuid,
		placeKey: string,
		naming: LookupWireNaming,
	): OperationPlaceReads | undefined => {
		let bindings: WireTermBindings | undefined;
		try {
			bindings = caseOperationPlaces(doc, formUuid, naming).get(placeKey);
		} catch (error) {
			rethrowWorkStop(error);
			// The emitter builds no block for this form, so nothing is printed
			// from a block's node.
			return undefined;
		}
		if (bindings === undefined) return undefined;
		const keyOf = (text: string) => currentRootedKeyIn(doc, text);
		return {
			targetPath: bindings.caseOperationTargetPath,
			operationIds: currentRootedReads(bindings.operationIds, keyOf),
			fields: currentRootedReads(bindings.formFields, keyOf),
			selectedCaseRowId:
				bindings.selectedCaseRowId === undefined
					? undefined
					: keyOfCurrentBinding(bindings.selectedCaseRowId, keyOf),
			relativeSelectedCaseRowId: (() => {
				const id = bindings.selectedCaseRowId;
				if (id?.k !== "path" || id.root.k !== "current") return undefined;
				const wire = { ...id, root: { k: "context" } } as const;
				const text = serializeWire(wire, {
					target: "xform",
					constraint: false,
				}).text;
				const parsed = readFormSyntax(text);
				return parsed.ok && parsed.node
					? formSyntaxKey(core(parsed.node))
					: undefined;
			})(),
		};
	},
);

function operationPlaceReads(
	doc: BlueprintDoc,
	formUuid: Uuid,
	ref: Extract<SlotContextRef, { entity: "form" }>,
	env: ExpressionReadEnv,
): OperationPlaceReads | undefined {
	return operationPlaceReadsOf(
		doc,
		formUuid,
		caseOperationPlaceKey(ref),
		namingOf(env),
	);
}

/** What the emitter's print of a slot binds beside its context: where a
 *  Save to Case block's node holds the slot, the questions its place binds.
 *  A relative read keeps its own path. */
export function slotPrint(
	doc: BlueprintDoc,
	ref: SlotContextRef,
	env: ExpressionReadEnv,
): SlotPrint {
	return slotPrintUnder(doc, ref, namingOf(env));
}

/** `slotPrint` under a lookup naming the caller holds: the questions a
 *  block's place binds are the same under every naming, which names only
 *  tables and columns. */
export function slotPrintUnder(
	doc: BlueprintDoc,
	ref: SlotContextRef,
	naming: LookupWireNaming,
): SlotPrint {
	// A select's choices from a table or from cases print every question of
	// the form through `bindLookupFilterFieldPaths` (the slot's print above)
	// unless the read supplies its own path.
	if (ref.entity === "field" && ref.slot === "lookup_options_source") {
		const formUuid = slotForm(doc, ref);
		return formUuid === undefined
			? {}
			: { boundFields: collectFieldLocations(doc, formUuid) };
	}
	if (!caseOperationSlot(ref)) return {};
	let bindings: WireTermBindings | undefined;
	try {
		bindings = caseOperationPlaces(doc, ref.uuid, naming).get(
			caseOperationPlaceKey(ref),
		);
	} catch (error) {
		rethrowWorkStop(error);
		// The emitter builds no block for this form.
		return {};
	}
	const fields = bindings?.formFields;
	if (fields === undefined) return {};
	if (ref.slot !== "case_operation_write_value") return { boundFields: fields };
	// A saved property's explicit current() collapses to the default only
	// for answers the block already reads from its enclosing repeat rows.
	// Look up just the questions the expression names in the emitter's map.
	return {
		boundFields: {
			has(uuid) {
				const wire = fields.get(uuid);
				return wire?.k === "path" && wire.root.k === "current";
			},
		},
	};
}

/** The syntax key of each text a block's place prints, or undefined where the
 *  text is not read from `current()`, per document and text: every place of
 *  a form prints its reads at its own depth, so places at one depth print
 *  the same texts, and each is read with the grammar once a document. The
 *  answer is the text's alone; the document is how long it is kept. */
const currentRootedKeyIn = documentAnswerBy(
	"current()-rooted syntax key of a text",
	(text: string) => text,
	(_doc, text: string) => currentRootedKey(text),
);

/** Each of `wires` the emitter prints from `current()`, by the key of its
 *  parsed syntax. A path from any other root (the form's, an instance's)
 *  prints no `current()`, so it is neither printed nor read. */
function currentRootedReads(
	wires: ReadonlyMap<Uuid, WireExpr> | undefined,
	keyOf: (text: string) => string | undefined,
): ReadonlyMap<string, Uuid> {
	const keyed = new Map<string, Uuid>();
	for (const [uuid, wire] of wires ?? []) {
		if (wire.k === "path" && wire.root.k !== "current") continue;
		const key = keyOfCurrentBinding(wire, keyOf);
		if (key !== undefined) keyed.set(key, uuid);
	}
	return keyed;
}

function keyOfCurrentBinding(
	wire: WireExpr,
	keyOf: (text: string) => string | undefined,
) {
	return keyOf(
		serializeWire(wire, { target: "xform", constraint: false }).text,
	);
}

/** The key of `text`'s parsed syntax where it is read from `current()`. */
function currentRootedKey(text: string): string | undefined {
	const read = readFormSyntax(text);
	const node = read.ok ? read.node : undefined;
	if (node === undefined) return undefined;
	let root = core(node);
	while (root.kind === "child" && root.left !== undefined)
		root = core(root.left);
	return root.kind === "call" && root.name === "current"
		? formSyntaxKey(core(node))
		: undefined;
}

/** The predicate a generated nodeset holds on its row step, as the
 *  emitter prints it inside the nodeset: the `index`-th predicate of the
 *  last step, or undefined where the emitter wrote none. */
function rowPredicate(nodeset: WireExpr, index: number): WireExpr | undefined {
	if (nodeset.k !== "path") return undefined;
	return nodeset.steps.at(-1)?.predicates[index];
}

/** The owner list inside `suite/wire.ts::normalizeSpace`'s two `replace`
 *  calls, as `emitNormalizedExcludedOwnerIdsExpression` builds them. */
function normalizedList(wire: WireExpr): WireExpr {
	const outer =
		wire.k === "call" && wire.fn === "replace" ? wire.args[0] : undefined;
	const inner =
		outer?.k === "call" && outer.fn === "replace" ? outer.args[0] : undefined;
	if (inner === undefined)
		throw new Error(
			"The owner list is no longer written inside the whitespace normalization of `suite/wire.ts::normalizeSpace`. The search reader removes that wrapper before the list is read; change the two together.",
		);
	return inner;
}

/**
 * The ids of a form's earlier creates as a Save to Case block's expression
 * prints them under a print control. The emitter prints each from the node
 * the expression stands in, through `current()`
 * (`xform/caseOps.ts::bindOperationPaths`), where an author in CommCare HQ
 * may write the create block's absolute path (`paths`, the form's
 * `DraftForm.operationIdPaths`). Core resolves the two to one node wherever
 * the absolute path names one: a create outside every repeat, or a create in
 * the block's own repeat read outside a row predicate, which Core
 * contextualizes to the block's entry (`TreeReference.contextualize`), so
 * there the relocation is `default-reads-current`, as it is for an answer's
 * read (`xpath/wire/formReads.ts::placeBindingWithheld`). Inside a row
 * predicate (a runtime target's selector, or a row read's filter) the
 * absolute path of a create in a repeat names every entry, and the
 * relocation is `row-predicate-current`. Where the control withholds the
 * relocation at a site, the read prints the absolute path; a create of
 * Case Management, which no block holds, has none. The emitter asks the map
 * once per read, in print order, the order a site level counts.
 */
function relocatedOperationIdAt(
	doc: BlueprintDoc,
	formUuid: Uuid,
	ref: SlotContextRef,
	types: ExpressionContext,
	ids: ReadonlyMap<Uuid, WireExpr> | undefined,
	paths: ReadonlyMap<string, Uuid> | undefined,
	rewrites: RewriteControl,
):
	| ((uuid: Uuid, context: ExpressionContext) => WireExpr | undefined)
	| undefined {
	if (ids === undefined || paths === undefined || paths.size === 0) return;
	const absolute = new Map<Uuid, WireExpr>();
	for (const [text, uuid] of paths) {
		// The path the case reader built from the block's node names
		// (`saveToCase.ts::createPaths`), `/<root>/<name>/…/@case_id`.
		const [, , ...names] = text.split("/");
		if (names.length === 0) continue;
		absolute.set(
			uuid,
			w.form(
				names.map((name) =>
					name.startsWith("@") ? w.attr(name.slice(1)) : w.step(name),
				),
			),
		);
	}
	const repeated = new Set(
		(doc.forms[formUuid]?.caseOperations ?? []).flatMap((operation) =>
			operation.forEach?.repeat === undefined ? [] : [operation.uuid],
		),
	);
	const selectsExistingCase = (operationUuid: Uuid) =>
		doc.forms[formUuid]?.caseOperations?.find(
			({ uuid }) => uuid === operationUuid,
		)?.target?.kind === "expression";
	const selector =
		(ref.slot === "case_operation_target_expression" &&
			selectsExistingCase(ref.member.operationUuid)) ||
		ref.slot === "case_operation_link_target_expression";
	const root = activeRowScope(types);
	return (uuid, context) => {
		const printed = ids.get(uuid);
		const spelled = absolute.get(uuid);
		if (printed === undefined || spelled === undefined) return printed;
		const inRowPredicate = selector || activeRowScope(context) !== root;
		return rewriteWithheld(
			rewrites,
			repeated.has(uuid) && inRowPredicate
				? "row-predicate-current"
				: "default-reads-current",
		)
			? spelled
			: printed;
	};
}

interface SlotPrintOptions {
	readonly attachmentTarget?: AttachmentUrlTarget;
	readonly projection?: FormNodeProjection;
	readonly rewrites?: RewriteControl;
	readonly bindCalculationText?: true;
}

/** The text the production emitter writes for `expression` in `ref`'s
 *  slot, in `slotReadMode(doc, ref)`, with `rewrites` withheld or reported.
 *  Throws where the emitter refuses the tree, which the checker refuses. */
export function printSlot(
	doc: BlueprintDoc,
	ref: SlotContextRef,
	expression: Expression,
	env: ExpressionReadEnv,
	print: SlotPrintOptions = {},
): string {
	return printSlotWith(
		doc,
		ref,
		expression,
		namingOf(env),
		env.operationIdPaths,
		print,
		env.implicitAnswer,
	);
}

/**
 * `printSlot` under a lookup naming the caller holds and with no rewrite withheld, which reads
 * nothing of a reading: the export's print of a document's own slot, as the canonical form asks
 * it of every rewrite it makes (`canon.ts`). Undefined where the emitter refuses the tree.
 */
export function printSlotUnder(
	doc: BlueprintDoc,
	ref: SlotContextRef,
	expression: Expression,
	naming: LookupWireNaming,
): string | undefined {
	try {
		return printSlotWith(doc, ref, expression, naming, NO_OPERATION_IDS, {});
	} catch (error) {
		rethrowWorkStop(error);
		return undefined;
	}
}

/** Projecting a value rebinds the current node and clears the row stack.
 * Keep the source row and value identities without sibling predicates. */
function projectedBinding(
	source: Expression,
	types: ExpressionContext,
): unknown {
	while (source.kind === "filtered-nodes") source = source.of;
	if (source.kind === "project")
		return [projectedBinding(source.of, types), source.value];
	if (source.kind === "cases")
		return [expressionRowScope(source, types), { ...source, where: undefined }];
	if (source.kind === "term") return { ...source.term, filters: undefined };
	if ("where" in source) return { ...source, where: undefined };
	return source;
}

/** A relative path can print identically in predicates over different
 * questions or rows. Key it by the resolved node and row bindings. */
function comparisonKey(
	text: string,
	{ types, root, comparisonRelations, comparisonProjection }: ComparisonContext,
): string {
	return canonicalJsonText([
		types.contextNode && formNodeKey(types.contextNode),
		types.inFormStepTest,
		types.rows,
		root,
		comparisonRelations,
		types.projectedNode,
		types.projectedLookupColumn,
		comparisonProjection && projectedBinding(comparisonProjection, types),
		text,
	]);
}

/** The comparison trace for an earlier adoption's review. Capture each
 * comparison after resolving its operands in context, including the tests
 * in a range, membership or switch. Keep validation counts inline for this
 * trace so the name of a generated calculation cannot hide its predicates. */
export function printSlotWithComparisons(
	doc: BlueprintDoc,
	ref: SlotContextRef,
	expression: Expression,
	naming: LookupWireNaming,
	comparisonQueries?: WeakMap<Expression, Expression>,
):
	| {
			readonly text: string;
			readonly instants: readonly string[];
			readonly other: readonly string[];
	  }
	| undefined {
	const instants: string[] = [];
	const other: string[] = [];
	const mode = slotReadMode(doc, ref);
	try {
		const text = printSlotWith(doc, ref, expression, naming, NO_OPERATION_IDS, {
			rewrites: {
				withhold: new Set(["validation-counts-moved"]),
				comparisonQueries,
				observeComparison(wire, lowered, context) {
					const key = comparisonKey(serializeWire(wire, mode).text, context);
					(lowered ? instants : other).push(key);
				},
			},
		});
		return { text, instants, other };
	} catch (error) {
		rethrowWorkStop(error);
		return undefined;
	}
}

const NO_OPERATION_IDS: ExpressionReadEnv["operationIdPaths"] = new Map();

function printSlotWith(
	doc: BlueprintDoc,
	ref: SlotContextRef,
	expression: Expression,
	naming: LookupWireNaming,
	operationIdPaths: ExpressionReadEnv["operationIdPaths"],
	print: SlotPrintOptions,
	implicitAnswer?: ExpressionReadEnv["implicitAnswer"],
): string {
	const mode = slotReadMode(doc, ref);
	const text = (wire: WireExpr | undefined): string => {
		if (wire === undefined) return "";
		return serializeWire(wire, mode).text;
	};
	const hq = (value: HqXPath | null): string =>
		value === null ? "" : hqXPathText(value);
	if (ref.entity === "module") {
		const mod = doc.modules[ref.uuid];
		if (mod === undefined)
			throw new Error(`The menu ${ref.uuid} is not in the document.`);
		const expressions = moduleExpressionContexts(doc, ref.uuid, naming);
		const rewrites = print.rewrites;
		switch (ref.slot) {
			case "module_badge":
				return text(
					menuBadgeExpression(
						expression,
						expressions({ slot: ref.slot }),
						naming,
						undefined,
						undefined,
						rewrites,
					),
				);
			case "module_display_condition":
				return text(
					emitModuleDisplayCondition(
						{ displayCondition: expression },
						expressions({ slot: ref.slot }),
						naming,
						rewrites,
					),
				);
			case "case_list_action_condition":
				return text(
					caseListActionCondition(
						doc,
						ref.uuid,
						{ kind: "condition", condition: expression },
						"hq-json",
						naming,
						rewrites,
					),
				);
			case "case_list_filter":
				// The case a menu above chose, under its id before HQ aligns a
				// child entry with its root menu, as the emitter writes it.
				return hq(
					projectCaseListFilter(
						expression,
						undefined,
						expressions,
						naming,
						caseListStepDatumId(doc, ref.uuid, "chainId"),
						rewrites,
					),
				);
			case "project_search_parameter":
				return text(
					projectSearchValue(
						expression,
						ref.member.parameterUuid,
						expressions,
						naming,
						searchInstanceOf(mod),
						caseListStepDatumId(doc, ref.uuid, "chainId"),
						rewrites,
					),
				);
			case "search_button_display_condition":
				return hq(
					projectSearchButtonCondition(
						expression,
						expressions,
						naming,
						rewrites,
					),
				);
			case "excluded_owner_ids":
				// The search reader registers the list without the whitespace
				// normalization the emitter writes around it, so the list is
				// printed without it too.
				return text(
					normalizedList(
						emitNormalizedExcludedOwnerIdsExpression(
							expression,
							expressions({ slot: ref.slot }),
							naming,
							searchInstanceOf(mod),
							rewrites,
						),
					),
				);
			case "case_list_mapping_condition":
				return text(
					mappingCondition(
						ref.member.columnUuid,
						{ uuid: ref.member.rowUuid, when: expression },
						w.context([w.self()]),
						{
							expressions,
							lookupNaming: naming,
							inline: moduleFormsReadSearch(mod),
						},
						"hq-json",
						undefined,
						rewrites,
					),
				);
			case "case_list_sort_expression":
				return text(
					hqCalculatedSortExpression(
						{ uuid: ref.member.sortUuid, expression },
						mod,
						doc,
						expressions,
						naming,
						rewrites,
					),
				);
			case "case_form_context_line":
				return hq(
					hqXPath(
						toWire(expression, {
							target: "hq-json",
							root: "casedb",
							rewrites,
							types: expressions({ slot: "case_form_context_line" }),
							bindings: {
								...detailBindings(doc, mod),
								...(naming && {
									lookup: { naming: naming, instanceScope: "suite" },
								}),
							},
						}),
					),
				);
			case "case_detail_tab_rows":
			case "case_detail_tab_filter":
				return text(
					detailRowExpressionWire(
						expression,
						ref.member.tabUuid,
						ref.slot,
						"hq-json",
						"casedb",
						expressions,
						naming,
						detailBindings(doc, mod),
						rewrites,
					),
				);
			case "case_detail_tab_condition":
				return hq(
					hqXPath(
						detailTabConditionWire(
							expression,
							ref.member.tabUuid,
							expressions,
							"hq-json",
							"casedb",
							naming,
							detailBindings(doc, mod),
							rewrites,
						),
					),
				);
			case "search_filter_value":
				return text(
					emitSearchFilterValue(
						expression,
						ref.member.filterUuid,
						expressions,
						searchInstanceOf(mod),
						naming,
						caseListStepDatumId(doc, ref.uuid),
						rewrites?.observeComparison ? rewrites : undefined,
					),
				);
			case "device_lookup_extra_value":
				return text(
					deviceLookupExtraFormulaWire(
						expression,
						ref.member.extraUuid,
						expressions,
						"hq-json",
						naming,
						caseListStepDatumId(doc, ref.uuid, "chainId"),
						rewrites,
					),
				);
			case "device_lookup_result_key":
				return text(
					deviceLookupResultFormulaWire(
						expression,
						expressions,
						"hq-json",
						naming,
						caseListStepDatumId(doc, ref.uuid, "chainId"),
						rewrites,
					),
				);
			case "case_list_column_expression": {
				const column = caseListMemberOf(
					mod.caseListConfig?.columns,
					ref.member.columnUuid,
				);
				if (column?.kind !== "calculated")
					throw new Error(
						`The column ${ref.member.columnUuid} is no calculated column of its menu.`,
					);
				// A sort usually puts an inline answer in the ordinary slot.
				// First try the implicit Results field when it already matches
				// the source. Only the ordinary slot guards string(answer), so
				// its rewrite positions cannot be replayed on Results.
				const resultOnly = column.searchResultCalculation;
				const movesToOrdinary =
					ref.member.branch === "search-result" &&
					resultOnly?.searchOnly &&
					canonicalSearchAnswerColumn(mod, {
						...column,
						searchResultCalculation: { ...resultOnly, expression },
					}) &&
					!(
						column.sort?.priority === 0 &&
						!rewrites &&
						implicitAnswer?.(doc, mod.uuid) === column.uuid
					);
				if (ref.member.branch === "search-result" && !movesToOrdinary) {
					const result = resultCalculationExpressionWire(expression, {
						columnUuid: column.uuid,
						menu: mod,
						expressions,
						bindings: {
							...detailBindings(doc, mod),
							lookup: { naming, instanceScope: "suite" },
						},
						target: "hq-json",
						branch: "search-result",
						rewrites,
					});
					if (!print.bindCalculationText || !column.texts) return text(result);
					const variants = caseTextKeyVariants(result, column.texts);
					const keys = column.texts.map(({ uuid }) =>
						caseTextWireKey(uuid, variants.get(uuid)),
					);
					return bindCalculationText(
						text(bindCaseTextVariables(result, variants)),
						keys,
						column.texts,
					);
				}
				const wire = hqExpressionField(
					{ ...column, expression, searchResultCalculation: undefined },
					mod,
					doc,
					"details",
					naming,
					expressions,
					rewrites,
				);
				const field = text(wire);
				if (!print.bindCalculationText || !column.texts) return field;
				// Project the emitted field with the enum keys HQ sees. The
				// parser recognizes the translated pieces this column owns.
				const variants = caseTextKeyVariants(wire, column.texts);
				const keys = column.texts.map(({ uuid }) =>
					caseTextWireKey(uuid, variants.get(uuid)),
				);
				return bindCalculationText(field, keys, column.texts);
			}
			case "case_search_filter":
			case "search_input_predicate":
				throw new Error("A search filter row prints as CSQL, never here.");
			default: {
				const input = caseListMemberOf(
					mod.caseListConfig?.searchInputs,
					ref.member.searchInputUuid,
				);
				if (input === undefined)
					throw new Error(
						`The Search field ${ref.member.searchInputUuid} is not in its menu.`,
					);
				// The control reaches this slot's print alone: the field's other slots print too, as
				// the export prints them.
				const slot = ref.slot;
				const wire = searchPromptWire(
					withSearchSlot(input, slot, expression),
					undefined,
					expressions,
					naming,
					searchInstanceOf(mod),
					(one) => (one === slot ? rewrites : undefined),
				);
				switch (ref.slot) {
					case "search_input_default":
					case "search_input_hidden_value":
						return text(wire.defaultValue);
					case "search_input_required_when":
						return text(wire.required?.test);
					case "search_input_validation_rule":
						return text(wire.validation?.test);
					case "search_choice_rows":
						return text(wire.itemset?.nodeset);
					case "search_choice_label": {
						const label = wire.itemset?.label;
						// The prompt reader owns the translation marker, so the binding
						// round trip compares the path inside it.
						return text(
							label?.k === "call" && label.fn === "jr:itext"
								? label.args[0]
								: label,
						);
					}
					case "search_choice_value":
						return text(wire.itemset?.value);
					case "search_choice_sort":
						return text(wire.itemset?.sort);
					case "search_input_options":
						return text(
							wire.itemset === undefined
								? undefined
								: rowPredicate(wire.itemset.nodeset, 0),
						);
				}
			}
		}
	}
	const formUuid = slotForm(doc, ref);
	if (formUuid === undefined)
		throw new Error(`The slot ${ref.slot} of ${ref.uuid} has no form.`);
	const { emission, bindings } = formEmission(doc, formUuid, naming, print);
	if (ref.entity === "form") {
		if (ref.slot === "form_display_condition" || ref.slot === "form_badge") {
			const moduleUuid = moduleUuidOfForm(doc, formUuid);
			if (moduleUuid === undefined)
				throw new Error(`The form ${formUuid} has no menu.`);
			const links = linkContextOf(doc, naming);
			const own = selectedCaseSessionDatum(doc, links, moduleUuid, formUuid);
			if (ref.slot === "form_badge")
				return text(
					menuBadgeExpression(
						expression,
						emission.context(ref),
						naming,
						own?.id,
						entryDatumIdResolver(
							entryDatumIds(doc, links, moduleUuid, formUuid),
						),
						print.rewrites,
					),
				);
			return text(
				emitFormDisplayConditionForHq(
					{ displayCondition: expression },
					emission.context(ref),
					naming,
					own?.id,
					entryDatumIdResolver(entryDatumIds(doc, links, moduleUuid, formUuid)),
					print.rewrites,
				),
			);
		}
		if (
			ref.slot === "form_selection_source" ||
			ref.slot === "form_entry_value"
		) {
			const menu = moduleUuidOfForm(doc, formUuid);
			if (!menu) throw new Error(`The form ${formUuid} has no menu.`);
			const datumId = entryDatumIdResolver(
				entryDatumIds(doc, linkContextOf(doc, naming), menu, formUuid),
			);
			return text(
				entryValueWire(
					doc,
					formUuid,
					ref.member.supplyUuid,
					ref.slot,
					expression,
					datumId,
					naming,
					undefined,
					print.rewrites?.observeComparison ? print.rewrites : undefined,
				),
			);
		}
		if (
			ref.slot === "form_link_condition" ||
			ref.slot === "form_link_datum_xpath"
		)
			return text(
				projectFormLinkSessionExpression(
					doc,
					linkContextOf(doc, naming),
					formUuid,
					expression,
					ref,
					print.rewrites,
				),
			);
		if (caseOperationSlot(ref)) {
			// A Save to Case block's expression prints with the bindings of the
			// node it stands in: answers in its repeat and earlier creates'
			// ids through `current()`, the case read from the block's case.
			const place = caseOperationPlaces(doc, formUuid, naming).get(
				caseOperationPlaceKey(ref),
			);
			if (place !== undefined) {
				// The control reaches this print as it reaches every other, so a
				// guard or a lowering the block's value holds is withheld here too.
				const types = emission.context(ref);
				const build = {
					target: "xform",
					types,
					form: emission.projection,
					bindings:
						print.rewrites === undefined
							? place
							: {
									...place,
									operationIdAt: relocatedOperationIdAt(
										doc,
										formUuid,
										ref,
										types,
										place.operationIds,
										operationIdPaths.get(formUuid),
										print.rewrites,
									),
								},
					...(print.rewrites === undefined ? {} : { rewrites: print.rewrites }),
				} as const;
				return text(
					writesStoredInstantLiteral(doc, formUuid, ref, expression, types)
						? datetimeCaseValue(expression, build)
						: toWire(expression, build),
				);
			}
			if (ref.slot.startsWith("case_operation_"))
				throw new Error(
					`No Save to Case block of form ${formUuid} holds its ${ref.slot}, so Nova writes that expression nowhere in the form's source.`,
				);
		}
		return text(emission.lower(expression, ref));
	}
	if (isProseSlotRef(ref)) return text(emission.lower(expression, ref));
	const field = doc.fields[ref.uuid];
	const projection = emission.projection;
	switch (ref.slot) {
		case "validate": {
			const path = projection.path({ kind: "field", uuid: ref.uuid });
			if (path === undefined)
				throw new Error(`The question ${ref.uuid} has no path to print.`);
			const generated = planGeneratedNodes(doc, formUuid);
			const plan = planConstraintCollections(
				expression,
				ref.uuid,
				doc,
				path,
				(n) => generated.constraintCount(ref.uuid, n),
				print.rewrites,
			);
			return text(emission.lower(plan.expression, ref, plan.overrides));
		}
		case "default_value":
			return field !== undefined &&
				fieldBindType(
					field,
					effectiveCaseTypes(doc),
					fieldCaseWriteViews(doc, ref.uuid),
				) === "xsd:dateTime"
				? text(emission.startingDatetime(expression, ref))
				: text(emission.lower(expression, ref));
		case "lookup_options_source": {
			const choices =
				field !== undefined && "optionsSource" in field
					? (field.optionsSource as SelectOptionsSource | undefined)
					: undefined;
			const path = projection.path({ kind: "field", uuid: ref.uuid });
			if ((choices?.kind !== "cases" && choices?.kind !== "lookup") || !path)
				throw new Error(
					`The question ${ref.uuid} takes no choices from a table or from cases.`,
				);
			const formFields = bindLookupFilterFieldPaths(
				collectFieldLocations(doc, formUuid),
				path,
			);
			if (choices.kind === "cases")
				return text(
					rowPredicate(
						caseOptionsNodeset(
							{ ...choices, filter: expression },
							emission.context(ref),
							{
								formFields,
								formCaseProperty: bindings.formCaseProperty,
								userPropertySlugs: userPropertySlugsByUuid(doc),
								lookup: { naming, instanceScope: "xform" },
							},
							projection,
							print.rewrites,
						),
						1,
					),
				);
			return text(
				rowPredicate(
					lookupOptionsNodeset(
						{ ...choices, filter: expression },
						{
							target: "xform",
							types: emission.context(ref),
							naming,
							instanceScope: "xform",
							form: projection,
							bindings: {
								formFields,
								userPropertySlugs: userPropertySlugsByUuid(doc),
							},
							...(print.rewrites === undefined
								? {}
								: { rewrites: print.rewrites }),
						},
					),
					0,
				),
			);
		}
		default:
			return text(emission.lower(expression, ref));
	}
}

/** The instance a menu's Search answers are read from, as the HQ JSON
 *  projection names it. */
function searchInstanceOf(
	mod: BlueprintDoc["modules"][string],
): `search-input:${string}` | undefined {
	const config = mod.caseSearchConfig;
	if (config === undefined) return undefined;
	const wire = searchWireShape(config, mod?.searchResultsName);
	return wire === undefined ? undefined : searchInputInstanceId(wire);
}

/** A Search field with one of its expression slots holding `expression`. */
function withSearchSlot<
	T extends NonNullable<
		BlueprintDoc["modules"][string]["caseListConfig"]
	>["searchInputs"][number],
>(input: T, slot: string, expression: Expression): T {
	const record = input as T & Record<string, unknown>;
	switch (slot) {
		case "search_input_default":
			return { ...record, default: expression };
		case "search_input_hidden_value":
			return { ...record, value: expression };
		case "search_input_required_when":
			return {
				...record,
				required: { ...(record.required as object), when: expression },
			};
		case "search_input_validation_rule":
			return {
				...record,
				validation: { ...(record.validation as object), rule: expression },
			};
		case "search_input_options":
			return {
				...record,
				options: { ...(record.options as object), filter: expression },
			};
		case "search_choice_rows":
			return {
				...record,
				options: { ...(record.options as object), rows: expression },
			};
		case "search_choice_label":
			return {
				...record,
				options: { ...(record.options as object), rowLabel: expression },
			};
		case "search_choice_value":
			return {
				...record,
				options: { ...(record.options as object), rowValue: expression },
			};
		case "search_choice_sort":
			return {
				...record,
				options: { ...(record.options as object), rowSort: expression },
			};
		default:
			return input;
	}
}

// ── One slot judged ──────────────────────────────────────────────────

/** Why a registration did not bind: HQ's interpolation refused the text, its
 *  syntax did not parse, the binder refused it, or the slot is a `case` slot
 *  of a form whose entry Nova's projection gives no case-selecting datum. */
export type SlotRefusal =
	| {
			readonly kind: "lookup-name";
			readonly entryId: string;
			readonly name: string;
			readonly key: string;
	  }
	| {
			readonly kind: "interpolation";
			readonly code: "case-reference" | "fixture-value";
	  }
	| { readonly kind: "syntax" }
	| { readonly kind: "parse"; readonly issues: readonly FormParseIssue[] }
	| { readonly kind: "missing-companion-calculation" }
	| { readonly kind: "no-case-datum" };

export type SlotJudgment =
	| { readonly kind: "refused"; readonly cause: SlotRefusal }
	| {
			readonly kind: "bound";
			readonly candidate: Expression;
			/** `S` and `P` of the method. */
			readonly source: FormSyntax;
			readonly print: FormSyntax;
			readonly equal: boolean;
			/** The fold sites the bind used, as `foldId:from:to` of the source,
			 *  outermost first. */
			readonly foldSites: readonly string[];
			/** The innermost used fold site whose span holds the first
			 *  difference, where the trees differ. */
			readonly withdraw?: string;
			/** The source node at which the trees first differ. */
			readonly difference?: FormSyntax;
	  }
	/** The emitter refused to print the candidate (it throws only for a tree
	 *  the checker refuses); the checker's refusal is the claim. */
	| {
			readonly kind: "unprintable";
			readonly candidate: Expression;
			readonly source: FormSyntax;
			readonly foldSites: readonly string[];
	  };

/** HQ's text as a runtime reads it, for this registration. */
export function preparedSource(
	doc: BlueprintDoc,
	pending: PendingExpression,
):
	| { readonly ok: true; readonly syntax: FormSyntax; readonly text: string }
	| { readonly ok: false; readonly cause: SlotRefusal } {
	const mode = pending.mode;
	let slot: HqInterpolationSlot | undefined;
	if (
		mode.target === "hq-json" &&
		mode.interpolation !== "none" &&
		mode.interpolation !== "enum-key"
	) {
		slot = hqInterpolationSlot(doc, pending.ref, mode.interpolation);
		if (slot === undefined)
			return { ok: false, cause: { kind: "no-case-datum" } };
	}
	const read = syntaxOf(pending.text, slot);
	if (read.ok) return read;
	return {
		ok: false,
		cause:
			read.reason === "syntax"
				? { kind: "syntax" }
				: { kind: "interpolation", code: read.reason },
	};
}

/** The comparison of a slot's two trees: its rule set and, for a form slot,
 *  the source's own instance and itext ids mapped to Nova's. */
export function compareOptionsFor(
	doc: BlueprintDoc,
	pending: PendingExpression,
	env: ExpressionReadEnv,
	ruleSet: RuleSet,
): CompareOptions {
	if (pending.ref.slot === "search_input_validation_rule")
		return { ruleSet, searchAnswerContext: true, searchAssertion: true };
	if (pending.ref.slot === "search_input_required_when")
		return { ruleSet, searchAssertion: true };
	const form = slotForm(doc, pending.ref);
	const xform = slotReadMode(doc, pending.ref).target === "xform";
	if (form === undefined || !xform) return { ruleSet };
	const sources = instanceSourcesOf(doc, pending, env);
	const units = env.itextUnits.get(form);
	const structure = formStructure(doc, form);
	const selectedCaseRow =
		pending.ref.entity === "form" &&
		pending.ref.slot.startsWith("case_operation_")
			? operationPlaceReads(doc, form, pending.ref, env)
			: undefined;
	return {
		ruleSet,
		...(selectedCaseRow?.selectedCaseRowId &&
			selectedCaseRow.relativeSelectedCaseRowId && {
				selectedRowPaths: {
					current: selectedCaseRow.selectedCaseRowId,
					relative: selectedCaseRow.relativeSelectedCaseRowId,
				},
			}),
		...(pending.ref.slot === "case_operation_write_value" && {
			preserveCond: true,
		}),
		instanceId: (id) => {
			const bound = instanceForRead(id, sources);
			switch (bound?.kind) {
				case "table":
					return lookupXformInstanceId(bound.tag);
				case "selected":
					return bound.datum;
				case "native":
					return bound.id;
				default:
					return id;
			}
		},
		itextId: (id) => {
			const unit = units?.get(id);
			if (unit === undefined) return id;
			return itextIdFor(doc, unit, structure) ?? id;
		},
	};
}

/** Nova's print of a candidate, as a runtime reads it: interpolated where
 *  the slot is one HQ interpolates, then parsed. Undefined where the
 *  emitter refuses the tree or the print does not read back. */
export function printedSyntax(
	doc: BlueprintDoc,
	pending: PendingExpression,
	candidate: Expression,
	env: ExpressionReadEnv,
	rewrites?: RewriteControl,
	attachmentTarget?: AttachmentUrlTarget,
): FormSyntax | undefined {
	const form = slotForm(doc, pending.ref);
	const names = form === undefined ? undefined : env.sourceNames.get(form);
	let text: string;
	try {
		text = printSlot(doc, pending.ref, candidate, env, {
			bindCalculationText: true,
			attachmentTarget,
			...(form !== undefined && names !== undefined
				? { projection: sourceNodeProjection(doc, form, names) }
				: {}),
			...(rewrites === undefined ? {} : { rewrites }),
		});
	} catch (error) {
		rethrowWorkStop(error);
		return undefined;
	}
	const mode = slotReadMode(doc, pending.ref);
	if (
		mode.target === "hq-json" &&
		mode.interpolation !== "none" &&
		mode.interpolation !== "enum-key"
	) {
		const slot = hqInterpolationSlot(doc, pending.ref, mode.interpolation);
		if (slot === undefined) return undefined;
		const interpolated = interpolateHqXPath(text, slot);
		if (!interpolated.ok) return undefined;
		text = interpolated.text;
	}
	const read = readFormSyntax(text);
	if (!read.ok || read.node === undefined) return undefined;
	return read.node;
}

/** A registration's text bound to its candidate, with the fold sites the
 *  bind used. */
export interface BoundSlot {
	readonly candidate: Expression;
	readonly attachmentTarget?: AttachmentUrlTarget;
	/** `S` of the method: HQ's text as a runtime reads it. */
	readonly source: FormSyntax;
	/** The source spelling after adding explicit Core numeric coercions, where certified. */
	readonly comparisonSource?: FormSyntax;
	/** The fold sites the bind used, as `foldId:from:to` of the source,
	 *  outermost first. */
	readonly foldSites: readonly string[];
	readonly spans: ReadonlyMap<
		string,
		{ readonly from: number; readonly to: number }
	>;
	/** Where the bind read the listed case inside another query of cases
	 *  (`current()/…` in a slot that lists cases), which no tree Nova holds
	 *  reads, so the candidate reads the inner row there. */
	readonly listedCaseInQuery?: true;
}

/** A refusal refers only to an actual table or column in this source's
 * catalog and slot. A literal or a different table's same-named column
 * cannot stand behind it. */
function boundNameRefusal(
	candidate: Expression,
	pending: PendingExpression,
	env: ExpressionReadEnv,
): SlotRefusal | undefined {
	for (const ref of extractAstLookupReferences({
		ast: candidate,
		carrierUuid: pending.ref.uuid,
		location: { scope: pending.ref.entity },
	}).flatMap(readReferences)) {
		const table = env.lookup.get(ref.tableId);
		if (table === undefined) continue;
		const column = table.columns.find((one) => one.id === ref.columnId);
		const member =
			ref.memberId === undefined
				? undefined
				: (column === undefined ? table.attributes : column.properties)?.find(
						(one) => one.id === ref.memberId,
					);
		const slot = pending.ref.slot;
		const found =
			lookupNameRefusal(table.tag, slot, "tag") ??
			(column === undefined
				? undefined
				: lookupNameRefusal(column.wireName, slot, "column")) ??
			(member === undefined
				? undefined
				: lookupNameRefusal(member.wireName, slot, "column"));
		if (found !== undefined)
			return {
				kind: "lookup-name",
				entryId: found.claim.entry,
				name: found.name,
				key: found.claim.key ?? "",
			};
	}
}

const diagnosticCatalogs = new WeakMap<ExpressionReadEnv["lookup"], boolean>();

function catalogNeedsNameDiagnostics(env: ExpressionReadEnv): boolean {
	let needed = diagnosticCatalogs.get(env.lookup);
	if (needed === undefined) {
		// The case list filter takes every suite restriction, a display
		// condition HQ's own XPath check, and a form's read of a tag HQ's form
		// builder's.
		const refused = (name: string, part: "tag" | "column") =>
			lookupNameRefusal(name, "case_list_filter", part) !== undefined ||
			lookupNameRefusal(name, "form_display_condition", part) !== undefined ||
			lookupNameRefusal(name, "calculate", part) !== undefined;
		needed = [...env.lookup.values()].some(
			(table) =>
				refused(table.tag, "tag") ||
				table.columns.some((column) => refused(column.wireName, "column")),
		);
		diagnosticCatalogs.set(env.lookup, needed);
	}
	return needed;
}

/** Check all physical entries of this form's content. A case selection alone
 * does not supply a companion result. A shadow or named opening value can. */
export function fingerprintQueryAlwaysAbsent(
	doc: BlueprintDoc,
	formUuid: Uuid,
	env: ExpressionReadEnv,
): boolean {
	const form = doc.forms[formUuid];
	if (!form) return false;
	const content = form.shadowOf?.form ?? formUuid;
	return Object.values(doc.forms).every((candidate) => {
		if ((candidate.shadowOf?.form ?? candidate.uuid) !== content) return true;
		if (
			env.entryFactsRefused.has(candidate.uuid) ||
			env.computedDatums
				.get(candidate.uuid)
				?.has(CASE_LIST_LOOKUP_COUNT_DATA_NAME) ||
			candidate.computedDatums?.some(
				({ key }) => key === CASE_LIST_LOOKUP_COUNT_DATA_NAME,
			)
		)
			return false;
		const menu = moduleUuidOfForm(doc, candidate.uuid);
		return (
			menu !== undefined &&
			!companionOpeningCanHaveResults(doc, menu, candidate.uuid)
		);
	});
}

/** A guard can preserve a native fallback now and still observe a companion
 * value after the builder adds an entry that supplies one. */
export function guardedFingerprintWithoutSupply(
	doc: BlueprintDoc,
	pending: PendingExpression,
	env: ExpressionReadEnv,
	syntax: FormSyntax,
): boolean {
	if (!pending.text.includes(CASE_LIST_LOOKUP_COUNT_DATA_NAME)) return false;
	const form = slotForm(doc, pending.ref);
	if (
		form === undefined ||
		!fingerprintQueryAlwaysAbsent(doc, form, env) ||
		instanceSourcesOf(doc, pending, env)?.get("commcaresession") !==
			"jr://instance/session"
	)
		return false;
	const branches = emptyFingerprintBranches(syntax);
	return branches !== undefined && readsFingerprintValue(branches.skipped);
}

/** Bind `pending.text` against `doc` with every fold on but the `withdrawn`
 *  sites. */
export function bindSlot(
	doc: BlueprintDoc,
	pending: PendingExpression,
	env: ExpressionReadEnv,
	withdrawn: ReadonlySet<string>,
):
	| { readonly kind: "refused"; readonly cause: SlotRefusal }
	| { readonly kind: "bound"; readonly bound: BoundSlot } {
	const suiteSources = suiteReadSources(doc, pending, env);
	const missingTable = suiteSources?.missingTable;
	if (missingTable !== undefined) {
		const { name, claim } = undiscoveredLookupName(missingTable);
		return {
			kind: "refused",
			cause: {
				kind: "lookup-name",
				entryId: claim.entry,
				key: claim.key ?? "",
				name,
			},
		};
	}
	if (suiteSources?.missingSearchFixture !== undefined)
		return {
			kind: "refused",
			cause: {
				kind: "lookup-name",
				entryId: "case-search/choice-projection-fixture-is-not-loaded",
				key: pending.key,
				name: suiteSources.missingSearchFixture,
			},
		};
	// The source spells identity-bearing names before HQ performs case
	// interpolation. If HQ would replace a dot, or Core cannot tokenize a
	// stored XML name, bind that original spelling solely to name the refusal.
	// Never install a candidate derived from this diagnostic grammar.
	if (
		env.lookup.size > 0 &&
		/[^ -~]|\./u.test(pending.text) &&
		catalogNeedsNameDiagnostics(env)
	) {
		const mode = pending.mode;
		const site =
			mode.target === "hq-json" &&
			mode.interpolation !== "none" &&
			mode.interpolation !== "enum-key"
				? hqInterpolationSlot(doc, pending.ref, mode.interpolation)
				: undefined;
		const spelling =
			site === undefined
				? pending.text
				: expandHqShortcuts(pending.text, site.caseXPath);
		const original = readStoredNameSyntax(spelling);
		if (original.ok && original.node !== undefined) {
			const raw = bindFormSyntax(
				spelling,
				readingScope(
					doc,
					mode.target === "hq-json"
						? {
								...pending,
								text: spelling,
								slotText: spelling,
								mode: { target: "hq-json", interpolation: "none" },
							}
						: pending,
					env,
					withdrawn,
				),
				original.node,
			);
			if (raw.ok && raw.expression !== undefined) {
				const refusal = boundNameRefusal(raw.expression, pending, env);
				if (refusal !== undefined) return { kind: "refused", cause: refusal };
			}
		}
	}
	const prepared = preparedSource(doc, pending);
	if (!prepared.ok) return { kind: "refused", cause: prepared.cause };
	const sites: FoldSites = {
		used: new Set(),
		spans: new Map(),
		plain: new Set(),
		lowered: new WeakSet(),
	};
	const instanceSources = instanceSourcesOf(doc, pending, env);
	const native = nativeInstancePaths(prepared.syntax, instanceSources);
	// A value a device works out inside a search row is no slot's whole source.
	const scope = scopeWith(
		doc,
		pending,
		env,
		withdrawn,
		sites,
		env.rowValues === true ? undefined : native.syntax,
		native.localIds,
	);
	const attachmentTarget =
		pending.ref.entity === "field" &&
		pending.ref.slot === "calculate" &&
		doc.fields[pending.ref.uuid]?.kind === "hidden"
			? attachmentTargetIn(native.syntax)
			: undefined;
	if (attachmentTarget !== undefined) {
		const form = slotForm(doc, pending.ref);
		const root =
			form === undefined
				? undefined
				: (env.sourceNames.get(form)?.root ?? doc.forms[form]?.dataRootName);
		const capture = matchesTemplateIn(
			native.syntax,
			captureUrlCalculate(w.context([w.step(HOLE)]), attachmentTarget, root),
			HOLE,
		);
		if (capture !== undefined) {
			const bound = bindFormSyntax(prepared.text, scope, capture);
			const value =
				bound.ok && bound.expression?.kind === "term"
					? bound.expression.term
					: undefined;
			if (
				value?.kind === "field" &&
				!value.role &&
				!value.filters &&
				isCaptureFieldKind(doc.fields[value.uuid]?.kind ?? "")
			) {
				return {
					kind: "bound",
					bound: {
						candidate: {
							kind: "term",
							term: {
								kind: "capture-link",
								field: value.uuid,
								...(value.spelling === undefined
									? {}
									: { spelling: value.spelling }),
							},
						},
						source: prepared.syntax,
						attachmentTarget,
						foldSites: [],
						spans: new Map(),
					},
				};
			}
		}
	}
	const parsed = bindFormSyntax(prepared.text, scope, native.syntax);
	if (!parsed.ok)
		return { kind: "refused", cause: { kind: "parse", issues: parsed.issues } };
	if (parsed.expression === undefined)
		return { kind: "refused", cause: { kind: "syntax" } };
	if (
		pending.ref.entity === "field" &&
		pending.ref.slot === "calculate" &&
		instanceSources?.get("commcaresession") === "jr://instance/session" &&
		pending.text.includes(CASE_LIST_LOOKUP_COUNT_DATA_NAME) &&
		alwaysUnpacksAbsentCompanionResult(parsed.expression)
	) {
		const form = slotForm(doc, pending.ref);
		if (form !== undefined && fingerprintQueryAlwaysAbsent(doc, form, env))
			return {
				kind: "refused",
				cause: { kind: "missing-companion-calculation" },
			};
	}
	// A literal spelled as a date or a date and time is typed where its
	// position requires the type, as the typed one prints the same text.
	const context = holdsUntypedTemporalLiteral(parsed.expression)
		? slotContext(doc, pending.ref, lookupTypes(env))
		: undefined;
	const typed =
		context === undefined
			? parsed.expression
			: typedWhereRequired(parsed.expression, context, {
					lowered: sites.lowered,
				});
	const candidate = retainDeviceDatetimeDefault(
		doc,
		pending,
		env,
		typed,
		prepared.syntax,
	);
	// A name of plain ASCII letters can still be one a slot refuses (a form's
	// read of a table tagged __proto__, which HQ's form builder drops).
	if (env.lookup.size > 0 && catalogNeedsNameDiagnostics(env)) {
		const refusal = boundNameRefusal(candidate, pending, env);
		if (refusal !== undefined) return { kind: "refused", cause: refusal };
	}
	const foldSites = [...sites.used].sort((a, b) => {
		const left = sites.spans.get(a);
		const right = sites.spans.get(b);
		if (left === undefined || right === undefined) return 0;
		return left.from - right.from || right.to - left.to;
	});
	return {
		kind: "bound",
		bound: {
			candidate,
			source: prepared.syntax,
			foldSites,
			spans: sites.spans,
			...(sites.listedCaseInQuery && { listedCaseInQuery: true }),
		},
	};
}

/** Keep a native starting expression when its own cast preserves a clock
 * differently from Nova's normalized starting value. */
function retainDeviceDatetimeDefault(
	doc: BlueprintDoc,
	pending: PendingExpression,
	env: ExpressionReadEnv,
	expression: Expression,
	source: FormSyntax,
): Expression {
	const ref = pending.ref;
	if (ref.entity !== "field" || ref.slot !== "default_value") return expression;
	const field = doc.fields[ref.uuid];
	if (field?.kind !== "hidden" || field.answerType !== "datetime")
		return expression;
	const compare = compareOptionsFor(doc, pending, env, "form");
	const sameStartingValue = (
		candidate: Expression,
		rewrites?: RewriteControl,
	) => {
		const printed = printedSyntax(doc, pending, candidate, env, rewrites);
		return (
			printed !== undefined &&
			firstDifference(source, printed, compare) === undefined
		);
	};
	if (sameStartingValue(expression)) return expression;
	const retained: Expression = {
		kind: "call",
		fn: "device-datetime-default",
		args: [expression],
	};
	// The reader already proves that a starting value reads the same answer
	// through either its absolute path or current(). Compare both cast forms
	// with that spelling rule so it cannot mask an actual change to the cast.
	const unrelocated: RewriteControl = {
		withhold: new Set(["default-reads-current"]),
	};
	if (sameStartingValue(expression, unrelocated)) return expression;
	return sameStartingValue(retained) || sameStartingValue(retained, unrelocated)
		? retained
		: expression;
}

/** A current() path can return to a repeated answer by a longer route.
 * A bare path in the predicate instead starts at the candidate record. */
function sameSelectorAtBind(
	{ ref, place }: PendingExpression,
	source: FormSyntax,
	print: FormSyntax,
): boolean {
	if (
		place.kind !== "question" ||
		ref.entity !== "form" ||
		(ref.slot !== "case_operation_link_target_expression" &&
			ref.slot !== "case_operation_target_expression")
	)
		return false;
	const bind = [...place.path.split("/"), "case"];
	if (ref.slot === "case_operation_link_target_expression")
		bind.push("index", ref.member.identifier);
	else bind.push("@case_id");
	return sameAtGeneratedBinds(source, bind, print, bind, true);
}

/** Print a bound candidate in its slot of `doc` and compare the print with
 *  the source's parsed tree: the judgment that holds or refuses the slot. */
export function judgeSlot(
	doc: BlueprintDoc,
	pending: PendingExpression,
	env: ExpressionReadEnv,
	bound: BoundSlot,
	rewrites?: RewriteControl,
): SlotJudgment {
	const { candidate, source, foldSites } = bound;
	const print = printedSyntax(
		doc,
		pending,
		candidate,
		env,
		rewrites,
		bound.attachmentTarget,
	);
	if (print === undefined)
		return { kind: "unprintable", candidate, source, foldSites };
	const context = slotContext(doc, pending.ref, lookupTypes(env));
	const compare = compareOptionsFor(
		doc,
		pending,
		env,
		context?.ruleSet ?? "form",
	);
	const difference = firstDifference(
		bound.comparisonSource ?? source,
		print,
		compare,
	);
	// Compare at the bind before withdrawing the field fold. In a selector
	// it is that fold which gives a row answer its typed field identity.
	if (
		difference === undefined ||
		(context?.inRecordPredicate &&
			sameSelectorAtBind(pending, bound.comparisonSource ?? source, print))
	)
		return { kind: "bound", candidate, source, print, equal: true, foldSites };
	let withdraw: string | undefined;
	let width = Number.POSITIVE_INFINITY;
	for (const site of foldSites) {
		const span = bound.spans.get(site);
		if (span === undefined) continue;
		if (span.from <= difference.from && difference.to <= span.to) {
			const own = span.to - span.from;
			if (own < width) {
				width = own;
				withdraw = site;
			}
		}
	}
	// A fold that joined the whole of a node's parts (a `concat` whose run
	// of literals is every argument) changes the node itself, which holds the
	// site rather than lying in it: the first site inside the node is the
	// one to withdraw.
	if (withdraw === undefined)
		withdraw = foldSites.find((site) => {
			const span = bound.spans.get(site);
			return (
				span !== undefined &&
				site.startsWith("protected-literal:") &&
				difference.kind === "call" &&
				difference.from <= span.from &&
				span.to <= difference.to
			);
		});
	return {
		kind: "bound",
		candidate,
		source,
		print,
		equal: false,
		foldSites,
		...(withdraw === undefined ? {} : { withdraw }),
		difference,
	};
}

/** One slot judged on its own, against a document that holds the app's
 *  other expressions: bind `pending.text` with every fold on but the
 *  `withdrawn` sites, print the candidate in `slotReadMode(doc, pending.ref)`
 *  with `rewrites` (absent: no rewrite withheld), compare. `readExpressions`
 *  runs the same three steps for every slot of a round; a reader that needs
 *  one slot judged again calls this. */
export function readExpression(
	doc: BlueprintDoc,
	pending: PendingExpression,
	env: ExpressionReadEnv,
	options: {
		readonly withdrawn?: ReadonlySet<string>;
		readonly rewrites?: RewriteControl;
	} = {},
): SlotJudgment {
	const bound = bindSlot(doc, pending, env, options.withdrawn ?? new Set());
	if (bound.kind === "refused") return bound;
	return judgeSlot(doc, pending, env, bound.bound, options.rewrites);
}

/** The lookup column types of the reading's catalog, as the parser's
 *  `formScopeContext` builds them. */
const typeIndexes = new WeakMap<object, LookupTypeIndex>();
export function lookupTypes(
	env: Pick<ExpressionReadEnv, "lookup">,
): LookupTypeIndex {
	let types = typeIndexes.get(env.lookup);
	if (types === undefined) {
		types = lookupTypeSnapshot(env.lookup.values());
		typeIndexes.set(env.lookup, types);
	}
	return types;
}
