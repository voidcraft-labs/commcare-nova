/**
 * fast-check arbitrary that generates schema-valid `BlueprintDoc`s for the
 * SUITE oracle fuzzer.
 *
 * Suite validity is about MODULE-level configuration and CROSS-MODULE
 * references — the surfaces the XForm-oracle generator (`xformDocArbitrary.ts`)
 * deliberately holds fixed (it hardcodes `caseListColumns=["case_name"]` and
 * never emits a `caseSearchConfig`). This generator builds on that generator's
 * field/form-tree machinery (imported, not forked — the XForm fuzzer keeps its
 * own generator unchanged) and layers the module-level variation the suite
 * emitter's cross-reference checks need:
 *
 *   - **1–4 modules per app** — exercises multi-module menu→command resolution
 *     and the per-module detail-id namespace (`m{N}_case_short` etc.).
 *   - **Typed case-type properties** — each module declares a pool of
 *     properties of varied `data_type`s (text / int / decimal / date /
 *     datetime / single_select), so columns reference real typed properties and
 *     the sort-comparator derivation exercises every `SortType` arm.
 *   - **A mix of all six column kinds** — plain / date / phone / id-mapping /
 *     interval / calculated. Date columns target date-typed properties; the
 *     rest target the appropriately-typed pool entry. Calculated columns carry
 *     a `concat`/`prop` expression that resolves.
 *   - **Per-column sort directives** on a subset of columns, with unique
 *     priorities — exercises `<sort>` order/direction/type emission (the
 *     silently-tolerated category) across the multi-key path.
 *   - **Optional `caseSearchConfig`** with a mix of simple-arm and advanced-arm
 *     search inputs spanning the lookup-free `SearchInputType` widget kinds
 *     (each optionally carrying a hint, a required condition, and a check)
 *     plus hidden system values, an
 *     optional filter, and the `defaultSearch` shape (filter present, zero
 *     inputs) — exercises `<remote-request>` / `<query>` / `<prompt>` /
 *     instance accumulation / `<stack>` rewind.
 *   - **Optional module/form display conditions** — module conditions use
 *     session-user data; forms use selected-case properties only when the
 *     module is case-first and otherwise use session-user data. This exercises
 *     `<menu relevant>` / `<command relevant>` plus their distinct instance
 *     scopes without generating a validator-invalid context.
 *   - **Parent→child module pairs** — a child module whose case type declares
 *     the parent module's type as `parent_type`, with a registration form on
 *     the child — exercises parent-selected entry/session projection. Basic
 *     registration leaves its new primary unlinked.
 *
 * Like the XForm generator, this is CONSTRUCTIVE (valid by construction), and
 * the fuzz test re-asserts `runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE).length === 0` at the top of every
 * property body so a generator slip fails loud as a generator bug, not a silent
 * skip.
 */

import * as fc from "fast-check";
import { produce } from "immer";
import {
	declareSessionWorkerFields,
	resolveCaseListConfig,
} from "@/lib/__tests__/docHelpers";
import { groupedRootCaseNeverChosen } from "@/lib/commcare/validator/rules/groupedRootCase";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { declaredForContent } from "@/lib/doc/platformDeclaration";
import { authoredSearchWorkflow } from "@/lib/doc/searchWorkflowPlan";
import {
	advancedSearchInputDef,
	type BlueprintDoc,
	type CaseListConfig,
	type CaseProperty,
	type CaseSearchConfig,
	type CaseType,
	type Column,
	calculatedColumn,
	caseListSortKeysMatch,
	dateColumn,
	type Form,
	hiddenSearchInputDef,
	idMappingColumn,
	idMappingEntry,
	imageMapColumn,
	imageMapEntry,
	intervalColumn,
	type Module,
	NEW_APP_SETTINGS,
	phoneColumn,
	plainColumn,
	type SearchInputDef,
	type SearchInputType,
	simpleSearchInputDef,
	startsWithMode,
	TILE_FONT_SIZES,
	TILE_GRID_COLUMNS,
	TILE_HORIZONTAL_ALIGNS,
	TILE_VERTICAL_ALIGNS,
	tileCell,
	tileGroupHeaderRowChoices,
	type Uuid,
	visibleSearchInputs,
} from "@/lib/domain";
import {
	concat,
	type Expression,
	effectiveFilterForEmission,
	eq,
	input,
	isBlank,
	literal,
	matchesPattern,
	now,
	prop,
	sessionContext,
	sessionUser,
	term,
	whenInput,
} from "@/lib/domain/expression";
import { asMediaAssetId } from "@/lib/domain/multimedia";
import { proseText } from "@/lib/domain/prose";
import {
	caseListOrderOptions,
	moduleCaseListOrderPlan,
} from "../suite/case-list/orderPlanOptions";
import {
	buildField,
	type DrawnCaseWrites,
	type FieldBuildCtx,
	type FieldDraft,
	type FieldGenSpec,
	fieldSpecArb,
	hasFormItextMedia,
	IdMinter,
	mappedAsTheCutoverMaps,
	pickSiblingId,
	resolveArbitraryDocument,
	settledAssembly,
} from "./xformDocArbitrary";

// ── Typed case-property pool ───────────────────────────────────────

/**
 * The fixed pool of typed case properties every module declares. Columns +
 * search inputs reference these by name, so each column kind can target a
 * property of the right `data_type` (the validator gates date columns to date-
 * shaped properties, range modes to ordered types, etc.). Keeping the pool
 * fixed (rather than generating property names) means a column's `field`
 * reference always resolves — the `CASE_LIST_COLUMN_UNKNOWN_FIELD` rule can't
 * trip on a typo.
 *
 * `case_name` is CommCare-standard (not declared here) and always available.
 */
const PROPERTY_POOL: ReadonlyArray<{
	readonly name: string;
	readonly dataType: CaseProperty["data_type"];
}> = [
	{ name: "full_name", dataType: "text" },
	{ name: "age", dataType: "int" },
	{ name: "weight", dataType: "decimal" },
	{ name: "visit_date", dataType: "date" },
	{ name: "last_seen", dataType: "datetime" },
	{ name: "phone_number", dataType: "text" },
	{ name: "status_code", dataType: "single_select" },
];

