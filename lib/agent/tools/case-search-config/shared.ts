/**
 * Shared input schemas + snapshot helper for the case-search-config
 * SA tools. The config carries two clusters — display labels and the
 * advanced cluster (`excludedOwnerIds`, what the menu opens on, and
 * whether its forms read the search); each has its own
 * wholesale-replace tool (`setCaseSearchDisplay` /
 * `setCaseSearchAdvanced`).
 *
 * Wholesale-with-`null`-clears: every cluster field is required-and-
 * nullable on the SA boundary; `null` clears, non-null sets. Mirrors
 * `setCaseListFilter`. Removes the absent-vs-null ambiguity — a
 * wholesale replace states every slot of its cluster deliberately, so
 * nothing rides on what the model happened to omit.
 *
 * Cross-cluster preservation runs through `pickAdvancedCluster` /
 * `pickDisplayCluster`: each tool harvests the OTHER cluster's slots
 * via `snapshotCaseSearchConfig` and layers the input over them.
 * Both pickers and the SA-boundary schemas key off the same slot
 * tuples (`DISPLAY_SLOT_NAMES` / `ADVANCED_SLOT_NAMES`); two compile-
 * time partition checks make a stray schema slot or overlapping
 * cluster placement fail the build rather than silently drop on patch.
 *
 * The advanced cluster's `excludedOwnerIds` slot translates at suite-
 * XML emission to CCHQ's wire token `commcare_blacklisted_owner_ids`
 * (lifted from `CASE_SEARCH_BLACKLISTED_OWNER_ID_KEY`). Authoring
 * vocabulary stays Nova-side; the wire token is CCHQ-controlled.
 *
 * `searchInputs` lives on `caseListConfig.searchInputs` (one source
 * across both screens), so case-search-config tools intentionally do
 * NOT carry a `searchInputs` slot — the SA edits search inputs
 * through the existing case-list-config tool family.
 */

import { z } from "zod";
import {
	type CaseSearchConfig,
	caseSearchConfigHasAuthoredSettings,
	isOwnerOnlyCaseSearchConfig,
	type Module,
	type OrdinaryCaseSearchConfig,
	type OwnerOnlyCaseSearchConfig,
	SEARCH_WORKFLOWS,
	type SearchWorkflow,
} from "@/lib/domain";
import {
	conditionSchema,
	type Expression,
	expressionReadsCaseData,
	valueSchema,
} from "@/lib/domain/expression";
import { searchRequestOrderSchema } from "@/lib/domain/modules";

const predicateInputSchema = conditionSchema as z.ZodType<Expression>;
const valueExpressionInputSchema = valueSchema as z.ZodType<Expression>;

// ── Cluster slot tuples — source of truth ───────────────────────────

export const DISPLAY_SLOT_NAMES = [
	"searchScreenTitle",
	"searchScreenSubtitle",
	"searchButtonDisplayCondition",
] as const;

/**
 * The advanced cluster's slots as the SA states them. `searchWorkflow` is
 * stored as `workflow`, where search first is the absent value; the other
 * two are stored under their own names (`ADVANCED_CONFIG_KEYS`).
 */
export const ADVANCED_SLOT_NAMES = [
	"requestOrder",
	"relatedRecordIdProperty",
	"relatedRecords",
	"excludedOwnerIds",
	"searchWorkflow",
	"formsReadSearch",
	"searchOnClear",
	"resultRecordTypes",
] as const;

/** The stored `caseSearchConfig` keys the advanced cluster owns. */
export const ADVANCED_CONFIG_KEYS = [
	"requestOrder",
	"relatedRecordIdProperty",
	"relatedRecords",
	"excludedOwnerIds",
	"workflow",
	"formsReadSearch",
	"inactiveFormsReadSearch",
	"searchOnClear",
] as const;

/** Edited through their own operations, independently of display and worker settings. */
export const INTERNAL_SLOT_NAMES = [
	"searchActionEnabled",
	"projectSearch",
	"resultRecordTypes",
] as const;

export type DisplaySlotName = (typeof DISPLAY_SLOT_NAMES)[number];
export type AdvancedSlotName = (typeof ADVANCED_SLOT_NAMES)[number];
type AdvancedConfigKey = (typeof ADVANCED_CONFIG_KEYS)[number];
type InternalSlotName = (typeof INTERNAL_SLOT_NAMES)[number];
type CaseSearchConfigKey =
	| keyof OrdinaryCaseSearchConfig
	| keyof OwnerOnlyCaseSearchConfig;

