// lib/domain/caseTypes.ts
//
// Shared utilities for reasoning about CaseType records. Lives in
// lib/domain/ because the rules are part of the domain contract
// (which case types a module can write to), not UI policy.

import { partAnswer } from "./answers";
import type { CaseProperty, CaseType } from "./blueprint";
import type { CasePropertyDataType } from "./casePropertyTypes";
import type { FieldKind } from "./fields";
import type { FormType } from "./forms";
import { projectProseTemplate } from "./prose";
import type { ReferenceNamesDoc } from "./referenceNames";
import {
	STANDARD_CASE_LIST_PROPERTIES,
	standardCasePropertyDisplayLabel,
} from "./standardCaseProperties";

// Writer checks and case-list columns ask for one declaration at a time.
// Keep the first match even in an invalid catalog with duplicate names.
// Positions work for both full declarations and the order plan's narrower rows.
// Inference builds a fresh catalog for a pass and never edits it, so its
// open arrays can share the indexes during that derivation only.
const firstPositionByName = partAnswer(
	"case declarations by name",
	(rows: readonly { readonly name: string }[]) => {
		const first = new Map<string, number>();
		for (const [position, row] of rows.entries()) {
			const name = row.name;
			if (!first.has(name)) first.set(name, position);
		}
		return first;
	},
	{ heldWhileDeriving: true },
);

export function caseDeclarationNamed<T extends { readonly name: string }>(
	rows: readonly T[] | null | undefined,
	name: string,
): T | undefined {
	if (!rows?.length) return undefined;
	const position = firstPositionByName(rows).get(name);
	return position === undefined ? undefined : rows[position];
}

export function caseTypeIn(
	caseTypes: readonly CaseType[] | null | undefined,
	caseType: string,
): CaseType | undefined {
	return caseDeclarationNamed(caseTypes, caseType);
}

export function casePropertyOf(
	type: CaseType,
	property: string,
): CaseProperty | undefined {
	return caseDeclarationNamed(type.properties, property);
}

export function casePropertyIn(
	caseTypes: readonly CaseType[] | null | undefined,
	caseType: string,
	property: string,
): CaseProperty | undefined {
	const type = caseTypeIn(caseTypes, caseType);
	return type && casePropertyOf(type, property);
}

/**
 * The case-property `data_type` a field of the given kind writes.
 *
 * **The kind→data_type mapping table is locked here** — the single
 * source every surface that relates a field kind to a property data
 * type consults: the validator's writer/declaration agreement rule
 * (`lib/commcare/validator/rules/fieldKindMatchesPropertyType.ts`)
 * and the reducer-side catalog sync
 * (`lib/doc/mutations/fields.ts::ensureCatalogProperty`). Adding a new
 * field kind whose semantic data type isn't already covered cascades
 * to this table; no other surface may hold a parallel mapping.
 *
 * Returns `undefined` for kinds that don't pin a value type. A Hidden
 * Value's answer takes the type inferred for its value
 * (`expression/inference.ts`), held to a property it is saved to by
 * `HIDDEN_VALUE_WRITER_TYPE_MISMATCH` rather than by this table. A
 * capture's answer is a file name, never a case value: an operation saves
 * a link to the file through the `capture-link` term, which is text. The
 * structural and display kinds have no answer to save at all.
 * `barcode` and `secret`
 * map to `text` because they're text-shaped at the wire layer despite
 * carrying a separate authoring kind; coercion paths (e.g. `text`
 * field → `int` property) are deliberately not expressed.
 */
