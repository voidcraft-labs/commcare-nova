import { getMigrations } from "better-auth/db/migration";
import {
	Kysely,
	PostgresDialect,
	type PostgresPool,
	sql,
	type Transaction,
} from "kysely";
import { Client, Pool } from "pg";
import { describe, expect, test, vi } from "vitest";
import { retainedDocument } from "@/__tests__/helpers/admittedSource";
import { insertThreadFixture } from "@/__tests__/helpers/threadFixture";
import { runAuthAppMigrations } from "@/lib/auth/migrate";
import { authMigrateOptions } from "@/lib/auth-migrate-options";
import { runCaseStoreMigrations } from "@/lib/case-store/migrate";
import * as caseStoreConnection from "@/lib/case-store/postgres/connection";
import {
	AUDIT_DB_ROLE_CONNECTION_LIMIT,
	CAPTURE_CLEANUP_DB_ROLE_CONNECTION_LIMIT,
	CASE_RUNTIME_SCHEMA,
	DATABASE_CONNECTION_OPTIONS,
	MIGRATION_DB_ROLE_CONNECTION_LIMIT,
	RUNTIME_DB_ROLE_CONNECTION_LIMIT,
} from "@/lib/case-store/postgres/connection";
import { setupPerTestDatabase } from "@/lib/case-store/sql/__tests__/perTestDatabase";
import { authoredCaseIdPrefix } from "@/lib/domain/caseOperationIdentity";
import { asUuid } from "@/lib/domain/uuid";
import {
	type DatabaseOwnerBootstrapConfig,
	executeDatabaseOwnerBootstrap,
	quoteIdentifier,
} from "@/scripts/infra/databaseOwnerBootstrap";
import { readAppChangeStreamRowsSince } from "../appChangeStream";
import { createExplicitBlankApp } from "../appGenesis";
import { runCaptureCleanupSchemaProbe } from "../captureCleanupSchemaProbe";
import { __setAppDbForTests, type AppDatabase } from "../pg";
import {
	convergeDatabasePrivileges,
	type DatabasePrivilegeRoleConfig,
} from "../privilegeConvergence";
import { runCanonicalRuntimeDatabaseProbe } from "../runtimeDatabaseProbe";
import { retainThreadSource } from "../threadSources";

const h = setupPerTestDatabase({
	databaseNamePrefix: "privilege_convergence_",
	establishLocalMigrationAuthority: true,
});

type BootstrapTestRoleConfig = DatabasePrivilegeRoleConfig;

async function asRole<T>(
	db: Kysely<unknown>,
	role: string,
	body: (tx: Transaction<unknown>) => Promise<T>,
): Promise<T> {
	return db.transaction().execute(async (tx) => {
		await sql`SET LOCAL ROLE ${sql.id(role)}`.execute(tx);
		await sql`
			SET LOCAL search_path TO public, ${sql.id(CASE_RUNTIME_SCHEMA)}
		`.execute(tx);
		return body(tx);
	});
}

async function createRoles(
	db: Kysely<unknown>,
): Promise<BootstrapTestRoleConfig> {
	const suffix = Math.random().toString(36).slice(2, 10);
	const config = {
		migrationRole: `nova_migrate_${suffix}`,
		runtimeRole: `nova_runtime_${suffix}`,
		cleanupRole: `nova_cleanup_${suffix}`,
		auditRole: `nova_audit_${suffix}`,
	};
	for (const role of [
		config.migrationRole,
		config.runtimeRole,
		config.cleanupRole,
		config.auditRole,
	]) {
		await sql`CREATE ROLE ${sql.id(role)} LOGIN`.execute(db);
	}
	for (const [role, connectionLimit] of [
		[config.migrationRole, MIGRATION_DB_ROLE_CONNECTION_LIMIT],
		[config.runtimeRole, RUNTIME_DB_ROLE_CONNECTION_LIMIT],
		[config.cleanupRole, CAPTURE_CLEANUP_DB_ROLE_CONNECTION_LIMIT],
		[config.auditRole, AUDIT_DB_ROLE_CONNECTION_LIMIT],
	] as const) {
		await sql`
			ALTER ROLE ${sql.id(role)}
			CONNECTION LIMIT ${sql.raw(String(connectionLimit))}
		`.execute(db);
	}
	await sql`
		GRANT ${sql.id(config.runtimeRole)}
		TO ${sql.id(config.migrationRole)}
	`.execute(db);
	const identity = await sql<{ name: string }>`
		SELECT current_user AS name
	`.execute(db);
	const bootstrapUser = identity.rows[0]?.name;
	if (!bootstrapUser) throw new Error("Current role query returned no row.");
	await sql`
		GRANT ${sql.id(config.runtimeRole)}, ${sql.id(config.migrationRole)},
			${sql.id(config.cleanupRole)}
			, ${sql.id(config.auditRole)}
		TO ${sql.id(bootstrapUser)}
	`.execute(db);
	return config;
}

async function createLegacyBootstrapRoles(db: Kysely<unknown>): Promise<{
	readonly convergence: DatabasePrivilegeRoleConfig;
	readonly bootstrap: DatabaseOwnerBootstrapConfig;
	readonly bootstrapRole: string;
	readonly cleanupRole: string;
	readonly legacyRole: string;
}> {
	const suffix = Math.random().toString(36).slice(2, 10);
	const convergence = {
		migrationRole: `nova_migrate_legacy_${suffix}`,
		runtimeRole: `nova_runtime_legacy_${suffix}`,
		cleanupRole: `nova_cleanup_legacy_${suffix}`,
		auditRole: `nova_audit_legacy_${suffix}`,
	};
	const cleanupRole = convergence.cleanupRole;
	const legacyRole = `nova_legacy_${suffix}`;
	const bootstrapRole = `nova_bootstrap_${suffix}`;
	for (const role of [
		convergence.migrationRole,
		convergence.runtimeRole,
		cleanupRole,
		convergence.auditRole,
	]) {
		await sql`CREATE ROLE ${sql.id(role)} LOGIN`.execute(db);
	}
	await sql`CREATE ROLE ${sql.id(legacyRole)} NOLOGIN`.execute(db);
	await sql`
		CREATE ROLE ${sql.id(bootstrapRole)} NOLOGIN SUPERUSER CREATEDB CREATEROLE
	`.execute(db);
	await sql`
		GRANT ${sql.id(convergence.runtimeRole)}
		TO ${sql.id(convergence.migrationRole)}
	`.execute(db);
	await sql`
		GRANT ${sql.id(convergence.runtimeRole)},
			${sql.id(convergence.migrationRole)}, ${sql.id(cleanupRole)},
			${sql.id(convergence.auditRole)}, ${sql.id(legacyRole)}
		TO ${sql.id(bootstrapRole)}
	`.execute(db);
	await sql`
		GRANT ${sql.id(legacyRole)} TO ${sql.id(convergence.runtimeRole)}
	`.execute(db);
	await sql`
		ALTER DATABASE ${sql.id(h.databaseName)} OWNER TO ${sql.id(legacyRole)}
	`.execute(db);
	return {
		convergence,
		bootstrap: {
			database: h.databaseName,
			migrationRole: convergence.migrationRole,
			runtimeRole: convergence.runtimeRole,
			cleanupRole,
			auditRole: convergence.auditRole,
			legacyRole,
			migrationConnectionLimit: MIGRATION_DB_ROLE_CONNECTION_LIMIT,
			runtimeConnectionLimit: RUNTIME_DB_ROLE_CONNECTION_LIMIT,
			cleanupConnectionLimit: CAPTURE_CLEANUP_DB_ROLE_CONNECTION_LIMIT,
			auditConnectionLimit: AUDIT_DB_ROLE_CONNECTION_LIMIT,
			// The pinned test image intentionally exercises the compiler's three
			// data extensions but does not package Cloud SQL's pgAudit library.
			// Production uses DATABASE_OWNER_BOOTSTRAP_CONFIG's four-extension
			// contract, pinned by the bootstrap unit tests and deploy preflight.
			requiredExtensions: [],
		},
		bootstrapRole,
		cleanupRole,
		legacyRole,
	};
}

