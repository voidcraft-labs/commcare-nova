import type { TermBindings } from "@/lib/case-store";
import { takesMultipleSearchChoices } from "@/lib/domain/modules";
import type { PreviewSearchSessionValues } from "./identity";
import {
	choiceReadingKey,
	isChoiceReading,
	readSearchAnswerKey,
	searchDraftKey,
} from "./searchDraftKeys";
import { isPromptObservation } from "./searchPromptObservations";
// lib/preview/engine/runtimeBindings.ts
//
// Runtime-bindings layer for the running-app case list. Translates
// per-input typed values into ONE `Expression` representing the
// input-driven contribution to the case-list query. AND-composition
// with the unified `caseListConfig.filter` slot happens at the
// helper layer (the case-store binding site) so this module ships
// only the contribution, not the composed query predicate.
//
// Pure module — no I/O, no `import "server-only"`, no `"use client"`
// directive — so server helpers AND client-side widgets can value-
// import one composition site without dragging the case-store's
// Cloud SQL graph through the client bundle.

import {
	type BlueprintDoc,
	type CasePropertyDataType,
	type CaseType,
	DEFAULT_SEARCH_MODE_KIND,
	detailLanguageValue,
	MULTI_SELECT_SEARCH_ANSWER_DELIMITER,
	type SearchInputDef,
	type SearchInputMode,
	type SearchInputType,
	searchInputRuntimeValueType,
	searchInputSendsAnswer,
	splitMultiSelectSearchAnswer,
	type Uuid,
} from "@/lib/domain";
import type { AstMapHooks, Expression } from "@/lib/domain/expression";
import {
	concat,
	dateLiteral,
	dateRangeSearchPredicate,
	eq,
	exactDateSearchPredicate,
	isBlank,
	isIn,
	literal,
	mapExpressionAst,
	match,
	or,
	prop,
	qualifiedLiteral,
	recordQueryContext,
	reduceAnd,
	term,
	unhandledKindMessage,
} from "@/lib/domain/expression";
import { openJdk17DoubleToString } from "@/lib/domain/expression/openJdk17DoubleString";
import { walkExpressionTerms } from "@/lib/domain/expression/walk";
import type { PreviewPlatformRules } from "../platform";
import {
	DATE_RANGE_INVALID_MESSAGE,
	dateRangeInputErrors,
	ISO_DATE_PATTERN,
	isValidCalendarDate,
	rawRangeCriterion,
	SearchInputValuesError,
} from "./dateRangeInputValidation";
import type { ViewerLocation } from "./viewerLocation";
import { PREVIEW_UNKNOWN_WORKER_KEYS } from "./workerSessionKeys";

/**
 * Wire-form date shape — the ISO `YYYY-MM-DD` pattern this module
 * gates against before handing values to date-coercing builders.
 * Exported so the running-app `SearchInputForm` widget gates date
 * values through the same pattern before handing them to
 * `parseISO`, keeping both surfaces honoring one definition rather
 * than maintaining a parallel regex by comment.
 */
export { ISO_DATE_PATTERN };

/**
 * Search-input value bag. `<name>:from` / `<name>:to` for range
 * bounds; bare `<name>` otherwise. A query manager retains initialized
 * empty answers. Clearing a field on Android removes its key.
 */
export type SearchInputValues = ReadonlyMap<string, string>;

interface SearchAnswerProjection {
	/** The tool can spell range ends and the blank checkbox with suffixes. */
	readonly tool?: boolean;
	/** Core's initialized answers, before Web Apps posts its widgets. */
	readonly opening?: boolean;
	/** Who supplies a manual Search. An unqualified post uses Web Apps. */
	readonly searchAnswerSource?: PreviewPlatformRules["searchAnswerSource"];
	/** Only itemsets see the replies from the last picker refresh. */
	readonly forChoices?: boolean;
}

type SearchInputRuntimeValueType = CasePropertyDataType;

interface RuntimeInputBinding {
	readonly uuid: Uuid;
	readonly name: string;
	readonly runtimeValueType?: SearchInputRuntimeValueType;
}