export function caseDataTypeForFieldKind(
	kind: FieldKind,
): CasePropertyDataType | undefined {
	switch (kind) {
		case "label":
		case "text":
		case "barcode":
		case "secret":
			// Text-shaped wire type — barcodes scan as plain strings;
			// secrets serialize as `xsd:string` like text. Both write to
			// a `text` case property without coercion.
			return "text";
		case "int":
			return "int";
		case "decimal":
			return "decimal";
		case "date":
			return "date";
		case "datetime":
			return "datetime";
		case "time":
			return "time";
		case "single_select":
			return "single_select";
		case "multi_select":
			return "multi_select";
		case "geopoint":
			return "geopoint";
		case "case_change":
		case "connect_activity":
		case "hidden":
		case "group":
		case "repeat":
		case "section":
		case "image":
		case "audio":
		case "video":
		case "signature":
		case "file":
			// Hidden and capture values do not pin a scalar data type here;
			// structural/display kinds have no case-write destination.
			return undefined;
		default: {
			// Exhaustiveness assertion — adding a new `FieldKind` without
			// a parallel arm here is a compile-time error. The runtime
			// branch defends untyped boundaries that bypass the type
			// system (e.g. a corrupted persisted document with an unknown
			// kind string): an unknown kind pins no data type, so it must
			// report `undefined` — returning the raw kind would launder it
			// into the catalog as a `data_type` outside the union.
			const _exhaustive: never = kind;
			void _exhaustive;
			return undefined;
		}
	}
}

/** A Basic follow-up can name the question itself when updating a text
 * column. Numbers and calendar answers are bounded and have no padding.
 * Selections and coordinates still go through the text guard where the
 * column has one. Text and single choices already fit it without a cast. */
export function basicScalarAnswer(kind: FieldKind | undefined) {
	switch (kind) {
		case "int":
		case "decimal":
		case "date":
		case "time":
			return "direct" as const;
		case "multi_select":
		case "geopoint":
			return "guarded" as const;
		default:
			return undefined;
	}
}

/**
 * Returns the case type names a module can write to: its own primary
 * case type plus any child types that declare the module's type as
 * their `parent_type`. Used by both the inspect panel's case-property
 * dropdown and any other UI that needs to reason about writable
 * destinations for a field.
 *
 * A module with no configured `caseType` has nothing to write to —
 * the result is always an empty array in that case.
 */
export function getModuleCaseTypes(
	caseType: string | undefined,
	caseTypes: CaseType[],
): string[] {
	if (!caseType) return [];
	const result = [caseType];
	for (const ct of caseTypes) {
		if (ct.parent_type === caseType) result.push(ct.name);
	}
	return result;
}

/** A case type reachable for READING from a form, with the parent-index hop
 *  count that addresses it on the wire (`depth` 0 = the form's own loaded case,
 *  1 = its parent, 2 = grandparent, …). */
export interface ReachableCaseType {
	name: string;
	depth: number;
	properties: CaseProperty[];
}

/**
 * The case types a form can READ via a hashtag reference: its own case type
 * (`depth` 0, the single case loaded at form entry) plus its ancestor chain
 * walked through `parent_type` (`depth` 1, 2, …). This is the dual of
 * `getModuleCaseTypes` — that one is write destinations (own + children); this
 * one is readable sources (own + ancestors). They differ because a form loads
 * exactly one case and can only reach UP the case index to ancestors at
 * runtime; a child case is created fresh and never loaded, so it is a write
 * target but not a readable source.
 *
 * `depth` is the load-bearing output: the wire emitter turns a typed
 * `form-case` reference into a walk of `depth` index hops, each under the index
 * the app links that type to its parent by
 * (`lib/commcare/caseTypeDepths.ts::caseTypeHopMap`), then `/<prop>`.
 * Ordered own-first; cycle-guarded against malformed
 * `parent_type` chains. An undeclared own type still appears at depth 0 (with
 * no properties) so its namespace is recognized even before properties exist.
 */
export function reachableCaseTypes(
	caseType: string | undefined,
	caseTypes: readonly CaseType[],
): ReachableCaseType[] {
	if (!caseType) return [];
	const byName = new Map(caseTypes.map((ct) => [ct.name, ct]));
	const result: ReachableCaseType[] = [];
	const seen = new Set<string>();
	let current: string | undefined = caseType;
	let depth = 0;
	while (current && !seen.has(current)) {
		seen.add(current);
		const ct = byName.get(current);
		result.push({ name: current, depth, properties: ct?.properties ?? [] });
		current = ct?.parent_type;
		depth++;
	}
	return result;
}

