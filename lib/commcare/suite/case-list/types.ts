// lib/commcare/suite/case-list/types.ts
//
// Shared structural types for the case-list detail emitter stack.
// Two orchestrators (`shortDetail.ts`, `longDetail.ts`) walk the list's
// fields and dispatch per-`Column` slots through
// `columns.ts`; the per-column sort-directive lookup map is built once
// by `sortKeys.ts::planSortNodes` and threaded through the context.
// Keeping the cross-module shapes here lets each emitter import only
// the type it needs without circling back through the orchestrator.
//
// Two orthogonal axes drive per-emit divergence:
//
//   - `DetailKind = "short" | "long"` — picks between CCHQ's two
//     detail surfaces. Short is the case-list / search-results
//     screen; long is the case-detail confirm screen.
//
//   - `DetailTarget = "case" | "search"` — picks between the two
//     wire ids a single `caseListConfig` projects onto. CCHQ
//     authors a separate "search results" detail block alongside
//     the case-list detail block; Nova's principle is "one case
//     list, two wire ids" — the same `caseListConfig` projects
//     onto both. The wire ids differ on three load-bearing slots
//     (`<detail id>`, locale-id substring, calc-xpath instance
//     reference) — every other byte is identical.

import type { WireElementContext } from "@/lib/commcare/elementBuilders";
import type { LookupWireNaming } from "@/lib/commcare/lookup/naming";
import type { InstanceDecl } from "@/lib/commcare/xpath/wire/instances";
import type {
	BlueprintDoc,
	CaseListConfig,
	CaseProperty,
	CaseTileLayout,
	CaseType,
	Column,
	ImageMapEntry,
	ReferenceNamesDoc,
	Uuid,
	WireStringSource,
} from "@/lib/domain";
import type { CaseImageView } from "@/lib/domain/caseImageFiles";
import type { ModuleExpressionContexts } from "../../expressionContext";
import type { AssetManifest } from "../../multimedia/assetWirePath";
import type { ColumnFieldWordOf } from "../../wireIdentity";
import type { WireTermBindings } from "../../xpath/wire/fromExpression";
import type { ResolvedSortDirective } from "./sortKeys";

export interface CaseImageLocale {
	readonly columnUuid: Uuid;
	readonly rowUuid: Uuid;
	readonly view: CaseImageView;
	readonly entry: ImageMapEntry;
}

/**
 * The two-component result every emitter at this layer hands back.
 * `xml` is the literal suite-XML fragment (a fully-formed `<field>`
 * block, or a complete `<detail>` block at the top level).
 * `strings` collects the per-detail locale-id → display-string
 * pairs the caller writes into `app_strings.txt`. The detail
 * title is registered once by the compiler under cchq.case; Core requires
 * an actual app-string mapping for that id.
 */
export interface CaseListEmission {
	readonly xml: string;
	readonly instances: readonly InstanceDecl[];
	readonly strings: Record<string, string>;
	/** Locale id -> semantic source slot. The compiler resolves these links
	 * independently for every configured app language; unlinked values are
	 * language-neutral wire strings and repeat unchanged. */
	readonly translationUnits: Record<string, WireStringSource>;
}

