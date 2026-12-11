// lib/case-store/sql/compileRestoreScope.ts
//
// Restore scope — the cases a worker's device would actually hold.
//
// CommCare does not filter a restore by ownership; it takes a FIXPOINT.
// Ownership only seeds it, and extension chains then pull in cases nobody
// owns. The rules are `casexml/apps/phone/data_providers/case/livequery.py::
// get_live_case_ids_and_indices` (its `classify`, `enliven`,
// `has_live_extension`, and `is_extension` closures — `do_livequery` is only
// the caller that seeds them):
//
// - a case is AVAILABLE if it is open and not an extension case, or open and
//   the extension of an available case. A case that is both a child and an
//   extension counts as NOT an extension, so it is available on the first arm.
// - a case is LIVE if it is owned and available; liveness then propagates
//   through three edge kinds at once (`enliven`) — a live case makes its
//   extensions, its hosts, and its parents live.
//
// Two consequences are easy to get backwards, and both are pinned by HQ's own
// `case_relationship_tests.json` fixtures:
//
// - A CLOSED case can be in the result. `classify`'s owned arm calls
//   `enliven(ref_id)` unconditionally and closed cases are excluded from
//   `open_ids` rather than from the graph, so an owned child pulls in its
//   closed parent (`Live_Dependence`), which then pulls in its own open
//   extensions (`Closed_Extension_With_Children`).
// - A closed HOST kills its extension chain (`Delegate_Closure`), because
//   availability walks upward only while each subordinate is open.
//
// The `livequery.py` module docstring is NOT the oracle — its eighth example
// claims `a(closed) <--ext-- b <--chi-- c(owned) >> []`, while the pinned
// fixture of exactly that shape, `open_child_of_closed_extension`, expects
// `["a","b","c"]`. `test_extension_indexes.py` runs the fixture file.
//
// ## One deliberate divergence
//
// HQ evaluates `classify`'s first branch when an edge is first SEEN, so for an
// extension edge whose subordinate is closed — otherwise ignored — whether it
// propagates depends on batch order. HQ is genuinely order-dependent there.
// This formulation is HQ's monotone completion: it agrees exactly on all 45
// pinned fixtures, and where HQ's own answer moves under permutation it
// returns the union rather than one arbitrary run. It is never SMALLER than
// HQ, which is the direction that matters — a restore Nova shows must not omit
// a case the device would hold.
//
// ## Claims
//
// A search's claim is a case HQ creates: open, of type `commcare-case-claim`,
// owned by the worker, with a `host` extension index to the chosen case
// (`corehq/ex-submodules/casexml/apps/case/cleanup.py::claim_case`). Nova's
// store writes that row (`CaseStore.claimCases`), so nothing here knows about
// claims: the claim is an owned open seed, and the extension rules above make
// it live when its host is available and its host live with it.

import {
	type AliasableExpression,
	expressionBuilder,
	type Kysely,
	type RawBuilder,
	type SelectQueryBuilder,
	sql,
} from "kysely";
import { deviceCaseKeys } from "../postgres/deviceCaseRead";
import type { Database } from "./database";

export interface RestoreScopeArgs {
	readonly withoutWorkerProfileRecords?: true;
	/** First half of `(app_id, project_id)`. */
	readonly appId: string;
	/** Second half — the bound Project (tenant). */
	readonly projectId: string;
	/**
	 * The worker's owner ids: their own id plus one per case-sharing group
	 * (`lib/organization/ownerSets.ts`). Seeds the fixpoint and nothing else —
	 * ownership is not a filter on the result.
	 */
	readonly ownerIds: readonly string[];
}

/**
 * A statement carrying the closure, plus the membership test that reads it.
 *
 * Both halves come from ONE precisely typed builder chain; the two casts here
 * are the same type-erasure the multi-hop relation loop uses
 * (`compileRelationPath.ts`'s `DynamicQuery`), and for the same reason — the
 * CTE names are not part of the persisted `Database`, and letting them leak
 * into it would make `live` addressable from every unrelated query.
 */