/**
 * Wire form of {@link SearchInputValues} — a plain object, NOT a `Map`.
 *
 * The case-list search action carries this bag from client to server.
 * React encodes a Server Action call as `multipart/form-data` the moment
 * any argument holds a non-plain-JSON value (a `Map`, `Set`, `File`, …),
 * and a multipart envelope trips the edge WAF's CRS protocol-attack rule
 * (the `\r\nContent-Disposition: form-data; name=` part-header reads as
 * header injection). A plain object keeps the whole call a `text/plain`
 * JSON body, so the value bag crosses as an object and rehydrates to a
 * `Map` on each side.
 */
export type SearchInputValuesWire = Record<string, string>;

/** {@link SearchInputValues} → {@link SearchInputValuesWire} for the wire. */
export function searchInputValuesToWire(
	values: SearchInputValues,
): SearchInputValuesWire {
	return Object.fromEntries(values);
}

/** {@link SearchInputValuesWire} → {@link SearchInputValues} after the wire. */
export function searchInputValuesFromWire(
	values: SearchInputValuesWire,
): SearchInputValues {
	return new Map(Object.entries(values));
}

/**
 * Add the scalar value CommCare exposes for a completed `daterange` prompt to
 * expression-driven bindings. Nova keeps two independent UI/SQL keys
 * (`<name>:from` / `<name>:to`), while CommCare's search-input instance stores
 * one bare `<name>` value encoded as `__range__<from>__<to>`. Advanced input
 * predicates and sibling expressions such as excluded-owner ids read that bare
 * key, so they need the device-form projection in addition to the split bounds.
 *
 * A one-sided Nova range has no equivalent device scalar — CommCare's range
 * picker commits a pair — so the bare key stays absent until both valid bounds
 * exist. Delete any caller-supplied bare value first so stale state cannot make
 * a partial range look complete.
 */
export function withSearchInputExpressionValues(
	searchInputs: readonly SearchInputDef[],
	inputValues: SearchInputValues,
	projection: SearchAnswerProjection = {},
): SearchInputValues {
	let draft = inputValues;
	if (projection.tool) {
		const names = new Set(searchInputs.map((input) => input.name));
		const converted = new Map(inputValues);
		for (const [key, value] of inputValues) {
			const canonical = readSearchAnswerKey(key, names);
			if (key === canonical) continue;
			converted.delete(key);
			if (!converted.has(canonical)) converted.set(canonical, value);
		}
		draft = converted;
	}
	const expressionValues = new Map(draft);
	for (const key of draft.keys())
		if (isPromptObservation(key) || isChoiceReading(key))
			expressionValues.delete(key);
	for (const input of searchInputs) {
		if (input.kind !== "address") continue;
		// Core initializes a saved address before Web Apps draws its
		// picker. Only the posted widget map omits the address.
		if (!projection.opening) expressionValues.delete(input.name);
		expressionValues.delete(searchForBlankKey(input.name));
	}
	for (const input of searchInputs) {
		if (input.kind === "hidden" || input.type !== "date-range") continue;
		expressionValues.delete(input.name);
		const from = validDateBound(draft.get(searchDraftKey(input.name, "from")));
		const to = validDateBound(draft.get(searchDraftKey(input.name, "to")));
		const starting = draft.get(searchDraftKey(input.name, "starting"));
		if (
			from !== undefined &&
			to !== undefined &&
			(from <= to || starting !== undefined)
		) {
			expressionValues.set(input.name, `__range__${from}__${to}`);
		} else if (
			starting !== undefined &&
			from === undefined &&
			to === undefined
		) {
			expressionValues.set(input.name, starting);
		}
	}
	for (const input of searchInputs) {
		if (input.kind === "hidden" || !searchesForBlank(input, draft)) continue;
		// Web Apps sends a ticked "search for blank" as a blank value before the
		// answer (`query.js::encodeValue`), and the Search screen's value of the
		// field holds that request value as it is.
		const answer = expressionValues.get(input.name);
		expressionValues.set(
			input.name,
			answer === undefined || answer === ""
				? ""
				: `${MULTI_SELECT_SEARCH_ANSWER_DELIMITER}${answer}`,
		);
	}
	return expressionValues;
}

