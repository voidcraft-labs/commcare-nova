// lib/domain/__tests__/referenceSlots.test.ts
//
// Structural coverage checks for the reference-slot registry:
//
//   1. Dead-path check — every registry entry's path resolves into the
//      real Zod schemas for every kind/mode/arm it claims, with the
//      shape its surface kind promises (canonical objects for XPath/prose,
//      strings for name refs, the actual predicate/value-expression/relation-path
//      schema object for AST slots) — and does NOT resolve anywhere it
//      doesn't claim, so applicability is exact in both directions.
//   2. Schema-key audit — every key the field/form/module schemas
//      declare is classified, either by a registry entry or by an
//      explicit non-reference classification. Adding an
//      expression-bearing key without classifying it fails here.
// These are schema/registry consistency checks. Classification itself still
// needs semantic review; this does not prove downstream reads or rewrites.
// Concrete expression-source witnesses live in expressionSource.test.ts.
//
// The walkers introspect the schemas with zod's classic class API
// (`ZodObject.shape`, `ZodArray.element`, `ZodUnion.options`,
// `ZodOptional/.ZodNullable.unwrap`). They stop at the predicate /
// value-expression / relation-path / media schemas by object identity
// — those subtrees are classified as whole slots (the AST families'
// internals are owned by `lib/domain/expression`, media bundles by the
// `mediaRefs.ts` walk), so descending into them would audit vocabulary
// this registry deliberately does not own.

import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
	conditionSchema,
	expressionSchema,
	formLinkDatumNameSchema,
	formLogicSchema,
	relationPathSchema,
	valueSchema,
} from "../expression/types";
import {
	type FieldKind,
	fieldKinds,
	type RepeatMode,
	repeatModes,
} from "../fields";
import { audioFieldSchema } from "../fields/audio";
import { barcodeFieldSchema } from "../fields/barcode";
import { selectOptionSchema } from "../fields/base";
import { caseChangeFieldSchema } from "../fields/caseChange";
import { connectActivityFieldSchema } from "../fields/connectActivity";
import { dateFieldSchema } from "../fields/date";
import { datetimeFieldSchema } from "../fields/datetime";
import { decimalFieldSchema } from "../fields/decimal";
import { fileFieldSchema } from "../fields/file";
import { geopointFieldSchema } from "../fields/geopoint";
import { groupFieldSchema } from "../fields/group";
import { hiddenFieldSchema } from "../fields/hidden";
import { imageFieldSchema } from "../fields/image";
import { intFieldSchema } from "../fields/int";
import { labelFieldSchema } from "../fields/label";
import { multiSelectFieldSchema } from "../fields/multiSelect";
import {
	countBoundRepeatSchema,
	queryBoundRepeatSchema,
	userControlledRepeatSchema,
} from "../fields/repeat";
import { secretFieldSchema } from "../fields/secret";
import { sectionFieldSchema } from "../fields/section";
import {
	caseOptionsSourceSchema,
	inlineOptionsSourceSchema,
} from "../fields/selectOptionsSource";
import { signatureFieldSchema } from "../fields/signature";
import { singleSelectFieldSchema } from "../fields/singleSelect";
import { textFieldSchema } from "../fields/text";
import { timeFieldSchema } from "../fields/time";
import { videoFieldSchema } from "../fields/video";
import { FORM_TYPES, formSchema } from "../forms";
import { lookupOptionsSourceSchema } from "../lookupCarriers";
import {
	type ColumnKind,
	columnSchema,
	columnViaSchema,
	moduleSchema,
	SELECT_SEARCH_INPUT_TYPES,
	type SearchInputDef,
	searchInputDefSchema,
} from "../modules";
import { mediaSchema } from "../multimedia";
import { proseTemplateSchema } from "../prose";
import {
	FIELD_REFERENCE_SLOTS,
	type FieldReferenceSlot,
	FORM_REFERENCE_SLOTS,
	type FormReferenceSlot,
	fieldReferenceSlotsFor,
	MODULE_REFERENCE_SLOTS,
	type ModuleReferenceSlot,
	NON_REFERENCE_FIELD_PATHS,
	NON_REFERENCE_FORM_PATHS,
	NON_REFERENCE_MODULE_PATHS,
	readSlotValues,
	rewriteSlotStrings,
	rewriteSlotValues,
} from "../referenceSlots";

