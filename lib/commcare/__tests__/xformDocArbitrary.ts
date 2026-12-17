/**
 * fast-check arbitrary that generates schema-valid `BlueprintDoc`s for the
 * XForm oracle fuzzer.
 *
 * Constructive generation keeps shrinking useful: no rejected samples or
 * parse-and-strip repairs. The property checks both the persisted strict schema
 * and domain validation before compiling each generated document.
 *
 * It exercises the surfaces the oracle's invariants touch: all field kinds,
 * nested groups + repeats (all three repeat modes, incl. query_bound's
 * model-iteration markup), selects whose drawn option values collide and
 * are suffixed apart (`a`, `a_2`), labels/hints with XML special
 * chars (`<`, `&`, markdown), relevant/constraint/calculate XPath, the
 * four form types (registration / followup / close / survey), AND CommCare
 * Connect emission. The released generator's draws, including the exact
 * wire IDs, are retained. Its participation records pass through the same
 * activity conversion as an existing app before the form source is bound.
 */

import * as fc from "fast-check";
import { freeze, produce } from "immer";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	generatedStartingValueAdmitted,
	resolveCaseListConfig,
	resolveDocExpressions,
} from "@/lib/__tests__/docHelpers";
import { convert as convertReleasedActivities } from "@/lib/db/releasedConnectShape.mjs";
import { planExplicitPreloads } from "@/lib/doc/explicitPreloads";
import { rebuildFieldParent } from "@/lib/doc/fieldParent";
import {
	type FieldWriteFact,
	operationsFromFieldWrites,
} from "@/lib/doc/fieldWriteOperations";
import { planGroupFieldLists } from "@/lib/doc/groupFieldLists";
import { applyMutations } from "@/lib/doc/mutations";
import { declaredForContent } from "@/lib/doc/platformDeclaration";
import { planRepeatCountWraps } from "@/lib/doc/repeatCountWraps";
import type { Mutation } from "@/lib/doc/types";
import {
	type BlueprintDoc,
	type BlueprintDocShape,
	CASE_LOADING_FORM_TYPES,
	type CaseType,
	type ConnectRole,
	caseSelectionCardinality,
	type Field,
	type Form,
	type Media,
	type Module,
	NEW_APP_SETTINGS,
	plainColumn,
	suffixUntilFree,
	type Uuid,
} from "@/lib/domain";
import { entryDatumSupplies } from "@/lib/domain/entryDatumSupplies";
import { type DatumRef, type Expression, term } from "@/lib/domain/expression";
import {
	effectiveAppLocalization,
	makeTranslationUnitId,
} from "@/lib/domain/localization";
import { walkAssetRefs } from "@/lib/domain/mediaRefs";
import { asMediaAssetId, type MediaAssetId } from "@/lib/domain/multimedia";
import { proseTemplateIsEmpty, proseText } from "@/lib/domain/prose";
import { settledCopyOf } from "@/lib/domain/settled";
import {
	filledProse,
	TRANSLATION_FILL_ROLES,
} from "@/lib/domain/translationFill";
import {
	localizeTranslationUnit,
	snapshotTranslationUnits,
} from "@/lib/domain/translationUnits";

// ── Stable id minting ──────────────────────────────────────────────

/**
 * A monotonic minter for globally-unique entity UUIDs (React keys, map keys).
 * UUIDs must be globally unique regardless of the semantic-id strategy below;
 * the doc model keys every map on uuid.
 */
export class IdMinter {
	private n = 0;
	uuid(prefix: string): Uuid {
		this.n += 1;
		return testUuid(`${prefix}-${this.n.toString(36)}`);
	}

	wireId(prefix: string): string {
		this.n += 1;
		return `${prefix}_${this.n.toString(36)}`;
	}
}

/**
 * Semantic ids (the XForm node name / case-property key) are drawn from a tiny
 * fixed pool, NOT minted globally-unique. This is deliberate and load-bearing:
 *
 * CommCare requires SIBLING ids unique but allows COUSINS (fields under
 * different parents) to SHARE an id. The emitter relies on that — it
 * distinguishes same-id cousins by per-level path arithmetic (`/data/a/x` vs
 * `/data/b/x`), the `childParentPath` `/item` rewrite for query_bound repeats,
 * and the itext-key forward-threading (a `<text id="a-x-label">` vs
 * `<text id="b-x-label">`). A generator that mints globally-unique ids never
 * produces a same-id cousin pair, so a bug in any of that path/itext arithmetic
 * is INVISIBLE to it. Drawing ids from a small pool makes cousin collisions
 * frequent, which is the whole point of this gap closure.
 *
 * `pickSiblingId(index)` returns `pool[index]` — siblings of one parent get
 * distinct pool tokens (the caller passes a monotonic per-parent index, capped
 * to the children count which never exceeds the pool size), so sibling
 * uniqueness holds; cousins under different parents reuse the same tokens at
 * the same index, so they collide. The pool uses legal names that also name XForm markup, so data must never
 * be mistaken for control or model declarations. Exhausting the pool fails
 * explicitly instead of wrapping and silently duplicating a sibling.
 */
/** The kinds the corpus draws a validation and a starting value for: the kinds
 * that carried a validation when the corpus seeds were taken. A kind that has
 * gained one since (a message, a capture, a location) has its own tests, and
 * drawing it here would move every seeded document. */
const DRAWN_VALIDATION_KINDS: ReadonlySet<string> = new Set([
	"text",
	"int",
	"decimal",
	"date",
	"datetime",
	"time",
	"barcode",
	"secret",
	"single_select",
	"multi_select",
]);

const SIBLING_ID_POOL = [
	"input",
	"model",
	"itext",
	"secret",
	"translation",
	"text",
	"label",
] as const;

export function pickSiblingId(index: number): string {
	const id = SIBLING_ID_POOL[index];
	if (id === undefined)
		throw new Error(`Sibling generator exhausted at ${index}`);
	return id;
}

// ── Palettes ───────────────────────────────────────────────────────

/**
 * Leaf field kinds (everything except the structural `group`/`repeat`). Each
 * lowers to a single `<bind>` + body control, so they exercise the control-ref
 * and bind-nodeset PATH invariants directly.
 */
const LEAF_KINDS = [
	"text",
	"int",
	"decimal",
	"date",
	"time",
	"datetime",
	"geopoint",
	"image",
	"audio",
	"video",
	"file",
	"barcode",
	"signature",
	"label",
	"secret",
] as const;

/**
 * XPath expressions known to parse cleanly AND to type-check against the
 * domain validator without needing a specific referenced field — every one is
 * self-contained (literals, function calls, comparisons over functions). They
 * land on the `relevant` / `constraint` / `calculate` ANY-expression surfaces
 * and on `repeat_count` (which must be either a path or a hoistable expression).
 */
const SAFE_BOOLEAN_XPATH = [
	"true()",
	"false()",
	"1 = 1",
	"string-length('x') > 0",
] as const;

const SAFE_VALUE_XPATH = [
	"'hello'",
	"now()",
	"today()",
	"concat('a', 'b')",
	"42",
] as const;

/** Count expressions for `count_bound` repeats: a literal (hoisted) or a
 *  function call (hoisted). Both must survive the emitter's hoist path. The
 *  call is `int(3)` because the manifest check types a hoisted count as
 *  Nova's types do, where `int` is an integer and most calls are not. */
const SAFE_COUNT_XPATH = ["3", "1 + 2", "int(3)"] as const;

/**
 * Type-matched `default_value` per validatable kind. The domain validator
 * type-checks `default_value` against the field's declared type (a string
 * literal on an `int` field is a `FIELD_KIND_PROPERTY_TYPE_MISMATCH`), so the
 * generator can't hand every kind the same string — it picks the type-correct
 * default here. Each value lowers to a `<setvalue event="xforms-ready">`, so
 * this is what pushes the setvalue ref-PATH / value-parse / event invariants
 * through the emitter for EVERY validatable kind, not just `text`.
 */
