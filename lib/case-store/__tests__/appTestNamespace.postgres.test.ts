import { randomUUID } from "node:crypto";
import {
	CompiledQuery,
	Kysely,
	PostgresDialect,
	type PostgresPool,
	sql,
	type Transaction,
} from "kysely";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	type AppTestCaseStore,
	appTestNamespace,
	withAppTestNamespace,
} from "../appTestNamespace";
import * as receiptOrder from "../migrations/20261210040000_device_receipt_order";
import { setupPerTestDatabase } from "../sql/__tests__/perTestDatabase";
import type { Database } from "../sql/database";

const fixture = setupPerTestDatabase({
	schema: "migrated",
	databaseNamePrefix: "app_test_isolation_",
});
const appId = "test-app";
const actorUserId = "real-author";
const ownerId = "preview-worker";
const projectId = "test-project";
const blueprintSeq = 7;

async function createNamespace() {
	const testId = randomUUID();
	await sql`SELECT nova_create_app_test_namespace(${testId}::uuid)`.execute(
		fixture.db,
	);
	await fixture.db.transaction().execute(async (tx) => {
		await withAppTestNamespace(
			tx as Transaction<Database>,
			{ testId, appId, actorUserId, ownerId, projectId, blueprintSeq },
			async (_store, isolated) => {
				await sql`INSERT INTO apps (id, owner, project_id, app_name, app_name_lower, mutation_seq)
				VALUES (${appId}, ${actorUserId}, ${projectId}, 'Test app', 'test app', ${blueprintSeq})`.execute(
					isolated,
				);
				await isolated
					.insertInto("case_type_schemas")
					.values({
						app_id: appId,
						case_type: "equipment",
						synced_seq: blueprintSeq,
						schema: JSON.stringify({
							type: "object",
							properties: { inspection: { type: "string" } },
							additionalProperties: false,
						}),
					})
					.execute();
			},
		);
	});
	return testId;
}

function run<T>(
	testId: string,
	body: Parameters<typeof withAppTestNamespace<T>>[2],
) {
	return fixture.db
		.transaction()
		.execute((tx) =>
			withAppTestNamespace(
				tx as Transaction<Database>,
				{ testId, appId, actorUserId, ownerId, projectId, blueprintSeq },
				body,
			),
		);
}

const receipt = {
	entryKey: "inspection-entry",
	formUuid: testUuid("11111111-1111-4111-8111-111111111111"),
	expectedAppMutationSeq: blueprintSeq,
	blueprintDigest: "a".repeat(64),
	requestDigest: "inspection-answers",
};

async function seed(testId: string) {
	await run(testId, async (store) =>
		store.insert({
			appId,
			row: {
				case_id: "same-authored-id",
				case_type: "equipment",
				case_name: "Pump",
				status: "open",
				properties: { inspection: "due" },
			},
		}),
	);
}

interface PlanNode {
	"Node Type": string;
	"Actual Rows"?: number;
	"Actual Loops"?: number;
	"Rows Removed by Filter"?: number;
	Alias?: string;
	Plans?: PlanNode[];
}

/** Every row a node of the plan read, summed over its loops. */
function rowsRead(node: PlanNode): number {
	return (
		((node["Actual Rows"] ?? 0) + (node["Rows Removed by Filter"] ?? 0)) *
			(node["Actual Loops"] ?? 1) +
		(node.Plans ?? []).reduce((total, child) => total + rowsRead(child), 0)
	);
}

/** The plan's nodes, indented, with how often each ran. */
function planLines(node: PlanNode, depth = 0): string[] {
	return [
		`${"  ".repeat(depth)}${node["Node Type"]} ${node.Alias ?? ""} loops=${node["Actual Loops"]} read=${rowsRead({ ...node, Plans: [] })}`,
		...(node.Plans ?? []).flatMap((child) => planLines(child, depth + 1)),
	];
}