// Widened views of the registry tuples. The `as const` literals are
// what make the slot-id projection types possible, but property access
// on the literal union (optional keys absent from most members) needs
// the declared interface shape — these aliases give the tests that
// shape without weakening the exported data.
const fieldSlots: readonly FieldReferenceSlot[] = FIELD_REFERENCE_SLOTS;
const formSlots: readonly FormReferenceSlot[] = FORM_REFERENCE_SLOTS;
const moduleSlots: readonly ModuleReferenceSlot[] = MODULE_REFERENCE_SLOTS;

// ── Schema maps ───────────────────────────────────────────────────

const NON_REPEAT_KIND_SCHEMAS: Record<
	Exclude<FieldKind, "repeat">,
	z.ZodType
> = {
	text: textFieldSchema,
	int: intFieldSchema,
	decimal: decimalFieldSchema,
	date: dateFieldSchema,
	time: timeFieldSchema,
	datetime: datetimeFieldSchema,
	single_select: singleSelectFieldSchema,
	multi_select: multiSelectFieldSchema,
	geopoint: geopointFieldSchema,
	image: imageFieldSchema,
	audio: audioFieldSchema,
	video: videoFieldSchema,
	file: fileFieldSchema,
	barcode: barcodeFieldSchema,
	signature: signatureFieldSchema,
	label: labelFieldSchema,
	hidden: hiddenFieldSchema,
	secret: secretFieldSchema,
	group: groupFieldSchema,
	section: sectionFieldSchema,
	case_change: caseChangeFieldSchema,
	connect_activity: connectActivityFieldSchema,
};

const REPEAT_VARIANT_SCHEMAS: Record<RepeatMode, z.ZodType> = {
	user_controlled: userControlledRepeatSchema,
	count_bound: countBoundRepeatSchema,
	query_bound: queryBoundRepeatSchema,
};

const NON_REPEAT_KINDS = fieldKinds.filter(
	(k): k is Exclude<FieldKind, "repeat"> => k !== "repeat",
);

const EXPRESSION_SCHEMAS = new Set<z.ZodType>([
	expressionSchema,
	formLogicSchema,
	conditionSchema,
	valueSchema,
]);

/** Subtrees the walkers treat as leaves: the AST families plus the
 *  media bundle (whose internals the media-carrier walk owns). */
const SUBTREE_LEAF_SCHEMAS = new Set<z.ZodType>([
	...EXPRESSION_SCHEMAS,
	relationPathSchema,
	formLinkDatumNameSchema,
	proseTemplateSchema,
	lookupOptionsSourceSchema,
	caseOptionsSourceSchema,
	mediaSchema,
]);

// ── Introspection helpers ─────────────────────────────────────────

/** A tuple's element schemas: its fixed items, then its rest. */
function tupleElements(schema: z.ZodTuple): z.ZodType[] {
	const { items, rest } = schema.def;
	return [...(items as z.ZodType[]), ...(rest ? [rest as z.ZodType] : [])];
}

function unwrap(schema: z.ZodType): z.ZodType {
	let current = schema;
	while (current instanceof z.ZodOptional || current instanceof z.ZodNullable) {
		current = current.unwrap() as z.ZodType;
	}
	return current;
}

/** Expand a (possibly union) schema into its object arms, stopping at
 *  the subtree-leaf schemas so an AST union is never exploded. */
