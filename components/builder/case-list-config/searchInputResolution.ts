// components/builder/case-list-config/searchInputResolution.ts
//
// Pure per-row resolution for `SearchInputDef` lists: the single
// source of truth for "is this search input structurally sound".
// Three consumers read it:
//
//   - the search canvas (error badges on app-true field rows)
//   - the search-input inspector (inline diagnostics next to the
//     offending control)
//   - the workspace's config-validity derivation (gates the live
//     preview so a malformed config never reaches the case-store
//     compiler)
//
// Display chrome and validity propagation share one derivation so
// they can't drift.

import type { IconifyIcon } from "@iconify/react/offline";
import tablerBarcode from "@iconify-icons/tabler/barcode";
import tablerCalendar from "@iconify-icons/tabler/calendar";
import tablerCalendarStats from "@iconify-icons/tabler/calendar-stats";
import tablerCircleDot from "@iconify-icons/tabler/circle-dot";
import tablerEyeOff from "@iconify-icons/tabler/eye-off";
import tablerMapPin from "@iconify-icons/tabler/map-pin";
import tablerSearch from "@iconify-icons/tabler/search";
import tablerSquareCheck from "@iconify-icons/tabler/square-check";
import type { ProseProjector } from "@/lib/doc/hooks/useProseProjection";
import {
	type AddressSearchInput,
	applicableSearchModes,
	type CaseProperty,
	type CasePropertyDataType,
	type CaseType,
	DEFAULT_SEARCH_MODE_KIND,
	effectiveDataType,
	effectiveSimpleSearchModeKind,
	exactMode,
	fuzzyDateMode,
	fuzzyMode,
	hiddenSearchFieldRefusal,
	type ProjectParameterSearchInput,
	parentPathSearchRequestKey,
	phoneticMode,
	projectParameterBlankRefusal,
	projectSpaceMatchingFits,
	rangeMode,
	SEARCH_INPUT_TYPE_PROPERTY_TYPES,
	SEARCH_MODE_PROPERTY_TYPES,
	type SearchAddressReceiver,
	type SearchInputDef,
	type SearchInputMode,
	type SearchInputType,
	type SimpleSearchInputDef,
	searchForBlankRefusal,
	searchInputRuntimeValueType,
	startsWithMode,
	type VisibleSearchInputDef,
} from "@/lib/domain";
import {
	compatibleTypesFor,
	concat,
	type Expression,
	eq,
	formatDate,
	input,
	literal,
	match,
	prop,
	type RelationPath,
	type ResolvedType,
	type SearchInputDecl,
	type SlotConstraint,
	term,
	today,
	whenInput,
} from "@/lib/domain/expression";
import { resolveRelationDestination } from "@/lib/domain/expression/relationDestination";
import { propertyDisplayLabel } from "@/lib/domain/propertyDisplay";
import { MATCH_MODE_VOCABULARY } from "../shared/matchModeVocabulary";
import type { EditorSearchInputDecl } from "../shared/searchInputPresentation";

// ── Forbids-input-ref slots ───────────────────────────────────────

/**
 * The known-inputs list handed to an editor whose slot runs BEFORE the
 * search screen opens: default values, calculated columns, and the
 * search-button "show when" condition. Those slots resolve an
 * `input(...)` ref to the empty string, so the gate
 * (`CASE_LIST_BARE_SEARCH_INPUT_REF`, forbids-input-ref) rejects one
 * with no valid resolution; offering "Search Field" as a value source
 * there would only lead the author into a guaranteed rejection.
 * Session / user-data fields stay available: they're bound at that
 * time.
 *
 * A frozen module-level constant so the empty list keeps a stable
 * identity across renders: the editors memoize their type-check
 * context on `knownInputs`, and a fresh `[]` each render would thrash
 * those memos.
 */
export const NO_SEARCH_INPUTS: readonly SearchInputDecl[] = Object.freeze([]);

