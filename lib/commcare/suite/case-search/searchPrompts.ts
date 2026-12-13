import { lookupReadSteps } from "@/lib/commcare/lookup/read";
// lib/commcare/suite/case-search/searchPrompts.ts
//
// Per-input `<prompt>` elements inside `<remote-request>`'s `<query>`
// body — one element per `caseListConfig.searchInputs[i]`. The
// orchestrator splices the result between the `<query>`'s `<data>`
// children and its closing tag.
//
// Simple and advanced arms share the same prompt metadata; advanced
// arms additionally carry `exclude="true()"` because their authored
// predicate owns the comparison. Simple-arm slots
// `(property, mode, via)` inform CCHQ's runtime match; the prompt
// itself just declares the input slot. Advanced-arm predicates
// reference the input by name and AND-compose into `_xpath_query`
// (orchestrated above; this module exposes `getAdvancedArmPredicates`
// for that pull).
//
// When an input rides on the `_xpath_query` route, the prompt also
// emits `exclude="true()"`. That includes every advanced arm and the
// simple-arm shapes selected by
// `simpleArmDerivation.ts::simpleArmNeedsXPathQueryEmission`. CCHQ's runtime
// otherwise auto-matches the typed value against a case property
// named by the prompt key (verified against
// `commcare-hq/.../suite_xml/post_process/remote_requests.py::build_query_prompts`
// — `'key': prop.name` is the prompt key, and CCHQ's case-search
// utils.py `_apply_filter` treats the key as the case property
// name); the auto-match would AND with the explicit predicate and
// silently drop results when `name !== property` or when the
// relation walk doesn't resolve. The `exclude="true()"` attribute
// makes the runtime skip the auto-match (verified at
// `commcare-core/.../session/RemoteQuerySessionManager.java::RemoteQuerySessionManager.getRawQueryParams`)
// while leaving the typed value bound to
// `instance('search-input:results')/input/field[@name='<prompt key>']`
// so the explicit predicate's `input(<prompt key>)` reference still
// resolves.
//
// Type-mapping decisions are CCHQ-authoritative and pinned in the
// mapping table below. Two CCHQ-side gotchas worth highlighting:
// `default_value` is an XML attribute (`@default`), not a child
// `<default>` element; barcode rides on `@appearance="barcode_scan"`,
// not `@input`. Both verified against the `QueryPrompt` model.

import type { Element } from "domhandler";
import {
	el,
	type WireElementContext,
	xel,
} from "@/lib/commcare/elementBuilders";
import type { RewriteControl } from "@/lib/commcare/emissionRewrites";
import type { LookupWireNaming } from "@/lib/commcare/lookup/naming";
import { lookupOptionsNodeset } from "@/lib/commcare/lookupOptions";
import { searchChoicePaths } from "@/lib/commcare/queriedChoices";
import { w } from "@/lib/commcare/xpath/wire/builders";
import { toWire } from "@/lib/commcare/xpath/wire/fromExpression";
import {
	caseDbInstance,
	type InstanceDecl,
	InstanceSink,
} from "@/lib/commcare/xpath/wire/instances";
import { serializeWire } from "@/lib/commcare/xpath/wire/serialize";
import type { WireExpr } from "@/lib/commcare/xpath/wire/tree";
import {
	makeTranslationUnitId,
	type SearchInputDef,
	type SearchInputGroup,
	type SearchInputLookupOptions,
	type SearchInputType,
	searchAddressReceiveExpression,
	searchInputDefault,
	searchInputLookupSortColumnId,
	searchInputOptions,
	searchInputRequiredMessage,
	type TranslationUnitId,
	type WireStringSource,
} from "@/lib/domain";
import type { Expression } from "@/lib/domain/expression";
import type { ExpressionContext } from "@/lib/domain/expression/context";
import type { ModuleExpressionSlotRef } from "@/lib/domain/expression/types";
import {
	type QueriedSearchInputOptions,
	type RestoredCaseNameSearchOptions,
	SEARCH_LABEL_KEY_PATTERN,
	searchInputRequestKey,
	searchInputSendsAnswer,
} from "@/lib/domain/modules";
import type { Uuid } from "@/lib/domain/uuid";
import type { ModuleExpressionContexts } from "../../expressionContext";
import { savedAddressDefaultWire } from "./savedAddressDefault";
import { searchGroupElement, searchRowsWire } from "./searchGroups";

/**
 * The Element-returning shape `buildSearchPrompts` produces for the
 * `<remote-request>` orchestrator (`remoteRequest.ts::buildRemoteRequest`
 * via `searchSession.ts::buildSearchSession`). The per-prompt subtrees
 * slot into the surrounding `<query>` parent without a parse-then-
 * reserialize round-trip.
 */