export interface RestoreScopeQuery {
	/**
	 * The same database, with the two CTEs attached to the next statement built
	 * from it. Every existing filter, sort key, and join stays where it is.
	 */
	readonly creator: Kysely<Database>;
	/** Start a complete-device read with each live identity exactly once. */
	readonly liveRows: SelectQueryBuilder<
		Database & { live: { case_id: string } },
		"live",
		Record<never, never>
	>;
	/**
	 * Restrict one `cases` row source to the closure.
	 *
	 * Shaped like `compileRelationPath`'s `whereNotHeld`, and applied the same
	 * way: once on the outer scan, and once per `cases` row a relation walk
	 * touches. A leaf builder that restricts nothing is a preview that lists
	 * the right households and counts members the worker's device does not
	 * hold — faithful at the top level, wrong one hop down, with nothing on
	 * screen to reveal it.
	 *
	 * Loosely typed for the same reason `whereNotHeld` is: the multi-hop walk's
	 * per-iteration alias permutations are not enumerable in the type system.
	 */
	readonly restrict: <QB>(qb: QB, casesAlias: string) => QB;
	/**
	 * `restrict` for a `cases` row source read once per row of another read:
	 * a relation walk, a chosen case, a worker's record. There a membership
	 * scans the closure once per outer row (as a join, or as a subplan
	 * Postgres declines to hash on the closure's estimate), so each row is
	 * looked up in the closure's ids, gathered once for the statement. The
	 * outer scan keeps `restrict`, whose join lets a small closure drive the
	 * read of a large tenant by index.
	 */
	readonly restrictEachRow: <QB>(qb: QB, casesAlias: string) => QB;
	/**
	 * Whether one `cases` row is in the closure, as a value of the statement
	 * `creator` builds rather than a filter on it. A search reads past the
	 * restore and asks this of each row it returns.
	 */
	readonly holds: (casesAlias: string) => RawBuilder<boolean>;
}

/**
 * The edges of one case, read from the case a hop starts at.
 *
 * Over the submitted-device overlay (`postgres/deviceCaseRead.ts`)
 * `case_indices` and `cases` are views, a union of the table and the device's
 * own rows, and the closure joins them on an OR or on a `CASE`, neither of
 * which is a key a hash join or an index can use. There each hop reads its
 * rows by key (`DeviceCaseKeys`): the table's rows by index and the device's
 * by a key of the patch, so a hop costs neither the tenant nor the patch. The
 * lookup is fenced with `offset 0`, which keeps Postgres from flattening it
 * back into a join (a lookup by `case_id` alone uses `limit 1` instead, as
 * `next_case` does). Over the plain tables the lookup is left unfenced, so
 * Postgres flattens it into the join it is and plans it freely: a fence there
 * only forces one index probe per case, whose estimated cost can cross the
 * JIT thresholds of a small read.
 */
function edgesOf<QB extends { offset: (offset: number) => QB }>(
	query: QB,
	overOverlay: boolean,
): QB {
	return overOverlay ? query.offset(0) : query;
}

/** The source a hop reads, named as the plain table and alias it stands for:
 * over the overlay the relation of the overlay's rows with the hop's key, which
 * holds the same columns, so the hop's own conditions read the same either way
 * (the key's condition is then already true). */
function keyedSource<Source extends string>(
	source: Source,
	alias: string,
	keyed: RawBuilder<unknown> | undefined,
): Source {
	return keyed === undefined ? source : (keyed.as(alias) as unknown as Source);
}

/**
 * The one place a case's openness is decided.
 *
 * `cases.status` is nullable with no database default and the insert shape
 * makes it optional, so a great many rows carry NULL. `status = 'open'` would
 * silently erase every one of them from restore scope, which is why this is
 * `is distinct from 'closed'` — absent means open, exactly as it does
 * wherever else a case's lifecycle is read.
 */