// ── Display labels ────────────────────────────────────────────────

export const SEARCH_INPUT_TYPE_LABELS: Record<SearchInputType, string> = {
	text: "Text box",
	date: "Date picker",
	"date-range": "Date range",
	barcode: "Barcode",
	select: "Single choice",
	"multi-select": "Multiple choice",
	checkboxes: "Checkboxes",
};

export const SEARCH_INPUT_TYPE_ICONS: Record<SearchInputType, IconifyIcon> = {
	text: tablerSearch,
	date: tablerCalendar,
	"date-range": tablerCalendarStats,
	barcode: tablerBarcode,
	select: tablerCircleDot,
	"multi-select": tablerSquareCheck,
	checkboxes: tablerSquareCheck,
};

/** The icon a row wears in the canvas and its drag preview. A hidden value
 *  has no widget, so it carries the eye-off mark the canvas badge uses. */
export function searchInputIcon(input: SearchInputDef): IconifyIcon {
	return input.kind === "hidden"
		? tablerEyeOff
		: input.kind === "address"
			? tablerMapPin
			: SEARCH_INPUT_TYPE_ICONS[input.type];
}

/** Plain-words explanation per field type: what the field looks
 *  like in the running app. Shown in the picker beside each label. */
export const SEARCH_INPUT_TYPE_DESCRIPTIONS: Record<SearchInputType, string> = {
	text: "A box to type into",
	date: "A calendar for one date",
	"date-range": "Two calendars for a start and end date",
	barcode: "A field for scanning a barcode",
	select: "A list to pick one choice from a lookup table",
	"multi-select": "A list to pick several choices from a lookup table",
	checkboxes: "Checkboxes to pick several choices from a lookup table",
};

/**
 * Outcome-first names for match behavior. Storage keeps its exact mode names,
 * but the authoring surface describes what people can expect from each choice.
 * The four forgiving-match names come from the shared match-mode vocabulary
 * (`shared/matchModeVocabulary`), which the condition verb menu also reads.
 */
export const SEARCH_MODE_LABELS: Record<SearchInputMode["kind"], string> = {
	exact: "Exact value",
	fuzzy: MATCH_MODE_VOCABULARY.fuzzy.pickerLabel,
	"starts-with": MATCH_MODE_VOCABULARY["starts-with"].pickerLabel,
	phonetic: MATCH_MODE_VOCABULARY.phonetic.pickerLabel,
	"fuzzy-date": MATCH_MODE_VOCABULARY["fuzzy-date"].pickerLabel,
	range: "Between dates",
};

/**
 * Per-mode explanation, shown in the Match picker and as the chosen
 * mode's hint. These are exact behavioral claims, not vibes, each
 * one states what CommCare's search actually does with the typed
 * value, because the gap between "Exact" and "Fuzzy" is the gap
 * between "search looks broken" and "search works": exact is
 * letter-for-letter including capitalization, which surprises
 * everyone the first time. The forgiving-match claims (and their
 * behavioral ground truth) live in the shared match-mode vocabulary;
 * exact's ground truth is a whole-value term match, case-sensitive
 * (mirrored by the case store's Postgres compiler and CommCare HQ's
 * Elasticsearch layer).
 */
export const SEARCH_MODE_DESCRIPTIONS: Record<SearchInputMode["kind"], string> =
	{
		exact: "Finds only the same complete value, including capitalization",
		fuzzy: MATCH_MODE_VOCABULARY.fuzzy.description,
		"starts-with": MATCH_MODE_VOCABULARY["starts-with"].description,
		phonetic: MATCH_MODE_VOCABULARY.phonetic.description,
		"fuzzy-date": MATCH_MODE_VOCABULARY["fuzzy-date"].description,
		range: "Finds dates between the From and To values",
	};