const DEFAULT_VALUE_BY_KIND: Record<string, string> = {
	text: "'hello'",
	secret: "'example'",
	int: "42",
	decimal: "3.14",
	date: "today()",
	time: "'12:00'",
	datetime: "now()",
	// barcode serializes as xsd:string (a scanned default the device can
	// overwrite); geopoint takes a "lat lon alt accuracy" string. Both lower
	// to a `<setvalue>` like the others — covering their setvalue path.
	barcode: "'CODE-123'",
	geopoint: "'0 0 0 0'",
};

/**
 * Label fragments that stress the itext-escaping path: XML metacharacters that
 * MUST be escaped (`<`, `&`, `>`), markdown syntax, and literal hashtag-looking text
 * (proseText deliberately does not create a typed reference).
 */
const SPICY_LABELS = [
	"Plain label",
	"Weight < 2kg & rising",
	"Enter <country> > <region>",
	"**Bold** _italic_ text",
	"Tom & Jerry",
	"Score: #form/intro",
	"100% sure?",
	"a < b > c & d",
] as const;

// ── Field generation ───────────────────────────────────────────────

/** Drawn source is bound only after every referenced declaration exists. */
type UnparsedExpressions<T> = T extends Expression
	? Expression | string
	: T extends string | number | boolean | null | undefined
		? T
		: T extends object
			? { [Key in keyof T]: UnparsedExpressions<T[Key]> }
			: T;
export type FieldDraft = UnparsedExpressions<Field>;
type DocumentDraft = Omit<BlueprintDocShape, "fields" | "forms"> & {
	fields: Record<Uuid, FieldDraft>;
	forms: Record<Uuid, UnparsedExpressions<Form>>;
};

/** The source-bearing draft never escapes the parser boundary as a document.
 *  It comes back still open, for a generator that writes more before
 *  settling it once (`settledAssembly`). */
export function resolveArbitraryDocument(
	draft: DocumentDraft,
): BlueprintDocShape {
	const doc = draft as BlueprintDocShape;
	rebuildFieldParent(doc);
	return resolveDocExpressions(doc);
}

/**
 * A document a generator has finished assembling, settled where it stands:
 * frozen in place, with no copy, so a property drawing thousands of documents
 * pays one freeze for each. Nothing may write `doc` after this.
 */
export function settledAssembly(doc: BlueprintDocShape): BlueprintDoc {
	return settledCopyOf(freeze(doc, true));
}

/**
 * The accumulator a single form-tree build threads: the flat `fields` map and
 * `fieldOrder` adjacency the normalized doc needs, plus the minter.
 */
export interface FieldBuildCtx {
	readonly minter: IdMinter;
	readonly fields: Record<Uuid, FieldDraft>;
	readonly fieldOrder: Record<Uuid, Uuid[]>;
	/** What each drawn question saves, in the shape a field held it before
	 *  step 5; `mappedAsTheCutoverMaps` turns them into case operations. */
	readonly caseWrites: DrawnCaseWrites;
}

/** A drawn question's save, by its uuid: the case type and the property. */
export type DrawnCaseWrites = Map<
	Uuid,
	{ readonly caseType: string; readonly property: string }
>;

/**
 * Build one field (possibly a container with children) under `parentUuid`,
 * appending it to the build context. Nesting depth is bounded by the arbitrary
 * (`fieldSpecArb(depth)`), so this lowering simply walks the finished spec.
 * Returns nothing — the field lands in `ctx` by side effect, matching the
 * normalized doc's flat-map shape.
 *
 * `id` is the field's semantic id, assigned by the CALLER from the sibling
 * pool (`pickSiblingId`) so siblings stay unique and cousins can collide — see
 * `SIBLING_ID_POOL`. A container recursively assigns its own children's ids the
 * same way, so cousin collisions occur at every nesting level.
 */
export function buildField(
	ctx: FieldBuildCtx,
	parentUuid: Uuid,
	id: string,
	spec: FieldGenSpec,
): void {
	const uuid = ctx.minter.uuid("fld");
	ctx.fieldOrder[parentUuid].push(uuid);

	if (spec.kind === "select") {
		const kind = spec.single ? "single_select" : "multi_select";
		const labelMedia = buildMediaSlot(ctx.minter, spec.media?.label);
		// This select population varies defaults, label media, and option media.
		// Input logic and other message slots are varied on scalar inputs below.
		const options = spec.options.map((opt, idx) => {
			const optMedia = buildMediaSlot(ctx.minter, spec.optionMedia?.[idx]);
			return {
				uuid: ctx.minter.uuid("opt"),
				value: opt.value,
				label: proseText(opt.label),
				...(optMedia ? { media: optMedia } : {}),
			};
		});
		ctx.fields[uuid] = {
			uuid,
			kind,
			id,
			label: proseText(spec.label),
			optionsSource: { kind: "inline", options },
			// Mapping after the draw keeps the random stream and every identity.
			// A choice default must name one of this question's own options.
			...(spec.wantsDefault ? { default_value: `'${options[0].value}'` } : {}),
			...(labelMedia ? { label_media: labelMedia } : {}),
		};
		return;
	}

	if (spec.kind === "hidden") {
		// The drawn hidden field carries its drawn calculate.
		ctx.fields[uuid] = {
			uuid,
			kind: "hidden",
			id,
			// The completed document binds this drawn source to its actual slot.
			calculate: spec.calculate,
		};
		return;
	}

	if (spec.kind === "group") {
		ctx.fields[uuid] = {
			uuid,
			kind: "group",
			id,
			label: proseText(spec.label),
		};
		ctx.fieldOrder[uuid] = [];
		spec.children.forEach((childSpec, i) => {
			buildField(ctx, uuid, pickSiblingId(i), childSpec);
		});
		return;
	}

	if (spec.kind === "section") {
		ctx.fields[uuid] = {
			uuid,
			kind: "section",
			id,
			...(spec.label === undefined ? {} : { label: proseText(spec.label) }),
		};
		ctx.fieldOrder[uuid] = [];
		spec.children.forEach((childSpec, i) => {
			buildField(ctx, uuid, pickSiblingId(i), childSpec);
		});
		return;
	}

	if (spec.kind === "repeat") {
		const base = {
			uuid,
			kind: "repeat" as const,
			id,
			label: proseText(spec.label),
		};
		let field: FieldDraft;
		if (spec.mode === "user_controlled") {
			field = { ...base, repeat_mode: "user_controlled" };
		} else if (spec.mode === "count_bound") {
			field = {
				...base,
				repeat_mode: "count_bound",
				repeat_count: spec.count,
			};
		} else {
			field = {
				...base,
				repeat_mode: "query_bound",
				data_source: { ids_query: spec.idsQuery },
			};
		}
		ctx.fields[uuid] = field;
		ctx.fieldOrder[uuid] = [];
		spec.children.forEach((childSpec, i) => {
			buildField(ctx, uuid, pickSiblingId(i), childSpec);
		});
		return;
	}

	// Display labels carry visibility and label media only, never input slots.
	if (spec.kind === "label") {
		const media = buildMediaSlot(ctx.minter, spec.media?.label);
		ctx.fields[uuid] = {
			uuid,
			kind: "label",
			id,
			label: proseText(spec.label),
			...(spec.relevant ? { relevant: spec.relevant } : {}),
			...(media ? { label_media: media } : {}),
		};
		return;
	}

	if (
		spec.kind === "image" ||
		spec.kind === "audio" ||
		spec.kind === "video" ||
		spec.kind === "file" ||
		spec.kind === "signature"
	) {
		const media = buildMediaSlot(ctx.minter, spec.media?.label);
		ctx.fields[uuid] = {
			uuid,
			kind: spec.kind,
			id,
			label: proseText(spec.label),
			...(spec.relevant ? { relevant: spec.relevant } : {}),
			...(spec.required ? { required: spec.required } : {}),
			...(spec.hint ? { hint: proseText(spec.hint) } : {}),
			...(media ? { label_media: media } : {}),
		};
		return;
	}

	// Leaf kind. Layer the optional XPath surfaces on. Each is gated on the
	// kind that legally carries it so the doc stays schema-valid:
	//   - relevant / required / hint — any input kind.
	//   - validate (+ validate_msg) — only a kind that carried validation when
	//     the corpus seeds were taken (`DRAWN_VALIDATION_KINDS`); a boolean
	//     constraint over the node value type-checks for every such kind. A
	//     message drawn without a condition stays on the field alone, a message
	//     the emitter writes nowhere because nothing can fail.
	//   - default_value — every validatable kind, drawing the type-correct
	//     literal from DEFAULT_VALUE_BY_KIND (the validator type-checks
	//     `default_value` against the field type, so the value can't be shared
	//     across kinds).
	// These surfaces matter to the oracle: `validate` lowers to a `constraint=`
	// ANY-expression bind + a `jr:constraintMsg` itext entry; `default_value`
	// lowers to a `<setvalue event="xforms-ready">` (exercising the setvalue
	// ref-PATH / value-parse / event invariants through the emitter, not just
	// hand-built fixtures).
	const validatable = DRAWN_VALIDATION_KINDS.has(spec.kind);
	const typedDefault = spec.wantsDefault
		? DEFAULT_VALUE_BY_KIND[spec.kind]
		: undefined;

	// Media-slot lowering. `label_media` and `help_media` live on every input
	// field, so they attach uniformly. A hint and a validation message carry no
	// media, yet the spec still draws media for both and their ids are still
	// minted, gated as before: dropping the draws or the mints would move every
	// id minted after them, and with them every document the sample holds.
	const labelMedia = buildMediaSlot(ctx.minter, spec.media?.label);
	buildMediaSlot(ctx.minter, spec.media?.hint);
	const helpMedia = buildMediaSlot(ctx.minter, spec.media?.help);
	if (validatable && spec.validate) {
		buildMediaSlot(ctx.minter, spec.media?.validateMsg);
	}

	ctx.fields[uuid] = {
		uuid,
		kind: spec.kind,
		id,
		label: proseText(spec.label),
		...(spec.relevant ? { relevant: spec.relevant } : {}),
		...(spec.required ? { required: spec.required } : {}),
		...(spec.hint ? { hint: proseText(spec.hint) } : {}),
		...(validatable && spec.validate
			? {
					validate: spec.validate,
					validate_msg:
						spec.validateMsg === undefined
							? undefined
							: proseText(spec.validateMsg),
				}
			: validatable && spec.validateMsg !== undefined
				? { validate_msg: proseText(spec.validateMsg) }
				: {}),
		// `default_value` is type-matched per kind (DEFAULT_VALUE_BY_KIND); a
		// kind with no entry simply gets none.
		...(typedDefault ? { default_value: typedDefault } : {}),
		...(labelMedia ? { label_media: labelMedia } : {}),
		...(helpMedia ? { help_media: helpMedia } : {}),
	};
}

