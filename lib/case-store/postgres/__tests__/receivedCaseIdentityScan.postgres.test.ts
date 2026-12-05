import type { Kysely } from "kysely";
import { expect, it } from "vitest";
import { scanReceivedCaseIds } from "@/scripts/lib/receivedCaseIdentityScan";
import { setupPerTestDatabase } from "../../sql/__tests__/perTestDatabase";
import type { Database } from "../../sql/database";

const h = setupPerTestDatabase({
	schema: "migrated",
	databaseNamePrefix: "received_id_scan_",
});

it("counts case identity overlaps across pages without returning case or app IDs", async () => {
	await h.pool.query(`INSERT INTO apps (id, owner, project_id, app_name, app_name_lower)
		VALUES ('app-a', 'member', 'project-a', 'First', 'first'),
		('app-b', 'member', 'project-b', 'Second', 'second')`);
	await h.pool.query(`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
		SELECT 'app-a','project-a',to_char(timestamp '2005-01-01' + i * interval '1 minute',
		'YYYY-MM-DD"T"HH24:MI:SS') || '.000000Z','visit','Earlier','open','member','{}'::jsonb
		FROM generate_series(1,255) i`);
	for (const [app, project, ids] of [
		[
			"app-a",
			"project-a",
			[
				"2013-03-09T03:30:09.007Z",
				"2013-03-09T03:30:09.007000Z",
				"2013-03-09T06:30:09.007+03",
				"20201203T11:12:13",
				"0999-04-06T00:24:47Z",
				"999-04-06T00:24:47.000000Z",
				"0001-01-01T00:00:00+01:00",
			],
		],
		["app-b", "project-b", ["2020-12-03T11:12:13.000000Z", "ordinary-id"]],
	] as const) {
		await h.pool.query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
			SELECT $1,$2,id,'visit','Current','open','member','{}'::jsonb FROM unnest($3::text[]) AS id`,
			[app, project, ids],
		);
	}
	expect(
		await scanReceivedCaseIds(h.db as unknown as Kysely<Database>),
	).toEqual({
		apps: 1,
		alternateSpellings: 4,
		outsideHqUtcRange: 1,
		normalizedIds: 3,
		multipleSpellings: 1,
		overlapsWithReceivedId: 2,
		crossAppOverlaps: 1,
	});
});