/** The draft key for a ticked "Search for blank" checkbox. */
export function searchForBlankKey(name: string): string {
	return searchDraftKey(name, "blank");
}

/** Whether the worker asked for cases where this field's property is blank. */
export function searchesForBlank(
	input: SearchInputDef,
	inputValues: SearchInputValues,
): boolean {
	return (
		input.kind !== "hidden" &&
		input.allowBlank === true &&
		inputValues.get(searchForBlankKey(input.name)) === "true"
	);
}

/**
 * The values CommCare's search-input instance holds for a completed search:
 * {@link withSearchInputExpressionValues} plus the split bounds dropped, so
 * a date range is one `<name>` field, never `<name>:from` / `<name>:to`.
 * Decide presence while the checkbox is still available. Web Apps omits
 * blank widgets unless checked. Android's QueryRequestUiController sets
 * the initial text before attaching its listener. Only clearing a field
 * removes its key from the manager. Once projected, map membership answers
 * `count(#search/<name>)`, including after the query passes to another screen.
 */
export function searchInputInstanceValues(
	searchInputs: readonly SearchInputDef[],
	inputValues: SearchInputValues,
	projection: SearchAnswerProjection = {},
): SearchInputValues {
	const values = new Map(
		withSearchInputExpressionValues(searchInputs, inputValues, projection),
	);
	const ordered = new Map<string, string>();
	for (const input of searchInputs) {
		// A cleared answer still occupied its original position when the
		// picker last refreshed. Restore it before Core orders equal buckets.
		const prior =
			projection.forChoices && projection.searchAnswerSource === "manager"
				? inputValues.get(choiceReadingKey(input.name))
				: undefined;
		const value =
			prior === undefined
				? values.get(input.name)
				: prior === "-"
					? undefined
					: prior.slice(1);
		if (
			value !== undefined &&
			(value !== "" ||
				projection.opening ||
				projection.searchAnswerSource === "manager" ||
				searchesForBlank(input, values))
		)
			ordered.set(input.name, value);
		values.delete(input.name);
		if (input.kind === "hidden") continue;
		values.delete(searchForBlankKey(input.name));
		if (input.type !== "date-range") continue;
		values.delete(searchDraftKey(input.name, "from"));
		values.delete(searchDraftKey(input.name, "to"));
		values.delete(searchDraftKey(input.name, "starting"));
		values.delete(searchDraftKey(input.name, "opening"));
	}
	for (const [name, value] of values)
		if (value !== "" || projection.opening) ordered.set(name, value);
	return ordered;
}

/**
 * Bind declared search-input refs in an authored Expression and resolve each
 * matching `when-input-present` gate from that input's own submitted value.
 * Unknown refs deliberately stay structural: validation rejects them, and a
 * bypassed invalid ref should not be silently rewritten as an empty answer.
 *
 * Callers must pass expression-projected values (see
 * {@link withSearchInputExpressionValues}) so completed date ranges expose the
 * same bare scalar that CommCare's search-input instance does.
 *
 * Values bind RAW — never trimmed or normalized. CommCare stores the typed
 * answer byte-for-byte (`commcare-core
 * RemoteQuerySessionManager.answerUserPrompt` → the `search-input` virtual
 * instance) and interpolates it verbatim into `_xpath_query`, so a
 * whitespace-padded answer matches nothing on the deployed app; Preview must
 * agree rather than quietly matching the trimmed spelling.
 */
export function bindSearchInputValuesInPredicate(
	predicate: Expression,
	inputValues: SearchInputValues,
	knownInputUuids: ReadonlySet<Uuid>,
	searchInputs: readonly SearchInputDef[] = [],
): Expression {
	const runtimeBindings = searchInputRuntimeBindings(searchInputs);
	const referencedUuids = new Set<Uuid>();
	walkExpressionTerms(predicate, (term) => {
		if (term.kind === "input") referencedUuids.add(term.searchInputUuid);
	});

	let bound = predicate;
	for (const uuid of referencedUuids) {
		if (!knownInputUuids.has(uuid)) continue;
		const input = runtimeBindings.get(uuid);
		if (input === undefined) continue;
		bound = substituteInputInPredicate(
			bound,
			input,
			inputValues.get(input.name) ?? "",
			true,
		);
	}
	return bound;
}

