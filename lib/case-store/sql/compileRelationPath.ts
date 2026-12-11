// lib/case-store/sql/compileRelationPath.ts
//
// Compile a `RelationPath` to an aliased Kysely subquery.
// `RelationPath` (`lib/domain/expression/types.ts::RelationPath`)
// has four arms — `self`, `ancestor`, `subcase`, `any-relation`:
//
// - `self` — no traversal; callers read off the anchor directly.
// - `ancestor` — chain of `case_indices` + `cases` joins, one per
//   `RelationStep`. Multi-hop only.
// - `subcase` — single-hop reverse direction.
// - `any-relation` — `UNION ALL` of single-hop ancestor + subcase
//   against the same identifier.
//
// The compiled result is an aliased subquery the caller
// joins laterally or reads in a correlated subquery — not a list of
// `JoinExpression` clauses to splice.
// The subquery holds every intermediate alias / tenant filter /
// `depth = 1` filter / case-type filter; callers see a single
// "innerJoin this on `<leaf>.anchor_case_id = anchor.case_id`"
// surface and never know the hop count.
//
// ## Alias isolation: depth-suffix on the leaf, scoping on hops
//
// Hop aliases (`ci0` / `cs0` / ...) are isolated by SQL subquery
// scoping — each call's hops live inside their own SELECT. The
// leaf alias is NOT isolated for inner→outer references: when an
// inner subquery's WHERE references the outer leaf (correlated
// EXISTS body, correlated scalar subquery), Postgres binds the
// unqualified `rp_leaf` to the innermost FROM list, so the inner
// alias would shadow the outer one and the correlation collapses
// into the inner row's self-equality. `relationPathDepth` drives
// `leafAliasForDepth(depth)` — `rp_leaf` at depth 0,
// `rp_leaf_<N>` at deeper nestings — to defend against the
// shadow. Without the suffix, nested non-self walks emit
// silently-wrong correlations that pass cold-compile assertions
// but fail every harness round-trip.
//
// ## `case_indices.depth = 1` on every step
//
// The `case_indices` schema admits direct-edges-only OR fully-
// materialized transitive closures. Pinning `depth = 1` per hop
// makes the SQL materialization-agnostic: the filter skips
// transitive rows when they exist and is a no-op when they don't.
//
// ## Tenant filtering lives in this module
//
// `(app_id, project_id)` must be threaded by the layer emitting the
// `cases` read, not the caller. Pushing the filter to callers
// would duplicate the relation-walk traversal and invite a leak.
// The filter applies once per hop, every time.

import {
	type AliasedExpression,
	type Expression,
	type Kysely,
	type RawBuilder,
	type Selectable,
	sql,
} from "kysely";
import { unhandledKindMessage } from "@/lib/domain/expression/errors";
import type { RestoredColumnCountMatch } from "@/lib/domain/expression/ruleSets";
import type { CaseReading } from "@/lib/domain/expression/temporalType";
import type { RelationPath, RelationStep } from "@/lib/domain/expression/types";
import {
	type DeviceCaseKeys,
	type DeviceCaseReadMetadata,
	deviceCaseKeys,
	readsSubmittedDeviceCases,
} from "../postgres/deviceCaseRead";
import type { CaseIndicesTable, CasesTable, Database } from "./database";
import {
	caseTypeAt,
	type RestoredPropertyTypes,
	restoredPropertyText,
} from "./restoredCaseText";

/**
 * Canonical depth-0 leaf alias. Deeper nestings get
 * `rp_leaf_<depth>` via `leafAliasForDepth` — see the file header
 * for the alias-isolation rationale. Consumers reading at the
 * outermost depth use this constant; consumers nesting deeper
 * read the actual alias from `compiled.leafAlias`.
 */
export const RELATION_PATH_LEAF_ALIAS = "rp_leaf";

/**
 * Build the leaf alias for a relation-walk depth. Exported because
 * consumers occasionally compute the alias up front (the predicate
 * compiler's EXISTS body builds its correlation from the outer
 * context's pre-recursion depth before the inner
 * `compileRelationPath` runs).
 */
export function leafAliasForDepth(depth: number): string {
	return depth === 0
		? RELATION_PATH_LEAF_ALIAS
		: `${RELATION_PATH_LEAF_ALIAS}_${depth}`;
}