/**
 * Inject a repeat at the form root containing exactly one child case
 * `case_name` field. The injection drives the path-aware splice
 * algorithm in `xform/caseBlocks.ts::addCaseBlocks` across all three
 * repeat modes — the `nest=false` branch (single subcase per repeat)
 * fires for every injected shape, and `query_bound` exercises the
 * `/item` segment in both `findField`'s resolved path AND the bind
 * nodesets.
 *
 * The repeat id `children` and the child field id `case_name` are
 * OFF the sibling pool (`SIBLING_ID_POOL`), so they can't collide
 * with any random root-level pool field nor with cousins under
 * different forms.
 */
function injectSubcaseRepeat(
	ctx: FieldBuildCtx,
	formUuid: Uuid,
	spec: SubcaseShapeSpec,
): void {
	const repeatUuid = ctx.minter.uuid("fld");
	ctx.fieldOrder[formUuid].push(repeatUuid);
	const repeatBase = {
		uuid: repeatUuid,
		kind: "repeat" as const,
		id: "children",
		label: proseText("Children"),
	};
	let repeatField: FieldDraft;
	if (spec.mode === "user_controlled") {
		repeatField = { ...repeatBase, repeat_mode: "user_controlled" };
	} else if (spec.mode === "count_bound") {
		repeatField = {
			...repeatBase,
			repeat_mode: "count_bound",
			repeat_count: "3",
		};
	} else {
		repeatField = {
			...repeatBase,
			repeat_mode: "query_bound",
			data_source: {
				ids_query: `instance('casedb')/casedb/case[@case_type='${spec.childCaseType}']/@case_id`,
			},
		};
	}
	ctx.fields[repeatUuid] = repeatField;
	ctx.fieldOrder[repeatUuid] = [];

	// The single child field names the new child case: its drawn save names
	// the childCaseType, so the cutover's mapping makes one create of
	// (childCaseType, repeatUuid), distinct from any other child the doc
	// creates.
	const childFieldUuid = ctx.minter.uuid("fld");
	ctx.fieldOrder[repeatUuid].push(childFieldUuid);
	ctx.fields[childFieldUuid] = {
		uuid: childFieldUuid,
		kind: "text",
		id: "case_name",
		label: proseText("Child name"),
	};
	ctx.caseWrites.set(childFieldUuid, {
		caseType: spec.childCaseType,
		property: "case_name",
	});
}

// ── Field generation spec (the arbitrary's intermediate shape) ─────

/**
 * A declarative spec the arbitrary produces and `buildField` lowers. Keeping
 * the arbitrary's output a plain data spec (not a `Field` directly) lets the
 * id minting + normalized-map insertion happen in one deterministic pass,
 * which is where sibling-id uniqueness is enforced.
 */
/**
 * Optional media populations the lowering attaches to a field. Each requested kind
 * means "emit a fresh `MediaAssetId` here"; the lowering mints the id at build
 * time via the shared `IdMinter`, so every asset id is globally unique and
 * conforms to `uuidSchema`. Slots default to no media — leaving the doc
 * media-free is the common shape.
 */
export interface FieldMediaSpec {
	readonly label?: ReadonlyArray<"image" | "audio" | "video">;
	readonly hint?: ReadonlyArray<"image" | "audio" | "video">;
	readonly help?: ReadonlyArray<"image" | "audio" | "video">;
	readonly validateMsg?: ReadonlyArray<"image" | "audio" | "video">;
}

/**
 * Optional media population for each select option, parallel-indexed to
 * the spec's `options` array. Each present entry mints the listed slots.
 */
export type OptionMediaSpec = ReadonlyArray<
	ReadonlyArray<"image" | "audio" | "video"> | undefined
>;

export type FieldGenSpec =
	| {
			kind: (typeof LEAF_KINDS)[number];
			label: string;
			relevant?: string;
			required?: string;
			hint?: string;
			validate?: string;
			validateMsg?: string;
			/** When set, attach the kind's type-matched `default_value`. */
			wantsDefault?: boolean;
			/** Optional media draws for the label, hint, help and validation
			 *  message. Only `label_media` and `help_media` are attached; the
			 *  hint's and the message's draws stay so the sample's ids hold.
			 *  Slot kinds drawn from `image`/`audio`/`video`. */
			media?: FieldMediaSpec;
	  }
	| {
			kind: "select";
			single: boolean;
			label: string;
			options: ReadonlyArray<{ value: string; label: string }>;
			/** When set, attach the select's type-matched `default_value`. */
			wantsDefault?: boolean;
			/** Optional `label_media` for the question itself. */
			media?: FieldMediaSpec;
			/** Per-option media, indexed parallel to `options`. */
			optionMedia?: OptionMediaSpec;
	  }
	| { kind: "hidden"; calculate: string }
	| { kind: "group"; label: string; children: FieldGenSpec[] }
	/** A page of the form. Only `sectionRoot` places these, at the root. */
	| { kind: "section"; label?: string; children: FieldGenSpec[] }
	| (
			| {
					kind: "repeat";
					mode: "user_controlled";
					label: string;
					children: FieldGenSpec[];
			  }
			| {
					kind: "repeat";
					mode: "count_bound";
					label: string;
					count: string;
					children: FieldGenSpec[];
			  }
			| {
					kind: "repeat";
					mode: "query_bound";
					label: string;
					idsQuery: string;
					children: FieldGenSpec[];
			  }
	  );

const labelArb = fc.constantFrom(...SPICY_LABELS);

// ── Media spec generation ──────────────────────────────────────────

/**
 * Single-slot media kind palette. Each slot independently rolls "present
 * with kind K" or "absent", so a field can carry any combination
 * (image-only, image+audio, all three, none). The empty-slot result keeps
 * the doc media-free at the field by leaving the slot undefined — the
 * lowering only stamps a slot when at least one kind is present.
 */
