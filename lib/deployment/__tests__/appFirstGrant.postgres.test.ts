/** A transaction that checks an operation's session grant and then reads its
 * app locks the app row before the grant takes the membership gate
 * (`store.ts::appFirstGrant`, lib/db/CLAUDE.md). The publish's refresh of the
 * places CommCare HQ manages is one: while it waits for an app row a
 * blueprint commit holds, it holds no gate, so a membership change goes
 * through at once and the commit is never queued behind it. */

import { sql } from "kysely";
import { Client as PgClient } from "pg";
import { expect, it } from "vitest";
import { whileBlocked } from "@/__tests__/helpers/postgresBarrier";
import type { HqLocation } from "@/lib/commcare/hq/locations";
import {
	canonicalTestBlueprint,
	setupAppStateTestDb,
} from "@/lib/db/__tests__/appStateTestDb";
import {
	PROJECT_MEMBERSHIP_GATE_KEY,
	PROJECT_MEMBERSHIP_GATE_NAMESPACE,
} from "@/lib/db/projectMembershipGate";
import { refreshManagedPlacesFromRead } from "../managedData";
import {
	DeploymentSessionEndedError,
	sessionManagementGrant,
} from "../sessionManagementGrant";
import { appFirstGrant } from "../store";

const h = setupAppStateTestDb("app_first_grant_", { authSchema: "migrated" });
const APP = "places-app";
const PROJECT = "program";
const ACTOR = "publisher";
const SESSION = "publisher-session";
const SCOPE = {
	appId: APP,
	projectId: PROJECT,
	actorUserId: ACTOR,
	role: "editor",
};

/** A place CommCare HQ listed without the second inventory Nova reads, so the
 * refresh answers once it has taken its locks and read the app. */
const unobserved: HqLocation = {
	locationId: "hq-north",
	name: "North",
	siteCode: "north",
	locationTypeCode: "region",
	parentLocationId: null,
	latitude: null,
	longitude: null,
	values: {},
};

async function seed() {
	await h.seedProjectMember(ACTOR, PROJECT, "editor");
	await h.seedProjectMember("inviter", "invited-project", "owner");
	await sql`INSERT INTO auth_session (id, token, "userId", "expiresAt", "createdAt", "updatedAt")
		VALUES (${SESSION}, 'publisher-token', ${ACTOR}, now() + interval '1 hour', now(), now())`.execute(
		h.db(),
	);
	await h.seedAppWithBlueprint(canonicalTestBlueprint(APP), {
		id: APP,
		owner: ACTOR,
		projectId: PROJECT,
	});
}

function refresh() {
	return refreshManagedPlacesFromRead(
		SCOPE,
		{ server: "india", domain: "clinic" },
		[unobserved],
		new Date(),
		appFirstGrant(APP, sessionManagementGrant(ACTOR, SESSION)),
	);
}

it("waits for the app row before the membership gate, so a membership change and a blueprint commit go through beside a places refresh", async () => {
	await seed();
	const outcome = await whileBlocked(
		h,
		/* A blueprint commit holds the app row. */
		(pg) => pg.query("SELECT 1 FROM apps WHERE id = $1 FOR UPDATE", [APP]),
		refresh,
		async (settled, commit) => {
			expect(settled).toBe(false);
			/* Better Auth accepting an invitation in another tab: the member
			 * insert takes the gate exclusively through its statement trigger.
			 * A refresh that took the gate before the app row would hold it
			 * shared here, and this insert would wait for it; the lock timeout
			 * makes that wait fail at once. */
			const membership = new PgClient({ connectionString: h.uri() });
			await membership.connect();
			try {
				await membership.query("BEGIN");
				await membership.query("SET LOCAL lock_timeout = '500ms'");
				await membership.query(
					`INSERT INTO auth_member (id, "userId", "organizationId", role, "createdAt")
					VALUES ('accepted-membership', $1, 'invited-project', 'member', now())`,
					[ACTOR],
				);
				await membership.query("COMMIT");
			} finally {
				await membership.query("ROLLBACK").catch(() => {});
				await membership.end();
			}
			/* The commit then reads membership under the shared gate. */
			await commit.query("SET LOCAL lock_timeout = '500ms'");
			await commit.query(
				"SELECT pg_advisory_xact_lock_shared($1::integer, $2::integer)",
				[PROJECT_MEMBERSHIP_GATE_NAMESPACE, PROJECT_MEMBERSHIP_GATE_KEY],
			);
		},
		undefined,
		"COMMIT",
	);
	expect(outcome).toMatchObject({ ok: false, reason: "cannot-read" });
	const accepted = await sql<{ id: string }>`
		SELECT id FROM auth_member WHERE id = 'accepted-membership'`.execute(
		h.db(),
	);
	expect(accepted.rows).toHaveLength(1);
});

it("still refuses an ended session after the app row", async () => {
	await seed();
	await sql`UPDATE auth_session SET "expiresAt" = now() - interval '1 minute' WHERE id = ${SESSION}`.execute(
		h.db(),
	);
	await expect(refresh()).rejects.toBeInstanceOf(DeploymentSessionEndedError);
});
