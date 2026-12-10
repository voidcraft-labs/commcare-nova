// lib/case-store/postgres/__tests__/restoreOrderRetry.postgres.test.ts
//
// A read that remembers the device's restore order writes that order in its
// own repeatable-read transaction. Another request of the same device can
// change the order after the read's snapshot was taken; the read's write then
// fails with a serialization failure (SQLSTATE 40001) and the whole read must
// run again, as the page read and the form opening's case database do. The
// plausible failure: a new Preview selection or an Android callout match that
// reports an error for a list nobody changed.

import { type Kysely, sql } from "kysely";
import { Client } from "pg";
import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { setupAppStateTestDb } from "@/lib/db/__tests__/appStateTestDb";
import type { CaseType } from "@/lib/domain";
import { CASEDB_READING } from "@/lib/domain/expression/temporalType";
import { proseText } from "@/lib/domain/prose";
import { buildSimpleBlueprint } from "../../__tests__/fixtures/simpleBlueprint";
import { HeuristicCaseGenerator } from "../../sample/heuristic";
import type { Database } from "../../sql/database";
import { buildCaseTypeMap } from "../../store";
import { PostgresCaseStore } from "../store";

const h = setupAppStateTestDb("restore_order_retry_", {
	authSchema: "migrated",
});

const APP = "restore-order-app";
const PROJECT = "restore-order-project";
const WORKER = "restore-order-worker";
const SESSION = "restore-order-session";
const DEVICE = "d".repeat(64);

const HOUSEHOLD: CaseType = {
	name: "household",
	properties: [{ name: "code", label: proseText("Code"), data_type: "text" }],
};
const SCHEMAS = buildCaseTypeMap(buildSimpleBlueprint([HOUSEHOLD], APP));

const list = {
	appId: APP,
	caseType: "household",
	reading: CASEDB_READING,
	caseTypeSchemas: SCHEMAS,
	restoreScope: { ownerIds: [WORKER] },
	datumOrder: true as const,
};

async function worker(): Promise<PostgresCaseStore> {
	await h.seedProjectMember(WORKER, PROJECT, "owner");
	await h.seedRawApp({ id: APP, owner: WORKER, project_id: PROJECT });
	await h.pool().query(
		`INSERT INTO auth_session (id, "userId", token, "createdAt", "updatedAt", "expiresAt")
		VALUES ($1, $2, $1, now(), now(), now() + interval '1 day')`,
		[SESSION, WORKER],
	);
	const store = new PostgresCaseStore({
		projectId: PROJECT,
		actorUserId: WORKER,
		ownerId: WORKER,
		deviceRestoreKey: DEVICE,
		db: h.db() as unknown as Kysely<Database>,
		sampleGenerator: new HeuristicCaseGenerator(),
	});
	await store.applySchemaChange({
		appId: APP,
		caseType: "household",
		caseTypeSchemas: SCHEMAS,
	});
	for (const id of ["shown-1", "shown-2"])
		await h.pool().query(
			`INSERT INTO cases (case_id, app_id, project_id, owner_id, case_type, case_name, properties)
			VALUES ($1, $2, $3, $4, 'household', $1, '{}'::jsonb)`,
			[id, APP, PROJECT, WORKER],
		);
	// An order this device remembered earlier, which the next read rewrites.
	await sql`INSERT INTO public.preview_restore_order (app_id, project_id, device_key, case_ids, expires_at)
		VALUES (${APP}, ${PROJECT}, ${DEVICE}, ARRAY['gone']::text[], CURRENT_TIMESTAMP + INTERVAL '7 days')`.execute(
		h.db(),
	);
	return store;
}

/** Run `read` while another request of the device holds the remembered order,
 * and let that request commit its own order once `read` waits for it. */
async function underConcurrentOrder<T>(read: () => Promise<T>): Promise<T> {
	const other = new Client({ connectionString: h.uri() });
	const observer = new Client({ connectionString: h.uri() });
	await other.connect();
	await observer.connect();
	let pending: Promise<{ value: T } | { error: unknown }> | undefined;
	try {
		await other.query("BEGIN");
		await other.query(
			`UPDATE public.preview_restore_order SET case_ids = ARRAY['shown-2', 'shown-1']
			WHERE app_id = $1 AND project_id = $2 AND device_key = $3`,
			[APP, PROJECT, DEVICE],
		);
		const otherPid = (
			await other.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
		).rows[0]?.pid;
		// Hold the outcome, so a failure while this waits is reported below.
		pending = read().then(
			(value) => ({ value }),
			(error: unknown) => ({ error }),
		);
		const deadline = Date.now() + 15_000;
		for (;;) {
			const waiting = await observer.query<{ waiting: boolean }>(
				"SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))) AS waiting",
				[otherPid],
			);
			if (waiting.rows[0]?.waiting) break;
			if (Date.now() > deadline)
				throw new Error("The read never waited for the other request's order.");
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		await other.query("COMMIT");
		const outcome = await pending;
		if ("error" in outcome) throw outcome.error;
		return outcome.value;
	} finally {
		await other.query("ROLLBACK");
		await pending;
		await other.end();
		await observer.end();
	}
}

it("makes a new selection again when another request changes the device's order under it", {
	timeout: 30_000,
}, async () => {
	const store = await worker();
	const status = await underConcurrentOrder(() =>
		store.createPreviewSelection(
			list,
			{
				app: APP,
				project: PROJECT,
				actor: WORKER,
				session: SESSION,
				worker: WORKER,
				run: testUuid("restore-order-run"),
				module: testUuid("restore-order-module"),
				blueprintDigest: "d".repeat(64),
			},
			10,
			true,
		),
	);
	expect(status?.offered).toBe(2);
});

it("matches Android callout results again when another request changes the device's order under them", {
	timeout: 30_000,
}, async () => {
	const store = await worker();
	const matched = await underConcurrentOrder(() =>
		store.queryAndroidCalloutMatches(
			list,
			{ kind: "record-id" },
			new Map([
				["shown-1", "1"],
				["shown-2", "2"],
			]),
		),
	);
	expect(matched.totalCount).toBe(2);
});
