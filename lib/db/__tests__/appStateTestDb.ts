// lib/db/__tests__/appStateTestDb.ts
//
// Shared per-test-database harness for the `lib/db` app-state suites (apps,
// credits, run lifecycle, commit gate, listings, settings, run summaries,
// media metadata). It wraps `setupPerTestDatabase` (a fresh Postgres database
// per test, the `db.transaction()`-safe path the guarded-commit + claim
// transactions need) with three extra jobs every app-state suite shares:
//
//   1. clone the production-migrated database template so the
//      per-test database carries the `apps` / `blueprint_entities` /
//      `app_changes` / credit-ledger / media tables;
//   2. point `getAppDb()` at the per-test handle via `__setAppDbForTests`
//      (cleared in `afterEach`, so no injected handle leaks across files —
//      each test owns its injected handle);
//   3. hand the suite typed seed/read helpers for the two rows the run
//      lifecycle turns on — the `apps` row (with its nullable reservation +
//      run-lock column groups reassembled from the `AppReservation` /
//      `AppRunLock` shapes the tests speak) and the `credit_months` row.
//
// A suite calls `setupAppStateTestDb()` at module scope, then reads the live
// handle inside test bodies (`h.db()` / `h.pool()` throw outside a test, the
// same guard `setupPerTestDatabase` imposes).

import { createHash } from "node:crypto";
import { produce } from "immer";
import {
	Kysely,
	PostgresDialect,
	type PostgresPool,
	sql,
	type Transaction,
} from "kysely";
import type { Pool } from "pg";
import { afterEach, beforeEach, vi } from "vitest";
import { __setAuthDbForTests, type AuthDatabase } from "@/lib/auth/db";
import { up as installAuthMemberSerialization } from "@/lib/auth/migrations/20260722070000_auth_member_serialization";
import * as caseStoreConnection from "@/lib/case-store/postgres/connection";
import { setupPerTestDatabase } from "@/lib/case-store/sql/__tests__/perTestDatabase";
import {
	decomposeBlueprint,
	entityRowStatements,
} from "@/lib/db/blueprintRows";
import {
	__setAppDbForTests,
	__setAppPoolForTests,
	type AppDatabase,
} from "@/lib/db/pg";
import type { AppReservation, AppRunLock } from "@/lib/db/types";
import {
	hydratePersistedBlueprint,
	toPersistableDoc,
} from "@/lib/doc/fieldParent";
import { applyMutations } from "@/lib/doc/mutations";
import { canonicalAppGenesis } from "@/lib/doc/scaffolds";
import type { BlueprintDoc, BlueprintDocShape } from "@/lib/domain";
import { APP_GENESIS_FALLBACK_NAME } from "@/lib/domain/blueprint";

/** The reservation/run-lock column groups a test controls, in the same
 *  optional-object shape `runLeaseState` reads — mapped onto the flat
 *  `res_*` / `lock_*` columns by {@link seedApp}. */
export interface SeedAppOptions {
	id?: string;
	owner?: string;
	project_id?: string;
	app_name?: string;
	status?: "generating" | "complete" | "error";
	awaiting_input?: boolean;
	error_type?: string | null;
	updated_at?: Date;
	created_at?: Date;
	run_id?: string | null;
	run_holder_nonce?: string | null;
	deleted_at?: Date | null;
	recoverable_until?: Date | null;
	module_count?: number;
	form_count?: number;
	connect_roles?: ("learn" | "deliver")[];
	/** The credit-reservation marker, or null/omitted for none. */
	reservation?: AppReservation | null;
	/** The exclusive edit lease, or null/omitted for none. */
	run_lock?: AppRunLock | null;
}

/** The design-session fixture a test controls, in the same optional-object
 *  shape the app seeder uses — mapped onto the closed holder/reservation
 *  column groups by {@link seedDesignSession}. */