/** The declared `CaseProperty[]` form of the pool, shared by every case type. */
function poolProperties(): CaseProperty[] {
	return PROPERTY_POOL.map((p) => ({
		name: p.name,
		label: proseText(p.name),
		data_type: p.dataType,
	}));
}

const TEXT_PROPS = PROPERTY_POOL.filter((p) => p.dataType === "text").map(
	(p) => p.name,
);
const DATE_PROPS = PROPERTY_POOL.filter(
	(p) => p.dataType === "date" || p.dataType === "datetime",
).map((p) => p.name);

// ── Column generation ──────────────────────────────────────────────

/**
 * A column spec the assembler lowers to a `Column` (assigning the uuid + sort
 * priority deterministically). Kept as a plain spec so id minting + priority
 * assignment happen in one pass, like the field-tree builder.
 */
type ColumnGenSpec =
	| { kind: "plain"; field: string }
	| { kind: "date"; field: string }
	| { kind: "phone"; field: string }
	| { kind: "id-mapping"; field: string }
	| { kind: "image-map"; field: string }
	| { kind: "interval"; field: string }
	| { kind: "calculated" };

/**
 * Generate a single column spec. Date columns draw a date-shaped property;
 * interval columns also need a date-shaped property (the wire computes a day
 * delta off it); the rest draw any pool property.
 */
const columnSpecArb: fc.Arbitrary<ColumnGenSpec> = fc.oneof(
	fc
		.constantFrom(...TEXT_PROPS, "full_name", "age")
		.map((field): ColumnGenSpec => ({ kind: "plain", field })),
	fc.constantFrom(...DATE_PROPS).map(
		(field): ColumnGenSpec => ({
			kind: "date",
			field,
		}),
	),
	fc.constantFrom(...TEXT_PROPS).map(
		(field): ColumnGenSpec => ({
			kind: "phone",
			field,
		}),
	),
	fc.constantFrom("status_code").map(
		(field): ColumnGenSpec => ({
			kind: "id-mapping",
			field,
		}),
	),
	// Image-map: same value-keyed lookup shape as id-mapping, but resolves
	// each value to an image `MediaAssetId`. The lowering mints two distinct
	// values (`"a"` / `"i"`) so the imageMapValueUnique validator rule
	// always passes; the assets themselves are minted at lowering time.
	fc.constantFrom("status_code").map(
		(field): ColumnGenSpec => ({
			kind: "image-map",
			field,
		}),
	),
	fc.constantFrom(...DATE_PROPS).map(
		(field): ColumnGenSpec => ({
			kind: "interval",
			field,
		}),
	),
	fc.constant<ColumnGenSpec>({ kind: "calculated" }),
);

/**
 * Lower a column spec to a `Column`, assigning the column's uuid and — when
 * `sortPriority` is non-null — a sort directive at that priority. The
 * priorities the assembler hands in are unique within the module (the sort-
 * priority-uniqueness validator rule), so the lowering simply attaches them.
 */
function lowerColumn(
	minter: IdMinter,
	spec: ColumnGenSpec,
	sortPriority: number | null,
	caseType: string,
): Column {
	const uuid = minter.uuid("col");
	const sortSlot =
		sortPriority !== null
			? {
					sort: {
						direction:
							sortPriority % 2 === 0 ? ("asc" as const) : ("desc" as const),
						priority: sortPriority,
					},
				}
			: {};

	switch (spec.kind) {
		case "plain":
			return plainColumn(uuid, spec.field, spec.field, sortSlot);
		case "date":
			return dateColumn(uuid, spec.field, spec.field, "%Y-%m-%d", sortSlot);
		case "phone":
			return phoneColumn(uuid, spec.field, spec.field, sortSlot);
		case "id-mapping":
			return idMappingColumn(
				uuid,
				spec.field,
				spec.field,
				[idMappingEntry("a", "Active"), idMappingEntry("i", "Inactive")],
				sortSlot,
			);
		case "image-map": {
			// Two distinct value→asset entries — the `imageMapValueUnique`
			// validator rule rejects duplicate `value` strings, so the keys
			// MUST stay distinct. The assets are minted via the shared minter
			// so each id is globally unique and conforms to `mediaAssetIdSchema`.
			const assetA = asMediaAssetId(minter.uuid("imageA"));
			const assetB = asMediaAssetId(minter.uuid("imageB"));
			return imageMapColumn(
				uuid,
				spec.field,
				spec.field,
				[imageMapEntry("a", assetA), imageMapEntry("i", assetB)],
				sortSlot,
			);
		}
		case "interval":
			// `intervalColumn(uuid, field, header, threshold, unit, display, text,
			// slots)` — `display: "flag"` exercises the LateFlag wire arm, `text`
			// is the overdue label.
			return intervalColumn(
				uuid,
				spec.field,
				spec.field,
				3,
				"days",
				"flag",
				"Overdue",
				sortSlot,
			);
		case "calculated":
			// `concat(prop(caseType, 'full_name'), ' ')` resolves to text — a clean
			// calc-column expression the type checker accepts. The property
			// reference must be scoped to the current case type (self-scope) or the
			// `CASE_LIST_CALCULATED_COLUMN_TYPE_ERROR` rule rejects it.
			return calculatedColumn(
				uuid,
				"Computed",
				concat(term(prop(caseType, "full_name")), term(literal(" "))),
				sortSlot,
			);
	}
}

// ── Search-input generation ────────────────────────────────────────

/**
 * A search-input spec the assembler lowers to a `SearchInputDef`. Simple-arm
 * specs carry a `(type, property)` shape with a wire-default mode; the advanced
 * arm carries a `when-input-present`-wrapped predicate (the validator's
 * `searchInputRefUsesWhenInputPresent` rule requires the envelope).
 */