const MEDIA_KIND_SET_ARB: fc.Arbitrary<
	ReadonlyArray<"image" | "audio" | "video"> | undefined
> = fc
	.tuple(fc.boolean(), fc.boolean(), fc.boolean())
	.map(([img, aud, vid]) => {
		const kinds: Array<"image" | "audio" | "video"> = [];
		if (img) kinds.push("image");
		if (aud) kinds.push("audio");
		if (vid) kinds.push("video");
		return kinds.length === 0 ? undefined : kinds;
	});

/**
 * Optional media population for a leaf field. Roughly half of leaves get
 * NO media populated at all (`undefined`); the other half rolls each of
 * the four message slots independently. Coverage skews to media-OFF docs
 * because that's the baseline most existing tests assume — the media-ON
 * mix is dense enough to exercise the manifest-resolution path in every
 * fuzz run while staying under the 500-run budget.
 */
const FIELD_MEDIA_SPEC_ARB: fc.Arbitrary<FieldMediaSpec | undefined> = fc.oneof(
	{ weight: 3, arbitrary: fc.constant(undefined) },
	{
		weight: 2,
		arbitrary: fc
			.record({
				label: MEDIA_KIND_SET_ARB,
				hint: MEDIA_KIND_SET_ARB,
				help: MEDIA_KIND_SET_ARB,
				validateMsg: MEDIA_KIND_SET_ARB,
			})
			.map((spec) => ({
				...(spec.label ? { label: spec.label } : {}),
				...(spec.hint ? { hint: spec.hint } : {}),
				...(spec.help ? { help: spec.help } : {}),
				...(spec.validateMsg ? { validateMsg: spec.validateMsg } : {}),
			})),
	},
);

/**
 * Mint a `Media` slot bundle from the requested kinds, drawing each id from
 * the shared `IdMinter`. Returns `undefined` when no kinds are requested so
 * the caller can omit the slot entirely (the schema treats the absent and
 * empty-object cases as identical, but undefined keeps the JSON shape clean).
 */
function buildMediaSlot(
	minter: IdMinter,
	kinds: ReadonlyArray<"image" | "audio" | "video"> | undefined,
): Media | undefined {
	if (!kinds || kinds.length === 0) return undefined;
	const slot: {
		image?: MediaAssetId;
		audio?: MediaAssetId;
		video?: MediaAssetId;
	} = {};
	for (const kind of kinds) {
		// The shared minter supplies stable UUIDs, including media references.
		slot[kind] = asMediaAssetId(minter.uuid(`media${kind[0]}`));
	}
	return slot;
}

const leafSpecArb: fc.Arbitrary<FieldGenSpec> = fc.record(
	{
		kind: fc.constantFrom(...LEAF_KINDS),
		label: labelArb,
		relevant: fc.option(fc.constantFrom(...SAFE_BOOLEAN_XPATH), {
			nil: undefined,
		}),
		required: fc.option(fc.constantFrom(...SAFE_BOOLEAN_XPATH), {
			nil: undefined,
		}),
		hint: fc.option(labelArb, { nil: undefined }),
		// `validate` is a boolean constraint over the node value; `validateMsg`
		// is the itext message, drawn with or without it. `buildField` only
		// attaches them on a kind that carries validation, so generating them on
		// every leaf is safe — they're dropped on the kinds that can't carry them.
		validate: fc.option(fc.constantFrom(...SAFE_BOOLEAN_XPATH), {
			nil: undefined,
		}),
		validateMsg: fc.option(labelArb, { nil: undefined }),
		// When true, `buildField` attaches the kind's type-matched default
		// (DEFAULT_VALUE_BY_KIND) — exercising the `<setvalue>` path for every
		// validatable kind, not just `text`.
		wantsDefault: fc.boolean(),
		// Optional media draws for the four message slots. `buildField` attaches
		// the label's and the help's, and mints the hint's and the validation
		// message's (the latter only on `validatable && validate`) without
		// attaching them, so every later draw keeps its id.
		media: FIELD_MEDIA_SPEC_ARB,
	},
	{ requiredKeys: ["kind", "label"] },
);

/** Each option keeps its drawn value unless an earlier one holds it, and
 * then takes the first free suffixed one. */
function distinctOptionValues<T extends { readonly value: string }>(
	options: readonly T[],
): T[] {
	const taken = new Set<string>();
	return options.map((option) => {
		const value = suffixUntilFree(option.value, taken);
		taken.add(value);
		return value === option.value ? option : { ...option, value };
	});
}

const selectSpecArb: fc.Arbitrary<FieldGenSpec> = fc
	.record({
		single: fc.boolean(),
		label: labelArb,
		// ≥2 options; option values are drawn from a small set, and a later
		// holder of a drawn value takes the first free suffixed one (`a`,
		// `a_2`), since two choices of one select may not store one value
		// (`SELECT_OPTION_VALUE_DUPLICATE`). Mapping keeps every draw where
		// it was.
		options: fc
			.array(
				fc.record({
					value: fc.constantFrom("a", "b", "c", "yes", "no"),
					label: labelArb,
				}),
				{ minLength: 2, maxLength: 4 },
			)
			.map(distinctOptionValues),
		wantsDefault: fc.boolean(),
		media: FIELD_MEDIA_SPEC_ARB,
	})
	.chain((r) =>
		// Roll per-option media in lockstep with the options array — each option
		// independently has a chance of carrying image/audio/video. Done in a
		// `chain` so the rolled length matches the options length exactly.
		fc
			.tuple(...r.options.map(() => MEDIA_KIND_SET_ARB))
			.map((perOption): FieldGenSpec => {
				const optionMedia = perOption.some((p) => p !== undefined)
					? perOption
					: undefined;
				return {
					kind: "select",
					...r,
					...(optionMedia ? { optionMedia } : {}),
				};
			}),
	);

const hiddenSpecArb: fc.Arbitrary<FieldGenSpec> = fc
	.constantFrom(...SAFE_VALUE_XPATH)
	.map((calculate) => ({ kind: "hidden", calculate }));

/**
 * A container (group or repeat) spec, recursive up to `depth`. Children draw
 * from leaf/select/hidden plus (when depth allows) nested containers.
 */
/**
 * Generation options below a form's root. `noUserRepeat` is the one
 * constraint a SECTIONED form imposes on its subtree: an add-entries repeat
 * under a section is `FORM_SECTION_USER_REPEAT`, so the section arbitrary
 * draws its pages' contents without that repeat mode. Count- and query-bound
 * repeats, groups, and every leaf kind stay in the pool.
 */
export interface FieldSpecOptions {
	readonly noUserRepeat?: boolean;
}

function containerSpecArb(
	depth: number,
	opts: FieldSpecOptions,
): fc.Arbitrary<FieldGenSpec> {
	const childArb = fieldSpecArb(depth - 1, opts);
	const children = fc.array(childArb, { minLength: 1, maxLength: 3 });
	const groupArb: fc.Arbitrary<FieldGenSpec> = fc
		.record({ label: labelArb, children })
		.map((r) => ({ kind: "group" as const, ...r }));

	const userRepeatArb: fc.Arbitrary<FieldGenSpec> = fc
		.record({ label: labelArb, children })
		.map((r) => ({
			kind: "repeat" as const,
			mode: "user_controlled" as const,
			...r,
		}));
	const boundRepeatArbs: fc.Arbitrary<FieldGenSpec>[] = [
		fc
			.record({
				label: labelArb,
				count: fc.constantFrom(...SAFE_COUNT_XPATH),
				children,
			})
			.map((r) => ({
				kind: "repeat" as const,
				mode: "count_bound" as const,
				...r,
			})),
		fc
			.record({
				label: labelArb,
				idsQuery: fc.constantFrom(
					"instance('casedb')/casedb/case/@case_id",
					"instance('casedb')/casedb/case[@status = 'open']/@case_id",
				),
				children,
			})
			.map((r) => ({
				kind: "repeat" as const,
				mode: "query_bound" as const,
				...r,
			})),
	];
	const repeatArb: fc.Arbitrary<FieldGenSpec> = fc.oneof(
		...(opts.noUserRepeat ? [] : [userRepeatArb]),
		...boundRepeatArbs,
	);

	return fc.oneof(groupArb, repeatArb);
}