/**
 * Compose every contributing search-input's runtime predicate into
 * one Expression representing the input-driven contribution. Absent
 * simple inputs short-circuit per-input. Advanced predicates
 * always contribute: their authored `when-input-present` nodes are
 * the sole source of input-presence gating, matching wire emission.
 * Zero-input or all-absent simple input returns `match-all` so the
 * caller can AND-compose unconditionally.
 *
 * `caseType` threads to every `prop(caseType, property, via?)` Term
 * construction so the predicate compiler can resolve the property's
 * `data_type` against the case-type schema map at SQL emission.
 */
export function composeRuntimeFilter(
	searchInputs: ReadonlyArray<SearchInputDef>,
	inputValues: SearchInputValues,
	caseType: string,
	caseTypeSchemas?: ReadonlyMap<string, CaseType>,
	presentSearchInputs?: ReadonlySet<Uuid>,
): Expression {
	const rangeErrors = dateRangeInputErrors(searchInputs, inputValues);
	if (rangeErrors.size > 0) throw new SearchInputValuesError(rangeErrors);

	const expressionValues = withSearchInputExpressionValues(
		searchInputs,
		inputValues,
	);
	const knownInputUuids = new Set(searchInputs.map((input) => input.uuid));
	const clauses: Expression[] = [];
	for (const input of searchInputs) {
		const clause = clauseForInput(
			input,
			inputValues,
			expressionValues,
			caseType,
			knownInputUuids,
			searchInputs,
			caseTypeSchemas,
			presentSearchInputs,
		);
		if (clause !== undefined) clauses.push(clause);
	}
	const reduced = reduceAnd(clauses);
	if (reduced !== undefined) return reduced;
	return { kind: "and", clauses: clauses as [Expression, ...Expression[]] };
}

function clauseForInput(
	input: SearchInputDef,
	inputValues: SearchInputValues,
	expressionValues: SearchInputValues,
	caseType: string,
	knownInputUuids: ReadonlySet<Uuid>,
	searchInputs: readonly SearchInputDef[],
	caseTypeSchemas?: ReadonlyMap<string, CaseType>,
	presentSearchInputs?: ReadonlySet<Uuid>,
): Expression | undefined {
	switch (input.kind) {
		// A hidden input seeds the search-input instance for `input(...)`
		// reads; it never matches a case property of its own.
		case "hidden":
		case "address":
		case "parameter":
			return undefined;
		case "simple":
			return buildSimpleArmClause(
				input,
				inputValues,
				caseType,
				caseTypeSchemas,
				presentSearchInputs?.has(input.uuid),
			);
		case "advanced":
			return buildAdvancedArmClause(
				input,
				expressionValues,
				knownInputUuids,
				searchInputs,
			);
		default: {
			const _exhaustive: never = input;
			throw new Error(
				unhandledKindMessage({
					where: "composeRuntimeFilter",
					family: "SearchInputDef",
					received: (_exhaustive as { kind?: unknown })?.kind ?? _exhaustive,
					knownKinds: ["simple", "advanced", "hidden", "address", "parameter"],
				}),
			);
		}
	}
}

/**
 * Simple-arm dispatch: `(property, mode, via)` → per-mode comparison.
 * Range mode reads `:from` / `:to` keys; every other mode reads the bare
 * `<input.name>` key.
 */