export interface SearchPromptsEmission {
	readonly elements: readonly Element[];
	readonly groups: readonly Element[];
	readonly strings: Record<string, string>;
	readonly translationUnits: Record<string, WireStringSource>;
	/**
	 * Every instance id the prompt children reference: lookup fixtures
	 * behind `<itemset>` nodesets and their row filters, plus whatever
	 * the required / validation tests and hidden values read. The
	 * `<remote-request>` orchestrator declares each one.
	 */
	readonly instances: readonly InstanceDecl[];
}

/**
 * One pre-submit prompt assertion derived from the exact emitted CSQL wrapper.
 * The test can reference several search inputs because a computed runtime value
 * may combine individually safe answers into one unrepresentable CSQL string.
 * CommCare Core evaluates the assertion after populating the shared
 * `search-input:results` instance, so the same test can be attached to every
 * prompt involved in that effective query.
 */
export interface RuntimeCsqlPromptValidation {
	readonly test: WireExpr;
	readonly message: string;
	readonly messageKey: string;
}

/**
 * Combine independently-derived runtime constraints into Core's single
 * supported prompt-validation slot. Callers own the combined user-facing copy
 * because a useful instruction is more concise than concatenating several
 * standalone errors. Parentheses preserve each assertion's authored
 * precedence before the shared `and` joins them.
 */
export function combineRuntimeCsqlPromptValidations(
	validations: readonly RuntimeCsqlPromptValidation[],
	combinedMessage: string,
	combinedMessageKey: string,
): RuntimeCsqlPromptValidation | undefined {
	if (validations.length === 0) return undefined;
	if (validations.length === 1) return validations[0];
	return {
		test: w.and(...validations.map(({ test }) => test)),
		message: combinedMessage,
		messageKey: combinedMessageKey,
	};
}

// ── Per-input-type wire-attribute mapping ─────────────────────────
//
// `input` and `appearance` are mutually exclusive on CCHQ's
// `QueryPrompt`. The table populates at most one per row; the
// emitter writes only populated slots, so the `text` arm emits no
// type discriminator and CCHQ renders a plain text input.
//
// `Record<SearchInputType, ...>` keys this exhaustively — a new
// `SearchInputType` arm is a compile error until its row lands.

/**
 * Per-`SearchInputType` mapping to the two CCHQ wire-attribute slots
 * a search prompt routes through:
 *
 *   - `input` — the `<prompt input="...">` XML attribute (CCHQ's
 *     `QueryPrompt.input_` Python field name — the trailing
 *     underscore avoids the `input` builtin; the wire attribute is
 *     plain `@input`). Accepts `select1` / `select` / `date` /
 *     `daterange` and drives the widget kind
 *     (`commcare-core .../util/screen/QueryScreen.java::getSupportedPrompts`).
 *   - `appearance` — the `<prompt appearance="...">` XML attribute
 *     (CCHQ's `QueryPrompt.appearance` field). CCHQ overlays a
 *     scanner UI on top of a default text input when this carries
 *     `barcode_scan`.
 *
 * The two slots are mutually exclusive — a row populates one slot at
 * most. The shared shape is exported so both wire surfaces (suite
 * XML `<prompt>` and HQ JSON `CaseSearchProperty`) consult the same
 * authoritative table.
 */
export interface PromptAttributeMapping {
	readonly input?: string;
	readonly appearance?: string;
}

export const PROMPT_ATTRIBUTE_MAPPINGS: Readonly<
	Record<SearchInputType, PromptAttributeMapping>
> = {
	// CCHQ default — both attributes omitted, plain text input.
	text: {},
	date: { input: "date" },
	// CCHQ collapses the token to `daterange` (no hyphen).
	"date-range": { input: "daterange" },
	// CCHQ routes barcode through `@appearance` — the runtime overlays
	// a scanner UI on top of an otherwise-text input.
	barcode: { appearance: "barcode_scan" },
	// One choice from the itemset; CommCare's XForms-derived token.
	select: { input: "select1" },
	// Several choices, stored as one `#,#`-joined answer.
	"multi-select": { input: "select" },
	checkboxes: { input: "checkbox" },
};

// ── Shared prompt projection ─────────────────────────────────────
//
// Both wire surfaces (suite `<prompt>` and HQ `CaseSearchProperty`)
// consume one derived description of a prompt so the two cannot
// disagree about a test, a nodeset, or which message a worker sees.

/** One localized wire string: its source-language text and the
 *  translation unit(s) each language resolves it through. */
export interface SearchPromptText {
	readonly text: string;
	readonly source: WireStringSource;
}

export interface SearchPromptAssertion {
	readonly test: WireExpr;
	/** Absent on a check with no message of its own, which carries no text and shows
	 *  CommCare's sentence (`buildValidation`). A requirement with no message carries a
	 *  blank text, through no translation unit (`buildRequired`). */
	readonly message?: SearchPromptText;
}

