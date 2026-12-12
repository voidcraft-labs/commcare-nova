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
	type Kysely,
	type RawBuilder,
	type SelectQueryBuilder,
	sql,
} from "kysely";
import {
	type DeviceCaseKeys,
	deviceCaseKeys,
} from "../postgres/deviceCaseRead";
import type { Database } from "./database";
import { subqueriesOf, withStatementCtes } from "./statementDb";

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
	 * The same database, with the closure's CTEs attached to the next statement
	 * built from it. Every existing filter, sort key, and join stays where it is.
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
 * One direction of a round's walk. Availability reads hosts, liveness
 * reads all ancestors and open extensions (openness is tested at the far
 * case). Only the id at the other end leaves the read.
 *
 * Postgres costs a join against unnest(round.frontier) as ten lookups.
 * On a chain that needs just one per round, that makes scanning a small
 * edge table look cheaper every round. Up to that estimate, keep the read
 * correlated with each key (`OFFSET 0` prevents flattening and skips no
 * edges). Above it, keep the set join. A host may hold every extension,
 * in which case a scan per key would read the whole table for each member.
 * The two guards depend only on the round, so only one arm runs.
 *
 * The submitted-device overlay already has a keyed read in both sources,
 * the table's index and the patch's JSON. Keep it for every round size.
 */