/** Any field spec, leaf-biased; containers only when `depth > 0`. */
export function fieldSpecArb(
	depth: number,
	opts: FieldSpecOptions = {},
): fc.Arbitrary<FieldGenSpec> {
	const leaves = fc.oneof(leafSpecArb, selectSpecArb, hiddenSpecArb);
	if (depth <= 0) return leaves;
	// Bias toward leaves so trees stay shallow and the run is fast, but reach
	// containers often enough to exercise repeat nesting heavily.
	return fc.oneof(
		{ weight: 3, arbitrary: leaves },
		{ weight: 2, arbitrary: containerSpecArb(depth, opts) },
	);
}

/**
 * The section titles of a SECTIONED form, one entry per page (`undefined` =
 * untitled). Roughly one form in four is sectioned, so every oracle fuzz
 * meets sectioned forms often without starving the flat shapes.
 */
const sectionTitlesArb: fc.Arbitrary<ReadonlyArray<string | undefined>> =
	fc.array(fc.option(labelArb, { nil: undefined }), {
		minLength: 1,
		maxLength: 4,
	});

export const sectionsChoiceArb: fc.Arbitrary<
	ReadonlyArray<string | undefined> | undefined
> = fc.oneof(
	{ weight: 3, arbitrary: fc.constant(undefined) },
	{ weight: 1, arbitrary: sectionTitlesArb },
);

/**
 * Re-page a finished form: move every root child into one of `titles.length`
 * new root sections, in contiguous chunks and in order. The root then holds
 * ONLY sections (`FORM_SECTIONS_INCOMPLETE` is the gate's word for anything
 * else), and a trailing page may come out EMPTY when the root held fewer
 * children than sections: that is legal and is the shape the device skips,
 * so the fuzz keeps it. Section ids (`section_<n>`) are off the sibling pool
 * and off every injected id, so nothing collides; the children keep the ids
 * they had, which were unique among root siblings and so stay unique within
 * each chunk.
 *
 * Called AFTER every root injection, so the injected `case_name` /
 * `saved_prop` writers and the subcase repeat are paged too: a sectioned
 * case-bearing form emits case blocks over section-nested paths, which is
 * exactly the shape a real sectioned registration form takes.
 */
export function sectionRoot(
	ctx: FieldBuildCtx,
	formUuid: Uuid,
	titles: ReadonlyArray<string | undefined>,
): void {
	const rootChildren = ctx.fieldOrder[formUuid];
	const chunk = Math.ceil(rootChildren.length / titles.length);
	ctx.fieldOrder[formUuid] = [];
	titles.forEach((title, i) => {
		const uuid = ctx.minter.uuid("fld");
		ctx.fieldOrder[formUuid].push(uuid);
		ctx.fields[uuid] = {
			uuid,
			kind: "section",
			id: `section_${i + 1}`,
			...(title === undefined ? {} : { label: proseText(title) }),
		};
		ctx.fieldOrder[uuid] = rootChildren.slice(i * chunk, (i + 1) * chunk);
	});
}

// ── Connect config generation ──────────────────────────────────────

/**
 * Per-form Connect sub-config selection, mode-discriminated.
 *
 * A Connect app's `connectType` ("learn" / "deliver") picks which sub-config
 * kinds are LIVE — the emitter (`buildConnectSlugMap`) only ships blocks
 * matching the mode. Each participating form carries one of the legal shapes
 * for its mode:
 *   - learn  → learn_module, assessment, or both;
 *   - deliver→ deliver_unit or task, never both (a task goes in a form of
 *     its own, `CONNECT_DELIVER_FORM_HOLDS_TASK`).
 * The learn "both" shape exercises two co-located blocks emitting as `<data>`
 * siblings — the case `buildConnectBlocks` lays out under one `<data>` parent.
 *
 * Scalar slots (name / description / time_estimate / user_score) are filled
 * here because the schema requires them and nothing auto-fills them on the
 * `runValidation` path. The deliver `entity_id` / `entity_name` are
 * deliberately omitted so the wire-emit defaults in `builder.ts` run.
 */
type ConnectFormSpec =
	| { connectType: "learn"; learnModule: boolean; assessment: boolean }
	| { connectType: "deliver"; deliverUnit: boolean; task: boolean };

/**
 * A "≥1 sub-config" boolean pair: at least one of the two flags is true, so
 * the form always satisfies the per-form Connect requirement. Drawn as one of
 * the three legal combinations (first-only, second-only, both).
 */
const subConfigPairArb = fc.constantFrom<[boolean, boolean]>(
	[true, false],
	[false, true],
	[true, true],
);

/** A learn-form sub-config selection (learn_module / assessment, ≥1). */
const learnFormArb: fc.Arbitrary<ConnectFormSpec> = subConfigPairArb.map(
	([learnModule, assessment]) => ({
		connectType: "learn",
		learnModule,
		assessment,
	}),
);

/** A deliver-form sub-config selection: a deliver unit or a task, never
 * both (`CONNECT_DELIVER_FORM_HOLDS_TASK`). The draw that asks for both maps
 * to the deliver unit alone, so the draws after it stay where they were. */
const deliverFormArb: fc.Arbitrary<ConnectFormSpec> = subConfigPairArb.map(
	([deliverUnit, task]) => ({
		connectType: "deliver",
		deliverUnit,
		task: task && !deliverUnit,
	}),
);

/**
 * Build a per-form `ConnectConfig` from a selection, minting each present
 * sub-config a globally-unique mutable wire id via the shared minter.
 * Connect ids are emitted XML element names, not Nova authoring identity, so
 * they deliberately use the legal `cm_<n>` spelling rather than UUIDs.
 *
 * `entity_id` / `entity_name` are left unset on the deliver_unit on purpose:
 * that's the state the wire-emit default path in `builder.ts` fills, so
 * omitting them is what exercises it.
 */
function buildConnectConfig(minter: IdMinter, spec: ConnectFormSpec) {
	const connectId = (prefix: string): string => minter.wireId(prefix);

	if (spec.connectType === "learn") {
		return {
			...(spec.learnModule
				? {
						learn_module: {
							id: connectId("cm"),
							name: "Learn module",
							description: "Learn module description",
							time_estimate: 30,
						},
					}
				: {}),
			...(spec.assessment
				? {
						assessment: {
							id: connectId("ca"),
							// A quoted literal: a valid XPath the bind emitter renders as
							// `calculate="'100'"` (a bare `100` would also parse, but a quoted
							// value mirrors how the SA pins a fixed score).
							user_score: "'100'",
						},
					}
				: {}),
		};
	}
	return {
		...(spec.deliverUnit
			? {
					deliver_unit: {
						id: connectId("cd"),
						name: "Deliver unit",
						// entity_id / entity_name omitted → wire-emit defaults run.
					},
				}
			: {}),
		...(spec.task
			? {
					task: {
						id: connectId("ct"),
						name: "Delivery task",
						description: "Delivery task description",
					},
				}
			: {}),
	};
}

// ── Form + module + doc assembly ───────────────────────────────────

export const FORM_TYPES = [
	"registration",
	"followup",
	"close",
	"survey",
] as const;

/**
 * The arbitrary's top-level shape: an app-level `connectType` plus a list of
 * modules, each with a case type and a list of forms (field-tree specs + an
 * optional per-form Connect selection). The doc is assembled deterministically
 * from this spec so id minting + normalization happen once.
 *
 * `connectType` is `null` for a plain app or "learn" / "deliver" for a Connect
 * app. When it's set, the FIRST form always carries a `connect` selection (the
 * app-level `CONNECT_NO_PARTICIPATING_FORMS` floor needs ≥1 participating
 * form) and every later form draws participating-or-auxiliary — a blockless
 * form on a Connect app is a legal authoring state the emitter must handle
 * (it simply contributes nothing for Connect's per-form ingestion scan to
 * find). When `connectType` is `null`, no form carries one.
 */