export interface SearchPromptItemset {
	/** The suite fixture id the nodeset reads (`item-list:<tag>`). */
	readonly instanceId: string;
	readonly nodeset: WireExpr;
	/** Row-relative column wire names. */
	readonly label: WireExpr;
	readonly value: WireExpr;
	/** The column whose text orders the choices: the sort column, else the
	 *  label column. HQ's Case List save refuses an itemset without it. */
	readonly sort: WireExpr;
}

/**
 * Everything a `<prompt>` / `CaseSearchProperty` carries for one input,
 * already lowered to wire vocabulary.
 */
export interface SearchPromptWire {
	readonly key: string;
	readonly label: SearchPromptText;
	readonly hint?: SearchPromptText;
	readonly appearance?: string;
	readonly receive?: string;
	readonly hidden: boolean;
	readonly input?: string;
	/** On-device XPath for `@default`: a visible seed or a hidden value. */
	readonly defaultValue?: WireExpr;
	readonly exclude: boolean;
	/** `allow_blank_value`: Web Apps offers to search for blank too. */
	readonly allowBlank: boolean;
	readonly itemset?: SearchPromptItemset;
	readonly required?: SearchPromptAssertion;
	/** Core keeps only the last `<validation>`, so there is at most one. */
	readonly validation?: SearchPromptAssertion;
}

/**
 * Lower one search input through its actual owning slots. The module factory
 * supplies the current search-input identities and each slot's lexical scope.
 * `rewrites` gives the reader's control over the rewrites one slot's print
 * reaches (`emissionRewrites.ts`), asked once per print of that slot, so each
 * slot of the input is printed under its own control; an export passes none.
 */
export function searchPromptWire(
	input: SearchInputDef,
	runtimeValidation: RuntimeCsqlPromptValidation | undefined,
	expressions: ModuleExpressionContexts,
	lookupNaming?: LookupWireNaming,
	searchInputInstanceId?: `search-input:${string}`,
	rewrites?: SearchPromptRewrites,
	allInputs: readonly SearchInputDef[] = [],
): SearchPromptWire {
	const emission: PromptEmissionContext = {
		types: (slot) =>
			expressions({ slot, member: { searchInputUuid: input.uuid } }),
		lookupNaming,
		searchInputInstanceId,
		rewrites: (slot) => rewrites?.(slot),
	};
	const mapping = promptAttributeMapping(input);
	const receive = searchAddressReceiveExpression(
		input.addressReceiver,
		allInputs,
	);
	// When `input.label` is empty the locale registers `input.name`
	// — gives the runtime something readable to render rather than
	// the locale id itself.
	const key = searchInputRequestKey(input);
	const label: SearchPromptText = {
		text: input.label !== "" ? input.label : key,
		source: makeTranslationUnitId("search-input", input.uuid, "label"),
	};
	const hint =
		input.hint !== undefined
			? {
					text: input.hint,
					source: makeTranslationUnitId("search-input", input.uuid, "hint"),
				}
			: undefined;
	const options = searchInputOptions(input);
	const choice = "options" in input ? input.options : undefined;
	const itemset =
		choice?.kind === "restored-case-names"
			? restoredCaseNameItemset(choice, emission)
			: choice?.kind === "query"
				? queriedSearchItemset(choice, emission)
				: options === undefined
					? undefined
					: buildItemset(options, emission);
	const required = buildRequired(input, emission);
	const validation = buildValidation(input, runtimeValidation, emission);
	const seed =
		input.kind === "hidden" ? input.value : searchInputDefault(input);
	const defaultValue =
		input.kind === "address" && input.savedDefault !== undefined
			? savedAddressDefaultWire(input.savedDefault)
			: seed === undefined
				? undefined
				: compileDefaultExpression(
						seed,
						input.kind === "hidden"
							? "search_input_hidden_value"
							: "search_input_default",
						emission,
					);
	return {
		key,
		label,
		...(hint === undefined ? {} : { hint }),
		...(mapping.appearance === undefined
			? {}
			: { appearance: mapping.appearance }),
		...(receive === undefined ? {} : { receive }),
		hidden: input.kind === "hidden" || input.hidden === true,
		...(mapping.input === undefined ? {} : { input: mapping.input }),
		...(defaultValue === undefined ? {} : { defaultValue }),
		exclude:
			input.kind === "address"
				? input.excludeFromRequest === true
				: searchInputSuppressesAutoMatch(input),
		allowBlank: input.allowBlank === true,
		...(itemset === undefined ? {} : { itemset }),
		...(required === undefined ? {} : { required }),
		...(validation === undefined ? {} : { validation }),
	};
}

// ── Public surface ───────────────────────────────────────────────