const PROPERTY_TYPE_NAMES: Record<CasePropertyDataType, string> = {
	text: "text",
	int: "number",
	decimal: "number",
	date: "date",
	time: "time",
	datetime: "date and time",
	single_select: "single-choice",
	multi_select: "multiple-choice",
	geopoint: "location",
};

function friendlyPropertyTypes(types: readonly CasePropertyDataType[]): string {
	return [...new Set(types.map((type) => PROPERTY_TYPE_NAMES[type]))].join(
		" or ",
	);
}

/** The mode a row actually runs with, its explicit mode, or the
 *  per-type default when the slot is absent. */
export function effectiveModeKind(
	input: SearchInputDef,
): SearchInputMode["kind"] {
	if (input.kind !== "simple") return "exact";
	return effectiveSimpleSearchModeKind(input);
}

// ── Per-mode builder lookup ───────────────────────────────────────

export function buildMode(kind: SearchInputMode["kind"]): SearchInputMode {
	switch (kind) {
		case "exact":
			return exactMode();
		case "fuzzy":
			return fuzzyMode();
		case "starts-with":
			return startsWithMode();
		case "phonetic":
			return phoneticMode();
		case "fuzzy-date":
			return fuzzyDateMode();
		case "range":
			return rangeMode();
	}
}

// ── Row resolution: single source of truth ───────────────────────

export type NameState =
	/** Non-empty + unique among siblings. */
	| { kind: "ok" }
	/** Empty string: the user hasn't named the input yet. */
	| { kind: "empty" }
	/** Duplicate against an earlier index: first occurrence wins.
	 *  The wire layer binds inputs by name, so duplicates would
	 *  silently overwrite. */
	| { kind: "duplicate"; firstIndex: number };

export type PropertyState =
	/** Bound and resolvable (or advanced arm: the predicate AST owns
	 *  property resolution). */
	| { kind: "ok" }
	/** Simple arm naming a property the destination case type doesn't
	 *  declare (renamed or removed since): also matches nothing. */
	| { kind: "dangling"; destination: string | undefined };

export interface ResolvedRow {
	readonly nameState: NameState;
	readonly labelEmpty: boolean;
	readonly propertyState: PropertyState;
	/** Type-coupling diagnostics: empty when the picked
	 *  `(type, mode)` pair is admissible against the targeted
	 *  property's `data_type`. Always empty for `kind: "advanced"`
	 *  (the predicate AST owns property resolution). */
	readonly typeCouplingErrors: readonly string[];
}

/**
 * Resolve every row's status against the sibling list + the editor's
 * `caseTypes` + `currentCaseType` context. Builds the
 * `firstIndexByName` map up-front so the per-row pass stays O(n).
 */
export function resolveRows(
	value: readonly SearchInputDef[],
	caseTypes: readonly CaseType[],
	currentCaseType: string,
	project: ProseProjector,
): readonly ResolvedRow[] {
	const firstIndexByName = new Map<string, number>();
	for (let i = 0; i < value.length; i++) {
		const name = value[i]?.name;
		if (name === undefined || name === "") continue;
		if (!firstIndexByName.has(name)) {
			firstIndexByName.set(name, i);
		}
	}
	return value.map((row, i) => {
		let nameState: NameState;
		if (row.name === "") {
			nameState = { kind: "empty" };
		} else {
			const firstIndex = firstIndexByName.get(row.name);
			if (firstIndex !== undefined && firstIndex < i) {
				nameState = { kind: "duplicate", firstIndex };
			} else {
				nameState = { kind: "ok" };
			}
		}

		// Advanced arm bypasses type-coupling: the predicate AST owns
		// property resolution + has its own type checker.
		let propertyState: PropertyState = { kind: "ok" };
		let typeCouplingErrors: readonly string[] = [];
		if (row.kind === "simple") {
			const property = resolveProperty(caseTypes, row, currentCaseType);
			if (
				property === undefined &&
				parentPathSearchRequestKey(row) === undefined
			) {
				propertyState = {
					kind: "dangling",
					destination: resolveDestinationCaseType(
						caseTypes,
						row.via,
						currentCaseType,
					),
				};
			}
			typeCouplingErrors = computeTypeCouplingErrors(row, property, project);
		}

		return {
			nameState,
			labelEmpty: row.label === "",
			propertyState,
			typeCouplingErrors,
		};
	});
}