function fanOut(schema: z.ZodType): z.ZodType[] {
	const s = unwrap(schema);
	if (SUBTREE_LEAF_SCHEMAS.has(s)) return [s];
	if (s instanceof z.ZodUnion) {
		return (s.options as z.ZodType[]).flatMap((option) => fanOut(option));
	}
	return [s];
}

function record(
	out: Map<string, z.ZodType[]>,
	path: string,
	schema: z.ZodType,
): void {
	const existing = out.get(path);
	if (existing) {
		existing.push(schema);
	} else {
		out.set(path, [schema]);
	}
}

/**
 * Collect every leaf key-path of `schema` into `out` (path syntax: `.`
 * for object steps, `[]` for array elements; union arms merge onto the
 * same path). A path in `stopPaths` is recorded as a leaf without
 * descending — that's how a classified slot (a predicate body, a media
 * bundle, a whole form-link target) registers as one slot instead of
 * leaking its internals into the audit.
 */
function collectLeaves(
	schema: z.ZodType,
	path: string,
	stopPaths: ReadonlySet<string>,
	out: Map<string, z.ZodType[]>,
): void {
	const s = unwrap(schema);
	// Dynamic source arms are opaque, but their inline sibling owns reference
	// atoms on options. Stopping at the mixed union hid those nested keys.
	if (
		s instanceof z.ZodUnion &&
		s.options.some(
			(option) => unwrap(option as z.ZodType) === lookupOptionsSourceSchema,
		)
	) {
		const descendantStops = new Set(stopPaths);
		descendantStops.delete(path);
		for (const arm of s.options as z.ZodType[])
			collectLeaves(arm, path, descendantStops, out);
		return;
	}
	if (path !== "" && stopPaths.has(path)) {
		record(out, path, s);
		return;
	}
	if (SUBTREE_LEAF_SCHEMAS.has(s)) {
		record(out, path, s);
		return;
	}
	// A `z.never()` slot is an action arm's explicit prohibition (a `close`
	// operation may carry no `links`, no `name`, no `rename`, no `retype`). It
	// can hold no value at all, so there is nothing to classify — descending
	// would demand a reason for a key that is unrepresentable by construction.
	if (s instanceof z.ZodNever) return;
	if (s instanceof z.ZodObject) {
		for (const [key, child] of Object.entries(s.shape)) {
			collectLeaves(
				child as z.ZodType,
				path === "" ? key : `${path}.${key}`,
				stopPaths,
				out,
			);
		}
		return;
	}
	if (s instanceof z.ZodArray) {
		collectLeaves(s.element as z.ZodType, `${path}[]`, stopPaths, out);
		return;
	}
	// A non-empty sequence (`z.tuple([step], step)`) holds its elements as an array does.
	if (s instanceof z.ZodTuple) {
		for (const element of tupleElements(s))
			collectLeaves(element, `${path}[]`, stopPaths, out);
		return;
	}
	if (s instanceof z.ZodUnion) {
		for (const option of s.options as z.ZodType[]) {
			collectLeaves(option, path, stopPaths, out);
		}
		return;
	}
	record(out, path, s);
}

/**
 * Resolve a registry-style key path against a schema. Returns one
 * resolved schema per union arm that declares the path — empty means
 * the path is dead (the schema doesn't declare it).
 */
function resolvePath(root: z.ZodType, path: string): z.ZodType[] {
	let current = fanOut(root);
	for (const token of path.split(".")) {
		const isArray = token.endsWith("[]");
		const key = isArray ? token.slice(0, -2) : token;
		const next: z.ZodType[] = [];
		for (const arm of current) {
			if (!(arm instanceof z.ZodObject)) continue;
			const child = arm.shape[key] as z.ZodType | undefined;
			if (!child) continue;
			if (isArray) {
				const u = unwrap(child);
				if (u instanceof z.ZodArray)
					next.push(...fanOut(u.element as z.ZodType));
				else if (u instanceof z.ZodTuple)
					next.push(...new Set(tupleElements(u).flatMap(fanOut)));
			} else {
				next.push(...fanOut(child));
			}
		}
		if (next.length === 0) return [];
		current = next;
	}
	return current;
}