// Partition exhaustiveness — every `CaseSearchConfig` key must land
// in exactly one tuple, so a new schema slot without a home fails to
// compile.
type _ClusterPartitionExhaustive = [CaseSearchConfigKey] extends [
	DisplaySlotName | AdvancedConfigKey | InternalSlotName,
]
	? [DisplaySlotName | AdvancedConfigKey | InternalSlotName] extends [
			CaseSearchConfigKey,
		]
		? true
		: never
	: never;
const _exhaustive: _ClusterPartitionExhaustive = true;
void _exhaustive;

// Partition disjointness — a slot must live in exactly one cluster
// so neither picker strips it.
type _ClusterPartitionDisjoint =
	Extract<DisplaySlotName, AdvancedConfigKey> extends never ? true : never;
const _disjoint: _ClusterPartitionDisjoint = true;
void _disjoint;

// ── Cross-cluster preservation pickers ──────────────────────────────
//
// Each tool replaces its own cluster and preserves the other byte-
// identically. The pickers harvest only non-undefined slots so cleared
// slots stay TRULY absent — downstream consumers check `key in config`,
// and an explicit `undefined` would flip that check to `true` and
// persist a slot the user cleared.

/**
 * Pick the advanced cluster off an existing config. Used by
 * `setCaseSearchDisplay` to preserve advanced slots while it
 * rebuilds the display cluster.
 */
export function pickAdvancedCluster(
	config: CaseSearchConfig | undefined,
): Partial<Pick<OrdinaryCaseSearchConfig, AdvancedConfigKey>> {
	if (config === undefined) return {};
	if (isOwnerOnlyCaseSearchConfig(config)) {
		return { excludedOwnerIds: config.excludedOwnerIds };
	}
	return pickClusterSlots(config, ADVANCED_CONFIG_KEYS);
}

/**
 * Pick the display cluster off an existing config. Used by
 * `setCaseSearchAdvanced` to preserve display slots while it
 * rebuilds the advanced cluster.
 */
export function pickDisplayCluster(
	config: CaseSearchConfig | undefined,
): Partial<Pick<OrdinaryCaseSearchConfig, DisplaySlotName>> {
	if (config === undefined || isOwnerOnlyCaseSearchConfig(config)) return {};
	return pickClusterSlots(config, DISPLAY_SLOT_NAMES);
}

/** Preserve the owner-only no-Search provenance across SA cluster edits. */
export function pickSearchActionIntent(config: CaseSearchConfig | undefined): {
	readonly searchActionEnabled?: false;
} {
	return isOwnerOnlyCaseSearchConfig(config)
		? { searchActionEnabled: false }
		: {};
}

/** Preserve project and imported result settings across display and advanced edits. */
export function pickSearchDestinationSettings(
	config: CaseSearchConfig | undefined,
): Partial<
	Pick<OrdinaryCaseSearchConfig, "projectSearch" | "resultRecordTypes">
> {
	if (config === undefined || isOwnerOnlyCaseSearchConfig(config)) return {};
	return pickClusterSlots(config, ["projectSearch", "resultRecordTypes"]);
}

/**
 * Copy the named non-undefined slots from `config`. Skipping
 * undefined values is what keeps cleared slots truly absent rather
 * than leaking through as `key: undefined`.
 */
function pickClusterSlots<K extends keyof OrdinaryCaseSearchConfig>(
	config: OrdinaryCaseSearchConfig | undefined,
	slots: readonly K[],
): Partial<Pick<OrdinaryCaseSearchConfig, K>> {
	const out: Partial<Pick<OrdinaryCaseSearchConfig, K>> = {};
	if (config === undefined) return out;
	for (const slot of slots) {
		const value = config[slot];
		if (value !== undefined) {
			out[slot] = value;
		}
	}
	return out;
}

// ── Patch-projection helper for SA-input layering ───────────────────

/**
 * The SA-boundary input shape — every slot required-and-nullable.
 * `NonNullable<CaseSearchConfig[P]>` strips the schema's `optional()`
 * `undefined` so an `undefined` input can't smuggle past the
 * `value !== null` filter and break `pickClusterSlots`'s "cleared
 * slots are truly absent" contract. The SA-boundary schemas use
 * `.nullable()`, so this tightened shape matches what callers pass.
 */
export type ClusterPatchInput<K extends keyof OrdinaryCaseSearchConfig> = {
	readonly [P in K]: NonNullable<OrdinaryCaseSearchConfig[P]> | null;
};

/**
 * Project an SA-input batch into a cluster-shaped patch. Iterates
 * `slots` so the slot list lives in one place; `null` inputs skip
 * the write so the returned keys reflect only what the SA set.
 */