/**
 * Discriminator selecting which CCHQ detail surface a `<field>`
 * is being composed for. Three things diverge between the two
 * surfaces in CCHQ's wire shape:
 *
 *   - **Locale-id substring.** Short-detail headers register
 *     under `m{n}.case_short.case_<field>_<i>.header`; long-detail
 *     headers register under `m{n}.case_long.case_<field>_<i>.header`.
 *     The substring matches CCHQ's
 *     `commcare-hq/corehq/apps/app_manager/id_strings.py::detail_column_header_locale`
 *     `@pattern('m%d.%s.%s_%s_%d.header')` decorator with
 *     `detail_type` set to `case_short` / `case_long` per the
 *     `commcare-hq/corehq/apps/app_manager/id_strings.py::detail`
 *     helper.
 *
 *   - **`<sort>` block presence.** Short detail emits `<sort>`
 *     blocks for every column that carries `column.sort`. Long
 *     detail emits NO `<sort>` blocks for the non-nodeset case —
 *     CCHQ's
 *     `commcare-hq/corehq/apps/app_manager/detail_screen.py::FormattedDetailColumn.sort_node`
 *     short-circuits when `self.detail.display != 'short'` unless
 *     the column rides on a related-case-tab nodeset. The canonical
 *     fixture
 *     `commcare-hq/corehq/apps/app_manager/tests/data/suite/multi-sort.xml::<detail id="m0_case_long">`
 *     confirms zero `<sort>` blocks despite a multi-key sort active
 *     on the parent module's short detail.
 *
 *   - **Phone template `form` attribute.** CCHQ's
 *     `commcare-hq/corehq/apps/app_manager/detail_screen.py::Phone.template_form`
 *     returns `'phone'` only on the long detail. The short
 *     detail's phone column emits a bare `<template>`; the long
 *     detail's phone column emits `<template form="phone">`,
 *     verified at
 *     `commcare-hq/corehq/apps/app_manager/tests/data/suite/normal-suite.xml::<detail id="m0_case_long">`
 *     where the phone field's `<template>` carries `form="phone"`.
 */
export type DetailKind = "short" | "long";

/**
 * Detail-target discriminator. Selects between the two wire ids
 * a single `caseListConfig` projects onto:
 *
 *   - `"case"` — the local case-list detail block. Wire id pattern
 *     `m{N}_case_<short|long>`; locale-id substring `case_<short|long>`;
 *     calc-xpath cross-case lookups reference `instance('casedb')`.
 *
 *   - `"search"` — the search-results detail block. Wire id
 *     pattern `m{N}_search_<short|long>`; locale-id substring
 *     `search_<short|long>`; calc-xpath cross-case lookups
 *     reference `instance('results')` instead of `instance('casedb')`.
 *     The `instance('casedb')/casedb/case[...]` shape rewrites to
 *     `instance('results')/results/case[...]`. Verified against
 *     `commcare-hq/corehq/apps/app_manager/tests/data/suite/search_command_detail.xml::detail[@id='m0_search_short']`'s
 *     parent-relation field, which carries the rewritten root.
 *
 * The orchestrator emits the search variant only when the parent
 * module has `caseSearchConfig`; case-only modules emit just the
 * case variant (the existing default). The target axis is
 * orthogonal to `DetailKind` — every (target × kind) pair is a
 * valid combination, and the four wire ids
 * (`m{N}_case_short` / `m{N}_search_short` / `m{N}_case_long` /
 * `m{N}_search_long`) all live alongside each other when both
 * configs are authored.
 */
export type DetailTarget = "case" | "search";

/**
 * Per-emit invocation context. The orchestrator constructs one
 * instance per module-detail pair and forwards it through every
 * per-column call so individual emitters never need to know the
 * parent module's index or which detail surface they're
 * composing for.
 *
 *   - `moduleIndex` — 0-based index of the module in
 *     `doc.moduleOrder`. Composes the surrounding `<detail>` block
 *     id (`m{moduleIndex}_<target>_<short|long>`) per CCHQ's
 *     `commcare-hq/corehq/apps/app_manager/id_strings.py::detail`
 *     helper, and feeds the per-column header-locale composer.
 *
 *   - `sortByUuid` — resolved sort directives keyed by
 *     `column.uuid`, one for every field that keeps a sort key. Built
 *     once per module from the order plan by `sortKeys.ts::planSortNodes`
 *     and threaded through here.
 *     Per-column emitters look up their directive in O(1) without
 *     walking the array. Long detail's emitter ignores the map per
 *     the `DetailKind`-described divergence above; passing it
 *     uniformly keeps the context shape symmetric across surfaces.
 *
 *   - `detailKind` — selects between the two surfaces' divergent
 *     emission behaviors (short vs long).
 *
 *   - `target` — selects between the two wire ids the same
 *     `caseListConfig` projects onto (case vs search). Search-target
 *     emission rewrites calc-xpath cross-case lookups from
 *     `instance('casedb')` to `instance('results')`.
 */