/**
 * Resolve the targeted property reference against the `caseTypes`
 * graph. Only the simple arm carries a `property`; the advanced arm
 * encodes property references inside its `predicate` AST.
 */
export function resolveProperty(
	caseTypes: readonly CaseType[],
	row: SimpleSearchInputDef,
	currentCaseType: string,
): CaseProperty | undefined {
	const destinationCaseType = resolveDestinationCaseType(
		caseTypes,
		row.via,
		currentCaseType,
	);
	const ct = caseTypes.find((c) => c.name === destinationCaseType);
	return (ct?.properties ?? []).find(
		(property) => property.name === row.property,
	);
}

/** Resolve the complete authored walk through the same catalog rules as admission. */
export function resolveDestinationCaseType(
	caseTypes: readonly CaseType[],
	via: RelationPath | undefined,
	currentCaseType: string,
): string | undefined {
	const destination = resolveRelationDestination(
		via,
		currentCaseType,
		caseTypes,
	);
	return destination.ok ? destination.caseType : undefined;
}

/**
 * Compute the type-coupling diagnostics for a single simple-arm row
 * given the targeted property's `CaseProperty` (when resolvable).
 * Three orthogonal checks combine: widget-kind vs property data-type,
 * mode vs property data-type, mode vs widget-kind (covers persisted
 * docs that drifted past the editor's own picker filtering).
 */
export function computeTypeCouplingErrors(
	row: SimpleSearchInputDef,
	property: CaseProperty | undefined,
	project: ProseProjector,
): readonly string[] {
	const errors: string[] = [];

	// Mode vs widget-kind gate.
	if (row.mode !== undefined) {
		const modeKind = row.mode.kind;
		const applicable = applicableSearchModes(row.type);
		if (!applicable.includes(modeKind)) {
			const allowedLabels = applicable
				.map((m) => SEARCH_MODE_LABELS[m])
				.join(" or ");
			errors.push(
				`“${SEARCH_MODE_LABELS[modeKind]}” doesn't work with ${SEARCH_INPUT_TYPE_LABELS[row.type]}. Choose ${allowedLabels}.`,
			);
		}
	}

	// Property-anchored gates. Skip when property is unresolved, and where the
	// project space's own matching rule matches the field, over any type
	// (`nativeSearchFilters`), as the gate does.
	if (property === undefined || row.matching === "project-space") return errors;
	const dataType = effectiveDataType(property);

	const typeAllowList = SEARCH_INPUT_TYPE_PROPERTY_TYPES[row.type];
	if (typeAllowList !== undefined && !typeAllowList.includes(dataType)) {
		errors.push(
			`${SEARCH_INPUT_TYPE_LABELS[row.type]} can't search ${propertyDisplayLabel(property, project)}. Choose ${friendlyPropertyTypes(typeAllowList)} information.`,
		);
	}

	if (row.mode !== undefined) {
		const modeAllowList = SEARCH_MODE_PROPERTY_TYPES[row.mode.kind];
		if (modeAllowList !== undefined && !modeAllowList.includes(dataType)) {
			errors.push(
				`“${SEARCH_MODE_LABELS[row.mode.kind]}” can't match ${propertyDisplayLabel(property, project)}. Choose ${friendlyPropertyTypes(modeAllowList)} information.`,
			);
		}
	}

	return errors;
}