/**
 * Row shape the leaf subquery exposes — every `cases` column plus
 * the synthetic `anchor_case_id`. Derived from
 * `Selectable<Database["cases"]>` so a `cases` schema change
 * propagates automatically; hand-typed columns would silently
 * diverge.
 *
 * `anchor_case_id` is the join correlation key — the anchor's
 * `case_id` for ancestor walks, the parent's for subcase walks.
 */
export interface RelationPathLeafRow extends Selectable<Database["cases"]> {
	anchor_case_id: string;
	__nova_device_case_metadata: DeviceCaseReadMetadata | null;
}

/** Compile context. */
export interface RelationPathCompileContext {
	db: Kysely<Database>;
	/** First half of `(app_id, project_id)`. */
	appId: string;
	/**
	 * Second half — the bound Project (tenant). Non-null: every
	 * relation-walk hop filters joined `cases` rows on
	 * `project_id = <bound>`. (`owner_id`, the CommCare case-owner, is a
	 * separate axis and is NOT a relation-walk tenant filter.)
	 */
	projectId: string;
	/**
	 * Outer query's alias for the anchor `cases` row. Recorded for
	 * caller-side `onRef`. The subquery is uncorrelated except over the
	 * submitted-device overlay, where its first hop reads by this alias's
	 * `case_id` (`keyedHops`), so a caller places it in a correlated
	 * subquery or joins it `LATERAL`.
	 */
	anchorAlias: string;
	reading?: CaseReading;
	/** The completed Search stores its cases and indices apart from casedb. */
	sealedSearchResults?: true;
	deviceCaseMetadata?: true;
	/** Relation-walk nesting depth — see file header for the alias-isolation rationale. */
	relationPathDepth?: number;
	/**
	 * Restrict every walked `cases` row to one worker's restore
	 * (`compileRestoreScope.ts`'s `RestoreScopeQuery.restrict`). Absent means
	 * the whole tenant, matching `QueryArgs.restoreScope` — authoring surfaces
	 * and the automation sweep walk everything.
	 *
	 * Scoping ONLY the outer scan would leave the running preview faithful at
	 * the top level and wrong one hop down, which is worse than either extreme
	 * because nothing on screen shows it: "households with at least one open
	 * member" would count members the worker's device does not hold, and the
	 * list would then show a household the device would have filtered out.
	 */
	restrictToRestoreScope?: <QB>(qb: QB, casesAlias: string) => QB;
}

/**
 * Everything a relation walk needs, as carried by the richer compile contexts
 * (`TermCompileContext` and the predicate / expression contexts built on it).
 */
export interface RelationPathContextSource {
	readonly db: Kysely<Database>;
	readonly appId: string;
	readonly projectId: string;
	readonly anchorAlias: string;
	readonly reading?: CaseReading;
	readonly sealedSearchResults?: true;
	readonly deviceCaseMetadata?: true;
	readonly relationPathDepth?: number;
	readonly restrictToRestoreScope?: <QB>(qb: QB, casesAlias: string) => QB;
}

/**
 * Project a compile context down to a `RelationPathCompileContext`.
 *
 * **The one place the field list lives.** Three call sites used to enumerate
 * these by hand, and adding the restore scope to the walk silently missed two
 * of them — the outer list was correctly restricted while a `count(subcase)`
 * beside it still counted cases the worker's device does not hold. That is the
 * worst shape a bug can take here, because both halves look right alone.
 * Anything added to the walk's context is now carried by every caller by
 * construction.
 */
export function relationPathContextFrom(
	source: RelationPathContextSource,
	overrides?: {
		readonly anchorAlias?: string;
		readonly relationPathDepth?: number;
	},
): RelationPathCompileContext {
	return {
		db: source.db,
		appId: source.appId,
		projectId: source.projectId,
		anchorAlias: overrides?.anchorAlias ?? source.anchorAlias,
		reading: source.reading,
		sealedSearchResults: source.sealedSearchResults,
		deviceCaseMetadata: source.deviceCaseMetadata,
		relationPathDepth:
			overrides?.relationPathDepth ?? source.relationPathDepth ?? 0,
		...(source.restrictToRestoreScope === undefined
			? {}
			: { restrictToRestoreScope: source.restrictToRestoreScope }),
	};
}