/**
 * Compose the `<prompt>` element list inside `<remote-request>`'s
 * `<query>` body. Returns the concatenated 8-space-indented XML
 * chunk plus the `search_property.{moduleId}.{name}` locale entries
 * the compiler threads into the per-language string tables. An
 * empty input array yields an empty emission; the orchestrator
 * handles the no-prompt branch without a sentinel.
 *
 * Every advanced input, every hidden input, and every simple-arm
 * input whose authored shape rides on `_xpath_query` emits
 * `exclude="true()"`. CommCare Core still binds the prompt value into
 * the search-input instance, but it does not also auto-submit the
 * prompt key as a separate case-property filter.
 *
 * Per prompt, the children follow CCHQ's `QueryPrompt` construction
 * order (`remote_requests.py::RemoteRequestFactory.build_query_prompts`):
 * `<display>` (with `<hint>` inside it), `<itemset>`, `<required>`,
 * then the single `<validation>`. Core keeps only the LAST
 * `<validation>` it parses (`xml/QueryPromptParser.java::parse`), so
 * an authored rule and a compiler-derived CSQL guard compose into ONE
 * element whose message is the authored sentence followed by the
 * guard's.
 */
export function buildSearchPrompts(
	searchInputs: ReadonlyArray<SearchInputDef>,
	moduleId: string,
	runtimeValidations: ReadonlyMap<
		string,
		RuntimeCsqlPromptValidation
	> = new Map(),
	expressions: ModuleExpressionContexts,
	lookupNaming?: LookupWireNaming,
	searchInputInstanceId?: `search-input:${string}`,
	groups?: readonly SearchInputGroup[],
): SearchPromptsEmission {
	const elements: Element[] = [];
	const strings: Record<string, string> = {};
	const translationUnits: Record<string, WireStringSource> = {};
	const instances = new InstanceSink();
	const context: WireElementContext = { mode: { target: "suite" }, instances };
	const referenced = new Set<string>();
	const writeText = (
		localeId: string,
		text: string,
		unit?: WireStringSource,
	) => {
		strings[localeId] = text;
		if (unit === undefined) delete translationUnits[localeId];
		else translationUnits[localeId] = unit;
	};
	const register = (localeId: string, value: SearchPromptText) => {
		referenced.add(localeId);
		writeText(localeId, value.text, value.source);
		return el("text", {}, [el("locale", { id: localeId })]);
	};

	const headings: Element[] = [];
	for (const row of searchRowsWire(searchInputs, groups)) {
		if (row.kind === "heading") {
			const { group } = row;
			const { element, localeId } = searchGroupElement(moduleId, group.key);
			headings.push(element);
			referenced.add(localeId);
			writeText(
				composeSearchPropertyLocaleId(moduleId, group.labelKey),
				group.label,
				group.labelUnit,
			);
			writeText(
				composeHintLocaleId(moduleId, group.labelKey),
				group.hint ?? "",
				group.hintUnit,
			);
			continue;
		}
		const { input, groupKey } = row;
		const wire = searchPromptWire(
			input,
			runtimeValidations.get(input.name),
			expressions,
			lookupNaming,
			searchInputInstanceId,
			undefined,
			searchInputs,
		);
		const displayChildren = [
			register(composeSearchPropertyLocaleId(moduleId, wire.key), wire.label),
		];
		if (wire.hint !== undefined) {
			displayChildren.push(
				el("hint", {}, [
					register(composeHintLocaleId(moduleId, wire.key), wire.hint),
				]),
			);
		} else {
			// HQ assigns this key even if the row carries no hint.
			writeText(composeHintLocaleId(moduleId, wire.key), "");
		}
		const children = [el("display", {}, displayChildren)];
		if (wire.itemset !== undefined) {
			const projectionReads = new InstanceSink();
			const projection = { ...context, instances: projectionReads };
			children.push(
				xel("itemset", { xpath: { nodeset: wire.itemset.nodeset } }, context, [
					xel("label", { xpath: { ref: wire.itemset.label } }, projection),
					xel("value", { xpath: { ref: wire.itemset.value } }, projection),
					xel("sort", { xpath: { ref: wire.itemset.sort } }, projection),
				]),
			);
			// HQ’s suite post-processor scans the nodeset. Fixtures read
			// by the label, value or sort come from the rest of the entry.
		}
		if (wire.required !== undefined) {
			const message = wire.required.message;
			children.push(
				xel(
					"required",
					{ xpath: { test: wire.required.test } },
					context,
					message === undefined
						? []
						: [register(composeRequiredLocaleId(moduleId, wire.key), message)],
				),
			);
		}
		if (wire.validation !== undefined) {
			const message = wire.validation.message;
			children.push(
				xel(
					"validation",
					{ xpath: { test: wire.validation.test } },
					context,
					message === undefined
						? []
						: [
								register(
									composeValidationLocaleId(moduleId, wire.key),
									message,
								),
							],
				),
			);
		}
		elements.push(
			xel(
				"prompt",
				{
					attributes: {
						...composePromptAttributes(wire),
						...(groupKey !== undefined && { group_key: groupKey }),
					},
					xpath: {
						...(wire.defaultValue === undefined || input.startingValueInactive
							? {}
							: { default: wire.defaultValue }),
						...(wire.exclude ? { exclude: w.call("true", []) } : {}),
					},
				},
				context,
				children,
			),
		);
	}

	// The last physical row owns a shared key, including an empty hint.
	// Keep only the keys the query will load from its locale tables.
	// A heading with a separate lookup key can get its wording from an app
	// translation. Android never reads the heading, so its local archive can
	// use a blank for a heading that has no such wording.
	for (const group of groups ?? []) {
		if (
			group.savedGroupKey === undefined ||
			!SEARCH_LABEL_KEY_PATTERN.test(group.savedGroupKey)
		)
			continue;
		const localeId = composeSearchPropertyLocaleId(
			moduleId,
			group.savedGroupKey,
		);
		if (!Object.hasOwn(strings, localeId)) writeText(localeId, "");
	}
	for (const key of Object.keys(strings)) {
		if (referenced.has(key)) continue;
		delete strings[key];
		delete translationUnits[key];
	}

	return {
		elements,
		groups: headings,
		strings,
		translationUnits,
		instances: instances.declarations(),
	};
}