/**
 * Why the builder can't offer the row an edit would make (a Field type, a
 * match or a binding the author points at), or `undefined` where the gate
 * admits it: the widget and the match fit the property's type unless the
 * project space matches the field (`projectSpaceMatchingFits`, which
 * matches any type), and a field Web Apps hides stays one it can hide
 * (`hiddenSearchFieldRefusal`). The pickers disable a choice with this
 * reason rather than let the author pick into a refusal.
 */
export function searchFieldCandidateRefusal(
	candidate: VisibleSearchInputDef,
	propertyDataType: CasePropertyDataType | undefined,
	hintSuppliesCaption = false,
): string | undefined {
	if (
		candidate.kind === "simple" &&
		candidate.matching !== "project-space" &&
		propertyDataType !== undefined
	) {
		const typeFits =
			SEARCH_INPUT_TYPE_PROPERTY_TYPES[candidate.type]?.includes(
				propertyDataType,
			) ?? true;
		// The gate reads only a stored match; a type's own match is absent.
		const modeFits =
			candidate.mode === undefined ||
			(SEARCH_MODE_PROPERTY_TYPES[candidate.mode.kind]?.includes(
				propertyDataType,
			) ??
				true);
		if (!typeFits || !modeFits)
			return projectSpaceMatchingFits(candidate)
				? "This works with this information through project space matching. Turn it on first."
				: typeFits
					? "This match doesn't work with this information"
					: "This field type doesn't work with this information";
	}
	if (candidate.hidden === true)
		return hiddenSearchFieldRefusal(candidate, hintSuppliesCaption);
	return undefined;
}

/** The row a Field type would make, as far as the gate reads it: the match
 *  kept where the type takes it, a date range's own, and the project
 *  space's matching kept only where the row still fits it. Choice widgets
 *  need their table to be built for real, so this is a check, not a row. */
export function typeCandidate(
	value: VisibleSearchInputDef,
	type: SearchInputType,
): VisibleSearchInputDef {
	if (value.kind !== "simple")
		return { ...value, type } as VisibleSearchInputDef;
	const keepMode =
		value.mode === undefined ||
		applicableSearchModes(type).includes(value.mode.kind);
	const { mode: _mode, matching: _matching, ...rest } = value;
	const mode =
		type === "date-range"
			? { kind: "range" as const }
			: keepMode
				? value.mode
				: undefined;
	return withFittingMatching(value, {
		...rest,
		type,
		...(mode === undefined ? {} : { mode }),
	} as SimpleSearchInputDef);
}

/** The row a standard match would make (`setModeKind`), as far as the gate
 *  reads it. */
export function modeCandidate(
	value: SimpleSearchInputDef,
	kind: SearchInputMode["kind"],
): SimpleSearchInputDef {
	const { mode: _mode, matching: _matching, ...rest } = value;
	if (kind === "range" && value.type !== "date-range")
		return withFittingMatching(value, {
			...rest,
			type: "date-range",
			mode: { kind: "range" },
		} as SimpleSearchInputDef);
	return withFittingMatching(value, {
		...rest,
		...(kind === DEFAULT_SEARCH_MODE_KIND[value.type]
			? {}
			: { mode: { kind } }),
	} as SimpleSearchInputDef);
}

/** The candidate keeps the project space's matching only where it still
 *  fits it, as `rebuildRow` does. */
function withFittingMatching(
	value: SimpleSearchInputDef,
	candidate: SimpleSearchInputDef,
): SimpleSearchInputDef {
	return value.matching === "project-space" &&
		projectSpaceMatchingFits(candidate)
		? ({ ...candidate, matching: "project-space" } as SimpleSearchInputDef)
		: candidate;
}

export function rowHasStructuralError(resolved: ResolvedRow): boolean {
	if (resolved.nameState.kind !== "ok") return true;
	if (resolved.labelEmpty) return true;
	if (resolved.propertyState.kind !== "ok") return true;
	if (resolved.typeCouplingErrors.length > 0) return true;
	return false;
}