/**
 * Compiled result. `self` is the no-traversal degenerate (callers
 * read off the anchor directly, no identity join). `joined` is the
 * subquery-as-join shape every other arm produces — callers thread
 * `buildLeafSubquery()` into an `innerJoinLateral` or a correlated
 * subquery with `"<leafAlias>.anchor_case_id" = "<anchorAlias>.case_id"`.
 *
 * `buildLeafSubquery` is a function (not a pre-built expression)
 * so callers can place the subquery anywhere in the outer query
 * and reuse one compiled result across multiple sites.
 */
export type CompiledRelationPath =
	| { kind: "self" }
	| {
			kind: "joined";
			leafAlias: string;
			buildLeafSubquery: () => AliasedExpression<RelationPathLeafRow, string>;
	  };

/**
 * Compile a `RelationPath` to a join-ready `CompiledRelationPath`.
 * `RelationStep.throughCaseType` (ancestor) and `ofCaseType`
 * (subcase / any-relation) narrow the joined `cases.case_type` at
 * the corresponding hop.
 */
export function compileRelationPath(
	path: RelationPath,
	ctx: RelationPathCompileContext,
): CompiledRelationPath {
	const leafAlias = leafAliasForDepth(ctx.relationPathDepth ?? 0);
	switch (path.kind) {
		case "self":
			return { kind: "self" };
		case "ancestor":
			return {
				kind: "joined",
				leafAlias,
				buildLeafSubquery: () =>
					buildAncestorLeaf({ ctx, via: path.via, leafAlias }),
			};
		case "subcase":
			return {
				kind: "joined",
				leafAlias,
				buildLeafSubquery: () =>
					buildSubcaseLeaf({
						ctx,
						identifier: path.identifier,
						ofCaseType: path.ofCaseType,
						leafAlias,
					}),
			};
		case "any-relation":
			return {
				kind: "joined",
				leafAlias,
				buildLeafSubquery: () =>
					buildAnyRelationLeaf({
						ctx,
						identifier: path.identifier,
						ofCaseType: path.ofCaseType,
						leafAlias,
					}),
			};
		default: {
			const _exhaustive: never = path;
			throw new Error(
				unhandledKindMessage({
					where: "compileRelationPath",
					family: "RelationPath",
					received: (_exhaustive as { kind?: unknown })?.kind ?? _exhaustive,
					knownKinds: ["self", "ancestor", "subcase", "any-relation"],
				}),
			);
		}
	}
}

// Leaf-subquery builders. Each constructs the
// `AliasedExpression<RelationPathLeafRow, string>` shape consumers
// `innerJoin`. Single-hop arms build entirely under the typed
// builder; multi-hop ancestor walks chain pairs in a runtime loop
// under `DynamicQuery` because TS can't enumerate per-iteration
// alias permutations. The final cast pins the public contract;
// the projection-list builders construct the matching shape by
// construction.

/**
 * JOIN-side VISIBILITY filter — the relation-walk twin of the two exclusions
 * the outer scan applies in `PostgresCaseStore.query`.
 *
 * **The HOLD.** A case with an active (undismissed) kept value must be
 * invisible to relation predicates, count-of-related projections, and
 * calculated columns exactly as it is to the list beside them — otherwise a
 * "3 visits" count disagrees with the 2-row child list the worker can open.
 * Unconditional here: the two opt-in readers (the review's View case dialog,
 * the builder's population count) never compile relation walks.
 *
 * **The RESTORE SCOPE**, when the context binds one. Conditional, because
 * authoring surfaces legitimately walk the whole tenant.
 *
 * The two ride in one helper on purpose. They are different questions with
 * the same failure mode — a leaf builder that applies one and forgets the
 * other produces a count that disagrees with its own list — and pairing them
 * here is what makes forgetting one impossible rather than merely unlikely.
 * Every call site also pairs this with the tenant filter, so a new leaf
 * builder cannot forget any of the three without forgetting all of them.
 *
 * Loosely typed for the same reason the multi-hop loop is: per-iteration
 * alias permutations aren't enumerable.
 */