/**
 * Returns `true` if the prompt should carry `exclude="true()"` to
 * suppress CCHQ's runtime auto-match. One source of truth — the
 * simple-arm derivation gate — picks both the `_xpath_query` route
 * and the prompt's exclude attribute. The two surfaces must travel
 * together: a simple-arm input routed through `_xpath_query` without
 * `exclude="true()"` would AND the explicit predicate with CCHQ's
 * auto-match against the prompt key, silently dropping results when
 * `name !== property` or when the relation walk doesn't resolve.
 *
 * Advanced-arm inputs always carry the attribute: their prompt must
 * bind the typed value for `input(name)` references, but their authored
 * predicate owns the comparison. Without `exclude`, CommCare Core also
 * submits the prompt as a normal case-property query parameter and
 * silently ANDs that unintended auto-match with `_xpath_query`.
 *
 * Hidden inputs always carry it too: a system-generated value exists
 * to be read through `input(name)` and carried into the search-input
 * instance, never to match a case property named after it.
 */
export function searchInputSuppressesAutoMatch(input: SearchInputDef): boolean {
	return !searchInputSendsAnswer(input);
}

/**
 * Extract the `(name, predicate)` pairs the orchestrator AND-composes
 * into `<data key="_xpath_query">`. Only the advanced arm contributes
 * — simple-arm rows route through CCHQ's runtime matcher and don't
 * appear in the explicit XPath query.
 *
 * Returns predicates verbatim — the emitter does NOT auto-wrap input
 * references. The validator rule `searchInputRefUsesWhenInputPresent`
 * is the structural gate: every authored input ref must already sit
 * inside an enclosing `when-input-present` envelope at this point,
 * because the CSQL runtime resolves an unset input to the empty
 * string and a bare ref would silently match cases whose property
 * equals "" when the user hasn't typed anything.
 */
export function getAdvancedArmPredicates(
	searchInputs: ReadonlyArray<SearchInputDef>,
): ReadonlyArray<{
	readonly uuid: Uuid;
	readonly name: string;
	readonly predicate: Expression;
}> {
	const out: {
		readonly uuid: Uuid;
		readonly name: string;
		readonly predicate: Expression;
	}[] = [];
	for (const input of searchInputs) {
		if (input.kind === "advanced") {
			out.push({
				uuid: input.uuid,
				name: input.name,
				predicate: input.predicate,
			});
		}
	}
	return out;
}

// ── Internal helpers ─────────────────────────────────────────────

/** A Search field's expression slot: the prompt's own slots of the module's expressions. */
export type SearchPromptSlot = Extract<
	ModuleExpressionSlotRef,
	{ member: { searchInputUuid: unknown } }
>["slot"];

/** The reader's control over the rewrites one Search field slot's print reaches, by slot, asked
 *  once per print of the slot; undefined where the slot prints as an export does. */
export type SearchPromptRewrites = (
	slot: SearchPromptSlot,
) => RewriteControl | undefined;

/** A print's options carrying `rewrites` where there is one. */
function withRewrites(rewrites: RewriteControl | undefined): {
	readonly rewrites?: RewriteControl;
} {
	return rewrites === undefined ? {} : { rewrites };
}

/** What one prompt's lowering reads, and where it records its instances. */
interface PromptEmissionContext {
	readonly types: (slot: SearchPromptSlot) => ExpressionContext;
	readonly searchInputInstanceId?: `search-input:${string}`;
	readonly lookupNaming: LookupWireNaming | undefined;
	/** The control one slot's print takes, asked once per print. */
	readonly rewrites: SearchPromptRewrites;
}