const CLOSED = "closed";

/**
 * Build the restore-scope fixpoint for one worker.
 *
 * **Tenancy is reached only by joining `cases`.** `case_indices` carries no
 * `app_id` or `project_id` and no foreign key to `cases`, so every hop joins
 * both endpoints on `(app_id, project_id)` — the discipline
 * `compileRelationPath` applies per hop. A dangling or cross-tenant edge then
 * drops out for free rather than needing its own guard.
 *
 * **The closure crosses case types deliberately.** An owned patient pulling in
 * its household parent is the point, so nothing here filters `case_type`; the
 * caller's own `case_type` filter still chooses which live cases it lists.
 *
 * **The hold is an outer filter, not a graph filter.** A case parked by
 * `parked_case_values` stays out of the returned list but still relays
 * liveness, because restore membership is a fact about the device and parking
 * one property value must not drop a whole extension subtree from view.
 */
export function buildRestoreScope(
	db: Kysely<Database>,
	args: RestoreScopeArgs,
): RestoreScopeQuery {
	const { ownerIds } = args;

	if (ownerIds.length === 0) {
		// Not a state a caller can reach honestly: `personaOwnerIds` always
		// leads with the persona's own uuid and `memberOwnerIds` with the
		// member's user id, exactly as `CouchUser.get_owner_ids` always leads
		// with the user's own id. An empty set means the derivation upstream
		// broke, and answering it with an empty restore would hide that behind
		// a believable "this worker holds no cases".
		throw new Error(
			"Tried to build a restore scope for a worker with no owner ids. " +
				"Every worker owns at least their own id, so an empty set means " +
				"the owner set was never derived. Check the caller that produced " +
				"it — `personaOwnerIds` for a persona, `memberOwnerIds` for the " +
				"signed-in member.",
		);
	}

	return buildLiveCaseScope(db, args, {
		column: "seed.owner_id",
		values: ownerIds,
	});
}

/** HQ seeds the same live-case algorithm with every search hit and
 * explicitly related record. Those roots are treated as open for traversal
 * even when a related record was closed. Returned rows keep their status. */
export function searchRelatedLiveScope(
	db: Kysely<Database>,
	tenant: Pick<RestoreScopeArgs, "appId" | "projectId">,
	caseIds: readonly string[],
): RestoreScopeQuery {
	return buildLiveCaseScope(db, tenant, {
		column: "seed.case_id",
		values: caseIds,
	});
}