/**
 * Per-form subcase injection — when present, lowers into a repeat at
 * the form root holding one cross-case-type field id'd `case_name`.
 * The wire emission exercises the path-aware splice algorithm in
 * `xform/caseBlocks.ts::addCaseBlocks` across all three repeat modes,
 * including the `query_bound` `/item` segment + the nest=false branch
 * where the `<case>` element splices DIRECTLY into the repeat with no
 * `<subcase_N>` wrapper. The fuzzer asserts validation is clean
 * (the canonical inventory passes: the injected child-create bucket has its
 * one `case_name` source, and no primary-case writers land inside the injected
 * repeat).
 *
 * The injected child case type joins `caseTypes`. The field id
 * `case_name` is OFF the sibling pool, so it can't collide with any
 * random root-level pool field. The pool ids (a-g) don't include
 * `children`, so the injected repeat id can't collide either.
 *
 * Drawn for ~67% of registration forms (`fc.option`'s `freq: 3` sets
 * `P(nil) = 1/3`, so `P(value) ≈ 2/3`); survey/followup/close skip
 * the injection (only a form whose type carries case-management actions
 * has subcase actions, and registration is the canonical "register parent +
 * N children" surface).
 */
type SubcaseShapeSpec = {
	mode: "user_controlled" | "count_bound" | "query_bound";
	childCaseType: string;
};

interface DocGenSpec {
	connectType: ConnectRole | null;
	/** Whether the app carries an app-level logo. The id is minted at
	 *  lowering time so it shares the global IdMinter sequence. */
	hasLogo: boolean;
	modules: Array<{
		caseType: string;
		caseListColumns: readonly string[];
		/** Whether the module carries a menu-tile icon. */
		hasIcon: boolean;
		/** Whether the module carries an audio label for its menu tile. */
		hasAudioLabel: boolean;
		forms: Array<{
			type: (typeof FORM_TYPES)[number];
			fields: FieldGenSpec[];
			/** Whether the form carries a command-tile icon. */
			hasIcon: boolean;
			/** Whether the form carries an audio label for its command tile. */
			hasAudioLabel: boolean;
			/** Present iff the app is Connect-typed; the sub-config selection
			 *  for this form, always mode-matched to `connectType`. */
			connect?: ConnectFormSpec;
			/** Present iff the form is a registration form and the dice rolled
			 *  for subcase injection. The lowering builds the repeat + child
			 *  field; the child case type joins the doc's `caseTypes`. */
			subcase?: SubcaseShapeSpec;
			/** Present iff the form is SECTIONED: one title per page (an
			 *  `undefined` title is an untitled page). The lowering pages the
			 *  finished root with `sectionRoot`, so `fields` and `subcase`
			 *  were drawn without add-entries repeats. */
			sections?: ReadonlyArray<string | undefined>;
		}>;
	}>;
}

/**
 * Subcase injection arbitrary — fast-check's `fc.option` with `freq: 3`
 * makes `P(nil) = 1/3`, so ~2/3 of registration forms carry an injected
 * subcase shape. Heavy coverage of the new repeat-context splice paths
 * is the trade for less diversity in non-subcase shapes — the oracle
 * benefits from frequent exercise of the new shape, and the rest of
 * the field-spec arbitrary still varies independently. Repeat-mode and
 * child-case-type drawn uniformly; the `idsQuery` for `query_bound`
 * matches the leaves the per-mode compiler tests use.
 */
function subcaseShapeArbFor(
	modes: readonly SubcaseShapeSpec["mode"][],
): fc.Arbitrary<SubcaseShapeSpec | undefined> {
	return fc.option(
		fc.record({
			mode: fc.constantFrom<SubcaseShapeSpec["mode"]>(...modes),
			childCaseType: fc.constantFrom("child", "child_visit", "child_followup"),
		}),
		{ freq: 3, nil: undefined },
	);
}

const subcaseShapeArb = subcaseShapeArbFor([
	"user_controlled",
	"count_bound",
	"query_bound",
]);

/** A sectioned form's subcase repeat lands inside a page, where an
 *  add-entries repeat is refused, so it is drawn bound-only. */
const sectionSafeSubcaseShapeArb = subcaseShapeArbFor([
	"count_bound",
	"query_bound",
]);

/**
 * The form spec WITHOUT its Connect selection — the connect block is layered
 * on per-app-mode below, because its mode must match the app-level
 * `connectType` (a learn app's forms can't carry a deliver selection).
 */
const formCoreArb = sectionsChoiceArb.chain((sections) =>
	fc.record({
		type: fc.constantFrom(...FORM_TYPES),
		// A sectioned form's subtree is drawn without add-entries repeats
		// (`FORM_SECTION_USER_REPEAT`); everything else stays in the pool.
		fields: fc.array(
			fieldSpecArb(2, { noUserRepeat: sections !== undefined }),
			{ minLength: 1, maxLength: 4 },
		),
		// Menu-tile media on a form's command. Independent booleans so the
		// generator covers icon-only, audio-only, both, and neither.
		hasIcon: fc.boolean(),
		hasAudioLabel: fc.boolean(),
		subcase:
			sections === undefined ? subcaseShapeArb : sectionSafeSubcaseShapeArb,
		sections: fc.constant(sections),
	}),
);

const moduleCoreArb = fc.record({
	caseType: fc.constantFrom("patient", "household", "visit", "service"),
	caseListColumns: fc.constant(["case_name"]),
	forms: fc.array(formCoreArb, { minLength: 1, maxLength: 2 }),
	// Menu-tile media on a module's home tile. Same independent-boolean
	// shape as the form-level slots.
	hasIcon: fc.boolean(),
	hasAudioLabel: fc.boolean(),
});

/**
 * Roll the app-level Connect mode (one of null / learn / deliver), then layer
 * mode-matched Connect selections onto the forms when the app is Connect-typed
 * (first form always, later forms participating-or-auxiliary). Roughly
 * two-thirds of generated docs end up Connect (learn or deliver), split across
 * both modes — enough to exercise `buildConnectBlocks` heavily while the
 * remaining third keeps the non-Connect structural coverage intact.
 */
const docGenSpecArb: fc.Arbitrary<DocGenSpec> = fc
	.record({
		connectType: fc.constantFrom<ConnectRole | null>(null, "learn", "deliver"),
		modules: fc.array(moduleCoreArb, { minLength: 1, maxLength: 2 }),
		hasLogo: fc.boolean(),
	})
	.chain(({ connectType, modules, hasLogo }) => {
		// Non-Connect app: no form carries a connect block.
		if (connectType === null) {
			return fc.constant<DocGenSpec>({
				connectType: null,
				hasLogo,
				modules,
			});
		}
		// Connect app: draw one mode-matched selection per form. Collect every
		// form's selection arbitrary in document order, sample them as one
		// tuple, then redistribute back onto the module/form tree. The FIRST
		// form always participates so the doc satisfies the app-level
		// participation floor; every later form may come out auxiliary
		// (no selection → no `connect` block), which exercises the
		// emitter's skip path on a Connect-typed doc.
		const formArb = connectType === "learn" ? learnFormArb : deliverFormArb;
		const perFormArbs: fc.Arbitrary<ConnectFormSpec | undefined>[] =
			modules.flatMap((m, mIdx) =>
				m.forms.map((_form, fIdx) =>
					mIdx === 0 && fIdx === 0
						? formArb
						: fc.option(formArb, { nil: undefined }),
				),
			);
		return fc.tuple(...perFormArbs).map((selections) => {
			let cursor = 0;
			const withConnect = modules.map((m) => ({
				...m,
				forms: m.forms.map((form) => {
					const selection = selections[cursor++];
					return selection ? { ...form, connect: selection } : { ...form };
				}),
			}));
			return { connectType, hasLogo, modules: withConnect };
		});
	});

/**
 * Lower a `DocGenSpec` into a fully normalized, SCHEMA-VALID `BlueprintDoc`.
 *
 * Case-bearing forms (registration/followup/close) get a guaranteed
 * `case_name` text field saving to the module's case type, plus every leaf
 * form gets one explicit `saved_prop` writer. This satisfies the registration
 * case-name requirement and exercises case updates without coupling random
 * field ids to case destinations. Survey forms carry no case actions. The
 * module always declares a single `case_name` case-list column, satisfying
 * MISSING_CASE_LIST_COLUMNS.
 */