/**
 * Attribute / child slots for a `<prompt>`: the per-`SearchInputType`
 * widget mapping for a visible input, or the fixed hidden shape
 * (`hidden="true"` and no widget) for a system-generated value.
 */
function promptAttributeMapping(input: SearchInputDef): PromptAttributeMapping {
	if (input.kind === "address") return { appearance: "address" };
	if (input.kind === "hidden") return {};
	return PROMPT_ATTRIBUTE_MAPPINGS[input.type];
}

/**
 * Whether the input's prompt takes one date: the prompt `searchPromptWire`
 * writes carries `input="date"`. HQ's Case List page offers that format
 * only under `CASE_SEARCH_ADVANCED`, and its save drops it without the flag
 * (`templates/app_manager/partials/modules/bootstrap5/case_search_property.html`),
 * so publish asks for the flag for such an input
 * (`projectSpaceCompatibility.ts`).
 */
export function searchInputIsSingleDate(input: SearchInputDef): boolean {
	return promptAttributeMapping(input).input === "date";
}

/**
 * Build the prompt's display-label locale id. Mirrors CCHQ's
 * `search_property_locale` pattern: `search_property.{moduleId}.{name}`.
 * The three child locale ids follow CCHQ's `id_strings.py` siblings
 * (`search_property_hint_locale`, `search_property_required_text`,
 * `search_property_validation_text`).
 */
function composeSearchPropertyLocaleId(moduleId: string, name: string): string {
	return `search_property.${moduleId}.${name}`;
}

function composeHintLocaleId(moduleId: string, name: string): string {
	return `search_property.${moduleId}.${name}.hint`;
}

function composeRequiredLocaleId(moduleId: string, name: string): string {
	return `search_property.${moduleId}.${name}.required.text`;
}

function composeValidationLocaleId(moduleId: string, name: string): string {
	return `search_property.${moduleId}.${name}.validation.0.text`;
}

export function restoredCaseNameSearchNodeset(
	caseType: string,
	status: "open" | "closed" = "open",
) {
	return w.instance(caseDbInstance(), [
		w.step("casedb"),
		w.step("case", [
			w.eq(w.context([w.attr("case_type")]), w.str(caseType)),
			w.eq(w.context([w.attr("status")]), w.str(status)),
		]),
	]);
}

function restoredCaseNameItemset(
	options: RestoredCaseNameSearchOptions,
	emission: PromptEmissionContext,
): SearchPromptItemset {
	const naming = emission.lookupNaming;
	if (!naming)
		throw new Error("The Search prompt’s editor table has no wire name.");
	const caseName = w.context([w.step("case_name")]);
	return {
		instanceId: naming.tableFor(options.tableId).fixtureId,
		nodeset: restoredCaseNameSearchNodeset(options.caseType, options.status),
		label: caseName,
		value: caseName,
		sort: caseName,
	};
}

function queriedSearchItemset(
	options: QueriedSearchInputOptions,
	emission: PromptEmissionContext,
): SearchPromptItemset {
	const naming = emission.lookupNaming;
	if (!naming)
		throw new Error("The Search prompt’s editor table has no wire name.");
	const { rows, label, value, sort } = searchChoicePaths(
		options,
		(expression, slot) => compileDefaultExpression(expression, slot, emission),
	);
	return {
		instanceId: naming.tableFor(options.tableId).fixtureId,
		nodeset: rows,
		label: options.labelAsTranslationId ? w.call("jr:itext", [label]) : label,
		value,
		sort,
	};
}

/**
 * Lower a lookup-backed choice list to its `<itemset>`. The nodeset
 * iterates the suite fixture's rows (`instance('item-list:<tag>')`, the
 * suite-scope spelling CCHQ pins in
 * `test_suite_remote_request.py::test_prompt_itemset`), `label` and
 * `value` name the two columns' current wire names as row-relative
 * steps, `sort` names the column whose text orders the choices (Core sorts
 * them by it, `ItemsetBinding.sortChoices`), and an authored row filter
 * becomes the nodeset predicate. A filter can read the candidate row,
 * the search answers and the worker's device data. A search has no case
 * selected at this point.
 */
function buildItemset(
	options: SearchInputLookupOptions,
	emission: PromptEmissionContext,
): SearchPromptItemset {
	const { lookupNaming } = emission;
	if (lookupNaming === undefined) {
		throw new Error(
			"searchPromptWire: a lookup-backed choice input reached wire emission with no lookup wire naming. The compile boundary supplies naming; every other surface should reject lookup carriers before emission.",
		);
	}
	const table = lookupNaming.tableFor(options.tableId);
	return {
		instanceId: table.fixtureId,
		nodeset: lookupOptionsNodeset(options, {
			target: "suite",
			types: emission.types("search_input_options"),
			naming: lookupNaming,
			instanceScope: "suite",
			bindings: { searchInputInstanceId: emission.searchInputInstanceId },
			...withRewrites(emission.rewrites("search_input_options")),
		}),
		label: w.context(lookupReadSteps(table, options.labelColumnId)),
		value: w.context(lookupReadSteps(table, options.valueColumnId)),
		sort: w.context(
			lookupReadSteps(table, searchInputLookupSortColumnId(options)),
		),
	};
}