function readsSealedResults(
	ctx: Pick<RelationPathContextSource, "reading" | "sealedSearchResults">,
) {
	return ctx.reading === "results" && ctx.sealedSearchResults === true;
}

function savedPropertiesProjection(
	ctx: RelationPathCompileContext,
	alias: string,
) {
	return readsSealedResults(ctx)
		? sql`null::jsonb`.as("saved_case_properties")
		: sql.ref(`${alias}.saved_case_properties`).as("saved_case_properties");
}

function casesTable<A extends string>(
	ctx: Pick<RelationPathContextSource, "reading" | "sealedSearchResults">,
	alias: A,
): `cases as ${A}` {
	return (
		readsSealedResults(ctx)
			? `detail_result_cases as ${alias}`
			: `cases as ${alias}`
	) as `cases as ${A}`;
}

export function caseIndicesTable<A extends string>(
	ctx: Pick<RelationPathContextSource, "reading" | "sealedSearchResults">,
	alias: A,
): `case_indices as ${A}` {
	return (
		readsSealedResults(ctx)
			? `detail_result_indices as ${alias}`
			: `case_indices as ${alias}`
	) as `case_indices as ${A}`;
}

/**
 * The sealed Search results (`store.ts::withDetailPopulation`) by key: the
 * delivered cases by ID and their edges by each end, from the one-row
 * `detail_result_keys` the statement holds beside `detail_result_cases` and
 * `detail_result_indices`. Each relation holds exactly the rows of those two
 * that carry the key.
 */
const SEALED_RESULT_KEYS: DeviceCaseKeys = (() => {
	const underKey = (grouped: string, key: Expression<string>) =>
		sql`coalesce((select ${sql.ref(`detail_result_keys.${grouped}`)} from detail_result_keys) -> ${key}, '[]'::jsonb)`;
	const sealedCases = (key: Expression<string>) =>
		sql<Selectable<CasesTable>>`(
			select sealed_case.*
			from jsonb_populate_recordset(null::cases, ${underKey("rows_by_id", key)}) as sealed_case
		)`;
	const sealedEdges = (grouped: string, key: Expression<string>) =>
		sql<Selectable<CaseIndicesTable>>`(
			select sealed_edge.*
			from jsonb_populate_recordset(null::case_indices, ${underKey(grouped, key)}) as sealed_edge
		)`;
	return {
		caseWithId: sealedCases,
		edgesFrom: (key) => sealedEdges("edges_from", key),
		edgesTo: (key) => sealedEdges("edges_to", key),
		edgesTouching: (key) =>
			sql<Selectable<CaseIndicesTable>>`(
				${sealedEdges("edges_from", key)}
				union all
				${sealedEdges("edges_to", key)}
			)`,
	};
})();

/**
 * Every hop of a walk over the submitted-device overlay
 * (`postgres/deviceCaseRead.ts`) or over the sealed Search results reads its
 * rows by key. Over the overlay `cases` and `case_indices` are views, and a
 * join to one by the hop's key reads the whole patch, or with a poor estimate
 * the whole tenant, once per row the walk starts from. The sealed results are
 * relations Postgres holds no statistics or index for, so a join to them by
 * the hop's key reads every delivered case once per row the walk reaches. Each
 * keyed hop names its key, so the walk starts from the anchor itself
 * (`anchorKey`): every caller correlates the leaf on `<anchorAlias>.case_id`,
 * as a correlated subquery or a lateral join.
 */
function keyedHops(
	ctx: RelationPathCompileContext,
): DeviceCaseKeys | undefined {
	return readsSealedResults(ctx) ? SEALED_RESULT_KEYS : deviceCaseKeys(ctx.db);
}

function anchorKey(ctx: RelationPathCompileContext) {
	return sql.ref<string>(`${ctx.anchorAlias}.case_id`);
}

/** The edges a hop reads. The first hop reads from the anchor, a column of
 * the enclosing query; a later hop reads from the hop before it in the same
 * FROM list, so its keyed source is `LATERAL`. The hop's own conditions still
 * apply, and its key's condition is then already true. */