// ── knownInputs derivation ────────────────────────────────────────
//
// The search inputs in scope for a row's advanced-predicate / type-
// check editor are EVERY named row: the edited row INCLUDED. A search
// input's custom condition is keyed to its OWN input through the
// `when-input-present(input(name), …)` envelope that both
// `seedCustomCondition` and the wire-emit `deriveSimpleArmPredicate`
// produce, so a row referencing its own input is the canonical shape,
// not a self-reference to forbid. `slotContext` derives the same
// full search-input catalog for the expression checker. This list
// provides editor vocabulary for referable answers. A direct parent
// match uses the answer only for remote matching. The actual slot
// context decides which of the other answers the workflow can read.
//
// Slots that run BEFORE the search screen opens, including default
// values and the search-button condition, see no answers. Calculated
// columns use the case-list's configured search stage.

export function deriveSearchInputDecl(
	row: SearchInputDef,
): EditorSearchInputDecl {
	return {
		uuid: row.uuid,
		name: row.name,
		label: row.label,
		data_type: searchInputRuntimeValueType(row),
	};
}

export function searchInputDecls(
	rows: readonly SearchInputDef[],
): readonly EditorSearchInputDecl[] {
	return rows
		.filter((row) => parentPathSearchRequestKey(row) === undefined)
		.map(deriveSearchInputDecl);
}

// ── Default-value expectedType + seed ─────────────────────────────

export function expectedTypeForDefault(
	type: SearchInputType,
): ResolvedType | undefined {
	switch (type) {
		case "text":
		case "barcode":
			return "text";
		case "date":
			return "date";
		case "select":
		case "checkboxes":
		case "multi-select":
			return "text";
		case "date-range":
			return "text";
	}
}

/**
 * The default-value slot's `SlotConstraint`: the editor's
 * valid-by-construction surface for the default expression. A value
 * compatible with the input's `expectedTypeForDefault`. This guides
 * the editor's pickers; admission uses the complete candidate input's
 * slot context. Frozen module-level entries keep the constraint
 * identity stable across renders (the editor memoizes on it).
 */

const CONSTRAINT_FOR_DEFAULT: Record<SearchInputType, SlotConstraint> = {
	text: { accepts: compatibleTypesFor("text") },
	barcode: { accepts: compatibleTypesFor("text") },
	date: { accepts: compatibleTypesFor("date") },
	"date-range": { accepts: compatibleTypesFor("text") },
	select: { accepts: compatibleTypesFor("text") },
	"multi-select": { accepts: compatibleTypesFor("text") },
	checkboxes: { accepts: compatibleTypesFor("text") },
};

export function constraintForDefault(type: SearchInputType): SlotConstraint {
	return CONSTRAINT_FOR_DEFAULT[type];
}

export function seedDefaultExpression(type: SearchInputType): Expression {
	switch (type) {
		case "date":
			return today();
		case "date-range": {
			const day = formatDate(today(), "%Y-%m-%d");
			return concat(day, term(literal(" to ")), day);
		}
		case "text":
		case "barcode":
		case "select":
		case "checkboxes":
		case "multi-select":
			return term(literal(""));
	}
}

// ── Custom-condition seeding + recovery ───────────────────────────
//
// The Match picker's "Custom Condition" choice converts a simple row
// to the advanced arm; these two functions are the conversion's two
// halves: the forward seed and the round-trip recovery.

/**
 * Whether the simple row's effective match behavior has an equivalent
 * Expression AST shape that can keep reading this row's runtime input.
 *
 * Equality and the four text/date match functions accept a runtime
 * `input(...)` value, so their simple-arm semantics can move into a custom
 * condition without changing. A range input is two runtime bindings while
 * the Expression AST has no range-input term. That mode therefore needs an
 * explicit consequence confirmation before the UI calls
 * `seedCustomCondition`'s exact-match recovery seed.
 */