type SearchInputGenSpec =
	| {
			arm: "simple";
			type: SearchInputType;
			property: string;
			prompt: PromptSlotsSpec;
	  }
	| { arm: "simple-startswith"; property: string; prompt: PromptSlotsSpec }
	| { arm: "advanced"; prompt: PromptSlotsSpec }
	| { arm: "hidden"; value: "now" | "username" };

/**
 * The Search-screen slots a visible prompt may carry beside its match:
 * helper text, a required condition (always, gated on a sibling being
 * unanswered, or gated on a session value) with or without an authored
 * message, and one check. Each is independent so the fuzz meets every
 * combination of `<hint>`, `<required>`, and `<validation>` children,
 * including the composed validation when the CSQL quote guard also fires.
 */
interface PromptSlotsSpec {
	readonly hint: boolean;
	readonly required: "none" | "always" | "sibling" | "session";
	readonly requiredMessage: boolean;
	readonly validation: boolean;
}

const promptSlotsSpecArb: fc.Arbitrary<PromptSlotsSpec> = fc.record({
	hint: fc.boolean(),
	required: fc.constantFrom<PromptSlotsSpec["required"]>(
		"none",
		"always",
		"sibling",
		"session",
	),
	requiredMessage: fc.boolean(),
	validation: fc.boolean(),
});

/**
 * Generate one search-input spec. The simple arm spans every `SearchInputType`
 * widget kind against a type-compatible property (text/barcode → text props;
 * date → date prop; select → the select prop; date-range → date prop). The
 * `simple-startswith` arm exercises the `_xpath_query` + `exclude="true()"`
 * routing (a non-`exact` mode). The advanced arm exercises the verbatim-
 * predicate path with an `input(...)` reference.
 */
const searchInputSpecArb: fc.Arbitrary<SearchInputGenSpec> = fc.oneof(
	fc.tuple(fc.constantFrom(...TEXT_PROPS), promptSlotsSpecArb).map(
		([property, prompt]): SearchInputGenSpec => ({
			arm: "simple",
			type: "text",
			property,
			prompt,
		}),
	),
	// The `select` / `multi-select` widget types are intentionally absent:
	// their choices come from a Project lookup table, and the fuzz compiles
	// under `LOOKUP_CONTEXT_UNAVAILABLE`, so a lookup carrier would trip the
	// generator's own validity guard rather than exercise the emitter. The
	// `<itemset>` partial is pinned by `searchPrompts.test.ts` and
	// `caseSearch.integration.test.ts` with explicit lookup naming.
	fc.tuple(fc.constantFrom(...DATE_PROPS), promptSlotsSpecArb).map(
		([property, prompt]): SearchInputGenSpec => ({
			arm: "simple",
			type: "date",
			property,
			prompt,
		}),
	),
	fc.tuple(fc.constantFrom(...DATE_PROPS), promptSlotsSpecArb).map(
		([property, prompt]): SearchInputGenSpec => ({
			arm: "simple",
			type: "date-range",
			property,
			prompt,
		}),
	),
	fc.tuple(fc.constantFrom(...TEXT_PROPS), promptSlotsSpecArb).map(
		([property, prompt]): SearchInputGenSpec => ({
			arm: "simple",
			type: "barcode",
			property,
			prompt,
		}),
	),
	fc.tuple(fc.constantFrom(...TEXT_PROPS), promptSlotsSpecArb).map(
		([property, prompt]): SearchInputGenSpec => ({
			arm: "simple-startswith",
			property,
			prompt,
		}),
	),
	promptSlotsSpecArb.map(
		(prompt): SearchInputGenSpec => ({ arm: "advanced", prompt }),
	),
	// A hidden system value: `now()` (a search time) or the worker's
	// username. Never shown, never a filter; `hidden="true"` + `default` +
	// `exclude="true()"` on the wire.
	fc
		.constantFrom<"now" | "username">("now", "username")
		.map((value): SearchInputGenSpec => ({ arm: "hidden", value })),
);

/**
 * Lower a prompt's Search-screen slots. `sibling` is another input of the
 * same module (any arm; the search-input instance carries every prompt's
 * value on that screen, a hidden one included), or absent when the input
 * stands alone, in which case the sibling-gated requirement falls back to
 * an unconditional one. The check is a `matches-pattern` over the input's
 * own answer: the one leaf admitted only on this screen, so the fuzz
 * proves its `regex()` lowering on every visible widget kind.
 */
function lowerPromptSlots(
	spec: PromptSlotsSpec,
	self: Uuid,
	sibling: Uuid | undefined,
): {
	hint?: string;
	required?: { when?: Expression; message?: string };
	validation?: { rule: Expression; message: string };
} {
	const out: ReturnType<typeof lowerPromptSlots> = {};
	if (spec.hint) out.hint = "Helper text for this field";
	if (spec.required !== "none") {
		const required: { when?: Expression; message?: string } = {};
		if (spec.required === "sibling" && sibling !== undefined) {
			required.when = isBlank(input(sibling));
		} else if (spec.required === "session") {
			required.when = eq(sessionUser("is_supervisor"), literal("n"));
		}
		if (spec.requiredMessage) {
			required.message = "Fill this in before searching.";
		}
		out.required = required;
	}
	if (spec.validation) {
		out.validation = {
			rule: matchesPattern(input(self), "^[A-Za-z0-9 -]*$"),
			message: "Letters, digits, spaces, and dashes only.",
		};
	}
	return out;
}

/**
 * Lower a search-input spec to a `SearchInputDef`, minting its uuid. Simple-arm
 * inputs name the prompt after the targeted property (`name === property`):
 * the `searchInputViaModeCompatibility` rule requires this for the `range` mode
 * the `date-range` widget defaults to, and it keeps every simple arm on the
 * bare-prompt or self-via route the validator accepts. The advanced arm uses a
 * unique `search_{index}` name (its predicate references `input(name)`
 * internally, so the name only has to be module-unique). The caller dedups
 * simple-arm specs by property so two prompt keys never collide.
 */