function lowerToDoc(spec: DocGenSpec): BlueprintDoc {
	const minter = new IdMinter();
	const modules: Record<Uuid, Module> = {};
	const forms: Record<Uuid, UnparsedExpressions<Form>> = {};
	const fields: Record<Uuid, FieldDraft> = {};
	const moduleOrder: Uuid[] = [];
	const formOrder: Record<Uuid, Uuid[]> = {};
	const fieldOrder: Record<Uuid, Uuid[]> = {};
	const caseTypeNames = new Set<string>();
	// Track injected child case types separately — they're added to
	// caseTypes regardless of whether any module's primary case_type
	// matches. The subcase injection at the form level is what brings
	// them into the doc, not the module declaration.
	const injectedChildCaseTypes = new Map<string, string>();
	const caseWrites: DrawnCaseWrites = new Map();

	spec.modules.forEach((modSpec, mIdx) => {
		const moduleUuid = minter.uuid("mod");
		moduleOrder.push(moduleUuid);
		formOrder[moduleUuid] = [];
		caseTypeNames.add(modSpec.caseType);

		// Menu-tile media on the module's home tile. Each slot is independent;
		// the lowering mints an `MediaAssetId` per requested slot via the shared
		// minter so every id is globally unique.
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
			caseType: modSpec.caseType,
			caseListConfig: resolveCaseListConfig({
				columns: modSpec.caseListColumns.map((field) =>
					plainColumn(minter.uuid("col"), field, field),
				),
				searchInputs: [],
			}),
			...(moduleIcon ? { icon: moduleIcon } : {}),
			...(moduleAudio ? { audioLabel: moduleAudio } : {}),
		};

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
				// A participating form carries its `connect` block; a form whose
				// spec drew no selection stays auxiliary (no block — legal on a
				// Connect app). Ids are minted globally-unique here so the
				// `runValidation` guardrail — which does NOT run the
				// validate-time autofill — sees a complete, valid config.
				...(formSpec.connect
					? { connect: buildConnectConfig(minter, formSpec.connect) }
					: {}),
				...(formIcon ? { icon: formIcon } : {}),
				...(formAudio ? { audioLabel: formAudio } : {}),
			};

			const ctx: FieldBuildCtx = { minter, fields, fieldOrder, caseWrites };

			// Each case-create bucket needs exactly one case_name writer. Inject
			// it (plus a saved property, for realistic case data) first so every
			// case-bearing form is valid regardless of what random fields follow.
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
					caseType: modSpec.caseType,
					property: "case_name",
				});

				const propUuid = minter.uuid("fld");
				fieldOrder[formUuid].push(propUuid);
				fields[propUuid] = {
					uuid: propUuid,
					kind: "int",
					// A fixed reserved id OUTSIDE `SIBLING_ID_POOL` so it never
					// collides with a pool-assigned random root sibling.
					id: "saved_prop",
					label: proseText("A saved property"),
				};
				caseWrites.set(propUuid, {
					caseType: modSpec.caseType,
					property: "saved_prop",
				});
			}

			// Random root fields draw ids from the sibling pool. Cousins under
			// DIFFERENT forms / containers reuse the same tokens at the same
			// index, producing the same-id cousin pairs the emitter's path +
			// itext arithmetic must disambiguate.
			//
			// NOTE — case-block injection coverage. Random fields deliberately save
			// nothing: the generator includes capture and structural kinds,
			// and assigning arbitrary case destinations would create inadmissible
			// or duplicate writers unrelated to the path/identity fuzz coverage.
			// The always-injected `case_name` + `saved_prop` already drive
			// `<case><create>` + `<case><update>` injection on EVERY case-bearing
			// form, and the `compileCcz` fuzz property exercises the post-injection
			// oracle re-check; the injected `<bind .../update/X>` markup is
			// kind-independent, so richer wiring adds no oracle coverage.
			formSpec.fields.forEach((fieldSpec, i) => {
				buildField(ctx, formUuid, pickSiblingId(i), fieldSpec);
			});

			// Per-form subcase injection (registration forms only). When the
			// dice rolled for a subcase, build a repeat at the form root
			// containing one child case_name field. The repeat element id
			// `children` is OFF the sibling pool, so no collision with random
			// root fields. The child field id `case_name` is also off the
			// pool — and it's the SOLE child of the injected repeat, so
			// siblings can't collide either.
			if (formSpec.type === "registration" && formSpec.subcase) {
				const childCaseType = `${formSpec.subcase.childCaseType}_${mIdx}`;
				injectedChildCaseTypes.set(childCaseType, modSpec.caseType);
				injectSubcaseRepeat(ctx, formUuid, {
					...formSpec.subcase,
					childCaseType,
				});
			}

			// Last, so every injected root child is paged with the random ones.
			if (formSpec.sections !== undefined) {
				sectionRoot(ctx, formUuid, formSpec.sections);
			}
		});
	});

	// The injected subcase repeats create their child types; give each
	// uncovered child type a case-list-only viewer module, the shape the SA
	// lands for a child type with no follow-up workflow, so the emitters
	// also see a menu that lists those cases.
	for (const childType of injectedChildCaseTypes.keys()) {
		if (caseTypeNames.has(childType)) continue;
		const viewerUuid = minter.uuid("mod");
		moduleOrder.push(viewerUuid);
		formOrder[viewerUuid] = [];
		modules[viewerUuid] = {
			uuid: viewerUuid,
			id: `m_view_${childType}`,
			name: `View ${childType}`,
			caseType: childType,
			caseListMenuItem: {},
			caseListConfig: resolveCaseListConfig({
				columns: [plainColumn(minter.uuid("col"), "case_name", "Name")],
				searchInputs: [],
			}),
		};
	}

	const allCaseTypeNames = new Set([
		...caseTypeNames,
		...injectedChildCaseTypes.keys(),
	]);
	const caseTypes: CaseType[] = [...allCaseTypeNames].map((name) => ({
		name,
		properties: [{ name: "case_name", label: proseText("Name") }],
		...(injectedChildCaseTypes.has(name)
			? { parent_type: injectedChildCaseTypes.get(name) }
			: {}),
	}));

	// App-level logo (web-apps banner). Single optional slot; minted late so
	// it doesn't collide with field-mint id sequencing.
	const logo = spec.hasLogo ? asMediaAssetId(minter.uuid("logo")) : undefined;

	// The cutover's mappings and the declaration are applied after the draw,
	// with no further random call: each step 5 shape as the cutover maps a
	// stored app (`mappedAsTheCutoverMaps`), then the platforms the drawn
	// content runs on (`declaredForContent`).
	const drawn = resolveArbitraryDocument(
		convertReleasedActivities(
			{
				appId: "fuzz-app",
				appName: "Fuzz App",
				connectType: spec.connectType,
				appSettings: { ...NEW_APP_SETTINGS },
				caseTypes,
				modules,
				forms,
				fields,
				moduleOrder,
				formOrder,
				fieldOrder,
				// Resolution builds ancestry before binding the drawn expression source.
				fieldParent: {},
				...(logo ? { logo } : {}),
			},
			{},
			{ appId: "fuzz-app" },
		),
	);
	return declaredForContent(
		mappedAsTheCutoverMaps(settledAssembly(drawn), caseWrites),
	);
}

/**
 * A drawn document with each step 5 shape mapped as the cutover maps a
 * stored app, through the planners the cutover calls, so a draw the gate now
 * refuses is admitted without drawing again (`proof/CLAUDE.md`, "An existing
 * fuzz sample keeps its draws"), in order:
 *
 * 1. a count the checker refuses as not a whole number is wrapped in
 *    `int(...)` (`planRepeatCountWraps`);
 * 2. what each drawn question saves (`caseWrites`, the facts a draw states in
 *    the shape a field held them before step 5) becomes its form's case
 *    operations: the form's own case first, a create per child case and
 *    repeat, the update of the worker's record
 *    (`lib/doc/fieldWriteOperations.ts::operationsFromFieldWrites`), whose
 *    identities are derived from the document, never drawn;
 * 3. each question of a follow-up or close form of a one-case menu that
 *    saves to the form's own case opens with that case's value, as the form
 *    loaded it before (`lib/doc/explicitPreloads.ts::planExplicitPreloads`).
 * 4. each group whose label shows, and which holds no repeat workers add
 *    entries to at any depth, shows its questions on one screen
 *    (`fieldList: true`, `lib/doc/groupFieldLists.ts::planGroupFieldLists`),
 *    as it did when a label decided that; the label rule is
 *    `frozenGroupLabelShows`, the rule that decided it.
 *
 * A document holding none of the shapes is returned as it came. Every
 * generator calls it before `declaredForContent`. It is a pure function of
 * the drawn document and its drawn saves, called inside the arbitrary's
 * `.map`, so it makes no random call; the proof lane's frozen comparison of
 * the sample is what notices a changed draw.
 */
