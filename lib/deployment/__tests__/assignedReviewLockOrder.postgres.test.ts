/** The assigned publish review's check (`requireReview`, which every page of
 * the review's reads and `lockInventoryScope` run) takes the lookup locks in
 * their one order: the membership gate and member row before the session it
 * acts on (lib/lookup/CLAUDE.md § Valid writes). */
import { sql } from "kysely";
import { expect, it } from "vitest";
import { whileBlocked } from "@/__tests__/helpers/postgresBarrier";
import {
	canonicalTestBlueprint,
	setupAppStateTestDb,
} from "@/lib/db/__tests__/appStateTestDb";
import { withAppTx } from "@/lib/db/pg";
import { hqConnectionDigest } from "@/lib/db/settings";
import { createLookupTable } from "@/lib/lookup/service";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import { assignedWorkbookUploadAccess } from "../assignedLookupPublishReview";

const h = setupAppStateTestDb("assigned_review_lock_order_", {
	authSchema: "migrated",
});
const scope = {
	actorId: "publisher",
	projectId: "program",
	role: "editor",
} as const;
const sessionId = "publisher-session";
const target = {
	server: "india",
	domain: "clinic",
	remoteId: "a".repeat(32),
	tag: "district",
} as const;

/** A review the publisher began and CommCare HQ confirmed, as
 * `beginAssignedWorkbookReview` stores it. */
async function seedReview() {
	await h.seedProjectMember(scope.actorId, scope.projectId, "editor");
	await h.seedProjectMember("inviter", "invited-project", "owner");
	await sql`INSERT INTO auth_session (id, token, "userId", "expiresAt", "createdAt", "updatedAt")
		VALUES (${sessionId}, 'publisher-token', ${scope.actorId}, now() + interval '1 hour', now(), now())`.execute(
		h.db(),
	);
	await h
		.db()
		.insertInto("user_settings")
		.values({
			user_id: scope.actorId,
			commcare_username: "account",
			commcare_api_key: "ciphertext",
			commcare_server: target.server,
			approved_domains: JSON.stringify([
				{ name: target.domain, displayName: target.domain },
			]),
			updated_at: new Date(),
		})
		.execute();
	const table = await createLookupTable(scope, {
		name: "Districts",
		tag: target.tag,
		columns: [{ wireName: "name", label: "Name", dataType: "text" }],
	});
	await sql`UPDATE lookup_tables SET worker_access='assigned' WHERE id=${table.id}`.execute(
		h.db(),
	);
	const appId = "assigned-publisher";
	await h.seedAppWithBlueprint(canonicalTestBlueprint(appId), {
		id: appId,
		owner: scope.actorId,
		projectId: scope.projectId,
	});
	const deployment = await sql<{ id: string }>`
		INSERT INTO app_deployments (app_id, project_id, server, domain, state, created_by)
		VALUES (${appId}, ${scope.projectId}, ${target.server}, ${target.domain}, 'preflight', ${scope.actorId})
		RETURNING id`.execute(h.db());
	await sql`INSERT INTO app_deployment_resources (deployment_id, kind, nova_resource_id, remote_id, pushed_identity, ownership)
		VALUES (${deployment.rows[0].id}, 'lookup-table', ${table.id}, ${target.remoteId}, ${target.tag}, 'nova-created')`.execute(
		h.db(),
	);
	const local = await h
		.db()
		.selectFrom("lookup_tables")
		.select(["definition_revision", "rows_revision"])
		.where("id", "=", table.id)
		.executeTakeFirstOrThrow();
	const connection = await h
		.db()
		.selectFrom("user_settings")
		.select("connection_epoch")
		.where("user_id", "=", scope.actorId)
		.executeTakeFirstOrThrow();
	const reviewId = crypto.randomUUID();
	await h
		.db()
		.insertInto("assigned_lookup_publish_reviews")
		.values({
			project_id: scope.projectId,
			table_id: table.id,
			server: target.server,
			domain: target.domain,
			actor_id: scope.actorId,
			review_id: reviewId,
			expires_at: new Date(Date.now() + 30 * 60_000),
			evidence: JSON.stringify({
				target,
				connection: hqConnectionDigest(
					"account",
					connection.connection_epoch,
					target.server,
					target.domain,
				),
				sessionDigest: canonicalJsonDigest([
					"assigned-lookup-workbook-review",
					sessionId,
				]),
				definitionRevision: local.definition_revision,
				rowsRevision: local.rows_revision,
				cursor: {
					sourceDigest: "0".repeat(64),
					workerId: "publisher-worker",
					baseToken: "base",
					continuationToken: "continuation",
				},
				indexedFieldSequence: [],
				directories: { user: null, group: null, location: null },
				confirmed: false,
			}),
		})
		.execute();
	return { tableId: table.id, reviewId };
}

it("waits for the membership gate before the session, so accepting an invitation finishes beside the review", async () => {
	const { tableId, reviewId } = await seedReview();
	const review = assignedWorkbookUploadAccess(
		scope,
		tableId,
		sessionId,
		reviewId,
	);
	expect(await withAppTx(review.requireReview)).toBe(true);
	/* Better Auth's acceptInvitation, in one transaction: the member row
	 * (whose statement trigger takes the gate exclusively), then the accepting
	 * session's active Project. The publisher accepts in another tab while a
	 * page of the review is being checked. */
	const held = await whileBlocked(
		h,
		(pg) =>
			pg.query(
				`INSERT INTO auth_member (id, "userId", "organizationId", role, "createdAt")
				VALUES ('accepted-membership', $1, 'invited-project', 'member', now())`,
				[scope.actorId],
			),
		() => withAppTx(review.requireReview),
		async (settled, pg) => {
			expect(settled).toBe(false);
			/* NOWAIT: a review holding the session while it waits for the gate
			 * makes the update below a deadlock, which PostgreSQL breaks only
			 * after a second and a retry hides; here it fails at once. */
			await pg.query(
				"SELECT 1 FROM auth_session WHERE id = $1 FOR UPDATE NOWAIT",
				[sessionId],
			);
			await pg.query(
				'UPDATE auth_session SET "activeOrganizationId" = $1 WHERE id = $2',
				["invited-project", sessionId],
			);
		},
		undefined,
		"COMMIT",
	);
	expect(held).toBe(true);
	const accepted = await sql<{ active: string | null }>`
		SELECT "activeOrganizationId" AS active FROM auth_session WHERE id = ${sessionId}`.execute(
		h.db(),
	);
	expect(accepted.rows[0]?.active).toBe("invited-project");
});