export function canSeedCustomConditionFaithfully(
	row: SimpleSearchInputDef,
): boolean {
	switch (effectiveModeKind(row)) {
		case "exact":
		case "fuzzy":
		case "starts-with":
		case "phonetic":
		case "fuzzy-date":
			return true;
		case "range":
			return false;
	}
}

/**
 * Seed the custom condition with the row's effective behavior. Exact mode
 * becomes `property = typed value`; fuzzy, starts-with, phonetic, and
 * fuzzy-date become the corresponding `match` Expression. The author edits
 * forward from something working instead of starting from a blank. Rows with
 * no property yet seed `match-all()`: the canonical always-true starting
 * point.
 *
 * The comparison against the typed value rides inside a
 * `when-input-present` envelope keyed to the input: the same shape
 * the standard match modes derive at wire-emit
 * (`deriveSimpleArmPredicate`). Without it the bare `input(...)` ref
 * resolves to the empty string before anyone searches, matching every
 * empty-valued case, and the commit gate
 * (`CASE_LIST_BARE_SEARCH_INPUT_REF`) rejects the seed outright, so
 * the envelope is what makes "Custom Condition" land at all.
 *
 * The property reference preserves the row's relation walk the same
 * way `deriveSimpleArmPredicate` does: a non-self `via` threads through
 * so the seed reads the property on the case the row actually searches
 * (a parent / related case), not the current one; a self walk
 * collapses to an unqualified `prop`. Dropping it would seed a
 * condition that reads a property the current case type may not have:
 * a fresh gate rejection, the very failure this conversion avoids.
 */
export function seedCustomCondition(
	row: SimpleSearchInputDef,
	currentCaseType: string,
): Expression {
	const viaForRef =
		row.via === undefined || row.via.kind === "self" ? undefined : row.via;
	const propertyRef = prop(currentCaseType, row.property, viaForRef);
	const inputRef = input(row.uuid);
	const modeKind = effectiveModeKind(row);
	const clause = (() => {
		switch (modeKind) {
			case "exact":
				return eq(propertyRef, inputRef);
			case "fuzzy":
			case "starts-with":
			case "phonetic":
			case "fuzzy-date":
				return match(propertyRef, inputRef, modeKind);
			case "range":
				// Range cannot carry its runtime values into the current
				// Expression AST. The caller must gate this branch with
				// `canSeedCustomConditionFaithfully` and confirm that the custom
				// condition will begin as an exact comparison.
				return eq(propertyRef, inputRef);
		}
	})();
	return whenInput(inputRef, clause);
}

/**
 * The property a custom condition is anchored on, when it has the
 * left-anchored shape (`comparison` / `in` / `between` / `is-blank`
 * whose left side reads a self property). Lets a
 * round-tripped custom→standard conversion land back on the same
 * property rather than re-seeding.
 *
 * A `when-input-present` envelope: the shape `seedCustomCondition`
 * produces for an input-bound row: unwraps to its clause first, so a
 * seeded custom condition round-trips back to its property the same
 * way a hand-authored bare comparison does.
 */
export function recoverAnchoredProperty(
	predicate: Expression,
): string | undefined {
	const inner =
		predicate.kind === "when-input-present" ? predicate.clause : predicate;
	if (!("left" in inner)) return undefined;
	const left = inner.left;
	if (left.kind !== "term" || left.term.kind !== "prop") return undefined;
	const ref = left.term;
	if (ref.via !== undefined && ref.via.kind !== "self") return undefined;
	return ref.property;
}

// ── Search for blank across a Match change ────────────────────────

/**
 * A standard field a Match change builds keeps the author's search for blank
 * only where the field can carry it (`searchForBlankRefusal`): a match the
 * field now leaves the bare prompt for, or a property under another name,
 * turns it off in the same edit, so the Builder never offers a replacement the
 * gate refuses. `inputs` is the menu's Search field list, which says whether
 * an address picker's box ticks a hidden field's (`hiddenSearchFieldSendsBlank`).
 * `removed` says the search for blank was turned off, which the confirmation
 * names.
 */