/** The schemas a field slot claims to live on, one per (kind, mode)
 *  combination it declares. */
function schemasClaimedByFieldSlot(slot: FieldReferenceSlot): z.ZodType[] {
	return slot.appliesTo.flatMap((kind) =>
		kind === "repeat"
			? (slot.repeatModes ?? repeatModes).map(
					(mode) => REPEAT_VARIANT_SCHEMAS[mode],
				)
			: [NON_REPEAT_KIND_SCHEMAS[kind]],
	);
}

function fieldRegistryPaths(kind: FieldKind, mode?: RepeatMode): Set<string> {
	return new Set(fieldReferenceSlotsFor(kind, mode).map((slot) => slot.path));
}

/** Audit one entity schema: leaf paths classified by neither the
 *  registry nor the non-reference map, sorted for stable assertions. */
function unclassifiedLeaves(
	schema: z.ZodType,
	registryPaths: ReadonlySet<string>,
	nonReferencePaths: ReadonlySet<string>,
): string[] {
	const stop = new Set([...registryPaths, ...nonReferencePaths]);
	const leaves = new Map<string, z.ZodType[]>();
	collectLeaves(schema, "", stop, leaves);
	return [...leaves.keys()].filter((path) => !stop.has(path)).sort();
}

const NON_REFERENCE_FIELD_PATH_SET = new Set(
	Object.keys(NON_REFERENCE_FIELD_PATHS),
);
const NON_REFERENCE_FORM_PATH_SET = new Set(
	Object.keys(NON_REFERENCE_FORM_PATHS),
);
const NON_REFERENCE_MODULE_PATH_SET = new Set(
	Object.keys(NON_REFERENCE_MODULE_PATHS),
);
const FORM_REGISTRY_PATHS = new Set(formSlots.map((s) => s.path));
const MODULE_REGISTRY_PATHS = new Set(moduleSlots.map((s) => s.path));

// ── Registry shape invariants ─────────────────────────────────────

describe("registry shape invariants", () => {
	it("slot ids and paths are unique within each entity", () => {
		// The otherwise link takes a destination's target and carried-value
		// slots at its own paths, and a second entry's choices take a form's
		// choice slot at theirs. A column’s Search branch shares the calculation slot.
		const sharedLinkSlots = new Set([
			"form_link_target",
			"form_link_datum_name",
			"form_link_datum_xpath",
		]);
		for (const slots of [fieldSlots, formSlots, moduleSlots] as const) {
			const ids = slots
				.filter(
					(s) =>
						!(sharedLinkSlots.has(s.slot) && s.path.startsWith("otherwise.")) &&
						!(
							s.slot === "form_selection_source" &&
							s.path.startsWith("shadowOf.")
						) &&
						!(
							s.slot === "case_list_column_expression" &&
							s.path.endsWith(".searchResultCalculation.expression")
						),
				)
				.map((s) => s.slot);
			const paths = slots.map((s) => s.path);
			expect(new Set(ids).size).toBe(ids.length);
			expect(new Set(paths).size).toBe(paths.length);
		}
	});

	it("repeatModes appears only on slots that apply to repeat", () => {
		for (const slot of fieldSlots) {
			if (slot.repeatModes) {
				expect(slot.appliesTo).toContain("repeat");
				expect(slot.repeatModes.length).toBeGreaterThan(0);
			}
		}
	});

	it("the repeatModes tuple matches the variant schemas' discriminator literals", () => {
		for (const mode of repeatModes) {
			const variant = unwrap(REPEAT_VARIANT_SCHEMAS[mode]);
			expect(variant).toBeInstanceOf(z.ZodObject);
			const discriminator = (variant as z.ZodObject).shape
				.repeat_mode as z.ZodLiteral;
			expect(discriminator).toBeInstanceOf(z.ZodLiteral);
			expect(discriminator.value).toBe(mode);
		}
	});

	it("form slots carry non-empty formTypes drawn from FORM_TYPES", () => {
		for (const slot of formSlots) {
			expect(slot.formTypes.length).toBeGreaterThan(0);
			for (const type of slot.formTypes) {
				expect(FORM_TYPES).toContain(type);
			}
		}
	});
});