export function mappedAsTheCutoverMaps(
	doc: BlueprintDoc,
	caseWrites: ReadonlyMap<
		Uuid,
		{ readonly caseType: string; readonly property: string }
	> = new Map(),
): BlueprintDoc {
	let mapped = doc;
	const apply = (mutations: readonly Mutation[]) => {
		if (mutations.length === 0) return;
		mapped = produce(mapped, (draft) => {
			applyMutations(draft, [...mutations]);
		});
	};
	apply(planRepeatCountWraps(mapped));
	apply(planGroupFieldLists(mapped, frozenGroupLabelShows));
	if (caseWrites.size === 0) return mapped;
	for (const moduleUuid of doc.moduleOrder) {
		const module = doc.modules[moduleUuid];
		for (const formUuid of doc.formOrder[moduleUuid] ?? []) {
			const facts: FieldWriteFact[] = dataTreeOrder(mapped, formUuid).flatMap(
				(fieldUuid) => {
					const write = caseWrites.get(fieldUuid);
					return write === undefined
						? []
						: [{ fieldUuid, ...write, capture: false }];
				},
			);
			if (facts.length === 0) continue;
			apply(operationsFromFieldWrites(mapped, formUuid, facts));
			const form = mapped.forms[formUuid];
			if (
				form === undefined ||
				module?.caseType === undefined ||
				!CASE_LOADING_FORM_TYPES.has(form.type) ||
				caseSelectionCardinality(module) !== "single"
			)
				continue;
			apply(
				planExplicitPreloads(
					mapped,
					formUuid,
					facts
						.filter(
							(fact) =>
								fact.caseType === module.caseType &&
								generatedStartingValueAdmitted(mapped, fact),
						)
						.map((fact) => fact.fieldUuid),
				),
			);
		}
	}
	return mapped;
}

/**
 * Whether a group's label shows in some language: a frozen copy of
 * `groupLabelShows` in `lib/domain/platformUses.ts` as it stood before
 * `fieldList` (commit 33321d58), the rule by which the XForm builder wrote a
 * labelled group with `appearance="field-list"`. It reads the label as
 * CommCare's localization does, the form builder's fill included, so a
 * translation alone shows a label whose source is blank. The copy is kept
 * here, beside the generator, because the mapping must keep meaning what a
 * label meant then whatever the live label rules become.
 */
function frozenGroupLabelShows(doc: BlueprintDoc, fieldUuid: Uuid): boolean {
	const unit = snapshotTranslationUnits(doc).get(
		makeTranslationUnitId("field", fieldUuid, "label"),
	);
	if (unit === undefined) return false;
	return effectiveAppLocalization(doc.localization).languageOrder.some(
		(language) => {
			const value = TRANSLATION_FILL_ROLES.has(unit.role)
				? filledProse(doc, unit, language)
				: localizeTranslationUnit(doc, language, unit).effective;
			return typeof value === "string"
				? value.length > 0
				: !proseTemplateIsEmpty(value);
		},
	);
}

/** Every field of `formUuid` in data-tree order: each before its children. */
function dataTreeOrder(doc: BlueprintDoc, formUuid: Uuid): Uuid[] {
	const order: Uuid[] = [];
	const walk = (parentUuid: Uuid) => {
		for (const uuid of doc.fieldOrder[parentUuid] ?? []) {
			order.push(uuid);
			walk(uuid);
		}
	};
	walk(formUuid);
	return order;
}

/**
 * The public arbitrary: a normalized `BlueprintDoc`, with all drawn source
 * parsed against the complete document and its actual slot identities.
 */
export const blueprintDocArbitrary: fc.Arbitrary<BlueprintDoc> =
	docGenSpecArb.map(lowerToDoc);

/** Whether any form in `doc` is sectioned (its root holds a section). */
export function hasSectionedForm(doc: BlueprintDoc): boolean {
	return Object.keys(doc.forms).some((formUuid) =>
		(doc.fieldOrder[formUuid] ?? []).some(
			(uuid) => doc.fields[uuid]?.kind === "section",
		),
	);
}

export function hasFormItextMedia(doc: BlueprintDoc): boolean {
	for (const ref of walkAssetRefs(doc)) {
		if (
			ref.location.kind === "field_media_bundle" ||
			ref.location.kind === "option_media"
		) {
			return true;
		}
	}
	return false;
}

/** A valid datum kind that the generated forms never supply: no form writes a worker record. */
export const UNSUPPLIED_SESSION_DATUM: DatumRef = {
	kind: "worker-record",
};

/** A drawn document holding one typed session read, and whether the form's
 * entry declares the datum it reads. */
export interface SessionReadDoc {
	readonly doc: BlueprintDoc;
	readonly datumRef: DatumRef;
	readonly declared: boolean;
}

/**
 * A drawn document whose one form gains a Hidden Value that reads
 * a typed session datum: a datum the form's entry
 * declares when the entry declares one and the draw asks for it, else one no
 * menu supplies. The read is added after `blueprintDocArbitrary`'s draws, so
 * the documents that arbitrary draws (and the corpus samples) are unchanged.
 * An admitted document compiles to forms whose exact session reads the
 * binding-resolution oracle finds declared; a read of an undeclared datum is
 * refused by the validator (`SESSION_DATUM_NOT_SUPPLIED`) and never compiled.
 */
export const sessionReadDocArbitrary: fc.Arbitrary<SessionReadDoc> = fc
	.record({
		doc: blueprintDocArbitrary,
		formPick: fc.nat(),
		datumPick: fc.nat(),
		wantsDeclared: fc.boolean(),
	})
	.map(({ doc: drawn, formPick, datumPick, wantsDeclared }) => {
		const forms = drawn.moduleOrder.flatMap((moduleUuid) =>
			(drawn.formOrder[moduleUuid] ?? []).map((formUuid) => ({
				moduleUuid,
				formUuid,
			})),
		);
		const target = forms[formPick % forms.length];
		if (target === undefined) {
			return {
				doc: drawn,
				datumRef: UNSUPPLIED_SESSION_DATUM,
				declared: false,
			};
		}
		const declaredRefs = entryDatumSupplies(drawn, {
			kind: "form",
			module: target.moduleUuid,
			form: target.formUuid,
		}).refs.flatMap((datum) => (datum.scalar ? [datum.ref] : []));
		if (declaredRefs.some((ref) => ref.kind === "worker-record")) {
			throw new Error(
				"The session-read generator needs an unsupplied worker datum, but this form now writes a worker record.",
			);
		}
		const declared = wantsDeclared && declaredRefs.length > 0;
		const datumRef = declared
			? (declaredRefs[datumPick % declaredRefs.length] as DatumRef)
			: UNSUPPLIED_SESSION_DATUM;
		// fast-check may hand one drawn value to this mapper more than once, so
		// the read goes on a new document and `drawn` stays as drawn.
		const doc = produce(drawn, (draft) => {
			// A sectioned root admits only sections, so the read goes on the
			// first page there.
			const first = (draft.fieldOrder[target.formUuid] ?? [])[0];
			const parentUuid =
				first !== undefined && draft.fields[first]?.kind === "section"
					? first
					: target.formUuid;
			const uuid = testUuid("session-read");
			draft.fields[uuid] = {
				uuid,
				kind: "hidden",
				id: "session_read",
				calculate: term({ kind: "session-datum", datum: datumRef }),
			};
			draft.fieldOrder[parentUuid] = [
				...(draft.fieldOrder[parentUuid] ?? []),
				uuid,
			];
			rebuildFieldParent(draft);
		});
		return { doc, datumRef, declared };
	});