async function createMigrationDatabase(
	config: DatabasePrivilegeRoleConfig,
): Promise<{ db: Kysely<unknown>; pool: Pool }> {
	return createRoleDatabase(config.migrationRole);
}

async function createRoleDatabase(
	role: string,
): Promise<{ db: Kysely<unknown>; pool: Pool }> {
	const pool = new Pool({
		connectionString: h.uri,
		options: DATABASE_CONNECTION_OPTIONS,
		max: 1,
	});
	const db = new Kysely<unknown>({
		dialect: new PostgresDialect({
			pool: pool as unknown as PostgresPool,
		}),
	});
	try {
		await sql`SET ROLE ${sql.id(role)}`.execute(db);
		return { db, pool };
	} catch (error) {
		await db.destroy();
		throw error;
	}
}

async function dropRoles(
	db: Kysely<unknown>,
	config: DatabasePrivilegeRoleConfig,
	extraRoles: readonly string[] = [],
): Promise<void> {
	const current = await sql<{ name: string }>`
		SELECT current_user AS name
	`.execute(db);
	const currentRole = current.rows[0]?.name;
	if (!currentRole) throw new Error("Current role query returned no row.");
	await sql`
		ALTER DATABASE ${sql.id(h.databaseName)} OWNER TO ${sql.id(currentRole)}
	`.execute(db);
	const requestedRoles = [
		config.migrationRole,
		config.runtimeRole,
		config.cleanupRole,
		config.auditRole,
		...extraRoles,
	];
	const existing = await sql<{ name: string }>`
		SELECT rolname AS name
		FROM pg_catalog.pg_roles
		WHERE rolname IN (${sql.join(requestedRoles)})
	`.execute(db);
	const roles = existing.rows.map((row) => row.name);
	for (const role of roles) {
		await sql`
			REASSIGN OWNED BY ${sql.id(role)} TO ${sql.id(currentRole)}
		`.execute(db);
		await sql`DROP OWNED BY ${sql.id(role)}`.execute(db);
	}
	if (
		roles.includes(config.runtimeRole) &&
		roles.includes(config.migrationRole)
	) {
		await sql`
			REVOKE ${sql.id(config.runtimeRole)}
			FROM ${sql.id(config.migrationRole)}
		`.execute(db);
	}
	for (const role of roles) {
		await sql`DROP ROLE ${sql.id(role)}`.execute(db);
	}
}