// ── Dead-path + applicability exactness ───────────────────────────

describe("field slots — paths resolve exactly where claimed", () => {
	it.each(fieldSlots)(
		"$slot resolves on every claimed kind/mode with the promised shape",
		(slot) => {
			for (const schema of schemasClaimedByFieldSlot(slot)) {
				const resolved = resolvePath(schema, slot.path);
				expect(resolved.length).toBeGreaterThan(0);
				if (slot.kind === "prose") {
					for (const r of resolved) {
						expect(r).toBe(proseTemplateSchema);
					}
				}
				if (slot.kind === "expression")
					for (const r of resolved)
						expect(EXPRESSION_SCHEMAS.has(r)).toBe(true);
				if (slot.kind === "case-type-ref") {
					for (const r of resolved) {
						expect(r).toBeInstanceOf(z.ZodString);
					}
				}
			}
		},
	);

	it.each(fieldSlots)(
		"$slot does NOT resolve on any unclaimed kind",
		(slot) => {
			for (const kind of NON_REPEAT_KINDS) {
				if (slot.appliesTo.includes(kind)) continue;
				expect(resolvePath(NON_REPEAT_KIND_SCHEMAS[kind], slot.path)).toEqual(
					[],
				);
			}
			if (!slot.appliesTo.includes("repeat")) {
				for (const mode of repeatModes) {
					expect(resolvePath(REPEAT_VARIANT_SCHEMAS[mode], slot.path)).toEqual(
						[],
					);
				}
			}
		},
	);

	it.each(fieldSlots.filter((s) => s.repeatModes !== undefined))(
		"$slot does NOT resolve on unclaimed repeat modes",
		(slot) => {
			for (const mode of repeatModes) {
				if (slot.repeatModes?.includes(mode)) continue;
				expect(resolvePath(REPEAT_VARIANT_SCHEMAS[mode], slot.path)).toEqual(
					[],
				);
			}
		},
	);
});

describe("form slots — paths resolve with the promised shape", () => {
	it.each(formSlots)("$slot resolves on the form schema", (slot) => {
		const resolved = resolvePath(formSchema, slot.path).filter(
			(schema) => !(schema instanceof z.ZodNever),
		);
		expect(resolved.length).toBeGreaterThan(0);
		if (slot.kind === "expression")
			for (const r of resolved) expect(EXPRESSION_SCHEMAS.has(r)).toBe(true);
		if (slot.kind === "datum-ref")
			for (const r of resolved) expect(r).toBe(formLinkDatumNameSchema);
	});
});