export function withSearchForBlankItCanCarry(
	row: SimpleSearchInputDef,
	inputs: readonly SearchInputDef[],
): {
	readonly row: SimpleSearchInputDef;
	readonly removed: boolean;
} {
	if (
		row.allowBlank !== true ||
		searchForBlankRefusal(row, inputs) === undefined
	)
		return { row, removed: false };
	const { allowBlank: _removed, ...rest } = row;
	return { row: rest, removed: true };
}

/**
 * `row` filled by `receiver`, the address parts a picker of the menu writes
 * into it, or by none. On a hidden choice field the picker's own box ticks the
 * field's search for blank (`hiddenSearchFieldSendsBlank`), so where the
 * field's search can't carry a blank (`searchFieldBlankRefusal`), Also find
 * blank turns off in the same edit and `searchForBlankRemoved` says so for the
 * confirmation.
 */
export function withAddressReceiver(
	row: VisibleSearchInputDef,
	receiver: SearchAddressReceiver | undefined,
	inputs: readonly SearchInputDef[],
): {
	readonly row: VisibleSearchInputDef;
	readonly searchForBlankRemoved: boolean;
} {
	const { addressReceiver: _previous, ...rest } = row;
	const next = {
		...rest,
		...(receiver !== undefined && { addressReceiver: receiver }),
	} as VisibleSearchInputDef;
	if (next.kind === "advanced")
		return { row: next, searchForBlankRemoved: false };
	const removed =
		next.allowBlank === true &&
		searchFieldBlankRefusal(next, inputs) !== undefined;
	if (!removed) return { row: next, searchForBlankRemoved: false };
	const { allowBlank: _blank, ...kept } = next;
	return { row: kept, searchForBlankRemoved: true };
}

/**
 * Why a Search field that searches its own key can't search for blank, or
 * `undefined` where it can: `searchForBlankRefusal` for the menu's own search
 * and `projectParameterBlankRefusal` for a project search's field. The gate
 * runs the same two.
 */
export function searchFieldBlankRefusal(
	row: SimpleSearchInputDef | ProjectParameterSearchInput,
	inputs: readonly SearchInputDef[],
): string | undefined {
	return row.kind === "simple"
		? searchForBlankRefusal(row, inputs)
		: projectParameterBlankRefusal(row, inputs);
}

/**
 * The menu's Search fields once address picker `picker` becomes `next`.
 * Showing a picker or its blank checkbox makes that box tick each hidden
 * choice field that receives its address (`hiddenSearchFieldBlankPickers`),
 * so a field whose search can't carry a blank (`searchFieldBlankRefusal`)
 * gets Also find blank turned off in the same edit, as the receiver's own
 * side does (`withAddressReceiver`). `turnedOff` lists those fields as they
 * become, each with the reason, for the confirmation; empty where the edit
 * leaves every field as it was.
 */
export function withAddressPickerChange(
	next: AddressSearchInput,
	inputs: readonly SearchInputDef[],
): {
	readonly picker: AddressSearchInput;
	readonly turnedOff: readonly {
		readonly row: SimpleSearchInputDef | ProjectParameterSearchInput;
		readonly reason: string;
	}[];
} {
	const after = inputs.map((input) =>
		input.uuid === next.uuid ? next : input,
	);
	const turnedOff = inputs.flatMap((input) => {
		if (
			(input.kind !== "simple" && input.kind !== "parameter") ||
			input.allowBlank !== true ||
			searchFieldBlankRefusal(input, inputs) !== undefined
		)
			return [];
		const reason = searchFieldBlankRefusal(input, after);
		if (reason === undefined) return [];
		const { allowBlank: _blank, ...row } = input;
		return [{ row, reason }];
	});
	return { picker: next, turnedOff };
}