describe("database privilege convergence", () => {
	test("atomically retires legacy ownership before converging the runtime boundary", async () => {
		const fixture = await createLegacyBootstrapRoles(h.db);
		const legacy = await createRoleDatabase(fixture.legacyRole);
		let migration:
			| { readonly db: Kysely<unknown>; readonly pool: Pool }
			| undefined;
		const bootstrapClient = new Client({ connectionString: h.uri });
		try {
			await runCaseStoreMigrations(legacy.db);
			const { runMigrations } = await getMigrations(
				authMigrateOptions(legacy.pool),
			);
			await runMigrations();
			await runAuthAppMigrations(legacy.db);
			await sql`
				GRANT CREATE ON DATABASE ${sql.id(h.databaseName)}
				TO ${sql.id(fixture.legacyRole)}
			`.execute(h.db);
			await sql`
				GRANT CREATE ON SCHEMA public TO ${sql.id(fixture.legacyRole)}
			`.execute(h.db);
			await legacy.db.destroy();

			const legacyOwners = await sql<{ name: string; owner: string }>`
				SELECT class.relname AS name,
					pg_catalog.pg_get_userbyid(class.relowner) AS owner
				FROM pg_catalog.pg_class AS class
				JOIN pg_catalog.pg_namespace AS namespace
					ON namespace.oid = class.relnamespace
				WHERE namespace.nspname = 'public'
					AND class.relname IN (
						'case_indices', 'case_type_schemas', 'cases'
					)
				ORDER BY class.relname
			`.execute(h.db);
			expect(legacyOwners.rows).toEqual([
				{ name: "case_indices", owner: fixture.legacyRole },
				{ name: "case_type_schemas", owner: fixture.legacyRole },
				{ name: "cases", owner: fixture.legacyRole },
			]);

			migration = await createMigrationDatabase(fixture.convergence);
			await expect(
				convergeDatabasePrivileges(migration.db, fixture.convergence),
			).rejects.toMatchObject({ code: "role_policy_invalid" });

			// Simulate Cloud SQL Admin API removal of runtime -> legacy before
			// the SQL utility takes locks or changes ownership.
			await sql`
				REVOKE ${sql.id(fixture.legacyRole)}
				FROM ${sql.id(fixture.convergence.runtimeRole)}
			`.execute(h.db);
			await bootstrapClient.connect();
			await bootstrapClient.query(
				`SET ROLE ${quoteIdentifier(fixture.bootstrapRole)}`,
			);

			// A failed post-audit must undo ALTER DATABASE, REASSIGN OWNED, and
			// DROP OWNED together. Giving public to legacy makes the post-audit
			// fail after all three statements have run.
			await sql`
				ALTER SCHEMA public OWNER TO ${sql.id(fixture.legacyRole)}
			`.execute(h.db);
			await expect(
				executeDatabaseOwnerBootstrap(bootstrapClient, fixture.bootstrap),
			).rejects.toThrow("public schema is not owned by pg_database_owner");
			const rolledBack = await sql<{
				database_owner: string;
				public_owner: string;
				cases_owner: string;
			}>`
				SELECT
					pg_catalog.pg_get_userbyid(database.datdba)
						AS database_owner,
					pg_catalog.pg_get_userbyid(namespace.nspowner)
						AS public_owner,
					pg_catalog.pg_get_userbyid(cases.relowner) AS cases_owner
				FROM pg_catalog.pg_database AS database
				JOIN pg_catalog.pg_namespace AS namespace
					ON namespace.nspname = 'public'
				JOIN pg_catalog.pg_class AS cases
					ON cases.relnamespace = namespace.oid
					AND cases.relname = 'cases'
				WHERE database.datname = pg_catalog.current_database()
			`.execute(h.db);
			expect(rolledBack.rows[0]).toEqual({
				database_owner: fixture.legacyRole,
				public_owner: fixture.legacyRole,
				cases_owner: fixture.legacyRole,
			});

			await sql`
				ALTER SCHEMA public OWNER TO pg_database_owner
			`.execute(h.db);
			const bootstrap = await executeDatabaseOwnerBootstrap(
				bootstrapClient,
				fixture.bootstrap,
			);
			expect(bootstrap.after).toMatchObject({
				databaseOwner: fixture.convergence.migrationRole,
				publicSchemaOwner: "pg_database_owner",
				currentUserDependencyCount: 0,
				legacyDependencyCount: 0,
				runtimeCanCreateDatabase: false,
				runtimeCanCreatePublicSchema: false,
			});

			await sql`
				REVOKE ${sql.id(fixture.legacyRole)}
				FROM ${sql.id(fixture.bootstrapRole)}
			`.execute(h.db);
			await sql`DROP ROLE ${sql.id(fixture.legacyRole)}`.execute(h.db);
			await bootstrapClient.query("RESET ROLE");
			await sql`DROP ROLE ${sql.id(fixture.bootstrapRole)}`.execute(h.db);

			// Upgrade the previous release's intentional runtime CREATE grant.
			await sql`CREATE SCHEMA IF NOT EXISTS ${sql.id(CASE_RUNTIME_SCHEMA)} AUTHORIZATION ${sql.id(fixture.convergence.migrationRole)}`.execute(
				h.db,
			);
			await sql`GRANT USAGE, CREATE ON SCHEMA ${sql.id(CASE_RUNTIME_SCHEMA)} TO ${sql.id(fixture.convergence.runtimeRole)}`.execute(
				h.db,
			);
			await convergeDatabasePrivileges(migration.db, fixture.convergence);
			await asRole(h.db, fixture.convergence.runtimeRole, async (tx) => {
				const authority = await sql<{
					can_create_database: boolean;
					can_create_public: boolean;
				}>`
					SELECT
						pg_catalog.has_database_privilege(
							current_user,
							pg_catalog.current_database(),
							'CREATE'
						) AS can_create_database,
						pg_catalog.has_schema_privilege(
							current_user, 'public', 'CREATE'
						) AS can_create_public
				`.execute(tx);
				expect(authority.rows[0]).toEqual({
					can_create_database: false,
					can_create_public: false,
				});
			});
			await expect(
				asRole(h.db, fixture.convergence.runtimeRole, async (tx) => {
					await sql`CREATE SCHEMA forbidden_runtime_schema`.execute(tx);
				}),
			).rejects.toMatchObject({ code: "42501" });
			await expect(
				asRole(h.db, fixture.convergence.runtimeRole, async (tx) => {
					await sql`
						CREATE TABLE public.forbidden_runtime_table (id integer)
					`.execute(tx);
				}),
			).rejects.toMatchObject({ code: "42501" });
		} finally {
			await bootstrapClient.end();
			await legacy.db.destroy();
			await migration?.db.destroy();
			await dropRoles(h.db, fixture.convergence, [
				fixture.cleanupRole,
				fixture.legacyRole,
				fixture.bootstrapRole,
			]);
		}
		// Every case-store and auth migration under the legacy role, then two
		// convergences and a bootstrap: up to 5 seconds on a CI runner.
	}, 15_000);

	test("converges from the database-owning migration identity to the complete role boundary", async () => {
		const config = await createRoles(h.db);
		const bootstrapRole = `nova_bootstrap_fresh_${Math.random()
			.toString(36)
			.slice(2, 10)}`;
		const bootstrapSchema = `bootstrap_owned_${Math.random()
			.toString(36)
			.slice(2, 10)}`;
		await sql`
			CREATE ROLE ${sql.id(bootstrapRole)}
			NOLOGIN SUPERUSER CREATEDB CREATEROLE
		`.execute(h.db);
		await sql`
				GRANT ${sql.id(config.runtimeRole)}, ${sql.id(config.migrationRole)},
					${sql.id(config.cleanupRole)}, ${sql.id(config.auditRole)}
				TO ${sql.id(bootstrapRole)}
			`.execute(h.db);
		const bootstrapClient = new Client({ connectionString: h.uri });
		let migration:
			| { readonly db: Kysely<unknown>; readonly pool: Pool }
			| undefined;
		let cleanup:
			| { readonly db: Kysely<unknown>; readonly pool: Pool }
			| undefined;
		let runtime:
			| { readonly db: Kysely<unknown>; readonly pool: Pool }
			| undefined;
		try {
			await bootstrapClient.connect();
			await bootstrapClient.query(`SET ROLE ${quoteIdentifier(bootstrapRole)}`);
			await bootstrapClient.query(
				`CREATE SCHEMA ${quoteIdentifier(bootstrapSchema)}`,
			);
			await bootstrapClient.query(
				`CREATE TABLE ${quoteIdentifier(bootstrapSchema)}.owned_probe (id integer)`,
			);
			await bootstrapClient.query(
				`GRANT USAGE ON SCHEMA ${quoteIdentifier(bootstrapSchema)} TO ${quoteIdentifier(config.runtimeRole)}`,
			);
			await bootstrapClient.query(
				`ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO ${quoteIdentifier(config.runtimeRole)}`,
			);
			const freshBootstrap = await executeDatabaseOwnerBootstrap(
				bootstrapClient,
				{
					database: h.databaseName,
					migrationRole: config.migrationRole,
					runtimeRole: config.runtimeRole,
					cleanupRole: config.cleanupRole,
					auditRole: config.auditRole,
					legacyRole: `absent_${config.migrationRole}`,
					migrationConnectionLimit: MIGRATION_DB_ROLE_CONNECTION_LIMIT,
					runtimeConnectionLimit: RUNTIME_DB_ROLE_CONNECTION_LIMIT,
					cleanupConnectionLimit: CAPTURE_CLEANUP_DB_ROLE_CONNECTION_LIMIT,
					auditConnectionLimit: AUDIT_DB_ROLE_CONNECTION_LIMIT,
					requiredExtensions: [],
				},
			);
			expect(freshBootstrap.before.legacyRoleExists).toBe(false);
			expect(freshBootstrap.before.currentUserDependencyCount).toBeGreaterThan(
				0,
			);
			expect(freshBootstrap.after).toMatchObject({
				currentUserDependencyCount: 0,
				currentUserOwnedSchemaCount: 0,
				currentUserOwnedRelationCount: 0,
				currentUserDefaultAclCount: 0,
			});
			const reassigned = await sql<{ owner: string }>`
				SELECT pg_catalog.pg_get_userbyid(namespace.nspowner) AS owner
				FROM pg_catalog.pg_namespace AS namespace
				WHERE namespace.nspname = ${bootstrapSchema}
			`.execute(h.db);
			expect(reassigned.rows[0]?.owner).toBe(config.migrationRole);
			await bootstrapClient.query("RESET ROLE");
			await sql`DROP ROLE ${sql.id(bootstrapRole)}`.execute(h.db);
			migration = await createMigrationDatabase(config);
			await runCaseStoreMigrations(migration.db);
			const { runMigrations } = await getMigrations(
				authMigrateOptions(migration.pool),
			);
			await runMigrations();
			await runAuthAppMigrations(migration.db);

			await convergeDatabasePrivileges(migration.db, config);

			const missingProbeAppId = crypto.randomUUID();
			const probeUserId = crypto.randomUUID();
			const probeProjectId = crypto.randomUUID();
			await sql`
				INSERT INTO auth_user (
					id, name, email, "emailVerified", "createdAt", "updatedAt"
				)
				VALUES (
					${probeUserId}, 'Runtime probe',
					${`${probeUserId}@dimagi.com`}, true, now(), now()
				)
			`.execute(migration.db);
			await sql`
				INSERT INTO auth_organization (
					id, name, slug, "createdAt"
				)
				VALUES (
					${probeProjectId}, 'Runtime probe',
					${`runtime-probe-${probeProjectId}`}, now()
				)
			`.execute(migration.db);
			await sql`
				INSERT INTO auth_member (
					id, "userId", "organizationId", role, "createdAt"
				)
				VALUES (
					${crypto.randomUUID()}, ${probeUserId}, ${probeProjectId},
					'editor', now()
				)
			`.execute(migration.db);
			__setAppDbForTests(migration.db as Kysely<AppDatabase>);
			const migrationCaseDatabase = vi
				.spyOn(caseStoreConnection, "getCaseStoreDatabase")
				.mockResolvedValue(
					migration.db as Awaited<
						ReturnType<typeof caseStoreConnection.getCaseStoreDatabase>
					>,
				);
			const probeApp = await createExplicitBlankApp(
				probeUserId,
				probeProjectId,
				crypto.randomUUID(),
				{ status: "complete", name: "Runtime probe" },
			).finally(() => migrationCaseDatabase.mockRestore());
			__setAppDbForTests(null);

			/* The SPLIT media projection under the probe: a conversation
			 * attachment lives in the thread's `thread_media_refs` row and NOT
			 * in `media_asset_refs` (which holds only Blueprint-authored
			 * refs). The probe must read exactly that shape as zero
			 * divergence — a probe that still expects the app-wide union
			 * would fail every deploy whose conversations carry attachments
			 * the Blueprint never authored (the normal case for chat
			 * uploads). */
			const probeAssetId = crypto.randomUUID();
			const probeThreadId = crypto.randomUUID();
			await sql`
				INSERT INTO media_assets (
					id, project_id, owner, content_hash, mime_type, extension,
					size_bytes, dimensions, duration_ms, kind, gcs_object_key,
					original_filename, display_name, status, extract
				)
				VALUES (
					${probeAssetId}::uuid, ${probeProjectId}, ${probeUserId},
					${probeAssetId.replaceAll("-", "").padEnd(64, "a").slice(0, 64)},
					'application/pdf', '.pdf', 128, NULL, NULL, 'pdf',
					${`projects/${probeProjectId}/${probeAssetId}.pdf`},
					'requirements.pdf', 'Requirements', 'ready', NULL
				)
			`.execute(migration.db);
			await insertThreadFixture(migration.db as Kysely<AppDatabase>, {
				thread_id: probeThreadId,
				app_id: probeApp.appId,
				design_session_id: null,
				created_at: new Date().toISOString(),
				updated_at: new Date().toISOString(),
				thread_type: "edit",
				summary: "Probe attachment thread",
				run_id: crypto.randomUUID(),
				active_stream_id: null,
				messages: JSON.stringify([
					{
						id: "m1",
						role: "user",
						parts: [{ type: "text", text: "Please read this" }],
						metadata: {
							attachments: [
								{
									assetId: probeAssetId,
									kind: "pdf",
									filename: "requirements.pdf",
									mimeType: "application/pdf",
								},
							],
						},
					},
				]),
			});
			await sql`
				INSERT INTO thread_media_refs (thread_id, asset_id, project_id)
				VALUES (${probeThreadId}, ${probeAssetId}::uuid, ${probeProjectId})
			`.execute(migration.db);

			await (migration.db as Kysely<AppDatabase>).transaction().execute((tx) =>
				retainThreadSource(tx, {
					threadId: probeThreadId,
					messageId: "m1",
					assetId: probeAssetId,
					source: retainedDocument(probeAssetId),
					provenance: "admitted",
				}),
			);
			await sql`DELETE FROM media_assets WHERE id = ${probeAssetId}::uuid`.execute(
				migration.db,
			);

			const runtimeProbe = await runCanonicalRuntimeDatabaseProbe(
				migration.db,
				config.runtimeRole,
			);
			expect(runtimeProbe).toMatchObject({
				parsedAppCount: 1,
				parserFindingCount: 0,
				mediaReferenceProjectionFindingCount: 0,
				rollbackVerified: true,
			});
			expect(runtimeProbe.snapshotDigest).toMatch(/^[0-9a-f]{64}$/);
			const runtimeProbeResidue = await sql<{
				mutation_seq: string | number;
				mutation_count: string | number;
			}>`
				SELECT
					app.mutation_seq,
					(
						SELECT count(*)
						FROM app_changes
						WHERE app_id = app.id
					) AS mutation_count
				FROM apps AS app
				WHERE app.id = ${probeApp.appId}
			`.execute(migration.db);
			expect(runtimeProbeResidue.rows).toEqual([
				{ mutation_seq: "1", mutation_count: "1" },
			]);

			runtime = await createRoleDatabase(config.runtimeRole);
			__setAppDbForTests(runtime.db as Kysely<AppDatabase>);
			const runtimeCaseDatabase = vi
				.spyOn(caseStoreConnection, "getCaseStoreDatabase")
				.mockResolvedValue(
					runtime.db as Awaited<
						ReturnType<typeof caseStoreConnection.getCaseStoreDatabase>
					>,
				);
			const genesis = await createExplicitBlankApp(
				probeUserId,
				probeProjectId,
				crypto.randomUUID(),
				{ status: "complete", name: "Runtime genesis" },
			).finally(() => runtimeCaseDatabase.mockRestore());
			__setAppDbForTests(null);
			const workId = crypto.randomUUID();
			await sql`INSERT INTO authoring_sessions(id,actor_user_id,project_id,origin,app_id,app_name,begin_request_id,begin_input_digest)
    VALUES (${workId}::uuid,${probeUserId},${probeProjectId},'mcp',${genesis.appId},'Runtime work','begin',repeat('a',64))`.execute(
				runtime.db,
			);
			await sql`SELECT id FROM authoring_sessions WHERE id=${workId}::uuid FOR UPDATE`.execute(
				runtime.db,
			);
			await sql`INSERT INTO authoring_session_requests(ordinary_session_id,request_id,operation,input_digest)
    VALUES (${workId}::uuid,'save','saveWork',repeat('b',64))`.execute(
				runtime.db,
			);
			await sql`UPDATE authoring_session_requests SET result_json='{"saved":false}'::jsonb WHERE ordinary_session_id=${workId}::uuid AND request_id='save'`.execute(
				runtime.db,
			);
			expect(
				(
					await sql<{
						result_json: { saved: boolean };
					}>`SELECT result_json FROM authoring_session_requests WHERE ordinary_session_id=${workId}::uuid AND request_id='save'`.execute(
						runtime.db,
					)
				).rows,
			).toEqual([{ result_json: { saved: false } }]);
			await expect(
				sql`DELETE FROM authoring_session_requests WHERE ordinary_session_id=${workId}::uuid`.execute(
					runtime.db,
				),
			).rejects.toMatchObject({ code: "42501" });
			// The acknowledgement trigger must execute under the restricted runtime
			// role after convergence has revoked direct access to internal routines.
			const target = await sql<{ id: string }>`INSERT INTO app_deployments
				(app_id, project_id, server, domain, state, created_by)
				VALUES (${genesis.appId}, ${probeProjectId}, 'production', 'token-proof', 'uploaded', ${probeUserId})
				RETURNING id`.execute(runtime.db);
			const originalPush = await sql<{
				push_token: string;
				server: string;
				domain: string;
			}>`INSERT INTO app_deployment_resources
				(deployment_id, kind, nova_resource_id, remote_id, ownership, pushed_at, pushed_revision)
				VALUES (${target.rows[0].id}::uuid, 'app', ${genesis.appId}, 'hq-token-proof', 'nova-created', now(), 1)
				RETURNING push_token, server, domain`.execute(runtime.db);
			// The target trigger fills the mapping's server and project space
			// from its deployment under the restricted runtime role too.
			expect(originalPush.rows[0]).toMatchObject({
				server: "production",
				domain: "token-proof",
			});
			const nextPush = await sql<{
				push_token: string;
			}>`UPDATE app_deployment_resources
				SET pushed_at = pushed_at WHERE deployment_id = ${target.rows[0].id}::uuid
				RETURNING push_token`.execute(runtime.db);
			expect(nextPush.rows).toHaveLength(1);
			expect(nextPush.rows[0].push_token).not.toBe(
				originalPush.rows[0].push_token,
			);

			const guardAccess = await sql<{ role: string; can_execute: boolean }>`
				SELECT role, has_function_privilege(role, 'public.nova_reject_deployment_fold_reference_update()', 'EXECUTE') AS can_execute
				FROM unnest(${sql.val([config.migrationRole, config.runtimeRole, config.cleanupRole, config.auditRole])}::text[]) AS role
			`.execute(runtime.db);
			expect(guardAccess.rows).toEqual([
				{ role: config.migrationRole, can_execute: true },
				{ role: config.runtimeRole, can_execute: false },
				{ role: config.cleanupRole, can_execute: false },
				{ role: config.auditRole, can_execute: false },
			]);
			const referenceAccess = await sql<{
				privilege: string;
				allowed: boolean;
			}>`
				SELECT privilege, has_table_privilege(current_user, 'public.app_deployment_fold_references', privilege) AS allowed
				FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) AS privilege
			`.execute(runtime.db);
			expect(
				referenceAccess.rows
					.filter(({ allowed }) => allowed)
					.map(({ privilege }) => privilege),
			).toEqual(["SELECT"]);

			const genesisProof = await sql<{
				baselines: string;
				digest_matches: boolean;
			}>`
				SELECT
					count(*)::text AS baselines,
					bool_and(
						baseline.snapshot_digest =
						encode(
							sha256(convert_to(baseline.snapshot::text, 'UTF8')),
							'hex'
						)
					) AS digest_matches
				FROM app_change_fold_baselines AS baseline
				WHERE baseline.app_id = ${genesis.appId}
			`.execute(migration.db);
			expect(genesisProof.rows).toEqual([
				{ baselines: "1", digest_matches: true },
			]);
			const runtimeStreamRows = await readAppChangeStreamRowsSince(
				runtime.db as Kysely<AppDatabase>,
				genesis.appId,
				0,
			);
			expect(runtimeStreamRows).toHaveLength(1);
			expect(runtimeStreamRows[0]).toMatchObject({
				seq: "1",
				baseline_seq: "1",
				kind: "fold-baseline",
				mutations_text: "[]",
			});
			await expect(
				sql`
					SELECT seq
					FROM app_changes
					WHERE app_id = ${genesis.appId}
					FOR SHARE
				`.execute(runtime.db),
			).rejects.toMatchObject({ code: "42501" });
			const caseKeyPrivileges = await sql<{
				relation: string;
				can_read: boolean;
				can_append: boolean;
				can_update: boolean;
				can_delete: boolean;
			}>`
				SELECT relation,
					has_table_privilege(relation, 'SELECT') AS can_read,
					has_table_privilege(relation, 'INSERT') AS can_append,
					has_table_privilege(relation, 'UPDATE') AS can_update,
					has_table_privilege(relation, 'DELETE') AS can_delete
				FROM unnest(ARRAY['public.app_hq_case_key_aliases', 'public.app_recovered_case_keys']) AS relation
				ORDER BY relation
			`.execute(runtime.db);
			expect(caseKeyPrivileges.rows).toEqual([
				{
					relation: "public.app_hq_case_key_aliases",
					can_read: true,
					can_append: true,
					can_update: false,
					can_delete: false,
				},
				{
					relation: "public.app_recovered_case_keys",
					can_read: true,
					can_append: false,
					can_update: false,
					can_delete: false,
				},
			]);

			await expect(
				sql`
					SELECT seq
					FROM app_change_fold_baselines
					WHERE app_id = ${genesis.appId}
					FOR SHARE
				`.execute(runtime.db),
			).rejects.toMatchObject({ code: "42501" });
			await expect(
				sql`
					INSERT INTO app_change_fold_baselines
						(app_id, seq, project_id, snapshot, snapshot_digest)
					VALUES (
						${genesis.appId},
						2,
						${probeProjectId},
						'{}'::jsonb,
						repeat('0', 64)
					)
				`.execute(runtime.db),
			).rejects.toMatchObject({ code: "42501" });
			await expect(
				sql`
					UPDATE app_change_fold_baselines
					SET snapshot = snapshot
					WHERE app_id = ${genesis.appId}
				`.execute(runtime.db),
			).rejects.toMatchObject({ code: "42501" });
			await expect(
				sql`
					DELETE FROM app_change_fold_baselines
					WHERE app_id = ${genesis.appId}
				`.execute(runtime.db),
			).rejects.toMatchObject({ code: "42501" });
			await expect(
				sql`
					UPDATE app_changes
					SET actor_id = actor_id
					WHERE app_id = ${genesis.appId}
				`.execute(runtime.db),
			).rejects.toMatchObject({ code: "42501" });
			await expect(
				sql`
					DELETE FROM app_changes
					WHERE app_id = ${genesis.appId}
				`.execute(runtime.db),
			).rejects.toMatchObject({ code: "42501" });
			/* The identity-handle ledger's reference-to-declaration kind upgrade
			 * is ordinary runtime DML; a zero-row statement still requires the
			 * UPDATE privilege, so no fixture rows are needed. */
			await expect(
				sql`
					UPDATE design_identity_handles
					SET entity_kind = 'record'
					WHERE design_session_id = ${crypto.randomUUID()}::uuid
				`.execute(runtime.db),
			).resolves.toBeDefined();
			await expect(
				sql`
					DELETE FROM design_identity_handles
					WHERE design_session_id = ${crypto.randomUUID()}::uuid
				`.execute(runtime.db),
			).rejects.toMatchObject({ code: "42501" });
			await expect(
				sql`
					UPDATE design_change_set_handles
					SET handle = handle
					WHERE change_set_id = ${crypto.randomUUID()}::uuid
				`.execute(runtime.db),
			).rejects.toMatchObject({ code: "42501" });
			// An empty table still exercises the actual runtime grants.
			for (const statement of [
				sql`UPDATE design_conformance_reports SET envelope = envelope`,
				sql`DELETE FROM design_conformance_reports`,
				sql`SELECT id FROM design_conformance_reports FOR UPDATE`,
			]) {
				await expect(statement.execute(runtime.db)).rejects.toMatchObject({
					code: "42501",
				});
			}
			/* A deployment's identity, media-path and keyed case id rows are
			 * inserted and deleted by the runtime and never changed or
			 * row-locked. The insert names the deployment the trigger above
			 * filled, and the asset belongs to the probe's Project. */
			const ledgerAssetId = crypto.randomUUID();
			await sql`
				INSERT INTO media_assets (
					id, project_id, owner, content_hash, mime_type, extension,
					size_bytes, kind, gcs_object_key, original_filename,
					display_name, status
				)
				VALUES (
					${ledgerAssetId}::uuid, ${probeProjectId}, ${probeUserId},
					${"b".repeat(64)}, 'application/pdf', '.pdf', 128, 'pdf',
					${`projects/${probeProjectId}/${ledgerAssetId}.pdf`},
					'guide.pdf', 'Guide', 'ready'
				)
			`.execute(migration.db);
			const ledgerDeployment = target.rows[0].id;
			const keyedPrefix = authoredCaseIdPrefix({
				appId: genesis.appId,
				formUuid: asUuid(crypto.randomUUID()),
				operationUuid: asUuid(crypto.randomUUID()),
				caseType: "patient",
			});
			for (const statement of [
				sql`INSERT INTO app_deployment_identities
					(deployment_id, entity_kind, nova_entity_uuid, unique_id)
					VALUES (${ledgerDeployment}::uuid, 'form', gen_random_uuid(), 'form-id')`,
				sql`INSERT INTO app_deployment_media_paths
					(deployment_id, media_asset_id, wire_path)
					VALUES (${ledgerDeployment}::uuid, ${ledgerAssetId}::uuid, 'media/guide.pdf')`,
				sql`INSERT INTO app_deployment_keyed_case_ids
					(deployment_id, nova_operation_uuid, case_type, case_id_prefix)
					VALUES (${ledgerDeployment}::uuid, gen_random_uuid(), 'patient', ${keyedPrefix})`,
				sql`INSERT INTO app_deployment_search_bindings (deployment_id, search_uuid, endpoint_id)
					VALUES (${ledgerDeployment}::uuid, gen_random_uuid(), 47)`,
				sql`INSERT INTO app_deployment_column_field_words
					(deployment_id, nova_column_uuid, screen, field_word)
					VALUES (${ledgerDeployment}::uuid, gen_random_uuid(), 'short', 'case_name')`,
			]) {
				await expect(statement.execute(runtime.db)).resolves.toMatchObject({
					numAffectedRows: BigInt(1),
				});
			}
			for (const statement of [
				sql`UPDATE app_deployment_identities SET unique_id = unique_id`,
				sql`UPDATE app_deployment_media_paths SET wire_path = wire_path`,
				sql`UPDATE app_deployment_keyed_case_ids SET case_type = case_type`,
				sql`SELECT deployment_id FROM app_deployment_identities FOR UPDATE`,
				sql`SELECT deployment_id FROM app_deployment_media_paths FOR SHARE`,
				sql`SELECT deployment_id FROM app_deployment_keyed_case_ids FOR KEY SHARE`,
				sql`UPDATE app_deployment_search_bindings SET endpoint_id=endpoint_id`,
				sql`SELECT deployment_id FROM app_deployment_search_bindings FOR UPDATE`,
				sql`UPDATE app_deployment_column_field_words SET field_word = field_word`,
				sql`SELECT deployment_id FROM app_deployment_column_field_words FOR UPDATE`,
			]) {
				await expect(statement.execute(runtime.db)).rejects.toMatchObject({
					code: "42501",
				});
			}
			for (const statement of [
				sql`DELETE FROM app_deployment_identities
					WHERE deployment_id = ${ledgerDeployment}::uuid`,
				sql`DELETE FROM app_deployment_media_paths
					WHERE deployment_id = ${ledgerDeployment}::uuid`,
				sql`DELETE FROM app_deployment_keyed_case_ids
					WHERE deployment_id = ${ledgerDeployment}::uuid`,
				sql`DELETE FROM app_deployment_search_bindings WHERE deployment_id=${ledgerDeployment}::uuid`,
				sql`DELETE FROM app_deployment_column_field_words
					WHERE deployment_id = ${ledgerDeployment}::uuid`,
			]) {
				await expect(statement.execute(runtime.db)).resolves.toMatchObject({
					numAffectedRows: BigInt(1),
				});
			}
			/* Only a migration writes migration notices; the confirmation and
			 * baseline ledgers are never deleted. Empty tables still exercise
			 * the runtime grants. */
			for (const statement of [
				sql`INSERT INTO app_migration_notices (app_id, cutover, entries)
					VALUES (${genesis.appId}, 'probe', '[{}]'::jsonb)`,
				sql`INSERT INTO app_migration_notice_key_readers
					(cutover, user_id, server, domain, first_used_at, last_used_at)
					VALUES ('probe', ${probeUserId}, 'production', 'probe', now(), now())`,
				sql`DELETE FROM app_deployment_confirmations`,
				sql`DELETE FROM app_deployment_baselines`,
				sql`DELETE FROM project_space_resource_baselines`,
				sql`UPDATE app_migration_notice_dismissals SET user_id = user_id`,
			]) {
				await expect(statement.execute(runtime.db)).rejects.toMatchObject({
					code: "42501",
				});
			}
			for (const statement of [
				sql`UPDATE app_deployment_confirmations SET withdrawn_at = now()
					WHERE withdrawn_at IS NULL`,
				sql`UPDATE app_deployment_baselines SET observed_by = observed_by`,
				sql`UPDATE project_space_resource_baselines SET observed_by = observed_by`,
			]) {
				await expect(statement.execute(runtime.db)).resolves.toBeDefined();
			}
			/* A member's dismissal is the one notice row the runtime writes. */
			await expect(
				sql`INSERT INTO app_migration_notice_dismissals (user_id, surface, cutover)
					VALUES (${probeUserId}, 'key-reader', 'probe')
					ON CONFLICT DO NOTHING`.execute(runtime.db),
			).resolves.toMatchObject({ numAffectedRows: BigInt(1) });
			await expect(
				sql`
					SELECT nova_insert_app_change_genesis_fold_baseline(${missingProbeAppId})
				`.execute(runtime.db),
			).rejects.toThrow(/current sequence-one app/);
			await expect(
				sql`
					SELECT nova_insert_app_change_genesis_fold_baseline(${genesis.appId})
				`.execute(runtime.db),
			).rejects.toThrow(
				/snapshot does not equal current app state|exact horizon or genesis marker|duplicate key/,
			);

			/* A migration runs while the previous revision serves, and the
			 * tables it creates carry no runtime grant until convergence
			 * commits. The ledger triggers it attaches to tables that revision
			 * already writes must therefore write their own new table as its
			 * owner: withdraw the runtime's write grants on those ledgers, as
			 * before convergence, and the previous revision's writes still
			 * land and are still counted. */
			await sql`
				REVOKE INSERT, UPDATE, DELETE ON TABLE public.lookup_storage_budgets,
					public.export_target_versions, public.auth_apikey_grant_epoch
				FROM ${sql.id(config.runtimeRole)}
			`.execute(h.db);
			const windowKeyId = `window-key-${crypto.randomUUID()}`;
			for (const statement of [
				sql`INSERT INTO lookup_tables (project_id, name, tag,
						definition_revision, rows_revision, column_count,
						created_by, updated_by)
					VALUES (${probeProjectId}, 'Window table', 'window_table', 1, 1, 0,
						${probeUserId}, ${probeUserId})`,
				sql`UPDATE app_deployments SET state = state
					WHERE id = ${ledgerDeployment}::uuid`,
				sql`INSERT INTO auth_apikey (id, key, "referenceId", "configId",
						"createdAt", "updatedAt", enabled, permissions)
					VALUES (${windowKeyId}, 'window-key-hash', ${probeUserId},
						'default', now(), now(), true, '{}')`,
			]) {
				await expect(statement.execute(runtime.db)).resolves.toMatchObject({
					numAffectedRows: BigInt(1),
				});
			}
			const ledgers = await sql<{
				budget: boolean;
				target: boolean;
				epoch: boolean;
			}>`
				SELECT
					EXISTS (SELECT 1 FROM lookup_storage_budgets
						WHERE project_id = ${probeProjectId} AND used_bytes > 0) AS budget,
					EXISTS (SELECT 1 FROM export_target_versions
						WHERE project_id = ${probeProjectId} AND app_id = ${genesis.appId}) AS target,
					EXISTS (SELECT 1 FROM auth_apikey_grant_epoch
						WHERE key_id = ${windowKeyId}) AS epoch
			`.execute(h.db);
			expect(ledgers.rows).toEqual([
				{ budget: true, target: true, epoch: true },
			]);
			/* Serving code reads a key's grant epoch and never writes it. */
			await expect(
				sql`DELETE FROM auth_apikey_grant_epoch`.execute(runtime.db),
			).rejects.toMatchObject({ code: "42501" });

			cleanup = await createRoleDatabase(config.cleanupRole);
			const cleanupProbe = await runCaptureCleanupSchemaProbe(
				cleanup.db as unknown as Kysely<AppDatabase>,
			);
			expect(cleanupProbe).toEqual({
				columnCount: 23,
				rollbackVerified: true,
			});
			const movedPreviewRoutine = await sql`
				SELECT pg_catalog.pg_get_userbyid(p.proowner) AS owner,
					p.prosecdef AS definer, p.proconfig AS config,
					pg_catalog.pg_get_function_result(p.oid) AS result_type,
					pg_catalog.has_function_privilege(${config.runtimeRole}, p.oid, 'EXECUTE') AS runtime,
					pg_catalog.has_function_privilege(${config.cleanupRole}, p.oid, 'EXECUTE') AS cleanup,
					pg_catalog.has_function_privilege(${config.auditRole}, p.oid, 'EXECUTE') AS audit,
					EXISTS (
						SELECT 1 FROM pg_catalog.aclexplode(COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
						WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE'
					) AS public_execute
				FROM pg_catalog.pg_proc p
				WHERE p.oid = 'public.nova_clear_moved_preview_activity()'::regprocedure
			`.execute(migration.db);
			expect(movedPreviewRoutine.rows).toEqual([
				{
					owner: config.migrationRole,
					definer: true,
					config: ["search_path=pg_catalog"],
					result_type: "trigger",
					runtime: false,
					cleanup: false,
					audit: false,
					public_execute: false,
				},
			]);
			// Convergence is an every-deploy operation, including after `cases` has
			// already moved and is runtime-owned. Seed historical direct cleanup
			// grants to prove the second pass converges rather than merely audits
			// its exact least-privilege boundary.
			await sql`
				GRANT SELECT ON TABLE public.apps TO ${sql.id(config.cleanupRole)}
			`.execute(h.db);
			await sql`
				GRANT INSERT ON TABLE public.form_attachments
				TO ${sql.id(config.cleanupRole)}
			`.execute(h.db);
			await sql`
				GRANT SELECT ON TABLE
					${sql.id(CASE_RUNTIME_SCHEMA)}.cases
				TO ${sql.id(config.cleanupRole)}
			`.execute(h.db);
			// Hold the same relation locks as a live restore query on another
			// connection. Already-correct ownership must not queue exclusive DDL
			// behind this reader, even while excess grants need correction.
			const migrationDb = migration.db;
			await sql`SET statement_timeout = '1500ms'`.execute(migrationDb);
			try {
				await runtime.db.transaction().execute(async (reader) => {
					await sql`
						SELECT cases.case_id FROM cases
						LEFT JOIN public.case_indices ON false LIMIT 1
					`.execute(reader);
					await convergeDatabasePrivileges(migrationDb, config);
				});
			} finally {
				await sql`RESET statement_timeout`.execute(migrationDb);
			}

			// A real ownership change still runs. If a live reader prevents it,
			// the bounded failure rolls back earlier ACL changes as well.
			await sql`
				ALTER TABLE ${sql.id(CASE_RUNTIME_SCHEMA)}.cases
				OWNER TO ${sql.id(config.migrationRole)}
			`.execute(h.db);
			await sql`
				GRANT SELECT ON public.apps TO ${sql.id(config.cleanupRole)}
			`.execute(h.db);
			await h.db.transaction().execute(async (reader) => {
				await sql`SELECT case_id FROM ${sql.id(CASE_RUNTIME_SCHEMA)}.cases LIMIT 1`.execute(
					reader,
				);
				await expect(
					convergeDatabasePrivileges(migrationDb, config),
				).rejects.toMatchObject({ code: "55P03" });
				const unchanged = await sql<{
					owner: string;
					cleanup_read: boolean;
					runtime_create: boolean;
				}>`
					SELECT pg_catalog.pg_get_userbyid(relowner) AS owner,
						pg_catalog.has_table_privilege(
							${config.cleanupRole}, 'public.apps', 'SELECT'
						) AS cleanup_read,
						pg_catalog.has_schema_privilege(
							${config.runtimeRole}, ${CASE_RUNTIME_SCHEMA}, 'CREATE'
						) AS runtime_create
					FROM pg_catalog.pg_class
					WHERE oid = ${`${CASE_RUNTIME_SCHEMA}.cases`}::regclass
				`.execute(reader);
				expect(unchanged.rows).toEqual([
					{
						owner: config.migrationRole,
						cleanup_read: true,
						runtime_create: false,
					},
				]);
			});
			await convergeDatabasePrivileges(migrationDb, config);

			const identity = await sql<{ current_user: string }>`
				SELECT current_user
			`.execute(migration.db);
			expect(identity.rows[0]?.current_user).toBe(config.migrationRole);
			const ownership = await sql<{
				database_owner: string;
				public_schema_owner: string;
			}>`
				SELECT pg_catalog.pg_get_userbyid(database.datdba) AS database_owner,
					pg_catalog.pg_get_userbyid(namespace.nspowner)
						AS public_schema_owner
				FROM pg_catalog.pg_database AS database
				JOIN pg_catalog.pg_namespace AS namespace
					ON namespace.nspname = 'public'
				WHERE database.datname = pg_catalog.current_database()
			`.execute(migration.db);
			expect(ownership.rows[0]).toEqual({
				database_owner: config.migrationRole,
				public_schema_owner: "pg_database_owner",
			});

			const owners = await sql<{
				table_name: string;
				owner: string;
				schema_name: string;
			}>`
				SELECT class.relname AS table_name,
					pg_catalog.pg_get_userbyid(class.relowner) AS owner,
					namespace.nspname AS schema_name
				FROM pg_catalog.pg_class AS class
				JOIN pg_catalog.pg_namespace AS namespace
					ON namespace.oid = class.relnamespace
					WHERE namespace.nspname IN ('public', ${CASE_RUNTIME_SCHEMA})
						AND class.relname IN ('cases', 'apps', 'auth_member',
							'kysely_migration', 'media_asset_refs')
			`.execute(h.db);
			expect(
				Object.fromEntries(
					owners.rows.map((row) => [
						row.table_name,
						{ owner: row.owner, schema: row.schema_name },
					]),
				),
			).toEqual({
				apps: { owner: config.migrationRole, schema: "public" },
				auth_member: { owner: config.migrationRole, schema: "public" },
				cases: {
					owner: config.runtimeRole,
					schema: CASE_RUNTIME_SCHEMA,
				},
				kysely_migration: {
					owner: config.migrationRole,
					schema: "public",
				},
				media_asset_refs: {
					owner: config.migrationRole,
					schema: "public",
				},
			});

			await asRole(h.db, config.runtimeRole, async (tx) => {
				// Exercise the new receipt INSERT/SELECT and additive review columns
				// under the actual converged runtime role, without synthetic grants.
				await sql`INSERT INTO public.app_test_requests(test_id, request_id, request_digest, response)
				 SELECT id, 'grant-probe', 'digest', '{}'::jsonb FROM public.app_test_sessions WHERE false`.execute(
					tx,
				);
				await sql`SELECT response FROM public.app_test_requests WHERE false`.execute(
					tx,
				);
				await sql`UPDATE public.authoring_reviews SET issuing_turn_id = 'turn', paused_at = now(), checkpoint_summary = 'unfinished', summary_available = false WHERE false`.execute(
					tx,
				);
				await sql`SELECT predecessor_review_id, checkpoint_context_id FROM public.authoring_reviews WHERE false`.execute(
					tx,
				);
			});
			const appTestId = crypto.randomUUID();
			await asRole(h.db, config.runtimeRole, async (tx) => {
				const testId = appTestId;
				const created = await sql<{
					namespace: string;
				}>`SELECT public.nova_create_app_test_namespace(${testId}::uuid) AS namespace`.execute(
					tx,
				);
				const namespace = created.rows[0].namespace;
				await sql`INSERT INTO ${sql.id(namespace, "apps")} (id, owner, project_id, app_name, app_name_lower)
					VALUES ('test-app', 'author', 'test-project', 'Test app', 'test app')`.execute(
					tx,
				);
				await sql`INSERT INTO ${sql.id(namespace, "cases")} (case_id, app_id, project_id, case_type, case_name, owner_id, status, properties)
					VALUES ('test-record', 'test-app', 'test-project', 'equipment', 'Pump', 'worker', 'open', '{}')`.execute(
					tx,
				);
				const isolated = await sql<{
					case_name: string;
				}>`SELECT case_name FROM ${sql.id(namespace, "cases")}`.execute(tx);
				expect(isolated.rows).toEqual([{ case_name: "Pump" }]);
				// Disposal in the inserting transaction must flush only its
				// namespace's deferred FK events under the converged runtime role.
				await sql`SELECT public.nova_drop_app_test_namespace(${appTestId}::uuid)`.execute(
					tx,
				);
			});
			await asRole(h.db, config.runtimeRole, async (tx) => {
				const grants = await sql<{
					can_select_auth: boolean;
					can_insert_auth: boolean;
					can_update_auth: boolean;
					can_delete_auth: boolean;
					can_select_media_asset_refs: boolean;
					can_insert_media_asset_refs: boolean;
					can_update_media_asset_refs: boolean;
					can_delete_media_asset_refs: boolean;
					can_create_public: boolean;
					can_create_case_schema: boolean;
				}>`
					SELECT
						pg_catalog.has_table_privilege(
							current_user, 'public.auth_user', 'SELECT'
						) AS can_select_auth,
						pg_catalog.has_table_privilege(
							current_user, 'public.auth_user', 'INSERT'
						) AS can_insert_auth,
						pg_catalog.has_table_privilege(
							current_user, 'public.auth_user', 'UPDATE'
						) AS can_update_auth,
						pg_catalog.has_table_privilege(
							current_user, 'public.auth_user', 'DELETE'
						) AS can_delete_auth,
							pg_catalog.has_table_privilege(
								current_user,
								'public.media_asset_refs',
								'SELECT'
							) AS can_select_media_asset_refs,
						pg_catalog.has_table_privilege(
							current_user,
								'public.media_asset_refs',
								'INSERT'
							) AS can_insert_media_asset_refs,
						pg_catalog.has_table_privilege(
							current_user,
								'public.media_asset_refs',
								'UPDATE'
							) AS can_update_media_asset_refs,
						pg_catalog.has_table_privilege(
							current_user,
								'public.media_asset_refs',
								'DELETE'
							) AS can_delete_media_asset_refs,
						pg_catalog.has_schema_privilege(
							current_user, 'public', 'CREATE'
						) AS can_create_public,
						pg_catalog.has_schema_privilege(
							current_user, ${CASE_RUNTIME_SCHEMA}, 'CREATE'
						) AS can_create_case_schema
				`.execute(tx);
				expect(grants.rows[0]).toEqual({
					can_select_auth: true,
					can_insert_auth: true,
					can_update_auth: true,
					can_delete_auth: true,
					can_select_media_asset_refs: true,
					can_insert_media_asset_refs: true,
					can_update_media_asset_refs: false,
					can_delete_media_asset_refs: true,
					can_create_public: false,
					can_create_case_schema: false,
				});
				await sql`SELECT count(*) FROM cases`.execute(tx);
				await sql`SELECT project_id FROM public.media_asset_refs`.execute(tx);
				const openingGrants = await sql`
					SELECT has_table_privilege(current_user,'public.form_opening_data','SELECT') AS can_read,
						has_table_privilege(current_user,'public.form_opening_data','INSERT') AS can_create,
						has_table_privilege(current_user,'public.form_opening_data','UPDATE') AS can_change,
						has_table_privilege(current_user,'public.form_opening_data','DELETE') AS can_remove
				`.execute(tx);
				expect(openingGrants.rows).toEqual([
					{
						can_read: true,
						can_create: true,
						can_change: false,
						can_remove: false,
					},
				]);
			});
			await expect(
				asRole(h.db, config.runtimeRole, async (tx) => {
					await sql`
						CREATE INDEX privilege_probe_idx ON cases (case_id)
					`.execute(tx);
				}),
			).rejects.toMatchObject({ code: "42501" });

			await asRole(h.db, config.cleanupRole, async (tx) => {
				// Maintenance may retire expired temporary entries, but cannot
				// inspect or alter a worker's live opening values.
				const openingGrants = await sql`
					SELECT has_table_privilege(current_user,'public.form_opening_data','SELECT') AS can_read,
						has_table_privilege(current_user,'public.form_opening_data','DELETE') AS can_remove,
						public.nova_reclaim_expired_form_openings() AS expired
				`.execute(tx);
				expect(openingGrants.rows).toEqual([
					{ can_read: false, can_remove: false, expired: 0 },
				]);
				const grants = await sql<{
					can_select: boolean;
					can_update: boolean;
					can_delete: boolean;
					can_insert: boolean;
					can_use_case_schema: boolean;
					can_read_apps: boolean;
					can_read_cases: boolean;
				}>`
						SELECT
							pg_catalog.has_table_privilege(
								current_user, 'public.form_attachments', 'SELECT'
							) AS can_select,
							pg_catalog.has_table_privilege(
								current_user, 'public.form_attachments', 'UPDATE'
							) AS can_update,
							pg_catalog.has_table_privilege(
								current_user, 'public.form_attachments', 'DELETE'
							) AS can_delete,
							pg_catalog.has_table_privilege(
								current_user, 'public.form_attachments', 'INSERT'
							) AS can_insert,
							pg_catalog.has_schema_privilege(
								current_user, ${CASE_RUNTIME_SCHEMA}, 'USAGE'
							) AS can_use_case_schema,
							pg_catalog.has_table_privilege(
								current_user, 'public.apps', 'SELECT'
							) AS can_read_apps,
							pg_catalog.has_table_privilege(
								current_user,
								(
									SELECT class.oid
									FROM pg_catalog.pg_class AS class
									JOIN pg_catalog.pg_namespace AS namespace
										ON namespace.oid = class.relnamespace
									WHERE namespace.nspname = ${CASE_RUNTIME_SCHEMA}
										AND class.relname = 'cases'
								),
								'SELECT'
							) AS can_read_cases
					`.execute(tx);
				expect(grants.rows[0]).toEqual({
					can_select: true,
					can_update: true,
					can_delete: true,
					can_insert: false,
					can_use_case_schema: false,
					can_read_apps: false,
					can_read_cases: false,
				});
				await sql`SELECT count(*) FROM public.form_attachments`.execute(tx);
				await sql`SELECT pg_catalog.current_setting('max_connections')`.execute(
					tx,
				);
				await sql`
						SELECT count(*) FROM pg_catalog.pg_stat_activity
						WHERE backend_type = 'client backend'
					`.execute(tx);
				await sql`
						SELECT pg_catalog.pg_try_advisory_xact_lock(42)
					`.execute(tx);
			});
			await expect(
				asRole(h.db, config.cleanupRole, async (tx) => {
					await sql`SELECT count(*) FROM public.apps`.execute(tx);
				}),
			).rejects.toMatchObject({ code: "42501" });

			await expect(
				asRole(h.db, config.runtimeRole, async (tx) => {
					await sql`
						CREATE TABLE public.forbidden_runtime_table (id integer)
					`.execute(tx);
				}),
			).rejects.toMatchObject({ code: "42501" });
			await expect(
				asRole(h.db, config.runtimeRole, async (tx) => {
					await sql`
						ALTER TABLE public.apps ADD COLUMN forbidden_probe boolean
					`.execute(tx);
				}),
			).rejects.toMatchObject({ code: "42501" });
			await expect(
				asRole(h.db, config.runtimeRole, async (tx) => {
					await sql`
						SELECT name FROM public.kysely_migration LIMIT 1
					`.execute(tx);
				}),
			).rejects.toMatchObject({ code: "42501" });

			await expect(
				asRole(h.db, config.runtimeRole, async (tx) => {
					await sql`
					CREATE VIEW ${sql.id(CASE_RUNTIME_SCHEMA)}.runtime_shadow AS
					SELECT case_id FROM cases
				`.execute(tx);
				}),
			).rejects.toMatchObject({ code: "42501" });
			// An operator-created extra object is still rejected by inventory.
			await sql`
				CREATE VIEW ${sql.id(CASE_RUNTIME_SCHEMA)}.runtime_shadow AS
				SELECT case_id FROM cases
			`.execute(migration.db);
			await expect(
				convergeDatabasePrivileges(migration.db, config),
			).rejects.toMatchObject({ code: "schema_inventory_drift" });
			await sql`
				DROP VIEW ${sql.id(CASE_RUNTIME_SCHEMA)}.runtime_shadow
			`.execute(migration.db);

			await sql`
				ALTER TABLE public.apps ADD COLUMN migration_probe boolean
			`.execute(migration.db);
			await sql`
				ALTER TABLE public.apps DROP COLUMN migration_probe
			`.execute(migration.db);
		} finally {
			__setAppDbForTests(null);
			await bootstrapClient.end();
			await cleanup?.db.destroy();
			await runtime?.db.destroy();
			await migration?.db.destroy();
			await dropRoles(h.db, config, [config.cleanupRole, bootstrapRole]);
		}
		// Full bootstrap/probes plus an intentional one-second lock timeout.
	}, 10_000);
});