/**
 * Lower `required` for an input that is always or conditionally
 * required. Core evaluates the test against the search-input instance
 * and reports the message only when the answer is empty
 * (`session/RemoteQuerySessionManager.java::validateUserAnswers`). An
 * always-required input carries the literal `true()`; a conditional
 * one carries its authored predicate lowered to on-device XPath. The
 * message is the author's sentence or Nova's default, so every runtime
 * shows the same words. A requirement with no message (`noMessage`) carries
 * a blank text in every language, as CommCare HQ builds one whose text is
 * blank (`remote_requests.py::build_query_prompts` writes the text whenever
 * the test exists; `app_strings.py` gives it `clean_trans({})`, blank), so
 * the worker reads nothing whichever wire built the app.
 */
function buildRequired(
	input: SearchInputDef,
	emission: PromptEmissionContext,
): SearchPromptAssertion | undefined {
	const message = searchInputRequiredMessage(input);
	if (input.kind === "hidden" || message === undefined) return undefined;
	const when = input.required?.when;
	return {
		test:
			when === undefined
				? w.call("true", [])
				: emitScreenPredicate(when, "search_input_required_when", emission),
		message: {
			text: message,
			source:
				input.required?.noMessage === true
					? NO_UNITS
					: input.required?.message === undefined
						? makeTranslationUnitId("system", "search-required", "default")
						: makeTranslationUnitId(
								"search-input",
								input.uuid,
								"required-message",
							),
		},
	};
}

/**
 * Lower the prompt's single validation. Core keeps only the last
 * `<validation>` it parses, so the authored rule and the compiler's
 * CSQL guard share the slot: the test ANDs both (each parenthesized),
 * and the message joins the authored sentence with the guard's. Each
 * half keeps its own translation unit; the locale table joins them per
 * language. A check with no message of its own carries no text, as CommCare
 * HQ builds one (`remote_requests.py`: `if validation.has_text`), and the
 * worker reads CommCare's sentence for the combined check.
 */
/** The single validation message read by the worker, even where an authored
 * test and a generated check share the native prompt's one assertion. */
export function promptCheckText(
	input: SearchInputDef,
	runtimeValidation?: RuntimeCsqlPromptValidation,
): SearchPromptText | undefined {
	const authored = input.kind === "hidden" ? undefined : input.validation;
	// Core runs the authored check and guard as one validation. Explicitly
	// choosing its own message leaves both branches on the native sentence.
	if (authored !== undefined && authored.message === undefined)
		return undefined;
	const parts: { text: string; unit: TranslationUnitId }[] = [];
	if (authored?.message !== undefined)
		parts.push({
			text: authored.message,
			unit: makeTranslationUnitId(
				"search-input",
				input.uuid,
				"validation-message",
			),
		});
	if (runtimeValidation && !authored?.keepMessage)
		parts.push({
			text: runtimeValidation.message,
			unit: makeTranslationUnitId(
				"system",
				"search-validation",
				runtimeValidation.messageKey,
			),
		});
	if (!parts.length) return undefined;
	return {
		text: parts.map((p) => p.text).join(" "),
		source: parts.length === 1 ? parts[0].unit : parts.map((p) => p.unit),
	};
}

function buildValidation(
	input: SearchInputDef,
	runtimeValidation: RuntimeCsqlPromptValidation | undefined,
	emission: PromptEmissionContext,
): SearchPromptAssertion | undefined {
	if (!runtimeValidation && (input.kind === "hidden" || !input.validation))
		return undefined;
	const authored =
		input.kind !== "hidden" && input.validation
			? emitScreenPredicate(
					input.validation.rule,
					"search_input_validation_rule",
					emission,
				)
			: undefined;
	const message = promptCheckText(input, runtimeValidation);
	return {
		test: w.and(...promptValidationTests(input, runtimeValidation, authored)),
		...(message !== undefined && { message }),
	};
}

/** Operands of Core's short-circuiting AND. Preview lowers the authored
 * predicate for its answer instance and uses this same order, including
 * any retained positions of the guard within the authored predicate. */