function lowerSearchInput(
	uuid: Uuid,
	spec: SearchInputGenSpec,
	index: number,
	caseType: string,
	sibling: Uuid | undefined,
): SearchInputDef {
	switch (spec.arm) {
		case "simple":
			// Prompt key === targeted property: the only simple-arm shape `range`
			// (the date-range default) admits, and a clean self-match for the
			// others.
			return simpleSearchInputDef(
				uuid,
				spec.property,
				spec.property,
				spec.type,
				spec.property,
				lowerPromptSlots(spec.prompt, uuid, sibling),
			);
		case "simple-startswith":
			// `starts-with` is a text-only mode that routes through `_xpath_query`
			// with `exclude="true()"` — exercises the simple-arm derivation path.
			// Name === property keeps the prompt key matched while the explicit
			// predicate carries the prefix comparison.
			return simpleSearchInputDef(
				uuid,
				spec.property,
				spec.property,
				"text",
				spec.property,
				{
					mode: startsWithMode(),
					...lowerPromptSlots(spec.prompt, uuid, sibling),
				},
			);
		case "hidden": {
			const name = `hidden_${index}`;
			return hiddenSearchInputDef(
				uuid,
				name,
				name,
				spec.value === "now" ? now() : term(sessionContext("username")),
			);
		}
		case "advanced": {
			// A `when-input-present`-wrapped equality against a text property: the
			// canonical advanced shape the validator accepts (the bare `input(...)`
			// ref must sit inside the envelope). The advanced arm's name is
			// index-keyed while the predicate references the input by identity.
			const name = `adv_${index}`;
			// `whenInput(inputRef, clause)` — the first arg is a `SearchInputRef`
			// (`input(uuid)`), not a bare string. The envelope gates the inner
			// comparison on the input being present so the bare `input(...)` ref
			// inside the clause passes `searchInputRefUsesWhenInputPresent`.
			return advancedSearchInputDef(
				uuid,
				name,
				name,
				"text",
				whenInput(
					input(uuid),
					eq(term(prop(caseType, "full_name")), term(input(uuid))),
				),
				lowerPromptSlots(spec.prompt, uuid, sibling),
			);
		}
	}
}

// ── Module + form + doc assembly ───────────────────────────────────

/**
 * Per-module spec: the case-bearing form trees, the column specs, how many of
 * the columns sort, and whether a `caseSearchConfig` is present (and in what
 * shape). `isChild` marks a module whose case type declares the previous
 * module's type as parent — assembled into a parent→child pair.
 */
interface ModuleGenSpec {
	readonly forms: ReadonlyArray<{
		readonly type: "registration" | "followup" | "close" | "survey";
		readonly fields: FieldGenSpec[];
		/** Whether the form's command tile carries an icon. */
		readonly hasIcon: boolean;
		/** Whether the form's command tile carries an audio label. */
		readonly hasAudioLabel: boolean;
		/** Whether the form carries a navigation display condition. */
		readonly hasDisplayCondition: boolean;
	}>;
	readonly columns: ColumnGenSpec[];
	readonly sortCount: number;
	readonly filter: boolean;
	readonly searchConfig:
		| { present: false }
		| {
				present: true;
				inputs: SearchInputGenSpec[];
				/** `defaultSearch` shape — filter present, zero inputs. */
				defaultSearch: boolean;
				title: boolean;
				excludedOwners: boolean;
				/** The forms read the search (inline shape), drawn under today's
				 *  name and mapped through `authoredSearchWorkflow`. Applied only
				 *  where the rules admit it: every form loads a case, no
				 *  submenu, and the next module does not select its parent here. */
				searchFirst: boolean;
		  };
	readonly isChild: boolean;
	/**
	 * Whether the module's case list is laid out as a tile. The assembler
	 * places every column on its own full-width row, which is the one
	 * arrangement that satisfies the grid contract (twelve columns wide and
	 * a row for each field, at least six; no overlap; every Results column
	 * placed) for any generated column count.
	 */
	readonly tile: false | { readonly persistOnForms: boolean };
	/**
	 * Whether the module hides its last Results column while leaving that
	 * column's Default-order rule AND its tile placement in place — the
	 * zero-width sort carrier that retained a cell. That is the exact shape
	 * whose placement must never reach any emission path, and it was
	 * unreachable here until this flag existed, which is why a real
	 * divergence shipped past the fuzz.
	 */
	readonly hiddenSortCarrier: boolean;
	/**
	 * Whether a tiled module ALSO groups its cases. Honored only where the
	 * generated layout offers a clean cut (`tileGroupHeaderRowChoices`) —
	 * one shown row cannot carry both a heading and a body — so the flag is
	 * a request rather than a guarantee, exactly like `hiddenSortCarrier`.
	 */
	readonly grouping: boolean;
	/** Whether the module's home tile carries an icon. */
	readonly hasIcon: boolean;
	/** Whether the module's home tile carries an audio label. */
	readonly hasAudioLabel: boolean;
	/** Whether the module carries a navigation display condition. */
	readonly hasDisplayCondition: boolean;
}

interface DocGenSpec {
	readonly modules: ModuleGenSpec[];
	/** Whether the app carries an app-level logo. */
	readonly hasLogo: boolean;
}

const FORM_TYPE_ARB = fc.constantFrom(
	"registration" as const,
	"followup" as const,
	"close" as const,
	"survey" as const,
);