function edgeSource<A extends string>(
	ctx: RelationPathCompileContext,
	alias: A,
	keyed:
		| { direction: "from" | "to"; key: string; lateral: boolean }
		| undefined,
): `case_indices as ${A}` {
	const keys = keyedHops(ctx);
	if (keys === undefined || keyed === undefined)
		return caseIndicesTable(ctx, alias);
	const key =
		keyed.key === "anchor" ? anchorKey(ctx) : sql.ref<string>(keyed.key);
	const edges =
		keyed.direction === "from" ? keys.edgesFrom(key) : keys.edgesTo(key);
	return (keyed.lateral ? sql`LATERAL ${edges}` : edges).as(
		alias,
	) as unknown as `case_indices as ${A}`;
}

/** The case a hop reaches, by the key its edge names, joined `LATERAL` over
 * the overlay. The join's own `ON` is then already true. */
function caseSource<A extends string>(
	ctx: RelationPathCompileContext,
	alias: A,
	key: string,
): `cases as ${A}` {
	const keys = keyedHops(ctx);
	return keys === undefined
		? casesTable(ctx, alias)
		: (sql`LATERAL ${keys.caseWithId(sql.ref(key))}`.as(
				alias,
			) as unknown as `cases as ${A}`);
}

function whereVisible<QB>(
	ctx: RelationPathCompileContext,
	qb: QB,
	casesAlias: string,
): QB {
	const notHeld = readsSealedResults(ctx)
		? qb
		: (qb as { where: (filter: RawBuilder<boolean>) => QB }).where(
				caseHasNoUndismissedParkedValues(sql.ref(`${casesAlias}.case_id`)),
			);
	return ctx.restrictToRestoreScope === undefined
		? notHeld
		: ctx.restrictToRestoreScope(notHeld, casesAlias);
}

/** The worker's restored population for a count or existence test. */
export function restoredTypeRows(
	ctx: RelationPathContextSource & RestoredPropertyTypes,
	caseType: string | undefined,
	alias = "restored_type_case",
	match?: RestoredColumnCountMatch,
) {
	let rows = ctx.db
		.selectFrom(casesTable(ctx, alias))
		.where(`${alias}.app_id`, "=", ctx.appId)
		.where(`${alias}.project_id`, "=", ctx.projectId);
	if (caseType !== undefined)
		rows = rows.where(caseTypeAt(alias, "casedb"), "=", caseType);
	if (match === undefined) return whereVisible(ctx, rows, alias);
	// Missing case properties expose the same empty text as an explicitly blank answer.
	const property = (name: string) => {
		const column = (member: string) => sql.ref(`${alias}.${member}`);
		const raw =
			name === "case_name" || name === "external_id" || name === "location_id"
				? column(name)
				: name === "date_opened" || name === "last_modified"
					? sql`to_char(timezone('UTC', ${column(name === "date_opened" ? "opened_on" : "modified_on")}), 'YYYY-MM-DD')`
					: undefined;
		return sql<string>`coalesce(${restoredPropertyText(alias, name, ctx, raw)}, '')`;
	};
	const comparand =
		match.match.kind === "property"
			? property(match.match.value)
			: match.match.value;
	return whereVisible(
		ctx,
		rows.where(
			property(match.property),
			match.comparison === "eq" ? "=" : "!=",
			comparand,
		),
		alias,
	);
}

/** Unresolved kept values make the whole case invisible to the worker. */
export function caseHasNoUndismissedParkedValues(caseId: RawBuilder<unknown>) {
	return sql<boolean>`not exists (
		select 1 from parked_case_values as held
		where held.case_id = ${caseId} and held.dismissed_at is null
	)`;
}

/**
 * Ancestor-walk leaf subquery. Single-hop shape:
 *
 * ```
 * SELECT ci0.case_id AS anchor_case_id, cs0.case_id, ..., cs0.properties
 * FROM case_indices AS ci0
 * INNER JOIN cases AS cs0 ON cs0.case_id = ci0.ancestor_id
 * WHERE ci0.identifier = $1 AND ci0.depth = 1
 *   AND cs0.app_id = $2 AND cs0.project_id = $3
 *   [AND cs0.case_type = $4]
 * ```
 *
 * N-hop walks chain `(case_indices, cases)` pairs; each step's
 * `ci<i>.case_id` correlates against the previous step's
 * `cs<i-1>.case_id`.
 */