function frontierEdges(
	keys: DeviceCaseKeys | undefined,
	walk: "hosts" | "ancestors" | "extensions",
): RawBuilder<unknown> {
	const down = walk === "extensions";
	const alias = walk === "hosts" ? "ci" : down ? "down" : "up";
	const edge = sql.id(alias);
	const key = sql.ref(`${alias}.${down ? "ancestor_id" : "case_id"}`);
	const next = sql.ref(`${alias}.${down ? "case_id" : "ancestor_id"}`);
	const direct = sql`${edge}.depth = 1`;
	const eligible =
		walk === "ancestors"
			? direct
			: sql`${direct} AND ${edge}.relationship = 'extension'`;
	const id = sql.ref<string>("k.id");
	if (keys !== undefined)
		return sql`
			SELECT ${next} AS next_id
			FROM unnest(round.frontier) AS k(id)
			CROSS JOIN LATERAL ${down ? keys.edgesTo(id) : keys.edgesFrom(id)} AS ${edge}
			WHERE ${eligible}`;
	const narrow = sql`cardinality(round.frontier) <= 10`;
	return sql`
		SELECT found.next_id
		FROM unnest(round.frontier) AS k(id)
		CROSS JOIN LATERAL (
			SELECT ${next} AS next_id
			FROM case_indices AS ${edge}
			WHERE ${key} = ${id} AND ${eligible}
			OFFSET 0
		) AS found
		WHERE ${narrow}
		UNION ALL
		SELECT ${next} AS next_id
		FROM unnest(round.frontier) AS k(id)
		JOIN case_indices AS ${edge} ON ${key} = ${id}
		WHERE NOT (${narrow}) AND ${eligible}`;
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
	const ref = (column: string) => sql.ref(column);
	/** A case of the tenant the closure may hold. */
	const heldCase = (alias: string) =>
		sql`${ref(`${alias}.app_id`)} = ${appId} AND ${ref(`${alias}.project_id`)} = ${projectId}${
			withoutWorkerProfileRecords === true
				? sql` AND ${ref(`${alias}.worker_profile_origin_id`)} IS NULL`
				: sql``
		}`;
	const isOpen = (alias: string) =>
		sql<boolean>`${ref(`${alias}.status`)} IS DISTINCT FROM ${CLOSED}`;
	/**
	 * The case `key` names, if the closure may hold it, as the next item of a
	 * `FROM` list. Looked up per row, never joined: as a join the planner may
	 * pair the walk with the tenant's `cases` before it reaches the edge, a
	 * cross product it costs as cheap whenever the `(app_id, project_id)`
	 * estimate is small, as it is before a tenant's new rows are analyzed.
	 * `limit 1` trims nothing, because `case_id` is the key; it is what stops
	 * Postgres flattening the lookup back into that join. A condition on the
	 * case (`when`, over `found`) is tested inside the lookup, so the plan has
	 * no step of its own that passes each case found through it again.
	 */
	const caseNamed = (
		alias: string,
		key: RawBuilder<string>,
		when: RawBuilder<boolean> = sql<boolean>`true`,
	) => sql`
		CROSS JOIN LATERAL (
			SELECT found.case_id, found.status
			FROM ${keys === undefined ? sql`cases` : keys.caseWithId(key)} AS found
			WHERE found.case_id = ${key} AND ${heldCase("found")} AND ${when}
			LIMIT 1
		) AS ${sql.id(alias)}`;
	const seedValues = sql`${seed.values}::text[]`;
	/**
	 * The previous round of a walk, `walk` (the recursive query's own rows,
	 * which Postgres hands each round as the rows the round before it added),
	 * as ONE row holding those cases in an array, `round.frontier`, as the next
	 * item of a `FROM` list. A recursive term may not aggregate its own rows,
	 * so the array is a window over them, kept on its first row.
	 */
	const previousRound = (walk: string, where: RawBuilder<unknown>) => sql`
		FROM (
			SELECT array_agg(walk.case_id) OVER () AS frontier,
				row_number() OVER () AS position
			FROM ${sql.id(walk)} AS walk
			WHERE ${where}
		) AS round`;

	const ctes = db
		// `avail`: the seeds, then each host reached by walking UP extension
		// edges, with whether it is open. Restore seeds with the worker's open
		// cases, Search with its selected IDs, including closed explicit related
		// records, which it treats as open. The walk continues only FROM an open
		// case, which is what makes a closed host end the chain rather than
		// relay availability past itself.
		//
		// The walk runs round by round, as HQ's own `livequery` does. Its rows
		// are the cases it reached, one each, and `UNION` keeps a row only the
		// first time any round reaches it, so each round's rows are the cases
		// new to it, and the walk ends on any graph, cycles included. The walk
		// keeps no more than one row per case, so its cost grows with the
		// cases it reaches, however many rounds they take. Each round reads the
		// edges of all of the previous round's cases at once, from one array
		// (`previousRound`), and the walk starts from one array too: Postgres
		// estimates a recursive query from its first round, and an array's
		// estimate stays small. A walk that read edges once per reached case
		// would be planned from Postgres's estimate of a recursive query, ten
		// times its first round at each level: either as a lookup whose
		// estimated cost crosses the JIT thresholds of a small restore, or,
		// left free, as a scan of the edge table once per case.
		//
		// A Search seed is open to the walk whatever its status, so it may also
		// be reached as a closed host; `open` is then true on one of its rows.
		.withRecursive(
			"avail_walk(case_id, open)",
			() => sql<{ case_id: string; open: boolean }>`(
				SELECT start.id, true
				FROM unnest((
					SELECT array_agg(seed.case_id)
					FROM cases AS seed
					WHERE ${heldCase("seed")}
						${seed.column === "seed.owner_id" ? sql`AND ${isOpen("seed")}` : sql``}
						AND ${ref(seed.column)} = any(${seedValues})
				)) AS start(id)
				UNION
				SELECT host.case_id, ${isOpen("host")}
				${previousRound("avail_walk", sql`walk.open`)}
				CROSS JOIN LATERAL (
					SELECT DISTINCT hosts.next_id AS ancestor_id
					FROM (${frontierEdges(keys, "hosts")}) AS hosts
				) AS edge
				${caseNamed("host", sql.ref("edge.ancestor_id"))}
				WHERE round.position = 1
			)`,
		)
		// `live`: the available open cases that are NOT extension cases (HQ's
		// `enliven open roots` pass, both of its loops at once: an owned case
		// with any child edge is already not-an-extension, and a host reached at
		// one or more hops is precisely `has_live_extension`), then, round by
		// round, every case a live case steps to.
		//
		// `is_extension` is "has an extension edge AND no child edge", so a case
		// is NOT an extension exactly when the aggregate below finds no row:
		// `bool_and` over zero edges is NULL (a case with no index is not an
		// extension), false as soon as one edge is a child, and true only when
		// every edge is an extension. **The aggregate is load-bearing, not a
		// style choice.** Written as two plain `EXISTS` probes the same rule
		// reads more directly, and Postgres then lifts each one into a hashed
		// semi-join over the WHOLE tenant's `case_indices` joined to `cases`
		// (measured at ~110 ms of a ~210 ms statement on a 50k-case tenant
		// whose restore held 54 cases). A subquery carrying an aggregate cannot
		// be pulled up, so this one stays a correlated probe: a handful of index
		// rows per available case. The far case is looked up by its key within
		// the tenant, so a dangling or cross-tenant edge cannot answer the
		// question, and an unanalyzed new tenant cannot scan all its cases once
		// per seed. The aggregate reads the far case's id, which is never null,
		// so the lookup's row passes straight up from the index read rather than
		// through a step of its own.
		//
		// A live case steps UP any of its own edges to its parent or host,
		// whatever the ancestor's status, and DOWN an extension edge to an open
		// extension (or, for Search, to one of its seeds): two reads of the
		// frontier's edges, each an equality an index leads with, as HQ's
		// `get_related_indices` reads the same two directions. One read with an
		// OR across `case_id` and `ancestor_id` is no key for either index.
		.withRecursive(
			"live_walk(case_id)",
			() => sql<{ case_id: string }>`(
				SELECT avail.case_id
				FROM avail_walk AS avail
				WHERE avail.open AND NOT EXISTS (
					SELECT 1
					FROM ${keys === undefined ? sql`case_indices` : keys.edgesFrom(sql.ref("avail.case_id"))} AS probe
					CROSS JOIN LATERAL (
						SELECT far.case_id
						FROM ${keys === undefined ? sql`cases` : keys.caseWithId(sql.ref("probe.ancestor_id"))} AS far
						WHERE far.case_id = probe.ancestor_id
							AND far.app_id = ${appId} AND far.project_id = ${projectId}
						LIMIT 1
					) AS probe_far
					WHERE probe.case_id = avail.case_id AND probe.depth = 1
					HAVING bool_and(probe.relationship = 'extension' AND probe_far.case_id IS NOT NULL)
				)
				UNION
				SELECT nxt.case_id
				${previousRound("live_walk", sql`true`)}
				CROSS JOIN LATERAL (
					SELECT step.next_id, bool_or(step.upward) AS upward
					FROM (
						SELECT ancestors.next_id, true AS upward
						FROM (${frontierEdges(keys, "ancestors")}) AS ancestors
						UNION ALL
						SELECT extensions.next_id, false AS upward
						FROM (${frontierEdges(keys, "extensions")}) AS extensions
					) AS step
					GROUP BY step.next_id
				) AS hop
				${caseNamed(
					"nxt",
					sql.ref("hop.next_id"),
					sql<boolean>`(hop.upward OR ${isOpen("found")}${
						seed.column === "seed.case_id"
							? sql` OR found.case_id = any(${seedValues})`
							: sql``
					})`,
				)}
				WHERE round.position = 1
			)`,
		)
		// The closure: every case the walk reached, as the keys of one object
		// and as rows.
		.with(
			"live_reached(keys)",
			() => sql<{ keys: unknown }>`(
				SELECT coalesce(jsonb_object_agg(walk.case_id, true), '{}'::jsonb)
				FROM live_walk AS walk
			)`,
		)
		.with(
			"live(case_id)",
			() => sql<{ case_id: string }>`(
				SELECT jsonb_object_keys(keys) FROM live_reached
			)`,
		);
	const scoped = withStatementCtes(db, ctes);

	// Built off the statement's subquery handle, never off `scoped` or `db`.
	//
	// A Kysely creator carries its `WITH` clause into every query built from
	// it, so `scoped.selectFrom("live")` is the whole `WITH RECURSIVE avail…,
	// live… SELECT case_id FROM live` statement, not a reference to the CTE.
	// Used as a subquery that reads as `IN (WITH RECURSIVE … )`: a second,
	// independent copy of the closure per call site, and over the device
	// overlay a second copy of the patch too (`sql/statementDb.ts`).
	//
	// The CTE is already visible everywhere in the statement `creator` builds,
	// including a relation walk's leaf subqueries, so the reference is all that
	// is wanted here. The cast names `live` without attaching anything.
	const membership = (
		subqueriesOf(db) as unknown as Kysely<
			Database & { live: { case_id: string } }
		>
	)
		.selectFrom("live")
		.select("live.case_id");

	const closureKeys = sql`(SELECT keys FROM live_reached)`;

	return {
		creator: scoped,
		liveRows: (
			scoped as unknown as Kysely<Database & { live: { case_id: string } }>
		).selectFrom("live"),
		restrict: <QB>(qb: QB, casesAlias: string): QB =>
			(
				qb as {
					where: (column: string, op: "in", value: unknown) => QB;
				}
			).where(`${casesAlias}.case_id`, "in", membership),
		// The closure's ids as the keys of one object, read once for the
		// statement (it reads nothing of the row), so each row's test is a key
		// lookup. A membership Postgres may run as a join or as a subplan it
		// does not hash scans the closure once per row instead.
		restrictEachRow: <QB>(qb: QB, casesAlias: string): QB =>
			(qb as { where: (condition: RawBuilder<boolean>) => QB }).where(
				sql<boolean>`${closureKeys} ? ${sql.ref(`${casesAlias}.case_id`)}`,
			),
		holds: (casesAlias: string) =>
			sql<boolean>`${sql.ref(`${casesAlias}.case_id`)} in (${membership})`,
	};
}