function buildSimpleArmClause(
	input: Extract<SearchInputDef, { kind: "simple" }>,
	inputValues: SearchInputValues,
	caseType: string,
	caseTypeSchemas?: ReadonlyMap<string, CaseType>,
	present = false,
): Expression | undefined {
	const clause = buildAnsweredSimpleClause(
		input,
		inputValues,
		caseType,
		caseTypeSchemas,
		present,
	);
	if (!searchesForBlank(input, inputValues)) return clause;
	// CommCare HQ reads the blank beside an answer as "blank, or matches", and a
	// blank alone as "blank" (`case_search/utils.py::_get_case_property_query`).
	const blank = isBlank(prop(caseType, input.property, input.via));
	return clause === undefined ? blank : or(blank, clause);
}

function buildAnsweredSimpleClause(
	input: Extract<SearchInputDef, { kind: "simple" }>,
	inputValues: SearchInputValues,
	caseType: string,
	caseTypeSchemas?: ReadonlyMap<string, CaseType>,
	present = false,
): Expression | undefined {
	const mode = input.mode ?? defaultModeFor(input.type);
	if (mode.kind === "range") {
		return buildRangeClause(input, inputValues, caseType, caseTypeSchemas);
	}

	// The typed value binds RAW. CommCare sends a prompt's answer
	// byte-for-byte (web-apps `query.js::encodeValue` → formplayer →
	// `RemoteQuerySessionManager`), and the runtime's auto-match / CSQL
	// comparison uses it verbatim — so a whitespace-padded answer matches
	// nothing on the deployed app, and Preview must agree rather than
	// quietly matching the trimmed spelling.
	const value = inputValues.get(input.name);
	if (value === undefined) return undefined;
	// A generated XPath comparison uses whenInput, so the node alone
	// enables it. A native blank search uses the separate checkbox below.
	if (value === "" && (!present || searchInputSendsAnswer(input)))
		return undefined;

	const property = prop(caseType, input.property, input.via);
	switch (mode.kind) {
		case "exact": {
			if (input.type === "date") {
				const day = validDateBound(value);
				if (day === undefined) return undefined;
				if (caseTypeSchemas === undefined) {
					throw new Error(
						`Cannot bind the exact calendar-day search input "${input.name}" without case-type schemas. Date and datetime targets use different half-open boundary types; pass the live blueprint schema map instead of guessing from the widget alone.`,
					);
				}
				return exactDateSearchPredicate({
					caseType,
					property: input.property,
					via: input.via,
					day: term(dateLiteral(day)),
					typeContext: recordQueryContext({
						caseTypes: [...caseTypeSchemas.values()],
						currentCaseType: caseType,
					}),
				});
			}
			if (takesMultipleSearchChoices(input.type)) {
				// CommCare stores several chosen values as one `#,#`-joined
				// answer and splits it into repeated query parameters
				// (`RemoteQuerySessionManager.extractMultipleChoices`), which
				// the search endpoint matches as any-of. Preview mirrors that
				// with one `in` over the chosen values.
				const [first, ...rest] = splitMultiSelectSearchAnswer(value).map(
					(token) => literal(token),
				);
				if (first === undefined) return undefined;
				return isIn(property, first, ...rest);
			}
			return eq(property, literal(value));
		}
		case "fuzzy":
			return match(property, literal(value), "fuzzy");
		case "starts-with":
			return match(property, literal(value), "starts-with");
		case "phonetic":
			return match(property, literal(value), "phonetic");
		case "fuzzy-date":
			return match(property, literal(value), "fuzzy-date");
		default: {
			const _exhaustive: never = mode;
			throw new Error(
				unhandledKindMessage({
					where: "buildSimpleArmClause",
					family: "SearchInputMode",
					received: (_exhaustive as { kind?: unknown })?.kind ?? _exhaustive,
					knownKinds: [
						"exact",
						"fuzzy",
						"starts-with",
						"phonetic",
						"fuzzy-date",
						"range",
					],
				}),
			);
		}
	}
}