describe("module slots — paths resolve with the promised shape", () => {
	it.each(moduleSlots)("$slot resolves on the module schema", (slot) => {
		const resolved = resolvePath(moduleSchema, slot.path).filter(
			(schema) => !(schema instanceof z.ZodNever),
		);
		expect(resolved.length).toBeGreaterThan(0);
		if (slot.kind === "expression")
			for (const r of resolved) expect(EXPRESSION_SCHEMAS.has(r)).toBe(true);
		// A Search field's walk is a whole relation path; a column's is the
		// index steps an `ancestor` arm takes.
		if (slot.kind === "relation-path")
			for (const r of resolved)
				expect([relationPathSchema, columnViaSchema]).toContain(r);
		if (slot.kind === "case-property-ref" || slot.kind === "case-type-ref") {
			for (const r of resolved) {
				expect(r).toBeInstanceOf(z.ZodString);
			}
		}
	});

	it("column-arm applicability is exact for field/via/expression slots", () => {
		const fieldSlot = moduleSlots.find(
			(s) => s.slot === "case_list_column_field",
		);
		const viaSlot = moduleSlots.find((s) => s.slot === "case_list_column_via");
		const exprSlot = moduleSlots.find(
			(s) => s.slot === "case_list_column_expression",
		);
		expect(fieldSlot?.columnKinds).toBeDefined();
		expect(viaSlot?.columnKinds).toBeDefined();
		expect(exprSlot?.columnKinds).toBeDefined();
		for (const arm of columnSchema.options as z.ZodObject[]) {
			const kind = (arm.shape.kind as z.ZodLiteral).value as ColumnKind;
			expect("field" in arm.shape).toBe(
				fieldSlot?.columnKinds?.includes(kind) ?? false,
			);
			expect("via" in arm.shape).toBe(
				viaSlot?.columnKinds?.includes(kind) ?? false,
			);
			expect("expression" in arm.shape).toBe(
				exprSlot?.columnKinds?.includes(kind) ?? false,
			);
		}
	});

	it("search-input-arm applicability is exact across the eight slots", () => {
		const expectations = [
			["search_input_property", "property"],
			["search_input_via", "via"],
			["search_input_default", "default"],
			["search_input_predicate", "predicate"],
			["search_input_options", "options"],
			["search_input_required_when", "required"],
			["search_input_validation_rule", "validation"],
			["search_input_hidden_value", "value"],
		] as const;
		for (const [slotId, key] of expectations) {
			const slot = moduleSlots.find((s) => s.slot === slotId);
			expect(slot?.searchInputKinds).toBeDefined();
			for (const arm of searchInputDefSchema.options as readonly z.ZodObject[]) {
				const armKind = (arm.shape.kind as z.ZodLiteral)
					.value as SearchInputDef["kind"];
				// The union's second axis: an arm whose `type` is the
				// `date-range` literal is the range widget; an arm whose `type`
				// enumerates the select types is the choice widget; the other
				// visible arms enumerate `SCALAR_SEARCH_INPUT_TYPES`. The hidden
				// arm has no `type` at all and no widget, so no widget-narrowed
				// slot can apply to it.
				const armWidget =
					arm.shape.type === undefined
						? undefined
						: arm.shape.type instanceof z.ZodLiteral &&
								arm.shape.type.value === "date-range"
							? "date-range"
							: arm.shape.type instanceof z.ZodEnum &&
									SELECT_SEARCH_INPUT_TYPES.every((type) =>
										(arm.shape.type as z.ZodEnum).options.includes(type),
									)
								? "select"
								: "scalar";
				const applies =
					(slot?.searchInputKinds?.includes(armKind) ?? false) &&
					(slot?.searchInputWidgets === undefined ||
						(armWidget !== undefined &&
							slot.searchInputWidgets.includes(armWidget))) &&
					!slot?.searchInputWidgetExceptions?.some(
						({ kind, widget }) => kind === armKind && widget === armWidget,
					);
				const property = arm.shape[key];
				const canHoldValue =
					property !== undefined && !(unwrap(property) instanceof z.ZodNever);
				expect(canHoldValue, `${slotId} on ${armKind}/${armWidget}`).toBe(
					applies,
				);
			}
		}
	});
});

// ── Schema-key audit — the totality gate ──────────────────────────