const moduleGenSpecArb: fc.Arbitrary<ModuleGenSpec> = fc.record({
	forms: fc.array(
		fc.record({
			type: FORM_TYPE_ARB,
			// ≥1 random field per form: survey forms get no injected case fields, so
			// a zero-field survey would trip `EMPTY_FORM`. Case-bearing forms always
			// carry the injected `case_name` + `full_name` on top of these.
			fields: fc.array(fieldSpecArb(2), { minLength: 1, maxLength: 3 }),
			hasIcon: fc.boolean(),
			hasAudioLabel: fc.boolean(),
			hasDisplayCondition: fc.boolean(),
		}),
		{ minLength: 1, maxLength: 2 },
	),
	columns: fc.array(columnSpecArb, { minLength: 1, maxLength: 5 }),
	sortCount: fc.nat({ max: 4 }),
	filter: fc.boolean(),
	searchConfig: fc.oneof(
		{ weight: 2, arbitrary: fc.constant({ present: false as const }) },
		{
			weight: 1,
			arbitrary: fc.record({
				present: fc.constant(true as const),
				inputs: fc.array(searchInputSpecArb, { minLength: 0, maxLength: 3 }),
				defaultSearch: fc.boolean(),
				title: fc.boolean(),
				excludedOwners: fc.boolean(),
				searchFirst: fc.boolean(),
			}),
		},
	),
	isChild: fc.boolean(),
	tile: fc.oneof(
		{ weight: 2, arbitrary: fc.constant(false as const) },
		{
			weight: 1,
			arbitrary: fc.record({ persistOnForms: fc.boolean() }),
		},
	),
	hiddenSortCarrier: fc.boolean(),
	grouping: fc.boolean(),
	hasIcon: fc.boolean(),
	hasAudioLabel: fc.boolean(),
	hasDisplayCondition: fc.boolean(),
});

const docGenSpecArb: fc.Arbitrary<DocGenSpec> = fc.record({
	modules: fc.array(moduleGenSpecArb, { minLength: 1, maxLength: 4 }),
	hasLogo: fc.boolean(),
});

/**
 * Distinct case-type names per module index. A child module's case type is
 * distinct from its parent's; the parent link is wired by setting
 * `parent_type` on the child case type.
 */
const CASE_TYPE_NAMES = ["patient", "household", "visit", "service"] as const;