function buildRangeClause(
	input: Extract<SearchInputDef, { kind: "simple" }>,
	inputValues: SearchInputValues,
	caseType: string,
	caseTypeSchemas?: ReadonlyMap<string, CaseType>,
): Expression | undefined {
	let lower = validDateBound(
		inputValues.get(searchDraftKey(input.name, "from")),
	);
	let upper = validDateBound(inputValues.get(searchDraftKey(input.name, "to")));
	let includeMissing = false;
	const property = prop(caseType, input.property, input.via);
	if (lower === undefined && upper === undefined) {
		const starting = inputValues.get(searchDraftKey(input.name, "starting"));
		if (starting === undefined) return undefined;
		const criterion = rawRangeCriterion(starting);
		if (criterion.kind === "bad-range")
			throw new SearchInputValuesError(
				new Map([[input.name, DATE_RANGE_INVALID_MESSAGE]]),
			);
		if (criterion.kind === "text") {
			// HQ tests the stored property text for an unencoded answer, including
			// for date properties. Passing the raw text as a date can fail in SQL.
			const [first, ...others] = criterion.values.map(literal);
			if (first === undefined)
				return criterion.missing ? isBlank(property) : undefined;
			const spelling = concat(term(property));
			const matched = others.length
				? isIn(spelling, first, ...others)
				: eq(spelling, first);
			return criterion.missing ? or(isBlank(property), matched) : matched;
		}
		lower = criterion.from;
		upper = criterion.to;
		includeMissing = criterion.missing;
	}
	// `composeRuntimeFilter` validates the complete pair before dispatch. Keep
	// this private helper defensive so a future direct caller cannot silently
	// resurrect Preview-only one-sided daterange semantics.
	if (lower === undefined || upper === undefined) {
		throw new Error(
			`Cannot bind date-range input "${input.name}" without both bounds. CommCare serializes daterange as one start/end pair; validate the submitted values before composing the runtime predicate.`,
		);
	}
	if (caseTypeSchemas === undefined) {
		throw new Error(
			`Cannot bind date-range input "${input.name}" without case-type schemas. Date and datetime targets use different final-day boundaries; pass the live blueprint schema map instead of guessing from the widget.`,
		);
	}
	const range = dateRangeSearchPredicate({
		caseType,
		property: input.property,
		via: input.via,
		lowerDay: term(dateLiteral(lower)),
		upperDay: term(dateLiteral(upper)),
		typeContext: recordQueryContext({
			caseTypes: [...caseTypeSchemas.values()],
			currentCaseType: caseType,
		}),
	});
	return includeMissing ? or(isBlank(property), range) : range;
}

/**
 * Calendar validity is enforced here, not at the SQL boundary. The
 * Postgres `date` cast in `compileLiteral` rejects calendar-invalid
 * values (`"2024-13-45"`) at query-execution time — surfaced to the
 * running-app surface as an opaque SQL error rather than the
 * widget's "no bound contributed" no-op. The regex gate filters
 * shape ("digits and dashes"); the `isValid(parseISO(raw))` gate
 * filters calendar correctness (month ≤ 12, day ≤ days-in-month).
 * Either failure drops the bound entirely so the binding layer
 * AND-composes only valid clauses.
 */
function validDateBound(raw: string | undefined): string | undefined {
	const value = raw?.trim();
	if (value === undefined || value === "") return undefined;
	return isValidCalendarDate(value) ? value : undefined;
}

function defaultModeFor(type: SearchInputType): SearchInputMode {
	return { kind: DEFAULT_SEARCH_MODE_KIND[type] };
}

/**
 * Advanced-arm dispatch: bind every declared input ref the predicate reads
 * and resolve its matching presence gate. The input whose metadata owns this
 * predicate is not an implicit gate: an advanced predicate may be constant,
 * may depend only on sibling inputs, or may describe its own presence behavior
 * explicitly with `when-input-present`. This mirrors the emitted `_xpath_query`,
 * which always includes the authored predicate.
 */
function buildAdvancedArmClause(
	input: Extract<SearchInputDef, { kind: "advanced" }>,
	inputValues: SearchInputValues,
	knownInputUuids: ReadonlySet<Uuid>,
	searchInputs: readonly SearchInputDef[],
): Expression {
	return bindSearchInputValuesInPredicate(
		input.predicate,
		inputValues,
		knownInputUuids,
		searchInputs,
	);
}