function buildAncestorLeaf(args: {
	ctx: RelationPathCompileContext;
	via: ReadonlyArray<RelationStep>;
	leafAlias: string;
}): AliasedExpression<RelationPathLeafRow, string> {
	const { ctx, via, leafAlias } = args;
	const firstStep = via[0];

	const firstHop = ctx.db
		.selectFrom(
			edgeSource(ctx, "ci0", {
				direction: "from",
				key: "anchor",
				lateral: false,
			}),
		)
		.innerJoin(
			caseSource(ctx, "cs0", "ci0.ancestor_id"),
			"cs0.case_id",
			"ci0.ancestor_id",
		)
		.where("ci0.identifier", "=", firstStep.identifier)
		.where("ci0.depth", "=", 1)
		.where("cs0.app_id", "=", ctx.appId);

	const firstHopWithProject = whereVisible(
		ctx,
		firstHop.where("cs0.project_id", "=", ctx.projectId),
		"cs0",
	);

	const firstHopWithType =
		firstStep.throughCaseType !== undefined
			? firstHopWithProject.where(
					caseTypeAt("cs0", ctx.reading),
					"=",
					firstStep.throughCaseType,
				)
			: firstHopWithProject;

	if (via.length === 1) {
		const projected = firstHopWithType.select([
			"ci0.case_id as anchor_case_id",
			"cs0.case_id as case_id",
			"cs0.app_id as app_id",
			"cs0.case_type as case_type",
			"cs0.owner_id as owner_id",
			"cs0.modified_by as modified_by",
			"cs0.status as status",
			"cs0.opened_on as opened_on",
			"cs0.modified_on as modified_on",
			"cs0.closed_on as closed_on",
			"cs0.case_name as case_name",
			"cs0.external_id as external_id",
			"cs0.location_id as location_id",
			"cs0.parent_case_id as parent_case_id",
			"cs0.properties as properties",
			"cs0.legacy_time_tags as legacy_time_tags",
			savedPropertiesProjection(ctx, "cs0"),
			deviceMetadataProjection(ctx, "cs0"),
		]);
		return projected.as(leafAlias) as unknown as AliasedExpression<
			RelationPathLeafRow,
			string
		>;
	}

	// Multi-hop loop under `DynamicQuery`. Alias strings derive
	// from the AST's hop counter (bounded by the tuple-with-rest
	// schema), so the runtime is well-defined.
	let qb: DynamicQuery = firstHopWithType as unknown as DynamicQuery;
	let prevCasesAlias = "cs0";
	let leafCasesAlias = "cs0";
	for (let i = 1; i < via.length; i++) {
		const step = via[i];
		const ci = `ci${i}`;
		const cs = `cs${i}`;
		qb = qb
			.innerJoin(
				edgeSource(ctx, ci, {
					direction: "from",
					key: `${prevCasesAlias}.case_id`,
					lateral: true,
				}),
				`${ci}.case_id`,
				`${prevCasesAlias}.case_id`,
			)
			.innerJoin(
				caseSource(ctx, cs, `${ci}.ancestor_id`),
				`${cs}.case_id`,
				`${ci}.ancestor_id`,
			)
			.where(`${ci}.identifier`, "=", step.identifier)
			.where(`${ci}.depth`, "=", 1)
			.where(`${cs}.app_id`, "=", ctx.appId);
		qb = whereVisible(
			ctx,
			qb.where(`${cs}.project_id`, "=", ctx.projectId),
			cs,
		);
		if (step.throughCaseType !== undefined) {
			qb = qb.where(caseTypeAt(cs, ctx.reading), "=", step.throughCaseType);
		}
		prevCasesAlias = cs;
		leafCasesAlias = cs;
	}

	const projected = qb.select([
		`ci0.case_id as anchor_case_id`,
		`${leafCasesAlias}.case_id as case_id`,
		`${leafCasesAlias}.app_id as app_id`,
		`${leafCasesAlias}.case_type as case_type`,
		`${leafCasesAlias}.owner_id as owner_id`,
		`${leafCasesAlias}.modified_by as modified_by`,
		`${leafCasesAlias}.status as status`,
		`${leafCasesAlias}.opened_on as opened_on`,
		`${leafCasesAlias}.modified_on as modified_on`,
		`${leafCasesAlias}.closed_on as closed_on`,
		`${leafCasesAlias}.case_name as case_name`,
		`${leafCasesAlias}.external_id as external_id`,
		`${leafCasesAlias}.location_id as location_id`,
		`${leafCasesAlias}.parent_case_id as parent_case_id`,
		`${leafCasesAlias}.properties as properties`,
		`${leafCasesAlias}.legacy_time_tags as legacy_time_tags`,
		savedPropertiesProjection(ctx, leafCasesAlias),
		deviceMetadataProjection(ctx, leafCasesAlias),
	]);
	return projected.as(leafAlias) as unknown as AliasedExpression<
		RelationPathLeafRow,
		string
	>;
}