/**
 * A form's readable case-type index: case-type name → its parent-index `depth`
 * (0 = the form's own loaded case) and the addressable property metadata for
 * that type. Built once from `reachableCaseTypes` by the lint-context builder
 * and the deep validator; consumed by the validator accept-set helper, the
 * reference provider, and the XPath autocomplete. Carrying the label here lets
 * the autocomplete show a human-readable `detail` without a second lookup.
 */
export type ReachableCaseTypeIndex = Map<
	string,
	{ depth: number; properties: Map<string, { label?: string }> }
>;

/** Build the form-readable catalog from declared properties and the system
 * values every case carries. Form-type narrowing still decides whether a case
 * exists at this point. Declared labels retain precedence over default labels.
 * `doc` resolves worker-property references in authored catalog labels. */
export function toReachableIndex(
	reachable: ReachableCaseType[],
	doc: ReferenceNamesDoc,
): ReachableCaseTypeIndex {
	const index: ReachableCaseTypeIndex = new Map();
	for (const t of reachable) {
		const properties = new Map(
			t.properties.map((p) => [
				p.name,
				{ label: projectProseTemplate(p.label, doc).text },
			]),
		);
		for (const property of STANDARD_CASE_LIST_PROPERTIES) {
			if (!properties.has(property))
				properties.set(property, {
					label: standardCasePropertyDisplayLabel(property),
				});
		}
		index.set(t.name, { depth: t.depth, properties });
	}
	return index;
}

/**
 * The accept structure for a form's readable case references: each addressable
 * case-type name → the set of property names allowed on it. This is the single
 * home of the form-type-narrowing rule, so the validator, the inline linter,
 * and the autocomplete can never disagree on which `#<type>/<prop>` refs are
 * live (the "offer it, then reject it" bug that splitting the rule would cause).
 *
 * The accept set narrows by the form's case behavior:
 *   - `registration` creates its own case, so that case doesn't exist at
 *     form-init — only the form-allocated `case_id` resolves, and ancestor
 *     reads aren't permitted on a create form (the same policy the
 *     `CASE_HASHTAG_ON_CREATE_FORM` rule enforces). Just the own type's
 *     `case_id`.
 *   - `survey` loads no case at all (its suite entry declares no `case_id`
 *     datum), so every `#<type>/<prop>` would resolve against an empty
 *     `session/data/case_id` — always-empty, silently. A survey accepts NO
 *     case refs, even when it sits in a module that has a case type.
 *   - `followup` / `close` load the case, so each reachable type exposes its
 *     full property set.
 *
 * An empty index (a form whose module has no case type) yields an empty map
 * regardless of form type.
 *
 * `scope` is WHERE the expression runs. `"form"` (the default) is a field's
 * slot inside the open form instance, narrowed as above. `"session"` is an
 * after-submit link's condition or carried value, which CommCare evaluates
 * after the form has closed: by then a registration form's new case EXISTS
 * and the entry's create datum names it, so the session scope reads every
 * reachable type's full property set on a registration form too. A survey
 * still loads no case and accepts none.
 */
export type CaseRefScope = "form" | "session";

export function caseRefAcceptMap(
	index: ReachableCaseTypeIndex,
	formType: FormType,
	scope: CaseRefScope = "form",
): Map<string, Set<string>> {
	const accept = new Map<string, Set<string>>();
	if (index.size === 0 || formType === "survey") return accept;
	if (formType === "registration" && scope === "form") {
		for (const [name, { depth }] of index) {
			if (depth === 0) {
				accept.set(name, new Set(["case_id"]));
				break;
			}
		}
		return accept;
	}
	for (const [name, { properties }] of index) {
		accept.set(name, new Set(properties.keys()));
	}
	return accept;
}