export interface SeedDesignSessionOptions {
	id?: string;
	authoring_version?: 0 | 1;
	mode?: "build" | "edit";
	project_id?: string;
	owner_user_id?: string;
	proposed_app_id?: string | null;
	app_id?: string | null;
	state?: "active" | "materialized" | "completed" | "abandoned";
	awaiting_input?: boolean;
	run_id?: string | null;
	run_holder_nonce?: string | null;
	run_actor_user_id?: string | null;
	run_lease_expires_at?: Date | null;
	last_error_type?: string | null;
	/** The credit-reservation marker, or null/omitted for none. */
	reservation?: AppReservation | null;
	updated_at?: Date;
}

export interface AppStateTestDb {
	/** One transaction on the per-test handle, for suites that must write the
	 *  way an authoritative writer does rather than through a seed helper. */
	withTransaction<T>(
		body: (tx: Transaction<AppDatabase>) => Promise<T>,
	): Promise<T>;
	/** The injected `Kysely<AppDatabase>` for the current test. Throws outside a test body. */
	db(): Kysely<AppDatabase>;
	/** The per-test `pg.Pool` for raw queries. Throws outside a test body. */
	pool(): Pool;
	/** The per-test database URI (for a second connection in contention tests). */
	uri(): string;
	/** Insert an `apps` row at a controlled run/credit state; returns its id. */
	seedApp(opts?: SeedAppOptions): Promise<string>;
	/**
	 * Insert only the raw `apps` row, with no Blueprint entities. Reserved for
	 * tests whose subject is malformed persisted state; ordinary fixtures use
	 * {@link seedApp} and therefore start from canonical valid genesis.
	 */
	seedRawApp(opts?: SeedAppOptions): Promise<string>;
	/**
	 * Insert an `apps` row AND its `blueprint_entities` rows for a given
	 * `BlueprintDoc` (the guarded-commit path reads the assembled blueprint, so
	 * a bare row isn't enough). Scalars + entity rows land at `mutation_seq: 0`,
	 * `status: complete`. Returns its id.
	 */
	seedAppWithBlueprint(
		doc: BlueprintDocShape,
		opts?: {
			id?: string;
			owner?: string;
			projectId?: string;
		},
	): Promise<string>;
	/** Insert or replace a Project membership used by authoritative app writers. */
	seedProjectMember(
		userId: string,
		projectId: string,
		role?: "viewer" | "editor" | "admin" | "owner",
	): Promise<void>;
	/** Remove a Project membership, as a person removed from the Project is. */
	removeProjectMember(userId: string, projectId: string): Promise<void>;
	/**
	 * Move an app (and its case rows) to another Project the way the database
	 * requires. A bare `UPDATE apps SET project_id` is refused: the app-Project
	 * trigger demands an exact same-sequence `project-move` app change whose
	 * `from`/`to` match the transition. Tests that only need an app to have
	 * changed Projects call this instead of writing the flip by hand.
	 */
	moveAppToProject(
		appId: string,
		toProjectId: string,
		actorUserId: string,
	): Promise<void>;
	/** Insert (or replace) a `credit_months` row for a user's current/other period. */
	seedCreditMonth(
		userId: string,
		period: string,
		balance: { allowance: number; consumed: number; bonus: number },
	): Promise<void>;
	/** Read a `credit_months` row's `consumed`, or undefined when the row is absent. */
	readConsumed(userId: string, period: string): Promise<number | undefined>;
	/** Read the full `apps` row (raw columns). */
	readAppRow(appId: string): Promise<Record<string, unknown> | undefined>;
	/** Reassemble the reservation marker off an `apps` row's `res_*` columns. */
	readReservation(appId: string): Promise<AppReservation | undefined>;
	/** Reassemble the run-lock off an `apps` row's `lock_*` columns. */
	readRunLock(appId: string): Promise<AppRunLock | undefined>;
	/** Insert a `design_sessions` row at a controlled run/credit state;
	 *  returns its id. Seeds the owner's Project membership like the app
	 *  seeder does. */
	seedDesignSession(opts?: SeedDesignSessionOptions): Promise<string>;
	/**
	 * Insert a full FK-valid design lineage — session, accepted revision,
	 * build plan, and one running slice attempt — and return the identity set
	 * a change set's `ChangeSetLineage` needs. The artifact rows are raw
	 * digest-valid stubs (never read back through the artifact store); suites
	 * whose subject is artifact CONTENT write through the real store instead.
	 */
	seedDesignLineage(
		opts?: SeedDesignSessionOptions & {
			/** Attach the artifact rows to an already-created session (one a
			 *  suite claimed through the real protocol) instead of seeding one. */
			existingSessionId?: string;
		},
	): Promise<{
		designSessionId: string;
		designRevisionId: string;
		designRevisionDigest: string;
		buildPlanId: string;
		buildPlanDigest: string;
		sliceId: string;
		attemptId: string;
	}>;
	/** Read the full `design_sessions` row (raw columns). */
	readDesignSessionRow(
		designSessionId: string,
	): Promise<Record<string, unknown> | undefined>;
	/** Reassemble the reservation marker off a session row's `res_*` columns. */
	readDesignSessionReservation(
		designSessionId: string,
	): Promise<AppReservation | undefined>;
}