describe("schema-key audit — every declared key is classified", () => {
	it.each(NON_REPEAT_KINDS)(
		"field kind %s has no unclassified keys",
		(kind) => {
			expect(
				unclassifiedLeaves(
					NON_REPEAT_KIND_SCHEMAS[kind],
					fieldRegistryPaths(kind),
					NON_REFERENCE_FIELD_PATH_SET,
				),
			).toEqual([]);
		},
	);

	it.each(repeatModes)("repeat mode %s has no unclassified keys", (mode) => {
		expect(
			unclassifiedLeaves(
				REPEAT_VARIANT_SCHEMAS[mode],
				fieldRegistryPaths("repeat", mode),
				NON_REFERENCE_FIELD_PATH_SET,
			),
		).toEqual([]);
	});

	it("form schema has no unclassified keys", () => {
		expect(
			unclassifiedLeaves(
				formSchema,
				FORM_REGISTRY_PATHS,
				NON_REFERENCE_FORM_PATH_SET,
			),
		).toEqual([]);
	});

	it("module schema has no unclassified keys", () => {
		expect(
			unclassifiedLeaves(
				moduleSchema,
				MODULE_REGISTRY_PATHS,
				NON_REFERENCE_MODULE_PATH_SET,
			),
		).toEqual([]);
	});

	it("non-reference classifications are live paths, not leftovers", () => {
		// A stale entry (a key the schemas no longer declare) would let the
		// classification rot silently — require each one to resolve.
		const fieldSchemas = [
			...NON_REPEAT_KINDS.map((k) => NON_REPEAT_KIND_SCHEMAS[k]),
			...repeatModes.map((m) => REPEAT_VARIANT_SCHEMAS[m]),
		];
		for (const path of NON_REFERENCE_FIELD_PATH_SET) {
			expect(
				fieldSchemas.some((schema) => resolvePath(schema, path).length > 0),
			).toBe(true);
		}
		for (const path of NON_REFERENCE_FORM_PATH_SET) {
			expect(resolvePath(formSchema, path).length).toBeGreaterThan(0);
		}
		for (const path of NON_REFERENCE_MODULE_PATH_SET) {
			expect(resolvePath(moduleSchema, path).length).toBeGreaterThan(0);
		}
	});
});

describe("the audit gate fires on a missing classification", () => {
	it("reports `required` when its registry entry is removed", () => {
		// The acceptance proof: drop a known expression-bearing key from
		// the registry projection and the audit names it.
		const withoutRequired = fieldRegistryPaths("text");
		withoutRequired.delete("required");
		expect(
			unclassifiedLeaves(
				textFieldSchema,
				withoutRequired,
				NON_REFERENCE_FIELD_PATH_SET,
			),
		).toEqual(["required"]);
	});

	it("detects a new expression inside inline choices beside the lookup arm", () => {
		const extended = singleSelectFieldSchema.extend({
			optionsSource: z.discriminatedUnion("kind", [
				inlineOptionsSourceSchema.extend({
					options: z.array(
						selectOptionSchema.extend({
							new_expression: expressionSchema,
						}),
					),
				}),
				lookupOptionsSourceSchema,
			]),
		});
		expect(
			unclassifiedLeaves(
				extended,
				fieldRegistryPaths("single_select"),
				NON_REFERENCE_FIELD_PATH_SET,
			),
		).toContain("optionsSource.options[].new_expression");
	});

	it("reports a registry path that resolves nowhere as dead", () => {
		expect(resolvePath(textFieldSchema, "no_such_key")).toEqual([]);
		expect(resolvePath(formSchema, "closeCondition.no_such_key")).toEqual([]);
	});
});

// ── Per-kind projection behavior ──────────────────────────────────

describe("fieldReferenceSlotsFor", () => {
	it("hidden carries calculate but no label/required/hint", () => {
		expect(fieldReferenceSlotsFor("hidden").map((s) => s.slot)).toEqual([
			"relevant",
			"calculate",
			"default_value",
		]);
	});

	it("repeat narrows by mode: count_bound has repeat_count, query_bound has ids_query", () => {
		expect(
			fieldReferenceSlotsFor("repeat", "user_controlled").map((s) => s.slot),
		).toEqual([
			"relevant",
			"label",
			"extended_text",
			"addFirstLabel",
			"addLabel",
		]);
		expect(
			fieldReferenceSlotsFor("repeat", "count_bound").map((s) => s.slot),
		).toEqual([
			"relevant",
			"repeat_count",
			"label",
			"extended_text",
			"addFirstLabel",
			"addLabel",
		]);
		expect(
			fieldReferenceSlotsFor("repeat", "query_bound").map((s) => s.slot),
		).toEqual([
			"relevant",
			"ids_query",
			"label",
			"extended_text",
			"addFirstLabel",
			"addLabel",
		]);
	});

	it("without a mode, repeat reports the umbrella (kind-level) slot set", () => {
		expect(fieldReferenceSlotsFor("repeat").map((s) => s.slot)).toEqual([
			"relevant",
			"repeat_count",
			"ids_query",
			"label",
			"extended_text",
			"addFirstLabel",
			"addLabel",
		]);
	});
});