/**
 * Subcase leaf — single hop, reverse direction. An ancestor walk
 * reads the case the anchor's index points at; a subcase walk
 * reads the cases whose own index points at the anchor.
 */
function buildSubcaseLeaf(args: {
	ctx: RelationPathCompileContext;
	identifier: string;
	ofCaseType: string | undefined;
	leafAlias: string;
}): AliasedExpression<RelationPathLeafRow, string> {
	const { ctx, identifier, ofCaseType, leafAlias } = args;

	const base = ctx.db
		.selectFrom(
			edgeSource(ctx, "ci0", {
				direction: "to",
				key: "anchor",
				lateral: false,
			}),
		)
		.innerJoin(
			caseSource(ctx, "cs0", "ci0.case_id"),
			"cs0.case_id",
			"ci0.case_id",
		)
		.where("ci0.identifier", "=", identifier)
		.where("ci0.depth", "=", 1)
		.where("cs0.app_id", "=", ctx.appId);

	const withProject = whereVisible(
		ctx,
		base.where("cs0.project_id", "=", ctx.projectId),
		"cs0",
	);

	const withType =
		ofCaseType !== undefined
			? withProject.where(caseTypeAt("cs0", ctx.reading), "=", ofCaseType)
			: withProject;

	const projected = withType.select([
		"ci0.ancestor_id as anchor_case_id",
		"cs0.case_id as case_id",
		"cs0.app_id as app_id",
		"cs0.case_type as case_type",
		"cs0.owner_id as owner_id",
		"cs0.modified_by as modified_by",
		"cs0.status as status",
		"cs0.opened_on as opened_on",
		"cs0.modified_on as modified_on",
		"cs0.closed_on as closed_on",
		"cs0.case_name as case_name",
		"cs0.external_id as external_id",
		"cs0.location_id as location_id",
		"cs0.parent_case_id as parent_case_id",
		"cs0.properties as properties",
		"cs0.legacy_time_tags as legacy_time_tags",
		savedPropertiesProjection(ctx, "cs0"),
		deviceMetadataProjection(ctx, "cs0"),
	]);

	return projected.as(leafAlias) as unknown as AliasedExpression<
		RelationPathLeafRow,
		string
	>;
}

/**
 * Any-relation: `UNION ALL` of single-hop ancestor + subcase. The
 * AST never expresses "either direction but only once", and
 * downstream filters in the wrapping `count` / `exists` decide
 * whether duplicates are semantically distinct.
 */