/** Lower a `DocGenSpec` into a fully-normalized, schema-valid `BlueprintDoc`. */
function lowerToDoc(spec: DocGenSpec): BlueprintDoc {
	const minter = new IdMinter();
	const caseWrites: DrawnCaseWrites = new Map();
	const modules: Record<Uuid, Module> = {};
	const forms: Record<Uuid, Form> = {};
	const fields: Record<Uuid, FieldDraft> = {};
	const moduleOrder: Uuid[] = [];
	const formOrder: Record<Uuid, Uuid[]> = {};
	const fieldOrder: Record<Uuid, Uuid[]> = {};
	const caseTypes: CaseType[] = [];

	spec.modules.forEach((modSpec, mIdx) => {
		const caseTypeName = CASE_TYPE_NAMES[mIdx % CASE_TYPE_NAMES.length];
		// A child module (only when there's a prior module to parent to) declares
		// the previous module's case type as its parent. Otherwise it's a root
		// case type.
		const parentType =
			modSpec.isChild && mIdx > 0
				? CASE_TYPE_NAMES[(mIdx - 1) % CASE_TYPE_NAMES.length]
				: undefined;

		caseTypes.push({
			name: caseTypeName,
			properties: poolProperties(),
			...(parentType !== undefined && parentType !== caseTypeName
				? { parent_type: parentType }
				: {}),
		});

		const moduleUuid = minter.uuid("mod");
		moduleOrder.push(moduleUuid);
		formOrder[moduleUuid] = [];

		// Columns. Assign sort priorities to the first `sortCount` columns (capped
		// to the column count) — unique priorities 0..k-1 satisfy the sort-
		// priority-uniqueness rule.
		const sortCount = Math.min(modSpec.sortCount, modSpec.columns.length);
		const columns: Column[] = modSpec.columns.map((colSpec, i) =>
			lowerColumn(minter, colSpec, i < sortCount ? i : null, caseTypeName),
		);

		// Search inputs — present only on the non-default-search shape. Simple-arm
		// inputs name their prompt after the targeted property, so two simple
		// inputs against the same property would collide on name
		// (`CASE_LIST_DUPLICATE_SEARCH_INPUT_NAME`). Dedup simple-arm specs by
		// property before lowering; advanced-arm specs carry index-keyed names and
		// never collide.
		const searchInputs: SearchInputDef[] = [];
		if (modSpec.searchConfig.present && !modSpec.searchConfig.defaultSearch) {
			const seenProperties = new Set<string>();
			const kept: Array<{ spec: SearchInputGenSpec; index: number }> = [];
			modSpec.searchConfig.inputs.forEach((si, i) => {
				if (si.arm === "simple" || si.arm === "simple-startswith") {
					if (seenProperties.has(si.property)) return;
					seenProperties.add(si.property);
				}
				kept.push({ spec: si, index: i });
			});
			// Mint every uuid first so a sibling-gated requirement can name
			// the input before it in the same module.
			const uuids = kept.map(() => minter.uuid("si"));
			kept.forEach(({ spec: si, index }, position) => {
				searchInputs.push(
					lowerSearchInput(
						uuids[position] as Uuid,
						si,
						index,
						caseTypeName,
						position > 0 ? uuids[position - 1] : undefined,
					),
				);
			});
		}

		// Filter — a clean always-on equality the type checker accepts, scoped to
		// the module's case type. A `caseSearchConfig` requires at least one
		// searchable surface: a filter
		// OR ≥1 search input. Force the filter on whenever search is present and
		// no input would otherwise fill that role — that's exactly the
		// `defaultSearch` shape (search button, zero inputs, filter narrows the
		// result set).
		const searchNeedsFilter =
			modSpec.searchConfig.present && searchInputs.length === 0;
		const filter =
			modSpec.filter || searchNeedsFilter
				? eq(term(prop(caseTypeName, "age")), literal(18))
				: undefined;

		// Tile placement. One full-width row per column keeps every generated
		// layout inside the grid (`tileRowLimit`: at least a row per column, and
		// at most five columns are drawn, so even the hidden carrier's kept cell
		// ends inside the six rows) with no overlap and full coverage, so
		// the fuzz exercises `<style>`/`<grid>` emission on every column kind
		// without needing a solver. Presentation slots rotate through the
		// vocabulary, and a cell given none takes `tileCell()`'s defaults.
		const tileColumns =
			modSpec.tile === false
				? columns
				: columns.map((column, i) => ({
						...column,
						tile: tileCell(0, i, TILE_GRID_COLUMNS, 1, {
							...(i % 3 === 0
								? {}
								: {
										horizontalAlign:
											TILE_HORIZONTAL_ALIGNS[i % TILE_HORIZONTAL_ALIGNS.length],
										verticalAlign:
											TILE_VERTICAL_ALIGNS[i % TILE_VERTICAL_ALIGNS.length],
										fontSize: TILE_FONT_SIZES[i % TILE_FONT_SIZES.length],
									}),
							...(i % 4 === 1 ? { showBorder: true } : {}),
							...(i % 4 === 2 ? { showShading: true } : {}),
						}),
					}));

		// Hide the last column while leaving its sort and its placement on the
		// document. It keeps riding the detail so the runtime can order by it,
		// but no emission path may give it a square: `tileCellFor` is the one
		// decision, and the oracles below prove every path honors it. Needs two
		// columns so Results keeps a visible one, and takes a priority past the
		// assigned run so `sortPriorityUniqueness` still holds.
		const carrierColumns =
			!modSpec.hiddenSortCarrier || tileColumns.length < 2
				? tileColumns
				: tileColumns.map((column, i) =>
						i === tileColumns.length - 1
							? {
									...column,
									visibleInList: false,
									sort: column.sort ?? {
										direction: "asc" as const,
										priority: sortCount + 1,
									},
								}
							: column,
					);

		// Grouping, where the generated layout can carry one. The heading depth
		// comes from the SHOWN cells through the same helper the builder offers
		// and the validator refuses on, so the fuzz never generates a document
		// the commit gate would reject — and the hidden carrier's retained cell
		// is excluded here for the same reason it is excluded everywhere else.
		const shownCells = carrierColumns.flatMap((column) =>
			column.visibleInList === false || column.tile === undefined
				? []
				: [column.tile],
		);
		const headingChoices = modSpec.grouping
			? tileGroupHeaderRowChoices(shownCells)
			: [];
		const grouping =
			modSpec.tile === false || headingChoices.length === 0
				? undefined
				: { identifier: "parent", headerRows: headingChoices[0] };

		const caseListConfig: CaseListConfig = resolveCaseListConfig({
			columns: carrierColumns,
			searchInputs,
			...(filter !== undefined ? { filter } : {}),
			...(modSpec.tile === false
				? {}
				: {
						tile: {
							...(modSpec.tile.persistOnForms
								? { persistOnForms: true as const }
								: {}),
							...(grouping !== undefined ? { grouping } : {}),
						},
					}),
		});

		// Forms that read the search need a case-first module. The fuzz oracles nest the
		// second module under the first, and the module after this one may
		// select its parent from it, so a module whose forms read the search is
		// never a root with submenus and never a parent-select source
		// (`FORMS_READ_SEARCH_UNIQUE_INSTANCE`).
		const nextSelectsParentHere = spec.modules[mIdx + 1]?.isChild === true;
		const becomesRootOfSubmenu = mIdx === 0 && spec.modules.length > 1;
		const searchFirst =
			modSpec.searchConfig.present &&
			modSpec.searchConfig.searchFirst &&
			modSpec.forms.every(
				(form) => form.type === "followup" || form.type === "close",
			) &&
			!nextSelectsParentHere &&
			!becomesRootOfSubmenu;
		// The drawn shape maps as the cutover maps a stored menu's search
		// (`authoredSearchWorkflow`), with no draw of its own: a draw declares
		// no platform, which is both, so Web Apps is declared.
		const workflow = modSpec.searchConfig.present
			? authoredSearchWorkflow({
					searchFirst,
					hasVisibleInput:
						visibleSearchInputs(caseListConfig.searchInputs).length > 0,
					hasEffectiveFilter:
						effectiveFilterForEmission(caseListConfig.filter) !== undefined,
					declaresWebApps: true,
				})
			: undefined;
		const caseSearchConfig: CaseSearchConfig | undefined = modSpec.searchConfig
			.present
			? {
					...(modSpec.searchConfig.title
						? { searchScreenTitle: "Find a case" }
						: {}),
					...(modSpec.searchConfig.excludedOwners
						? { excludedOwnerIds: term(literal("owner-1 owner-2")) }
						: {}),
					...(workflow?.workflow !== undefined
						? { workflow: workflow.workflow }
						: {}),
					...(workflow?.formsReadSearch === true
						? { formsReadSearch: true as const }
						: {}),
				}
			: undefined;

		// Menu-tile media on the module. Each slot is independent and mints a
		// fresh `MediaAssetId` via the shared minter.
		const moduleIcon = modSpec.hasIcon
			? asMediaAssetId(minter.uuid("modicon"))
			: undefined;
		const moduleAudio = modSpec.hasAudioLabel
			? asMediaAssetId(minter.uuid("modaud"))
			: undefined;

		modules[moduleUuid] = {
			uuid: moduleUuid,
			id: `m${mIdx}`,
			name: `Module ${mIdx}`,
			caseType: caseTypeName,
			caseListConfig,
			...(caseSearchConfig !== undefined ? { caseSearchConfig } : {}),
			...(moduleIcon ? { icon: moduleIcon } : {}),
			...(moduleAudio ? { audioLabel: moduleAudio } : {}),
			...(modSpec.hasDisplayCondition
				? {
						displayCondition: eq(sessionUser("role"), literal("supervisor")),
					}
				: {}),
		};

		// Forms. Case-bearing forms inject `case_name` (+ a saved property, for
		// realistic case data) so each create bucket has exactly one name writer.
		const caseFirst = modSpec.forms.every(
			(form) => form.type === "followup" || form.type === "close",
		);
		modSpec.forms.forEach((formSpec, fIdx) => {
			const formUuid = minter.uuid("frm");
			formOrder[moduleUuid].push(formUuid);
			fieldOrder[formUuid] = [];

			const formIcon = formSpec.hasIcon
				? asMediaAssetId(minter.uuid("frmicon"))
				: undefined;
			const formAudio = formSpec.hasAudioLabel
				? asMediaAssetId(minter.uuid("frmaud"))
				: undefined;

			forms[formUuid] = {
				uuid: formUuid,
				id: `f${mIdx}_${fIdx}`,
				name: `Form ${mIdx}-${fIdx}`,
				type: formSpec.type,
				...(formIcon ? { icon: formIcon } : {}),
				...(formAudio ? { audioLabel: formAudio } : {}),
				...(formSpec.hasDisplayCondition
					? {
							displayCondition: caseFirst
								? eq(prop(caseTypeName, "status_code"), literal("a"))
								: eq(sessionUser("role"), literal("supervisor")),
						}
					: {}),
			};

			const ctx: FieldBuildCtx = { minter, fields, fieldOrder, caseWrites };

			if (formSpec.type !== "survey") {
				const caseNameUuid = minter.uuid("fld");
				fieldOrder[formUuid].push(caseNameUuid);
				fields[caseNameUuid] = {
					uuid: caseNameUuid,
					kind: "text",
					id: "case_name",
					label: proseText("Case name"),
				};
				caseWrites.set(caseNameUuid, {
					caseType: caseTypeName,
					property: "case_name",
				});

				const propUuid = minter.uuid("fld");
				fieldOrder[formUuid].push(propUuid);
				fields[propUuid] = {
					uuid: propUuid,
					kind: "text",
					// A reserved id outside the sibling pool so it never collides with
					// a pool-assigned random root sibling. Saves to the pool's
					// `full_name` text property so calc-column / search references
					// against it resolve to a real writer.
					id: "full_name",
					label: proseText("Full name"),
				};
				caseWrites.set(propUuid, {
					caseType: caseTypeName,
					property: "full_name",
				});
			}

			// Random root fields draw ids from the sibling pool — same cousin-
			// collision coverage the XForm generator relies on. They deliberately
			// save nothing; the fixed fields above own the case output while
			// these random fields focus on path/identity collision coverage.
			formSpec.fields.forEach((fieldSpec, i) => {
				buildField(ctx, formUuid, pickSiblingId(i), fieldSpec);
			});
		});
	});

	// App-level logo (web-apps banner) — minted only when the spec asks for it.
	const logo = spec.hasLogo ? asMediaAssetId(minter.uuid("logo")) : undefined;

	// The cutover's mappings and the declaration are applied after the draw,
	// with no further random call: each step 5 shape as the cutover maps a
	// stored app (`mappedAsTheCutoverMaps`), then the platforms the drawn
	// content runs on, with each date-and-time question split where that is
	// the only way it runs anywhere (`declaredForContent`).
	const drawn = resolveArbitraryDocument({
		appId: "suite-fuzz-app",
		appName: "Suite Fuzz App",
		connectRoles: [],
		appSettings: { ...NEW_APP_SETTINGS },
		caseTypes,
		modules,
		forms,
		fields,
		moduleOrder,
		formOrder,
		fieldOrder,
		// Expression resolution binds against the completed ancestry.
		fieldParent: {},
		...(logo ? { logo } : {}),
	});
	// The worker fields the drawn conditions read from the session, declared
	// as the gate asks (`undeclared-worker-field`), with no random draw.
	declareSessionWorkerFields(drawn);
	return groupingTheNestedGateAdmits(
		declaredForContent(
			mappedAsTheCutoverMaps(
				orderRulesTheGateAdmits(settledAssembly(drawn)),
				caseWrites,
			),
		),
	);
}