// ── Slot-path value walker ────────────────────────────────────────

describe("raw slot traversal used by migrations", () => {
	const upper = (s: string) => s.toUpperCase();

	it("rewrites nested object paths and array fan-out paths in place", () => {
		const entity = {
			data_source: { ids_query: "query" },
			optionsSource: {
				kind: "inline",
				options: [{ label: "a" }, { label: "b" }, { label: "" }],
			},
			links: [{ datums: [{ xpath: "x" }, { xpath: "y" }] }],
		};
		expect(rewriteSlotStrings(entity, "data_source.ids_query", upper)).toBe(1);
		expect(entity.data_source.ids_query).toBe("QUERY");
		// Empty strings are skipped — two of three options rewrite.
		expect(
			rewriteSlotStrings(entity, "optionsSource.options[].label", upper),
		).toBe(2);
		expect(entity.optionsSource.options.map((o) => o.label)).toEqual([
			"A",
			"B",
			"",
		]);
		expect(rewriteSlotStrings(entity, "links[].datums[].xpath", upper)).toBe(2);
		expect(entity.links).toEqual([
			{ datums: [{ xpath: "X" }, { xpath: "Y" }] },
		]);
	});

	it("counts only values the rewriter actually changed", () => {
		const entity = { relevant: "stable" };
		expect(rewriteSlotStrings(entity, "relevant", (s) => s)).toBe(0);
		expect(entity.relevant).toBe("stable");
	});

	it("is total over absent and mismatched shapes — zero rewrites, no throw", () => {
		// These raw migration values are not valid stored field ASTs.
		// Missing optional steps and mismatched shapes resolve to no values.
		expect(rewriteSlotStrings({}, "data_source.ids_query", upper)).toBe(0);
		expect(
			rewriteSlotStrings(
				{ data_source: "str" },
				"data_source.ids_query",
				upper,
			),
		).toBe(0);
		expect(
			rewriteSlotStrings({ options: "not-an-array" }, "options[].label", upper),
		).toBe(0);
		expect(rewriteSlotStrings({ relevant: 42 }, "relevant", upper)).toBe(0);
		expect(rewriteSlotStrings(null, "relevant", upper)).toBe(0);
		expect(rewriteSlotStrings(undefined, "relevant", upper)).toBe(0);
	});
});

it("reads and rewrites nested values with exact fan-out indices and preserves false/zero/null", () => {
	const entity = {
		links: [
			{ datums: [{ value: 0 }, { value: false }, { value: null }] },
			{ datums: [{}, { value: "last" }] },
		],
	};
	expect(readSlotValues(entity, "links[].datums[].value")).toEqual([
		{ indices: [0, 0], value: 0 },
		{ indices: [0, 1], value: false },
		{ indices: [0, 2], value: null },
		{ indices: [1, 1], value: "last" },
	]);
	expect(
		rewriteSlotValues(entity, "links[].datums[].value", (value) =>
			value === null ? "cleared" : value,
		),
	).toBe(1);
	expect(entity).toEqual({
		links: [
			{ datums: [{ value: 0 }, { value: false }, { value: "cleared" }] },
			{ datums: [{}, { value: "last" }] },
		],
	});
});