export function applyClusterPatch<K extends keyof OrdinaryCaseSearchConfig>(
	input: ClusterPatchInput<K>,
	slots: readonly K[],
): Partial<Pick<OrdinaryCaseSearchConfig, K>> {
	const out: Partial<Pick<OrdinaryCaseSearchConfig, K>> = {};
	for (const slot of slots) {
		const value = input[slot];
		if (value !== null) {
			out[slot] = value;
		}
	}
	return out;
}

/**
 * Surface the slot names the SA actually set — every slot in
 * `slots` whose input is non-null. Iterating the same tuple keeps
 * this projection's emit set in lockstep with `applyClusterPatch`'s
 * by construction.
 */
export function slotsSetByInput<K extends keyof OrdinaryCaseSearchConfig>(
	input: ClusterPatchInput<K>,
	slots: readonly K[],
): readonly K[] {
	return slots.filter((slot) => input[slot] !== null);
}

// ── Input schemas — advanced cluster ────────────────────────────────

const globallyResolvedOwnerExpressionSchema =
	valueExpressionInputSchema.superRefine((expression, ctx) => {
		if (!expressionReadsCaseData(expression)) return;
		ctx.addIssue({
			code: "custom",
			message:
				"Assigned-case exclusions are resolved before a case is selected, so they cannot read case properties or relationships. Use a fixed owner-id list, a current-user/session value, a Search answer, or a calculation over those values.",
		});
	});

/**
 * The search-button display condition evaluates on the case list /
 * search screen, before any case is selected — the same global context
 * the assigned-case exclusion resolves in. A case-property or
 * relationship read there has no row to read: the emitted wire XPath
 * resolves blank and the predicate silently collapses, so the boundary
 * rejects the shape with the honest alternatives instead of letting
 * the gate (or the runtime) break the news.
 */
const globallyResolvedDisplayConditionSchema = predicateInputSchema.superRefine(
	(condition, ctx) => {
		if (!expressionReadsCaseData(condition)) return;
		ctx.addIssue({
			code: "custom",
			message:
				"The search-button display condition is evaluated before a case is selected, so it cannot read case properties or relationships. Compose it from fixed values and today's date, or from current-user, session or lookup-table values the case list already reads (its filter or owner rule reads them, or every form that shows the list returns to it after submit); to filter which cases appear, use the case list filter or a search input instead.",
		});
	},
);

/** What the menu opens on, as the SA states it; `searchFirst` is stored as
 * an absent `workflow` (`lib/domain/modules.ts::searchWorkflow`). */
export const searchWorkflowInputSchema = z.enum(SEARCH_WORKFLOWS);

/** The sentence `searchWorkflow`'s description ends with: what a search
 * with nothing to fill in shows under search first. */
const SEARCH_WITH_NOTHING_TO_FILL_IN =
	"Under searchFirst, a search with nothing to fill in shows a Search screen holding only its button.";

export const SEARCH_WORKFLOW_DESCRIPTION = `What the menu opens on. searchFirst opens on Search in Web Apps, and Results then show what the search finds; Android opens the case list first, with Search from it. skipToResults opens on the cases the search finds with the Search fields' starting values, which workers can search again to narrow, in Web Apps; Android opens the case list first. listFirst opens on the case list with Search from it, and only an app that runs only on Android can use it. listFirstWithDefaultResults also requests default results for the Search action when published. Android opens its fields and waits for the worker to submit either list-first search. ${SEARCH_WITH_NOTHING_TO_FILL_IN}`;

export const formsReadSearchInputSchema = z.literal(true).nullable();

export const FORMS_READ_SEARCH_DESCRIPTION =
	"true runs Search in Basic entries that select records from this menu. A follow-up on that route can read #search/<name> and the results. Advanced forms select cases from the worker's device, even when their menu saves this setting for other routes. Ordinary registration and survey forms can stay in the menu and open directly when their entries select no records. Use it with searchFirst or skipToResults in Web Apps. Search button display conditions and previous after submit are unavailable with this setting. null turns it off.";

/** The stored `workflow` for what the SA chose: search first is absent. */
export function storedSearchWorkflow(
	workflow: SearchWorkflow,
): OrdinaryCaseSearchConfig["workflow"] {
	return workflow === "searchFirst" ? undefined : workflow;
}

/**
 * SA boundary shape for `setCaseSearchAdvanced`. The module UUID address is
 * omitted from this body schema so the tool can compose it once at the outer
 * input boundary.
 */