function buildLiveCaseScope(
	db: Kysely<Database>,
	{
		appId,
		projectId,
		withoutWorkerProfileRecords,
	}: Pick<
		RestoreScopeArgs,
		"appId" | "projectId" | "withoutWorkerProfileRecords"
	>,
	seed: { column: "seed.case_id" | "seed.owner_id"; values: readonly string[] },
): RestoreScopeQuery {
	const keys = deviceCaseKeys(db);
	const overOverlay = keys !== undefined;
	const scoped = db
		.withRecursive("avail(case_id, is_open)", (qb) =>
			qb
				// Restore supplies the worker's open cases. Search supplies its
				// selected IDs, including closed explicit related records.
				.selectFrom("cases as seed")
				.select((eb) => ["seed.case_id", eb.lit<boolean>(true).as("is_open")])
				.where("seed.app_id", "=", appId)
				.where("seed.project_id", "=", projectId)
				.$if(withoutWorkerProfileRecords === true, (query) =>
					query.where("seed.worker_profile_origin_id", "is", null),
				)
				.$if(seed.column === "seed.owner_id", (owned) =>
					owned.where("seed.status", "is distinct from", CLOSED),
				)
				.where(
					sql<boolean>`${sql.ref(seed.column)} = any(${seed.values}::text[])`,
				)
				// Walk UP extension edges toward the host, carrying whether each
				// host is itself open. The walk continues only FROM an open row,
				// which is what makes a closed host terminate the chain rather than
				// relay availability past itself.
				//
				// `union`, never `unionAll`: two hosts of one extension make the
				// graph a diamond, and only the distinct union terminates.
				//
				// Each hop is a lookup from the row it starts at, fenced over the
				// device overlay, whose `case_indices` and `cases` are views a
				// plain join cannot reach by index (`edgesOf`).
				.union((eb) =>
					eb
						.selectFrom("avail")
						.innerJoinLateral(
							(lateral) =>
								edgesOf(
									lateral
										.selectFrom(
											keyedSource(
												"case_indices as ci",
												"ci",
												keys?.edgesFrom(sql.ref("avail.case_id")),
											),
										)
										.select("ci.ancestor_id")
										.whereRef("ci.case_id", "=", "avail.case_id")
										.where("ci.depth", "=", 1)
										.where("ci.relationship", "=", "extension"),
									overOverlay,
								).as("ci"),
							(join) => join.onTrue(),
						)
						.innerJoinLateral(
							(lateral) =>
								lateral
									.selectFrom(
										keyedSource(
											"cases as host",
											"host",
											keys?.caseWithId(sql.ref("ci.ancestor_id")),
										),
									)
									.select(["host.case_id", "host.status"])
									.whereRef("host.case_id", "=", "ci.ancestor_id")
									.where("host.app_id", "=", appId)
									.where("host.project_id", "=", projectId)
									.$if(withoutWorkerProfileRecords === true, (query) =>
										query.where("host.worker_profile_origin_id", "is", null),
									)
									// `case_id` is the key; over the overlay the limit
									// keeps the lookup from being flattened back into a
									// join (`edgesOf`).
									.$if(overOverlay, (query) => query.limit(1))
									.as("host"),
							(join) => join.onTrue(),
						)
						.select((inner) => [
							"host.case_id",
							inner("host.status", "is distinct from", CLOSED)
								.$castTo<boolean>()
								.as("is_open"),
						])
						.where("avail.is_open", "=", true),
				),
		)
		.withRecursive("live(case_id)", (qb) =>
			qb
				// Seed: available cases that are open and NOT extension cases —
				// HQ's `enliven open roots` pass, both of its loops at once. An
				// owned case with any child edge is already not-an-extension, and a
				// host reached at one or more hops is precisely
				// `has_live_extension`.
				.selectFrom("avail")
				.select("avail.case_id")
				.where("avail.is_open", "=", true)
				.where((eb) =>
					eb.not(
						eb.exists(
							// `is_extension` is "has an extension edge AND no child
							// edge", so a case is NOT an extension exactly when this
							// aggregate finds no row: `bool_and` over zero edges is
							// NULL (a case with no index is not an extension), false
							// as soon as one edge is a child, and true only when
							// every edge is an extension.
							//
							// **The aggregate is load-bearing, not a style choice.**
							// Written as two plain `EXISTS` probes the same rule reads
							// more directly, and Postgres then lifts each one into a
							// hashed semi-join over the WHOLE tenant's `case_indices`
							// ⋈ `cases` — measured at ~110 ms of a ~210 ms statement
							// on a 50k-case tenant whose restore held 54 cases, and
							// flat in the size of the restore. A subquery carrying an
							// aggregate cannot be pulled up, so this one stays a
							// correlated probe: a handful of index rows per available
							// case.
							//
							// The join to `cases` is what makes a dangling or
							// cross-tenant edge unable to answer the question.
							eb
								.selectFrom(
									keyedSource(
										"case_indices as probe",
										"probe",
										keys?.edgesFrom(sql.ref("avail.case_id")),
									),
								)
								// Resolve the real edge before its far endpoint. Without
								// this boundary an unanalyzed new tenant can scan all
								// its cases once per seed even when it has no edges.
								.innerJoinLateral(
									(qb) =>
										qb
											.selectFrom(
												keyedSource(
													"cases as far",
													"far",
													keys?.caseWithId(sql.ref("probe.ancestor_id")),
												),
											)
											.select(["far.app_id", "far.project_id"])
											.whereRef("far.case_id", "=", "probe.ancestor_id")
											.limit(1)
											.as("probe_far"),
									(join) =>
										join
											.on("probe_far.app_id", "=", appId)
											.on("probe_far.project_id", "=", projectId),
								)
								.select((probe) => probe.lit(1).as("is_extension_case"))
								.whereRef("probe.case_id", "=", "avail.case_id")
								.where("probe.depth", "=", 1)
								.having((probe) =>
									probe.fn
										.agg<boolean>("bool_and", [
											probe("probe.relationship", "=", "extension"),
										])
										.$castTo<boolean>(),
								),
						),
					),
				)
				// Propagation. ONE lookup over `case_indices` with an OR rather than
				// a union of three arms: Postgres allows the recursive name exactly
				// once in the recursive term, and this shape also lets the planner
				// reach the edge table through a bitmap OR of its two indexes, which
				// is what keeps the walk proportional to the live set instead of the
				// tenant's edge count. Over the device overlay it is a fenced
				// lookup per live case (`edgesOf`): an OR is no hash key, so a
				// join to the overlay's view would compare every live case with
				// every edge.
				.union((eb) =>
					eb
						.selectFrom("live")
						.innerJoinLateral(
							(lateral) =>
								edgesOf(
									lateral
										.selectFrom(
											keyedSource(
												"case_indices as ci",
												"ci",
												keys?.edgesTouching(sql.ref("live.case_id")),
											),
										)
										.select(["ci.case_id", "ci.ancestor_id"])
										.where("ci.depth", "=", 1)
										.where((on) =>
											on.or([
												// live is the subordinate: step up to its parent
												// or host, whatever the relationship and whatever
												// the ancestor's status.
												on(on.ref("ci.case_id"), "=", on.ref("live.case_id")),
												// live is the host: step down to its extension.
												on.and([
													on(
														on.ref("ci.ancestor_id"),
														"=",
														on.ref("live.case_id"),
													),
													on("ci.relationship", "=", "extension"),
												]),
											]),
										),
									overOverlay,
								).as("ci"),
							(join) => join.onTrue(),
						)
						// The next case is looked up per edge, never joined. Its key
						// is a `CASE` over the edge and the live row, so as a join
						// clause it names three relations, and the planner may then
						// pair the worktable with the tenant's `cases` before it
						// reaches the edge: a cross product it costs as cheap
						// whenever the `(app_id, project_id)` estimate is small, as it
						// is before a tenant's new rows are analyzed. That plan probes
						// `case_indices` once per (live case, tenant case) pair, so
						// it grows with the square of an edgeless restore. As a
						// LATERAL lookup it can only run once the edge is known.
						// `limit 1` trims nothing, because `case_id` is the key; it
						// is what stops Postgres flattening the lookup back into
						// that join.
						.innerJoinLateral(
							(lateral) =>
								lateral
									.selectFrom(
										keyedSource(
											"cases as next_case",
											"next_case",
											keys?.caseWithId(
												nextCaseId(
													expressionBuilder() as unknown as CaseHopBuilder,
												),
											),
										),
									)
									.select(["next_case.case_id", "next_case.status"])
									.where((eb) =>
										eb(eb.ref("next_case.case_id"), "=", nextCaseId(eb)),
									)
									.where("next_case.app_id", "=", appId)
									.where("next_case.project_id", "=", projectId)
									.$if(withoutWorkerProfileRecords === true, (query) =>
										query.where(
											"next_case.worker_profile_origin_id",
											"is",
											null,
										),
									)
									.limit(1)
									.as("nxt"),
							(join) => join.onTrue(),
						)
						.select((inner) => nextCaseId(inner).as("case_id"))
						.where((inner) =>
							inner.or([
								// Upward is unconditional: a live child pulls in its
								// parent and a live extension pulls in its host even when
								// that ancestor is closed.
								inner(inner.ref("ci.case_id"), "=", inner.ref("live.case_id")),
								// HQ treats every explicit search seed as open for
								// traversal. Other extension rows must really be open.
								inner("nxt.status", "is distinct from", CLOSED),
								...(seed.column === "seed.case_id"
									? [sql<boolean>`nxt.case_id = any(${seed.values}::text[])`]
									: []),
							]),
						),
				),
		);

	// Built off the PLAIN database, never off `scoped`.
	//
	// A Kysely creator carries its `WITH` clause into every query built from
	// it, so `scoped.selectFrom("live")` is the whole `WITH RECURSIVE avail…,
	// live… SELECT case_id FROM live` statement, not a reference to the CTE.
	// Used as a subquery that reads as `IN (WITH RECURSIVE … )`: a second,
	// independent copy of the closure per call site — recomputed for the outer
	// scan and again inside every relation walk — and inside a `UNION` branch
	// it is not even syntactically legal.
	//
	// The CTE is already visible everywhere in the statement `creator` builds,
	// including a relation walk's leaf subqueries, so the reference is all that
	// is wanted here. The cast names `live` without attaching anything.
	const membership = (
		db as unknown as Kysely<Database & { live: { case_id: string } }>
	)
		.selectFrom("live")
		.select("live.case_id");

	const closureKeys = (
		db as unknown as Kysely<Database & { live: { case_id: string } }>
	)
		.selectFrom("live")
		.select(sql`jsonb_object_agg(live.case_id, true)`.as("keys"));

	return {
		creator: scoped as unknown as Kysely<Database>,
		liveRows: (
			scoped as unknown as Kysely<Database & { live: { case_id: string } }>
		).selectFrom("live"),
		restrict: <QB>(qb: QB, casesAlias: string): QB =>
			(
				qb as {
					where: (column: string, op: "in", value: unknown) => QB;
				}
			).where(`${casesAlias}.case_id`, "in", membership),
		// The closure's ids as the keys of one object, built once for the
		// statement (it reads nothing of the row), so each row's test is a key
		// lookup. A membership Postgres may run as a join or as a subplan it
		// does not hash scans the closure once per row instead.
		restrictEachRow: <QB>(qb: QB, casesAlias: string): QB =>
			(qb as { where: (condition: RawBuilder<boolean>) => QB }).where(
				sql<boolean>`(${closureKeys}) ? ${sql.ref(`${casesAlias}.case_id`)}`,
			),
		holds: (casesAlias: string) =>
			sql<boolean>`${sql.ref(`${casesAlias}.case_id`)} in (${membership})`,
	};
}

/**
 * The next case in a propagation hop: the ancestor when the live case is the
 * subordinate, the subordinate when the live case is the host. The lookup
 * that reads the next case and the projection must agree exactly, so both
 * call this.
 *
 * Typed structurally for the same reason `compileRelationPath`'s `DynamicQuery`
 * is: the lookup callback and the select callback hand out expression builders
 * over different table sets, and the expression itself is identical.
 */
interface CaseHopBuilder {
	ref: (reference: string) => unknown;
	case: () => {
		when: (
			lhs: unknown,
			op: "=",
			rhs: unknown,
		) => {
			then: (value: unknown) => {
				else: (value: unknown) => { end: () => unknown };
			};
		};
	};
}

function nextCaseId(eb: CaseHopBuilder): AliasableExpression<string> {
	return eb
		.case()
		.when(eb.ref("ci.case_id"), "=", eb.ref("live.case_id"))
		.then(eb.ref("ci.ancestor_id"))
		.else(eb.ref("ci.case_id"))
		.end() as AliasableExpression<string>;
}