describe("isolated app-test submissions", () => {
	it("continues an active App Test and preserves its old receipt through the journal migration", async () => {
		const testId = await createNamespace();
		await run(testId, async (_store, tx) => {
			await tx
				.insertInto("form_submission_intents")
				.values({
					app_id: appId,
					project_id: projectId,
					created_by: actorUserId,
					entry_key: receipt.entryKey,
					form_uuid: receipt.formUuid,
					request_digest: receipt.requestDigest,
					app_mutation_seq: blueprintSeq,
					result: JSON.stringify({
						primaryCaseIds: [],
						createdChildren: [],
						operations: [],
					}),
				})
				.execute();
		});
		await fixture.db.transaction().execute(async (tx) => {
			await receiptOrder.down(tx);
			await receiptOrder.up(tx);
		});
		await run(testId, async (store, tx) => {
			expect(
				await tx
					.selectFrom("form_submission_intents")
					.select(["entry_key", "device_journal_order"])
					.where("entry_key", "=", receipt.entryKey)
					.executeTakeFirst(),
			).toEqual({
				entry_key: receipt.entryKey,
				device_journal_order: null,
			});
			const first = await store.applySubmission({
				appId,
				ordinary: { kind: "none" },
				submissionReceipt: {
					...receipt,
					entryKey: "continuing-entry",
					openingCarryScope: "continuing-scope",
				},
			});
			expect(first.deviceJournalOrder).toBe("1");
		});
	});

	it("creates isolated lookup definitions and keeps their foreign keys inside the current namespace", async () => {
		const testId = await createNamespace();
		await run(testId, async (_store, tx) => {
			expect(
				await tx.selectFrom("lookup_tables").selectAll().execute(),
			).toEqual([]);
			const foreignKeys = await sql<{ target: string }>`
				SELECT n.nspname AS target FROM pg_constraint c
				JOIN pg_class r ON r.oid = c.confrelid JOIN pg_namespace n ON n.oid = r.relnamespace
				WHERE c.conrelid = ${`${appTestNamespace(testId)}.lookup_rows`}::regclass AND c.contype = 'f'`.execute(
				tx,
			);
			expect(foreignKeys.rows).toEqual([{ target: appTestNamespace(testId) }]);
		});
	});

	it("disposes pending case constraints while preserving unrelated deferred work", async () => {
		const testId = await createNamespace();
		const otherId = await createNamespace();
		const insert = (store: AppTestCaseStore) =>
			store.insert({
				appId,
				row: {
					case_id: "pending",
					case_type: "equipment",
					case_name: "Pump",
					status: "open",
					properties: {},
				},
			});
		// An unusual existing name proves the flush quotes identifiers
		// rather than interpreting SQL text.
		await sql`ALTER TABLE ${sql.id(appTestNamespace(testId), "cases")} RENAME CONSTRAINT cases_project_app_tenant_fk TO ${sql.id('Case "tenant"; boundary')}`.execute(
			fixture.db,
		);
		await sql`CREATE TABLE public.disposal_parent(id integer PRIMARY KEY)`.execute(
			fixture.db,
		);
		await sql`CREATE TABLE public.disposal_child(parent_id integer REFERENCES public.disposal_parent(id) DEFERRABLE INITIALLY DEFERRED)`.execute(
			fixture.db,
		);
		await run(testId, async (store, tx) => {
			await insert(store);
			await sql`INSERT INTO public.disposal_child VALUES (1)`.execute(tx);
			await withAppTestNamespace(
				tx,
				{
					testId: otherId,
					appId,
					actorUserId,
					ownerId,
					projectId,
					blueprintSeq,
				},
				async (other) => insert(other),
			);
			await sql`UPDATE ${sql.id(appTestNamespace(otherId), "cases")} SET project_id = 'not-yet-valid'`.execute(
				tx,
			);
			await sql`SELECT public.nova_drop_app_test_namespace(${testId}::uuid)`.execute(
				tx,
			);
			// A global SET CONSTRAINTS ALL would fail on the public table and
			// other namespace before their enclosing transaction can repair them.
			await sql`UPDATE ${sql.id(appTestNamespace(otherId), "cases")} SET project_id = ${projectId}`.execute(
				tx,
			);
			await sql`INSERT INTO public.disposal_parent VALUES (1)`.execute(tx);
		});
		expect(
			(
				await sql`SELECT 1 FROM pg_namespace WHERE nspname = ${appTestNamespace(testId)}`.execute(
					fixture.db,
				)
			).rows,
		).toEqual([]);
		expect(
			await run(otherId, async (_store, tx) =>
				tx.selectFrom("cases").select("case_id").execute(),
			),
		).toEqual([{ case_id: "pending" }]);
		await sql`SELECT public.nova_drop_app_test_namespace(${testId}::uuid)`.execute(
			fixture.db,
		);
		const emptyId = randomUUID();
		await sql`CREATE SCHEMA ${sql.id(appTestNamespace(emptyId))}`.execute(
			fixture.db,
		);
		await sql`SELECT public.nova_drop_app_test_namespace(${emptyId}::uuid)`.execute(
			fixture.db,
		);
	});

	it("refuses disposal when deferred case tenancy is invalid and rolls back the pending row and receipt", async () => {
		const testId = await createNamespace();
		await expect(
			run(testId, async (store, tx) => {
				await store.applySubmission({
					appId,
					submissionReceipt: receipt,
					ordinary: { kind: "registration" },
					operations: {
						formUuid: receipt.formUuid,
						operations: [
							{
								operation: {
									uuid: testUuid("app-test-namespace-own-case"),
									id: "equipment",
									action: "own",
									name: {
										kind: "term",
										term: { kind: "literal", value: "Pump" },
									},
								},
								guardConditions: [],
								expressionSnapshotTypes: { links: new Map() },
							},
						],
						ownCase: { caseType: "equipment", formType: "registration" },
						scopes: [{ iterations: [{ formFields: new Map() }] }],
						caseTypeSchemas: new Map(),
					},
				});
				await sql`UPDATE cases SET project_id = 'invalid-project'`.execute(tx);
				await sql`SELECT public.nova_drop_app_test_namespace(${testId}::uuid)`.execute(
					tx,
				);
			}),
		).rejects.toThrow(
			'violates foreign key constraint "cases_project_app_tenant_fk"',
		);
		await run(testId, async (_store, tx) => {
			expect(await tx.selectFrom("cases").selectAll().execute()).toEqual([]);
			expect(
				await tx.selectFrom("form_submission_intents").selectAll().execute(),
			).toEqual([]);
		});
	});

	it("refuses an old clone after the production column contract changes", async () => {
		const testId = await createNamespace();
		await sql`ALTER TABLE public.form_submission_intents ADD COLUMN deployment_marker text`.execute(
			fixture.db,
		);
		await expect(run(testId, async () => true)).rejects.toThrow(
			"record storage changed",
		);
	});
	it("keeps identical case identities separate and persists a retryable close through the real submission and restore path", async () => {
		const first = await createNamespace();
		const second = await createNamespace();
		await seed(first);
		await seed(second);
		const close = {
			appId,
			submissionReceipt: receipt,
			ordinary: {
				kind: "close" as const,
				caseIds: ["same-authored-id"],
				caseType: "equipment",
				selection: { kind: "single" as const, maximum: 1 as const },
			},
			// The close form's own case writes the inspection, then closes.
			operations: {
				formUuid: receipt.formUuid,
				operations: [
					{
						operation: {
							uuid: testUuid("app-test-namespace-own-case"),
							id: "equipment",
							action: "own" as const,
							writes: [
								{
									property: "inspection",
									value: {
										kind: "term" as const,
										term: { kind: "literal" as const, value: "retired" },
									},
								},
							],
						},
						guardConditions: [],
						expressionSnapshotTypes: { links: new Map() },
					},
				],
				ownCase: { caseType: "equipment", formType: "close" as const },
				sessionCaseIds: ["same-authored-id"],
				scopes: [{ iterations: [{ formFields: new Map() }] }],
				caseTypeSchemas: new Map(),
			},
		};
		const result = await run(first, (store) => store.applySubmission(close));
		expect(result.caseDatabasePatch?.rows).toEqual([
			expect.objectContaining({
				case_id: "same-authored-id",
				status: "closed",
				owner_id: ownerId,
				properties: { inspection: "retired" },
			}),
		]);
		expect(await run(first, (store) => store.applySubmission(close))).toEqual(
			result,
		);
		const restored = (testId: string) =>
			run(testId, (store) =>
				store.readDeviceCaseDatabase({
					appId,
					restoreScope: { ownerIds: [ownerId] },
				}),
			);
		expect((await restored(first)).rows).toEqual([]);
		expect((await restored(second)).rows).toEqual([
			expect.objectContaining({
				status: "open",
				properties: { inspection: "due" },
			}),
		]);
		const live = await sql<{
			count: string;
		}>`SELECT count(*)::text AS count FROM cases WHERE app_id = ${appId}`.execute(
			fixture.db,
		);
		expect(live.rows[0].count).toBe("0");
	});

	it("reads a worker's restore in its own namespace with each closure hop looked up by key", {
		timeout: 120_000,
	}, async () => {
		// An App Test's tables are copies of the live ones, made when the test
		// starts. A copy without the edge table's keys by ancestor reads the
		// whole table for each round of the closure's walk down to
		// extensions, and a chain takes one round per case. The session also
		// holds a household of 5,000 children, so a scan of its edge table
		// costs more than a round's lookups by key, and its tables carry the
		// statistics autovacuum gives a running session. Each round passes its
		// case through a few dozen steps of the plan.
		const testId = await createNamespace();
		const length = 3000;
		const household = 5000;
		const statements: CompiledQuery[] = [];
		const logged = new Kysely<Database>({
			dialect: new PostgresDialect({
				pool: fixture.pool as unknown as PostgresPool,
			}),
			log: (event) => {
				if (event.level === "query") statements.push(event.query);
			},
		});
		const plan = await logged.transaction().execute((tx) =>
			withAppTestNamespace(
				tx,
				{ testId, appId, actorUserId, ownerId, projectId, blueprintSeq },
				async (store, isolated) => {
					await sql`INSERT INTO cases (case_id, app_id, project_id, owner_id, case_type, case_name, status, properties)
						SELECT 'link-' || n, ${appId}, ${projectId},
							CASE WHEN n = ${length}::integer THEN ${ownerId} ELSE 'someone-else' END,
							'equipment', 'Link', 'open', '{}'::jsonb
						FROM generate_series(1, ${length}::integer) AS n
						UNION ALL
						SELECT 'member-' || n, ${appId}, ${projectId}, 'someone-else',
							'equipment', 'Member', 'open', '{}'::jsonb
						FROM generate_series(0, ${household}::integer) AS n`.execute(
						isolated,
					);
					await sql`INSERT INTO case_indices (case_id, ancestor_id, target_case_type, identifier, relationship, depth)
						SELECT 'link-' || n, 'link-' || (n - 1), 'equipment', 'host', 'extension', 1
						FROM generate_series(2, ${length}::integer) AS n
						UNION ALL
						SELECT 'member-' || n, 'member-0', 'equipment', 'parent', 'child', 1
						FROM generate_series(1, ${household}::integer) AS n`.execute(
						isolated,
					);
					await sql`ANALYZE cases`.execute(isolated);
					await sql`ANALYZE case_indices`.execute(isolated);
					statements.length = 0;
					const restored = await store.readDeviceCaseDatabase({
						appId,
						restoreScope: { ownerIds: [ownerId] },
					});
					expect(restored.rows).toHaveLength(length);
					const [closure, ...others] = statements.filter((statement) =>
						statement.sql.includes('"live"'),
					);
					expect(others).toEqual([]);
					const explained = await isolated.executeQuery<{
						"QUERY PLAN": [{ Plan: PlanNode }];
					}>(
						CompiledQuery.raw(`EXPLAIN (ANALYZE, FORMAT JSON) ${closure.sql}`, [
							...closure.parameters,
						]),
					);
					return explained.rows[0]["QUERY PLAN"][0].Plan;
				},
			),
		);
		expect(rowsRead(plan), planLines(plan).join("\n")).toBeLessThan(
			100 * length,
		);
	});

	it("reads a case's direct indices by id from its own namespace, inside the step's transaction", async () => {
		const first = await createNamespace();
		const second = await createNamespace();
		await seed(first);
		await seed(second);
		await run(first, (store) =>
			store.insert({
				appId,
				row: {
					case_id: "child-id",
					case_type: "equipment",
					case_name: "Valve",
					status: "open",
					parent_case_id: "same-authored-id",
					properties: {},
				},
			}),
		);
		const patch = (testId: string) =>
			run(testId, (store) =>
				store.readCaseDatabasePatch({ appId, caseIds: ["child-id"] }),
			);
		const own = await patch(first);
		expect(own.rows).toEqual([
			expect.objectContaining({
				case_id: "child-id",
				parent_case_id: "same-authored-id",
			}),
		]);
		expect(own.indices).toEqual([
			expect.objectContaining({
				case_id: "child-id",
				ancestor_id: "same-authored-id",
				identifier: "parent",
				relationship: "child",
				target_case_type: "equipment",
				depth: 1,
			}),
		]);
		expect(await patch(second)).toEqual({
			rows: [],
			indices: [],
			propertyTypes: {},
			legacyTimeTagsKnown: true,
		});
		const live = await sql<{
			count: string;
		}>`SELECT count(*)::text AS count FROM case_indices WHERE case_id = 'child-id'`.execute(
			fixture.db,
		);
		expect(live.rows[0].count).toBe("0");
	});

	it("rolls back successful case effects and the submission receipt when the enclosing test step fails", async () => {
		const testId = await createNamespace();
		const submission = {
			appId,
			submissionReceipt: receipt,
			ordinary: { kind: "registration" as const },
			// The registration's own case creates the new pump.
			operations: {
				formUuid: receipt.formUuid,
				operations: [
					{
						operation: {
							uuid: testUuid("app-test-namespace-own-case"),
							id: "equipment",
							action: "own" as const,
							name: {
								kind: "term" as const,
								term: { kind: "literal" as const, value: "New pump" },
							},
						},
						guardConditions: [],
						expressionSnapshotTypes: { links: new Map() },
					},
				],
				ownCase: { caseType: "equipment", formType: "registration" as const },
				scopes: [{ iterations: [{ formFields: new Map() }] }],
				caseTypeSchemas: new Map(),
			},
		};
		await expect(
			run(testId, async (store) => {
				await store.applySubmission(submission);
				throw new Error("step evidence failed");
			}),
		).rejects.toThrow("step evidence failed");
		await run(testId, async (_store, tx) => {
			expect(await tx.selectFrom("cases").selectAll().execute()).toEqual([]);
			expect(
				await tx.selectFrom("form_submission_intents").selectAll().execute(),
			).toEqual([]);
		});
		const retry = await run(testId, (store) =>
			store.applySubmission(submission),
		);
		expect(retry.primaryCaseIds).toHaveLength(1);
	});

	it.each(["lookup_tables", "form_submission_intents"])(
		"refuses missing isolated %s instead of falling through to live data, and restores the connection path",
		async (table) => {
			const testId = await createNamespace();
			await sql`DROP TABLE ${sql.id(appTestNamespace(testId), table)} CASCADE`.execute(
				fixture.db,
			);
			let entered = false;
			await expect(
				run(testId, async () => {
					entered = true;
				}),
			).rejects.toThrow("Start a new test");
			expect(entered).toBe(false);
			const path = await sql<{
				schema: string;
			}>`SELECT current_schema() AS schema`.execute(fixture.db);
			expect(path.rows[0].schema).toBe("public");
			await sql`SELECT nova_drop_app_test_namespace(${testId}::uuid)`.execute(
				fixture.db,
			);
			const namespace = await sql<{
				name: string;
			}>`SELECT nspname AS name FROM pg_namespace WHERE nspname = ${appTestNamespace(testId)}`.execute(
				fixture.db,
			);
			expect(namespace.rows).toEqual([]);
		},
	);
});