/**
 * Drops the first module's case grouping where the nesting every consumer
 * of this generator applies (the second module made a child of the first:
 * `suiteOracle.fuzz.test.ts`, `menuScreenDocArbitrary.ts`,
 * `proof/corpus/fuzzSample.ts`) would leave a submenu reading a grouped
 * case its menus never ask for, which the gate refuses
 * (`NESTED_MENU_GROUPED_ROOT_CASE_NOT_CHOSEN`, native evidence in
 * `proof/native/core/TileGroupingRuntimeTest.java`). With the submenu of
 * another case type this generator draws, that is a grouped first module
 * whose first form opens a chosen case beside a form that opens without
 * one. The gate's own rule decides it, on the nested copy, so the arbitrary
 * draws exactly what the gate admits; the rewrite runs after the draw with
 * no random call, so every other draw stays.
 */
function groupingTheNestedGateAdmits(doc: BlueprintDoc): BlueprintDoc {
	const [root, child] = doc.moduleOrder;
	if (root === undefined || child === undefined) return doc;
	const rootModule = doc.modules[root];
	const config = rootModule?.caseListConfig;
	if (config?.tile?.grouping === undefined) return doc;
	const nested = produce(doc, (draft) => {
		draft.modules[child] = { ...doc.modules[child], parentModuleUuid: root };
	});
	if (
		groupedRootCaseNeverChosen(nested, LOOKUP_CONTEXT_UNAVAILABLE).length === 0
	)
		return doc;
	const { grouping: _grouping, ...tile } = config.tile;
	return produce(doc, (draft) => {
		draft.modules[root] = {
			...rootModule,
			caseListConfig: { ...config, tile },
		};
	});
}

/** A copy of the module with each column's order rule set by `sortOf`. */
function withColumnSorts(
	module: Module,
	sortOf: (column: Column) => Column["sort"],
): Module {
	const config = module.caseListConfig;
	if (config === undefined) return module;
	return {
		...module,
		caseListConfig: {
			...config,
			columns: config.columns.map((column) => {
				const { sort: _sort, ...rest } = column;
				const sort = sortOf(column);
				return (sort === undefined ? rest : { ...rest, sort }) as Column;
			}),
		},
	};
}

/**
 * Rewrites each drawn list's order rules as the cutover rewrote each stored
 * list, in the same order, so the arbitrary draws only what the gate
 * admits (`CASE_TILE_HIDDEN_CALCULATED_SORT`,
 * `CASE_LIST_SORT_PROPERTY_AMBIGUOUS`). The rewrite runs after the draw and
 * removes no draw, so the random stream and every other draw stay.
 *
 * - `tile-hidden-calculated-sort`: in a tile list, a column hidden from
 *   Results that is calculated or reads `case_id` loses its order rule.
 * - `sort-property-ownership` (a): of the order rules with one join text,
 *   the first in rule order keeps it and the others are removed.
 * - `sort-property-ownership` (b): on what remains, a rule that lands on
 *   another column whose key differs from its own moves to that column.
 */