export const setCaseSearchAdvancedBodySchema = z.strictObject({
	resultRecordTypes: z
		.literal("primary-only")
		.nullable()
		.optional()
		.describe(
			"For a standalone Search, offer only the menu's main record type while still requesting the additional types. Use null to offer every type on the menu. Omit to keep the setting.",
		),
	requestOrder: searchRequestOrderSchema
		.nullable()
		.optional()
		.describe(
			"The properties, comparisons and directions to use when the server selects the first matches. This dedicated setting needs advanced case search. Omit to keep it or use null to clear.",
		),
	relatedRecords: z
		.enum(["hierarchy", "details"])
		.nullable()
		.optional()
		.describe(
			"Include the entire related hierarchy, or the related records used by details. Clearing follows the displayed information.",
		),
	relatedRecordIdProperty: z
		.string()
		.min(1)
		.nullable()
		.optional()
		.describe(
			"Property on each match holding the ID of another record its forms can read. Clearing removes the extra record.",
		),
	excludedOwnerIds: globallyResolvedOwnerExpressionSchema
		.nullable()
		.describe(
			"Expression producing a space-separated list of owner ids whose cases are excluded from Results on every list path, or `null` to clear. It may use fixed values, current-user/session values, Search answers, and pure calculations over those values; it cannot read a case property or relationship because it resolves before a case is selected. Rare in practice; pass `null` unless the author has a known set of owner ids to exclude.",
		),
	searchWorkflow: searchWorkflowInputSchema.describe(
		SEARCH_WORKFLOW_DESCRIPTION,
	),
	searchOnClear: z
		.literal(true)
		.nullable()
		.optional()
		.describe(
			"Set true to search again when a worker clears Search on a desktop Web Apps screen. Smaller screens and Android keep manual search. Null turns it off. Omit to keep the current setting.",
		),
	formsReadSearch: z
		.union([formsReadSearchInputSchema, z.literal("keep")])
		.describe(
			`${FORMS_READ_SEARCH_DESCRIPTION} Use keep to retain the saved choice. A menu opening on the case list keeps it for a later switch to Search first or Results first.`,
		),
});

// ── Input schemas — display cluster ─────────────────────────────────

/**
 * SA boundary shape for `setCaseSearchDisplay`. Three fields cover
 * the search-screen labels and the search-button display predicate. The
 * search button's own text is not authored: it reads "Search All Cases"
 * in every language.
 * Required-and-nullable on every slot: the wholesale replace states
 * each one deliberately (null = cleared), never by omission.
 */
export const setCaseSearchDisplayBodySchema = z.strictObject({
	searchScreenTitle: z
		.union([z.string(), z.strictObject({ kind: z.literal("none") })])
		.nullable()
		.describe(
			'Plain-text title shown above the search inputs. null returns the default title, Search. { "kind": "none" } shows no title.',
		),
	searchScreenSubtitle: z
		.string()
		.nullable()
		.describe(
			"Subtitle rendered through a markdown formatter, or `null` to clear. Use this for short instructional copy under the title; markdown is supported.",
		),
	searchButtonDisplayCondition: globallyResolvedDisplayConditionSchema
		.nullable()
		.describe(
			"Condition controlling whether the search button is shown, or `null` to clear. It is evaluated before a case is selected, so it cannot read case properties or relationships. It may use fixed values and today's date anywhere; a current-user, session or lookup-table value only where the case list already reads that information: its filter or owner rule reads it, or every form that shows the list returns to it after submit. When absent, the button is always shown.",
		),
});

// ── Snapshot helper ─────────────────────────────────────────────────

/**
 * Pick the existing `caseSearchConfig` off a module. Returns
 * `undefined` when absent; the tools handle the rebuild over
 * `existing ?? {}`.
 */
export function snapshotCaseSearchConfig(
	mod: Module,
): CaseSearchConfig | undefined {
	return mod.caseSearchConfig === undefined
		? undefined
		: structuredClone(mod.caseSearchConfig);
}

// ── Collapse-to-absent decision ─────────────────────────────────────

/**
 * Decide whether a rebuilt whole-config projection persists or
 * collapses to absence. Shared by both cluster tools so the decision
 * cannot drift: a candidate with no authored settings collapses when
 * the module had no config to begin with (a cluster call must not
 * birth an empty bag). An EXISTING enabled config survives
 * with every slot cleared — a saved zero-input Search action is
 * deliberate authored state.
 */
export function collapseUnauthoredCaseSearchConfig(
	existing: CaseSearchConfig | undefined,
	candidate: CaseSearchConfig,
): CaseSearchConfig | undefined {
	return existing === undefined &&
		!caseSearchConfigHasAuthoredSettings(candidate)
		? undefined
		: candidate;
}