/**
 * Resolve the semantic scalar a prompt contributes when an `input(name)` leaf
 * is replaced with its submitted value. The widget is the authority: a date
 * prompt still binds a date when its simple arm targets a datetime property,
 * while a date-range prompt binds CCHQ's encoded range string. Keeping this
 * projection beside substitution prevents the SQL compiler from having to
 * guess a temporal type from a string after the input leaf has disappeared.
 */
function searchInputRuntimeBindings(
	searchInputs: readonly SearchInputDef[],
): ReadonlyMap<Uuid, RuntimeInputBinding> {
	return new Map(
		searchInputs.map((input) => [
			input.uuid,
			{
				uuid: input.uuid,
				name: input.name,
				runtimeValueType: searchInputRuntimeValueType(input),
			},
		]),
	);
}

// Input substitution over `Expression` / `Expression`. Implemented
// as hooks over the shared structure-preserving mapper
// (`lib/domain/expression/mapAst.ts`): an `input` term matching the
// target becomes a typed literal, and a matching `when-input-present`
// gate resolves to the same two wire outcomes the search-input
// instance produces (answered -> inner clause, unanswered -> match-all
// no-op). The mapper shares untouched subtrees by reference and
// descends through every recursive slot — including a
// `table-lookup`'s row-filter `where`, whose `table-column` terms
// simply pass through — so the input AST stays observable to its
// other consumers (Postgres persistence, the undo history) unchanged.

function substitutionHooks(
	target: RuntimeInputBinding,
	value: string,
	resolvePresence: boolean,
): AstMapHooks {
	const hooks: AstMapHooks = {
		mapTerm: (node) => {
			if (node.kind !== "input" || node.searchInputUuid !== target.uuid) {
				return undefined;
			}
			const replacement =
				target.runtimeValueType === undefined ||
				target.runtimeValueType === "text"
					? literal(value)
					: qualifiedLiteral(value, target.runtimeValueType);
			return replacement;
		},
		mapExpression: (predicate) => {
			if (
				!resolvePresence ||
				predicate.kind !== "when-input-present" ||
				predicate.input.searchInputUuid !== target.uuid
			) {
				// A gate for another input stays structural during this pass. The
				// binding pass for that declared name resolves it from its own
				// value; an unknown name remains intact for validation to reject.
				return undefined;
			}
			/* Preview has no search-input XML instance at query/evaluation time.
			 * Resolve the structural gate directly to the same two wire outcomes:
			 * answered -> inner clause; unanswered -> match-all no-op. */
			return value === ""
				? { kind: "match-all" }
				: mapExpressionAst(predicate.clause, hooks);
		},
	};
	return hooks;
}

function substituteInputInPredicate(
	predicate: Expression,
	target: RuntimeInputBinding,
	value: string,
	resolvePresence = false,
): Expression {
	return mapExpressionAst(
		predicate,
		substitutionHooks(target, value, resolvePresence),
	);
}

/**
 * Project the authenticated Preview session into the case-store compiler's
 * runtime binding vocabulary. The completed search-input instance supplies
 * both the present nodes and their text. A known prompt without a node
 * still reads as empty text in a scalar expression. Closed
 * session-context fields read the authenticated worker; a worker-data key the
 * worker's device lacks is Core's refusal (`AbsentWorkerFieldError`, which
 * `dataRefusal.ts::previewDataRefusalOf` reads), and a key every device holds
 * that Preview does not know yet reads blank (`workerSessionKeys.ts`).
 */