const DEFAULT_APP_ID = "app-under-test";

/** Build the exact smallest export-ready document production app genesis uses. */
export function canonicalTestBlueprint(
	appId: string,
	requestedName?: string,
): BlueprintDoc {
	const empty = hydratePersistedBlueprint({
		appId,
		appName: APP_GENESIS_FALLBACK_NAME,
		connectRoles: [],
		appSettings: { showSavedForms: false, showIncompleteForms: false },
		caseTypes: null,
		modules: {},
		forms: {},
		fields: {},
		moduleOrder: [],
		formOrder: {},
		fieldOrder: {},
	});
	const genesis = canonicalAppGenesis(empty, requestedName);
	return produce(empty, (draft) => {
		applyMutations(draft, genesis.mutations);
	});
}

/**
 * Wire the per-test Postgres database + migrations + the `getAppDb` injection
 * for an app-state suite. Registers its own `beforeEach`/`afterEach`; the
 * returned helpers are only valid inside a test body.
 * `authSchema: "migrated"` clones the real Better Auth and Nova auth-app
 * migrations too, with FK-valid user/Project/member fixtures. Use it for
 * authorization and cross-store behavior. The default compact membership
 * table is limited to app-state tests that do not exercise auth schema rules.
 */
export function setupAppStateTestDb(
	prefix = "app_state_",
	options: {
		authSchema?: "migrated";
		poolMax?: number;
		/** Start from the case-store migrations named before this one, the
		 * database a deploy of the previous revision leaves, so the test applies
		 * the rest itself. Needs `authSchema: "migrated"`. */
		caseStoreMigrationsBefore?: string;
		/** With `caseStoreMigrationsBefore`: the earlier database with the Connect
		 * roles column (`20261208000000_connect_activity_roles`) already applied
		 * and every app written in the roles representation, as the release's
		 * Connect conversion leaves it. A rehearsal of another cutover in one
		 * representation starts here; the release composes the two. */
		connectRolesApplied?: true;
	} = {},
): AppStateTestDb {
	const before = options.caseStoreMigrationsBefore;
	const connectRolesApplied = options.connectRolesApplied === true;
	if (before !== undefined && options.authSchema !== "migrated") {
		throw new Error(
			'setupAppStateTestDb: caseStoreMigrationsBefore needs authSchema: "migrated", which owns the template it prepares.',
		);
	}
	const handle = setupPerTestDatabase({
		...(before === undefined ? { schema: "migrated" as const } : {}),
		databaseNamePrefix: prefix,
		poolMax: options.poolMax,
		...(options.authSchema === "migrated"
			? {
					establishLocalMigrationAuthority: true as const,
					prepareTemplate: async (db: Kysely<unknown>, pool: Pool) => {
						if (before !== undefined) {
							const [{ Migrator }, { caseStoreMigrations }] = await Promise.all(
								[
									import("kysely/migration"),
									import("@/lib/case-store/migrations"),
								],
							);
							const result = await new Migrator({
								db,
								provider: {
									getMigrations: async () =>
										Object.fromEntries(
											Object.entries(caseStoreMigrations).filter(
												([name]) => name < before,
											),
										),
								},
							}).migrateToLatest();
							if (result.error !== undefined) throw result.error;
							if (connectRolesApplied) {
								const { up } = await import(
									"@/lib/case-store/migrations/20261208000000_connect_activity_roles"
								);
								await db.transaction().execute((tx) => up(tx));
							}
						}
						const [
							{ getMigrations },
							{ authMigrateOptions },
							{ runAuthAppMigrations },
						] = await Promise.all([
							import("better-auth/db/migration"),
							import("@/lib/auth-migrate-options"),
							import("@/lib/auth/migrate"),
						]);
						const { runMigrations } = await getMigrations(
							authMigrateOptions(pool),
						);
						await runMigrations();
						await runAuthAppMigrations(db);
					},
				}
			: {}),
	});
	let injected: Kysely<AppDatabase> | null = null;
	let restoreCaseDatabase: (() => void) | undefined;

	beforeEach(async () => {
		if (options.authSchema !== "migrated")
			await handle.pool.query(`
			CREATE TABLE auth_member (
				id text PRIMARY KEY,
				"userId" text NOT NULL,
				"organizationId" text NOT NULL,
				role text NOT NULL,
				UNIQUE ("organizationId", "userId")
			)
		`);
		injected = new Kysely<AppDatabase>({
			dialect: new PostgresDialect({
				pool: handle.pool as unknown as PostgresPool,
			}),
		});
		__setAppDbForTests(injected);
		__setAppPoolForTests(handle.pool);
		// App state and runtime cases share one production database. Preserve
		// the real case-store factories and authorization callbacks, redirecting
		// only their connection to this same isolated database.
		const caseDatabase = vi
			.spyOn(caseStoreConnection, "getCaseStoreDatabase")
			.mockResolvedValue(handle.db);
		restoreCaseDatabase = () => caseDatabase.mockRestore();
		/* The non-transactional membership reads (`projectRoleFor`, behind the
		 * app/target scope resolvers) go through `getAuthDb`; point it at the
		 * same per-test database, whose `auth_member` this harness creates. */
		__setAuthDbForTests(injected as unknown as Kysely<AuthDatabase>);
		if (options.authSchema !== "migrated")
			await installAuthMemberSerialization(
				injected as unknown as Kysely<unknown>,
			);
	});

	afterEach(async () => {
		__setAppDbForTests(null);
		__setAppPoolForTests(null);
		__setAuthDbForTests(null);
		restoreCaseDatabase?.();
		restoreCaseDatabase = undefined;
		// The wrapper Kysely rides the per-test pool `setupPerTestDatabase`
		// destroys in its own afterEach; destroying it here would double-close.
		injected = null;
	});

	const db = (): Kysely<AppDatabase> => {
		if (injected === null) {
			throw new Error("appStateTestDb.db() read outside a test body");
		}
		return injected;
	};

	async function insertAppFixture(
		opts: SeedAppOptions,
		doc: BlueprintDocShape | null,
	): Promise<string> {
		const id = opts.id ?? DEFAULT_APP_ID;
		const appName = opts.app_name ?? "";
		const reservation = opts.reservation ?? undefined;
		const lock = opts.run_lock ?? undefined;
		const owner = opts.owner ?? "owner-test";
		const projectId = opts.project_id ?? "project-test";
		const persistable = doc === null ? null : toPersistableDoc(doc);
		const connectRoles = opts.connect_roles ?? persistable?.connectRoles ?? [];
		const releasedRoles =
			before !== undefined &&
			!connectRolesApplied &&
			before <= "20261208000000_connect_activity_roles";
		if (releasedRoles && connectRoles.length > 1)
			throw new Error(
				"The selected historical schema stores only one Connect role.",
			);
		const formCount =
			persistable?.moduleOrder.reduce(
				(sum, moduleUuid) =>
					sum + (persistable.formOrder[moduleUuid]?.length ?? 0),
				0,
			) ?? 0;
		await seedProjectMember(owner, projectId, "owner");
		await db()
			.transaction()
			.execute(async (tx) => {
				await tx
					.insertInto("apps")
					.values({
						id,
						owner,
						project_id: projectId,
						app_name: appName,
						app_name_lower: appName.toLowerCase(),
						...(releasedRoles
							? { connect_type: connectRoles[0] ?? null }
							: { connect_roles: connectRoles }),
						case_types:
							persistable?.caseTypes == null
								? null
								: JSON.stringify(persistable.caseTypes),
						localization:
							persistable?.localization === undefined
								? null
								: JSON.stringify(persistable.localization),
						app_settings:
							persistable === null
								? null
								: JSON.stringify(persistable.appSettings),
						logo: persistable?.logo ?? null,
						module_count:
							opts.module_count ?? persistable?.moduleOrder.length ?? 0,
						form_count: opts.form_count ?? formCount,
						mutation_seq: 0,
						status: opts.status ?? "complete",
						awaiting_input: opts.awaiting_input ?? false,
						error_type: opts.error_type ?? null,
						deleted_at: opts.deleted_at ?? null,
						recoverable_until: opts.recoverable_until ?? null,
						run_id: opts.run_id ?? null,
						run_holder_nonce: opts.run_holder_nonce ?? null,
						res_period: reservation?.period ?? null,
						res_reserved: reservation?.reserved ?? null,
						res_settled: reservation ? reservation.settled : null,
						res_user_id: reservation?.userId ?? null,
						res_run_id: reservation?.runId ?? null,
						lock_run_id: lock?.runId ?? null,
						lock_actor_user_id: lock?.actorUserId ?? null,
						lock_expire_at: lock?.expireAt ?? null,
						...(opts.updated_at && { updated_at: opts.updated_at }),
						...(opts.created_at && { created_at: opts.created_at }),
					})
					.execute();
				if (persistable !== null) {
					for (const statement of entityRowStatements(
						decomposeBlueprint(persistable),
					)) {
						await tx
							.insertInto("blueprint_entities")
							.values(
								statement.map((row) => ({
									app_id: id,
									uuid: row.uuid,
									kind: row.kind,
									parent_uuid: row.parent_uuid,
									ordinal: row.ordinal,
									data: JSON.stringify(row.data),
								})),
							)
							.execute();
					}
				}
			});
		return id;
	}

	async function seedApp(opts: SeedAppOptions = {}): Promise<string> {
		const id = opts.id ?? DEFAULT_APP_ID;
		const doc = canonicalTestBlueprint(id, opts.app_name);
		return insertAppFixture(
			{
				...opts,
				id,
				app_name: doc.appName,
			},
			doc,
		);
	}

	async function seedRawApp(opts: SeedAppOptions = {}): Promise<string> {
		return insertAppFixture(opts, null);
	}

	async function seedAppWithBlueprint(
		doc: BlueprintDocShape,
		opts: { id?: string; owner?: string; projectId?: string } = {},
	): Promise<string> {
		const id = opts.id ?? crypto.randomUUID();
		return insertAppFixture(
			{
				id,
				app_name: doc.appName,
				...(opts.owner !== undefined && { owner: opts.owner }),
				...(opts.projectId !== undefined && { project_id: opts.projectId }),
			},
			{ ...doc, appId: id },
		);
	}

	async function seedProjectMember(
		userId: string,
		projectId: string,
		role: "viewer" | "editor" | "admin" | "owner" = "editor",
	): Promise<void> {
		if (options.authSchema === "migrated") {
			const authDb = db() as unknown as Kysely<AuthDatabase>;
			const now = new Date();
			await sql`
    INSERT INTO auth_user (id, name, email, "emailVerified", "createdAt", "updatedAt")
    VALUES (${userId}, ${userId}, ${`${createHash("sha256").update(userId).digest("hex")}@fixtures.invalid`}, true, ${now}, ${now})
    ON CONFLICT (id) DO NOTHING
   `.execute(db());
			await authDb
				.insertInto("auth_organization")
				.values({
					id: projectId,
					name: projectId,
					slug: projectId,
					createdAt: now,
					metadata: null,
					logo: null,
				})
				.onConflict((conflict) => conflict.column("id").doNothing())
				.execute();
			const member = await authDb
				.selectFrom("auth_member")
				.select("id")
				.where("userId", "=", userId)
				.where("organizationId", "=", projectId)
				.executeTakeFirst();
			if (member)
				await authDb
					.updateTable("auth_member")
					.set({ role })
					.where("id", "=", member.id)
					.execute();
			else
				await authDb
					.insertInto("auth_member")
					.values({
						id: crypto.randomUUID(),
						userId,
						organizationId: projectId,
						role,
						createdAt: now,
					})
					.execute();
			return;
		}
		await sql`
			INSERT INTO auth_member (id, "userId", "organizationId", role)
			VALUES (${crypto.randomUUID()}, ${userId}, ${projectId}, ${role})
			ON CONFLICT ("organizationId", "userId")
			DO UPDATE SET role = EXCLUDED.role
		`.execute(db());
	}

	async function removeProjectMember(
		userId: string,
		projectId: string,
	): Promise<void> {
		await sql`
			DELETE FROM auth_member
			WHERE "userId" = ${userId} AND "organizationId" = ${projectId}
		`.execute(db());
	}

	async function moveAppToProject(
		appId: string,
		toProjectId: string,
		actorUserId: string,
	): Promise<void> {
		await db()
			.transaction()
			.execute(async (tx) => {
				const app = await tx
					.selectFrom("apps")
					.select(["project_id", "mutation_seq"])
					.where("id", "=", appId)
					.forUpdate()
					.executeTakeFirstOrThrow();
				const seq = Number(app.mutation_seq) + 1;
				// The change row must exist before the app row moves: the trigger
				// looks for it at exactly `NEW.mutation_seq`.
				await tx
					.insertInto("app_changes")
					.values({
						app_id: appId,
						seq,
						batch_id: crypto.randomUUID(),
						run_id: null,
						actor_id: actorUserId,
						kind: "project-move",
						mutations: "[]",
						from_project_id: app.project_id,
						to_project_id: toProjectId,
					})
					.execute();
				await tx
					.updateTable("apps")
					.set({ project_id: toProjectId, mutation_seq: seq })
					.where("id", "=", appId)
					.execute();
				await sql`
					UPDATE cases SET project_id = ${toProjectId} WHERE app_id = ${appId}
				`.execute(tx);
			});
	}

	async function seedCreditMonth(
		userId: string,
		period: string,
		balance: { allowance: number; consumed: number; bonus: number },
	): Promise<void> {
		await db()
			.insertInto("credit_months")
			.values({ user_id: userId, period, ...balance, updated_at: new Date() })
			.onConflict((oc) =>
				oc.columns(["user_id", "period"]).doUpdateSet({
					allowance: balance.allowance,
					consumed: balance.consumed,
					bonus: balance.bonus,
					updated_at: new Date(),
				}),
			)
			.execute();
	}

	async function readConsumed(
		userId: string,
		period: string,
	): Promise<number | undefined> {
		const row = await db()
			.selectFrom("credit_months")
			.select("consumed")
			.where("user_id", "=", userId)
			.where("period", "=", period)
			.executeTakeFirst();
		return row?.consumed;
	}

	async function readAppRow(
		appId: string,
	): Promise<Record<string, unknown> | undefined> {
		return (await db()
			.selectFrom("apps")
			.selectAll()
			.where("id", "=", appId)
			.executeTakeFirst()) as Record<string, unknown> | undefined;
	}

	async function readReservation(
		appId: string,
	): Promise<AppReservation | undefined> {
		const row = await db()
			.selectFrom("apps")
			.select([
				"res_period",
				"res_reserved",
				"res_settled",
				"res_user_id",
				"res_run_id",
			])
			.where("id", "=", appId)
			.executeTakeFirst();
		if (!row || row.res_period === null) return undefined;
		return {
			period: row.res_period,
			reserved: row.res_reserved ?? 0,
			settled: !!row.res_settled,
			...(row.res_user_id !== null && { userId: row.res_user_id }),
			...(row.res_run_id !== null && { runId: row.res_run_id }),
		};
	}

	async function readRunLock(appId: string): Promise<AppRunLock | undefined> {
		const row = await db()
			.selectFrom("apps")
			.select(["lock_run_id", "lock_actor_user_id", "lock_expire_at"])
			.where("id", "=", appId)
			.executeTakeFirst();
		if (!row || row.lock_run_id === null) return undefined;
		return {
			runId: row.lock_run_id,
			actorUserId: row.lock_actor_user_id ?? "",
			expireAt: row.lock_expire_at ?? new Date(0),
		};
	}

	async function seedDesignSession(
		opts: SeedDesignSessionOptions = {},
	): Promise<string> {
		const id = opts.id ?? crypto.randomUUID();
		const mode = opts.mode ?? "build";
		const owner = opts.owner_user_id ?? "owner-test";
		const projectId = opts.project_id ?? "project-test";
		const reservation = opts.reservation ?? undefined;
		await seedProjectMember(owner, projectId, "owner");
		await db()
			.insertInto("design_sessions")
			.values({
				id,
				authoring_version: opts.authoring_version ?? 1,
				mode,
				project_id: projectId,
				owner_user_id: owner,
				proposed_app_id:
					opts.proposed_app_id !== undefined
						? opts.proposed_app_id
						: mode === "build"
							? crypto.randomUUID()
							: null,
				app_id: opts.app_id ?? null,
				state: opts.state ?? "active",
				awaiting_input: opts.awaiting_input ?? false,
				run_id: opts.run_id ?? null,
				run_holder_nonce: opts.run_holder_nonce ?? null,
				run_actor_user_id: opts.run_actor_user_id ?? null,
				run_mode: opts.run_id != null ? "build" : null,
				run_lease_expires_at: opts.run_lease_expires_at ?? null,
				res_period: reservation?.period ?? null,
				res_reserved: reservation?.reserved ?? null,
				res_settled: reservation ? reservation.settled : null,
				res_user_id: reservation?.userId ?? null,
				res_run_id: reservation?.runId ?? null,
				last_error_type: opts.last_error_type ?? null,
				active_design_revision_id: null,
				active_build_plan_id: null,
				...(opts.updated_at && { updated_at: opts.updated_at }),
			})
			.execute();
		return id;
	}

	async function seedDesignLineage(
		opts: SeedDesignSessionOptions & { existingSessionId?: string } = {},
	) {
		const designSessionId =
			opts.existingSessionId ?? (await seedDesignSession(opts));
		const designRevisionId = crypto.randomUUID();
		const buildPlanId = crypto.randomUUID();
		const sliceId = crypto.randomUUID();
		const attemptId = crypto.randomUUID();
		const digestOf = (seed: string) =>
			createHash("sha256").update(seed).digest("hex");
		const designRevisionDigest = digestOf(`revision:${designRevisionId}`);
		const buildPlanDigest = digestOf(`plan:${buildPlanId}`);
		const packageDigest = digestOf(`package:${designSessionId}`);
		await db()
			.insertInto("design_source_packages")
			.values({
				id: crypto.randomUUID(),
				design_session_id: designSessionId,
				project_id: opts.project_id ?? "project-test",
				package_digest: packageDigest,
				created_by_run_id: "run-lineage-seed",
				payload: JSON.stringify({}),
			})
			.execute();
		await db()
			.insertInto("design_revisions")
			.values({
				id: designRevisionId,
				design_session_id: designSessionId,
				revision: 1,
				parent_revision_id: null,
				lifecycle: "accepted",
				artifact_digest: designRevisionDigest,
				contract_digest: digestOf(`contract:${designRevisionId}`),
				source_package_digest: packageDigest,
				producer_model: "seed-model",
				prompt_version: "seed-v1",
				created_by_run_id: "run-lineage-seed",
				envelope: JSON.stringify({}),
			})
			.execute();
		await db()
			.insertInto("design_build_plans")
			.values({
				id: buildPlanId,
				design_session_id: designSessionId,
				design_revision_id: designRevisionId,
				design_revision_digest: designRevisionDigest,
				plan_digest: buildPlanDigest,
				artifact_digest: buildPlanDigest,
				producer_model: "seed-model",
				prompt_version: "seed-v1",
				created_by_run_id: "run-lineage-seed",
				envelope: JSON.stringify({}),
			})
			.execute();
		await db()
			.insertInto("design_slice_attempts")
			.values({
				id: attemptId,
				design_session_id: designSessionId,
				design_revision_id: designRevisionId,
				design_revision_digest: designRevisionDigest,
				build_plan_id: buildPlanId,
				build_plan_digest: buildPlanDigest,
				slice_id: sliceId,
				attempt: 1,
				base_kind: "empty-genesis",
				base_app_id: null,
				base_proposed_app_id: crypto.randomUUID(),
				base_seq: null,
				base_snapshot_digest: digestOf(`base:${attemptId}`),
				change_set_id: null,
				executor_model: "seed-model",
				prompt_version: "seed-v1",
				brief_digest: digestOf(`brief:${attemptId}`),
				status: "running",
				failure_code: null,
			})
			.execute();
		return {
			designSessionId,
			designRevisionId,
			designRevisionDigest,
			buildPlanId,
			buildPlanDigest,
			sliceId,
			attemptId,
		};
	}

	async function readDesignSessionRow(
		designSessionId: string,
	): Promise<Record<string, unknown> | undefined> {
		return (await db()
			.selectFrom("design_sessions")
			.selectAll()
			.where("id", "=", designSessionId)
			.executeTakeFirst()) as Record<string, unknown> | undefined;
	}

	async function readDesignSessionReservation(
		designSessionId: string,
	): Promise<AppReservation | undefined> {
		const row = await db()
			.selectFrom("design_sessions")
			.select([
				"res_period",
				"res_reserved",
				"res_settled",
				"res_user_id",
				"res_run_id",
			])
			.where("id", "=", designSessionId)
			.executeTakeFirst();
		if (!row || row.res_period === null) return undefined;
		return {
			period: row.res_period,
			reserved: row.res_reserved ?? 0,
			settled: !!row.res_settled,
			...(row.res_user_id !== null && { userId: row.res_user_id }),
			...(row.res_run_id !== null && { runId: row.res_run_id }),
		};
	}

	return {
		withTransaction: <T>(
			body: (tx: Transaction<AppDatabase>) => Promise<T>,
		): Promise<T> => db().transaction().execute(body),
		db,
		pool: () => handle.pool,
		uri: () => handle.uri,
		seedApp,
		seedRawApp,
		seedAppWithBlueprint,
		seedProjectMember,
		removeProjectMember,
		moveAppToProject,
		seedCreditMonth,
		readConsumed,
		readAppRow,
		readReservation,
		readRunLock,
		seedDesignSession,
		seedDesignLineage,
		readDesignSessionRow,
		readDesignSessionReservation,
	};
}