function orderRulesTheGateAdmits(doc: BlueprintDoc): BlueprintDoc {
	// Each rewrite of a module makes the next document the plans read, so a
	// later list's plan sees the earlier lists as rewritten.
	let current = doc;
	const write = (uuid: Uuid, module: Module) => {
		current = produce(current, (draft) => {
			draft.modules[uuid] = module;
		});
	};
	for (const uuid of doc.moduleOrder) {
		let module = current.modules[uuid];
		if (module?.caseListConfig === undefined) continue;

		if (module.caseListConfig.tile !== undefined) {
			module = withColumnSorts(module, (column) =>
				column.visibleInList === false &&
				(column.kind === "calculated" || column.field === "case_id")
					? undefined
					: column.sort,
			);
			write(uuid, module);
		}

		const removed = new Set<string>();
		const keptJoinTexts = new Set<string>();
		for (const rule of moduleCaseListOrderPlan(module, current, true)
			.authored) {
			if (keptJoinTexts.has(rule.joinText)) removed.add(rule.column);
			else keptJoinTexts.add(rule.joinText);
		}
		module = withColumnSorts(module, (column) =>
			removed.has(column.uuid) ? undefined : column.sort,
		);
		write(uuid, module);

		const remaining = current;
		const plan = moduleCaseListOrderPlan(module, remaining, true);
		const options = caseListOrderOptions(module, remaining, true);
		const columns = module.caseListConfig?.columns ?? [];
		const moves = new Map<Uuid, Uuid>();
		for (const rule of plan.authored) {
			if (typeof rule.landsOn !== "number") continue;
			const landing = plan.fields[rule.landsOn];
			if (landing === undefined || landing.column.uuid === rule.column) {
				continue;
			}
			if (
				landing.key !== undefined &&
				caseListSortKeysMatch(
					plan,
					columns,
					rule.ownKey,
					landing.key,
					options.expressionText,
				)
			) {
				continue;
			}
			moves.set(landing.column.uuid, rule.column);
		}
		if (moves.size === 0) continue;
		const sortOfUuid = new Map(
			columns.map((column) => [column.uuid, column.sort]),
		);
		const movedFrom = new Set(moves.values());
		write(
			uuid,
			withColumnSorts(module, (column) => {
				const from = moves.get(column.uuid);
				if (from !== undefined) return sortOfUuid.get(from);
				return movedFrom.has(column.uuid) ? undefined : column.sort;
			}),
		);
	}
	return current;
}

/**
 * The public arbitrary: a normalized `BlueprintDoc` with rich module-level
 * configuration, settled: its `fieldParent` is built while it is assembled.
 */
export const suiteDocArbitrary: fc.Arbitrary<BlueprintDoc> =
	docGenSpecArb.map(lowerToDoc);

// ── Census instrumentation ─────────────────────────────────────────
//
// The fuzz test asserts minimum coverage thresholds after the run — a
// generator that never produces multi-module / case-search / child-case /
// sort docs proves nothing about the cross-reference checks. These predicates
// classify a doc for the census the fuzz test accumulates.

/** Count the modules in a doc. */
export function moduleCount(doc: BlueprintDoc): number {
	return doc.moduleOrder.length;
}

/** Whether any module carries a `caseSearchConfig` (drives `<remote-request>`). */
export function hasCaseSearch(doc: BlueprintDoc): boolean {
	return Object.values(doc.modules).some(
		(m) => m.caseSearchConfig !== undefined,
	);
}

/** Whether any case type declares a `parent_type` (parent→child pair). */
export function hasChildCase(doc: BlueprintDoc): boolean {
	return (doc.caseTypes ?? []).some((ct) => ct.parent_type !== undefined);
}

/** Whether any module's case list carries at least one sorted column. */
export function hasSort(doc: BlueprintDoc): boolean {
	return Object.values(doc.modules).some((m) =>
		(m.caseListConfig?.columns ?? []).some((c) => c.sort !== undefined),
	);
}

/**
 * Whether the doc carries media that lowers into the SUITE — a module/form
 * menu `icon`/`audioLabel` (→ `<text form="image|audio"><locale>`) or an
 * image-map column (→ `<template form="image">` with inlined `jr://` literals).
 *
 * This is exactly the population `suiteOracle::checkMediaResolution` walks, so
 * the suite fuzz floors THIS ratio rather than the broader `hasMedia`: the app
 * logo lowers into the profile and field-itext media into each form's XForm,
 * neither of which the suite check touches. Flooring `hasMedia` would let a
 * drift toward logo-only or field-itext-only media keep the census green while
 * the suite media-resolution check stopped firing entirely — a silent no-op.
 */
export function hasSuiteMedia(doc: BlueprintDoc): boolean {
	for (const module of Object.values(doc.modules)) {
		if (module.icon !== undefined || module.audioLabel !== undefined)
			return true;
		for (const column of module.caseListConfig?.columns ?? []) {
			if (column.kind === "image-map" && column.mapping.length > 0) return true;
		}
	}
	for (const form of Object.values(doc.forms)) {
		if (form.icon !== undefined || form.audioLabel !== undefined) return true;
	}
	return false;
}

/**
 * Whether the doc carries ANY media reference — app logo, suite-borne media
 * (`hasSuiteMedia`), or form-itext media (`hasFormItextMedia`). The union of
 * the three disjoint populations the three oracles each check; the hqJson fuzz
 * floors this because the media upload covers every referenced asset
 * regardless of carrier.
 */
export function hasMedia(doc: BlueprintDoc): boolean {
	return doc.logo !== undefined || hasSuiteMedia(doc) || hasFormItextMedia(doc);
}