export function previewCaseStoreBindings(
	session: PreviewSearchSessionValues,
	rules: PreviewPlatformRules,
	searchInputs: readonly SearchInputDef[] = [],
	inputValues: SearchInputValues = new Map(),
	viewerTimeZone?: string,
	viewerLocation: ViewerLocation | null = null,
	doc?: BlueprintDoc,
): TermBindings {
	const boundInputs = new Map<Uuid, string>();
	const presentSearchInputs = new Set<Uuid>();
	for (const input of searchInputs) {
		boundInputs.set(input.uuid, inputValues.get(input.name) ?? "");
		if (inputValues.has(input.name)) presentSearchInputs.add(input.uuid);
	}

	const sessionContext = new Map<string, string>();
	for (const [field, value] of Object.entries(session.context)) {
		if (value !== undefined) sessionContext.set(field, value);
	}

	return {
		searchInputs: boundInputs,
		presentSearchInputs,
		sessionContext,
		detailLanguage:
			doc === undefined
				? session.context.applanguage
				: detailLanguageValue(doc, session.context.applanguage),
		sessionUser: new Map(Object.entries(session.user)),
		userPropertySlugs: new Map(Object.entries(session.userPropertySlugs)),
		sessionUserAbsent: { readsBlank: PREVIEW_UNKNOWN_WORKER_KEYS },
		...(session.usercase === undefined
			? {}
			: { workerRecordWithoutRow: session.usercase }),
		...(viewerTimeZone === undefined ? {} : { viewerTimeZone }),
		dayNumberEpoch: rules.dayNumberEpoch,
		viewerLocation: viewerLocationText(viewerLocation, rules),
	};
}

/**
 * The text `here()` reads for the viewer's position on the platform Preview
 * plays, or `null` when the browser has shared none, which the compiler
 * reads as `''`, as both runtimes give before a fix.
 *
 * Android's handler gives four numbers
 * (`utils/AndroidHereFunctionHandler.java::toGeoPointData`): latitude,
 * longitude, altitude (`0` when the fix has none, as `Location.getAltitude`
 * gives) and accuracy, the last two floored to two decimals by Core's
 * `GeoPointData.java::fillArray`, each printed with `Double.toString`. Web
 * Apps' handler (`util/FormplayerHereFunctionHandler.java::eval`) gives two,
 * `GeoPointData(new double[]{lat, lon}).getDisplayText()`; an app that runs
 * in Web Apps cannot hold `here()` in a case list, so that arm keeps the
 * rule table total and nothing reads it. So 40 reads `40.0` and 0.0005
 * reads `5.0E-4`.
 *
 * The position arrives from the client, so it is checked rather than
 * trusted: a latitude outside [-90, 90], a longitude outside [-180, 180], a
 * negative accuracy or a value that is not a finite number is refused,
 * never repaired.
 */
export function viewerLocationText(
	viewerLocation: ViewerLocation | null | undefined,
	rules: PreviewPlatformRules,
): string | null {
	if (viewerLocation === null || viewerLocation === undefined) return null;
	const { latitude, longitude, altitude, accuracy } = viewerLocation;
	if (
		typeof latitude !== "number" ||
		typeof longitude !== "number" ||
		!Number.isFinite(latitude) ||
		!Number.isFinite(longitude) ||
		latitude < -90 ||
		latitude > 90 ||
		longitude < -180 ||
		longitude > 180 ||
		(altitude !== null &&
			(typeof altitude !== "number" || !Number.isFinite(altitude))) ||
		typeof accuracy !== "number" ||
		!Number.isFinite(accuracy) ||
		accuracy < 0
	) {
		throw new ViewerLocationError();
	}
	const latLon = `${openJdk17DoubleToString(latitude)} ${openJdk17DoubleToString(longitude)}`;
	if (rules.hereValue === "lat-lon") return latLon;
	return `${latLon} ${openJdk17DoubleToString(coreHundredthsFloor(altitude ?? 0))} ${openJdk17DoubleToString(coreHundredthsFloor(accuracy))}`;
}

/** `GeoPointData.java::roundDecimalUp`: `Math.floor(x * 100) / 100`. */
export function coreHundredthsFloor(value: number): number {
	return Math.floor(value * 100) / 100;
}

/** A position that is not a place on Earth reached the case-list read. */
export class ViewerLocationError extends Error {
	constructor() {
		super(
			"The position sent with this list isn't a place on Earth. A latitude runs from -90 to 90 and a longitude from -180 to 180, each a finite number of degrees, with a finite altitude or none and an accuracy of zero or more metres. Look at what the browser's location watch reported.",
		);
		this.name = "ViewerLocationError";
	}
}