export interface CaseListEmitContext {
	readonly searchResultModule?: import("@/lib/domain").Module;
	/** A resolved, long-only Search calculation for the two Detail projections. */
	readonly resultDetailText?: (
		column: Extract<Column, { kind: "calculated" }>,
	) => import("./resultDetailText").ResultDetailTextWire | undefined;
	readonly detailBindings?: WireTermBindings;
	/** Whether the list's faster loading is on, which each field's load
	 *  behavior reads (`optimizations.ts`). */
	readonly optimizations?: boolean;
	/** Prints contribute their reads to the detail's owning scope. */
	readonly wire: WireElementContext;
	readonly moduleIndex: number;
	readonly sortByUuid: ReadonlyMap<Uuid, ResolvedSortDirective>;
	readonly detailKind: DetailKind;
	readonly target: DetailTarget;
	/**
	 * Where the case-target detail's rows come from. A menu whose forms read
	 * the search lists the results of its own search (`results:inline`) rather than
	 * the device casedb, so its relation walks root there too
	 * (`test_suite_inline_search.py::test_inline_search_multi_select`
	 * pins `instance('results:inline')/results/case[...]`). Absent means
	 * the device casedb.
	 */
	readonly caseSource?: "casedb" | `results:${string}`;
	/** Effective property catalog for the module's case type. Plain select
	 * columns derive worker-facing option labels from this metadata; other plain
	 * fields remain raw. */
	readonly caseProperties: readonly CaseProperty[];
	/** Owning module's case type identifies catalog option translation units. */
	readonly caseType: string;
	/** The effective catalog of every case type, where a column read through a
	 *  relation finds the property it shows and its options' units. */
	readonly caseTypes: readonly CaseType[];
	/** Owning document used to resolve UUID-backed option-label prose. Wire
	 * emission fails closed if an authored label identity does not resolve. */
	readonly proseDoc: ReferenceNamesDoc;
	/** The entry point id a case list icon's action prints
	 *  (`listIconAction.ts::listIconEndpointId`). The short detail supplies it. */
	readonly listIconEndpointId?: (entryPointUuid: Uuid) => string;
	/**
	 * The case list's tile layout, when it has one. Present only on the
	 * SHORT detail, where a placed column emits its
	 * `<style><grid/></style>`; the long detail is a plain field list
	 * whatever the case list does. Absent means the ordinary row layout,
	 * and columns keep any stored cells without emitting them.
	 */
	readonly tileLayout?: CaseTileLayout;
	readonly detailTile?: CaseListConfig["detailTile"];
	/** The actual owning column slot supplies every expression fact. */
	readonly expressions: ModuleExpressionContexts;
	/**
	 * Resolved media manifest, for image-map columns to resolve their
	 * per-value `MediaAssetId` → `jr://file/...` path. `undefined` when media
	 * emission is off — image-map columns then degrade to plain (raw
	 * value) columns.
	 */
	readonly assets?: AssetManifest;
	readonly imageMappingLocales?: Map<string, CaseImageLocale>;
	/** One local-to-HQ enum locale stem per choice column and screen. */
	readonly optionLocaleStems?: Map<string, string>;
	/** HQ derives an enum's locale from the stored calculation, even
	 * when the worker's Search screen evaluates a different expression. */
	readonly calculationDoc?: BlueprintDoc;
	/**
	 * Lookup wire naming from the validated definitions snapshot. Present
	 * only on the local-CCZ path; lookup carriers in calculated columns
	 * lower through it.
	 */
	readonly lookupNaming?: LookupWireNaming;
	/**
	 * The word the archive's target keeps each column's property under on each
	 * screen (`WireIdentity.columnFieldWord`), which the column's app string
	 * ids are named by. Absent where the target holds none.
	 */
	readonly columnFieldWord?: ColumnFieldWordOf;
}