function buildAnyRelationLeaf(args: {
	ctx: RelationPathCompileContext;
	identifier: string;
	ofCaseType: string | undefined;
	leafAlias: string;
}): AliasedExpression<RelationPathLeafRow, string> {
	const { ctx, identifier, ofCaseType, leafAlias } = args;

	// `ofCaseType` here narrows the same way `throughCaseType` does
	// on a single-hop ancestor.
	const ancestorBase = ctx.db
		.selectFrom(
			edgeSource(ctx, "ci0", {
				direction: "from",
				key: "anchor",
				lateral: false,
			}),
		)
		.innerJoin(
			caseSource(ctx, "cs0", "ci0.ancestor_id"),
			"cs0.case_id",
			"ci0.ancestor_id",
		)
		.where("ci0.identifier", "=", identifier)
		.where("ci0.depth", "=", 1)
		.where("cs0.app_id", "=", ctx.appId);
	const ancestorWithProject = whereVisible(
		ctx,
		ancestorBase.where("cs0.project_id", "=", ctx.projectId),
		"cs0",
	);
	const ancestorWithType =
		ofCaseType !== undefined
			? ancestorWithProject.where(
					caseTypeAt("cs0", ctx.reading),
					"=",
					ofCaseType,
				)
			: ancestorWithProject;
	const ancestorBranch = ancestorWithType.select([
		"ci0.case_id as anchor_case_id",
		"cs0.case_id as case_id",
		"cs0.app_id as app_id",
		"cs0.case_type as case_type",
		"cs0.owner_id as owner_id",
		"cs0.modified_by as modified_by",
		"cs0.status as status",
		"cs0.opened_on as opened_on",
		"cs0.modified_on as modified_on",
		"cs0.closed_on as closed_on",
		"cs0.case_name as case_name",
		"cs0.external_id as external_id",
		"cs0.location_id as location_id",
		"cs0.parent_case_id as parent_case_id",
		"cs0.properties as properties",
		"cs0.legacy_time_tags as legacy_time_tags",
		savedPropertiesProjection(ctx, "cs0"),
		deviceMetadataProjection(ctx, "cs0"),
	]);

	// Both branches must project the same column names in the same
	// order for `unionAll` to accept them.
	const subcaseBase = ctx.db
		.selectFrom(
			edgeSource(ctx, "ci0", {
				direction: "to",
				key: "anchor",
				lateral: false,
			}),
		)
		.innerJoin(
			caseSource(ctx, "cs0", "ci0.case_id"),
			"cs0.case_id",
			"ci0.case_id",
		)
		.where("ci0.identifier", "=", identifier)
		.where("ci0.depth", "=", 1)
		.where("cs0.app_id", "=", ctx.appId);
	const subcaseWithProject = whereVisible(
		ctx,
		subcaseBase.where("cs0.project_id", "=", ctx.projectId),
		"cs0",
	);
	const subcaseWithType =
		ofCaseType !== undefined
			? subcaseWithProject.where(
					caseTypeAt("cs0", ctx.reading),
					"=",
					ofCaseType,
				)
			: subcaseWithProject;
	const subcaseBranch = subcaseWithType.select([
		"ci0.ancestor_id as anchor_case_id",
		"cs0.case_id as case_id",
		"cs0.app_id as app_id",
		"cs0.case_type as case_type",
		"cs0.owner_id as owner_id",
		"cs0.modified_by as modified_by",
		"cs0.status as status",
		"cs0.opened_on as opened_on",
		"cs0.modified_on as modified_on",
		"cs0.closed_on as closed_on",
		"cs0.case_name as case_name",
		"cs0.external_id as external_id",
		"cs0.location_id as location_id",
		"cs0.parent_case_id as parent_case_id",
		"cs0.properties as properties",
		"cs0.legacy_time_tags as legacy_time_tags",
		savedPropertiesProjection(ctx, "cs0"),
		deviceMetadataProjection(ctx, "cs0"),
	]);

	return ancestorBranch
		.unionAll(subcaseBranch)
		.as(leafAlias) as unknown as AliasedExpression<RelationPathLeafRow, string>;
}

/** A related case has the same before-Sync dates as a directly selected
 * case. On an ordinary server read the underlying table has no such column. */
function deviceMetadataProjection(
	ctx: RelationPathCompileContext,
	alias: string,
) {
	return (
		(ctx.deviceCaseMetadata || readsSubmittedDeviceCases(ctx.db)) &&
		!readsSealedResults(ctx)
			? sql`${sql.ref(`${alias}.__nova_device_case_metadata`)}`
			: sql`null::jsonb`
	).as("__nova_device_case_metadata");
}

// Type-erased multi-hop loop helpers. The TS template-literal
// type system can't enumerate the per-iteration alias
// accumulation a runtime loop produces, so the loop body runs
// under these minimal interfaces and the final
// `.select(...).as(...)` chain casts back at the public boundary.

interface DynamicQuery {
	where: (...args: ReadonlyArray<unknown>) => DynamicQuery;
	innerJoin: (...args: ReadonlyArray<unknown>) => DynamicQuery;
	select: (
		selections: ReadonlyArray<string | AliasedExpression<unknown, string>>,
	) => DynamicSelection;
}

interface DynamicSelection {
	as: (alias: string) => AliasedExpression<unknown, string>;
}