export function promptValidationTests(
	input: SearchInputDef,
	runtimeValidation: RuntimeCsqlPromptValidation | undefined,
	authored: WireExpr | undefined,
): readonly WireExpr[] {
	const tests = authored ? [authored] : [];
	if (runtimeValidation) {
		const heldPositions =
			input.kind === "hidden" ? undefined : input.validation?.guardPositions;
		const clausesOf = (test: WireExpr) =>
			test.k === "and" ? test.items : [test];
		const guard = clausesOf(runtimeValidation.test);
		if (authored && heldPositions?.length === guard.length) {
			const combined = [...clausesOf(authored)];
			const placed = guard
				.map((test, index) => ({ test, at: heldPositions[index] }))
				.sort((left, right) => left.at - right.at);
			for (const { at, test } of placed) combined.splice(at, 0, test);
			return combined;
		}
		// A check can select the device’s default message and leave rejection
		// to the Search guard. An explicit message keeps its own check.
		if (
			authored?.k === "call" &&
			authored.fn === "true" &&
			promptCheckText(input, runtimeValidation) === undefined
		)
			tests.pop();
		// A check can already include one or more of the transport clauses.
		const textOf = (test: WireExpr) =>
			serializeWire(test, { target: "suite" }).text;
		const held = new Set(tests.flatMap(clausesOf).map(textOf));
		tests.push(...guard.filter((test) => !held.has(textOf(test))));
	}
	return tests;
}

/** The source of a blank text: no unit, so every language reads `""`. */
const NO_UNITS: readonly TranslationUnitId[] = [];

/**
 * Lower a search-screen predicate (`required.when` / `validation.rule`)
 * to the on-device XPath Core evaluates against the search-input
 * instance. The case anchor is unaddressable before a selection, so a
 * case count reads the worker's restore through its named instance.
 */
function emitScreenPredicate(
	predicate: Expression,
	slot: "search_input_required_when" | "search_input_validation_rule",
	emission: PromptEmissionContext,
): WireExpr {
	const { lookupNaming } = emission;
	return toWire(predicate, {
		target: "suite",
		types: emission.types(slot),
		anchor: { kind: "unaddressable" },
		bindings: {
			searchInputInstanceId: emission.searchInputInstanceId,
			...(lookupNaming === undefined
				? {}
				: { lookup: { naming: lookupNaming, instanceScope: "suite" } }),
		},
		...withRewrites(emission.rewrites(slot)),
	});
}

/**
 * Compose the attribute map for a `<prompt>` element. Insertion order
 * follows `QueryPrompt`'s field declaration order: `key`, `appearance`,
 * `hidden`, `input`, `default`, `exclude`. Absent slots are skipped.
 *
 * `exclude="true()"` rides at the tail to match CCHQ's declaration
 * order on `QueryPrompt` (verified against
 * `commcare-hq/.../suite_xml/post_process/remote_requests.py::build_query_prompts`
 * — the `if prop.exclude: kwargs['exclude'] = "true()"` block fires
 * after the matcher / default / itemset slots have populated). Keeping
 * the attribute order CCHQ-canonical keeps the wire shape
 * byte-comparable against CCHQ's own emission for round-trip
 * verification.
 *
 * Every value flows raw into the attribs object; the serializer
 * XML-escapes `<` / `>` / `&` / `"` / `'` exactly once at render time
 * — `default`'s compiled XPath in particular may carry comparison
 * operators or string literals that the serializer handles by
 * construction.
 *
 * A hidden input is `hidden="true"` plus its value in `default`
 * (`test_suite_remote_request.py::test_prompt_hidden`); Core re-evaluates
 * that default at every query-screen construction
 * (`util/screen/QueryScreen.java::init`) and seeds it into the answers
 * even under `default_search`.
 */
function composePromptAttributes(
	wire: SearchPromptWire,
): Record<string, string> {
	const attribs: Record<string, string> = { key: wire.key };
	if (wire.appearance === "address") attribs.input = "address";
	else if (wire.appearance !== undefined) attribs.appearance = wire.appearance;
	if (wire.receive !== undefined) attribs.receive = wire.receive;
	if (wire.hidden) attribs.hidden = "true";
	if (wire.input !== undefined) attribs.input = wire.input;
	if (wire.allowBlank) attribs.allow_blank_value = "true";
	return attribs;
}

/**
 * Compile a `ValueExpression` to its on-device XPath wire string.
 * `<prompt default>` is on-device-evaluated; the shared emitter
 * produces the right dialect.
 */
function compileDefaultExpression(
	expression: Expression,
	slot: SearchPromptSlot,
	emission: PromptEmissionContext,
): WireExpr {
	const { lookupNaming } = emission;
	return toWire(expression, {
		target: "suite",
		types: emission.types(slot),
		bindings: {
			searchInputInstanceId: emission.searchInputInstanceId,
			...(lookupNaming === undefined
				? {}
				: { lookup: { naming: lookupNaming, instanceScope: "suite" } }),
		},
		...withRewrites(emission.rewrites(slot)),
	});
}
