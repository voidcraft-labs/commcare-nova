import { createHmac } from "node:crypto";
import { sql } from "kysely";
import { NextRequest } from "next/server";
import { v7 } from "uuid";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as XLSX from "xlsx";
import {
	readHttpRequestBody,
	readMultipartRequest,
	withHttpPeer,
} from "@/__tests__/helpers/httpPeer";
import { POST as appendWorkbookPart } from "@/app/api/projects/[projectId]/lookup/tables/[tableId]/workbook-uploads/[uploadId]/route";
import { buildDoc, editDoc } from "@/lib/__tests__/docHelpers";
import { lockProjectDataGrant } from "@/lib/auth/dataGrant";
import { decrypt } from "@/lib/commcare/encryption";
import { lookupSourceDefinitionDigest } from "@/lib/commcare/hq/lookupSource";
import { workerFixtureRow } from "@/lib/commcare/lookup/row";
import {
	canonicalTestBlueprint,
	setupAppStateTestDb,
} from "@/lib/db/__tests__/appStateTestDb";
import { repairLookupReferenceEdges } from "@/lib/db/apps";
import { withAppTx } from "@/lib/db/pg";
import { getHqCredentials } from "@/lib/db/settings";
import { tableLookup } from "@/lib/domain/expression/builders";
import { lookupTableIdSchema } from "@/lib/domain/lookupIds";
import { asUuid } from "@/lib/domain/uuid";
import { applyLookupAuthoringBatchInTransaction } from "@/lib/lookup/authoringBatch";
import {
	readInventoryPiece,
	readInventoryStatus,
} from "@/lib/lookup/generations/read";
import { lockInventoryScope } from "@/lib/lookup/generations/scope";
import {
	beginInventory,
	pauseInventory,
	stageInventoryPage,
} from "@/lib/lookup/generations/store";
import { readManagedTableReview } from "@/lib/lookup/managed";
import {
	createLookupTable,
	deleteLookupRow,
	getLookupManifest,
	getLookupTable,
	updateLookupRow,
} from "@/lib/lookup/service";
import {
	lookupWorkbookPartBytes,
	lookupWorkbookReviewHeader,
} from "@/lib/lookup/workbookUpload/limits";
import {
	appendLookupWorkbookUpload,
	beginLookupWorkbookUpload,
	openWorkbookOwnerObservation,
	readLookupWorkbookUpload,
	reclaimLookupWorkbookUpload,
	releaseWorkbookObservationSlot,
	stageInlineLookupWorkbook,
} from "@/lib/lookup/workbookUpload/store";
import { authorizeLookupWriteInTransaction } from "@/lib/lookup/writerTransaction";
import { PLAN_FEATURE_IDS } from "@/lib/publish/planFeatures";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import {
	assignedWorkbookReviewTargets,
	beginAssignedWorkbookReview,
	confirmAssignedWorkbookReview,
	inspectAssignedWorkbookReview,
	reviewedAssignedLookupCursor,
} from "../assignedLookupPublishReview";
import {
	canonicalLookupTable,
	lookupDefinitionDigest,
} from "../hqResourceBaseline";
import {
	pendingLookupRewrites,
	startLookupRewrite,
} from "../lookupJsonCoordination";
import {
	journalLookupJsonOperation,
	readLookupJsonDestination,
	reviseLookupJsonBaselineForDiscard,
	settleLookupJsonOperationInTransaction,
} from "../lookupJsonLedger";
import { verifyRetainedLookupPublish } from "../lookupJsonRetainedVerification";
import {
	retainedLookupOwnerDigest,
	verifyRetainedOwnerEdges,
} from "../lookupJsonSourceAdoption";
import { openWorkbookOwnerDirectory } from "../lookupWorkbookOwnerDirectory";
import {
	beginLookupHandBackWorkbookReview,
	beginLookupTakeoverWorkbookReview,
	letHqManageLookupTable,
	manageLookupTableInNova,
	takeoverWorkbookUploadAccess,
} from "../managedData";
import { beginLookupWorkbookUploadAction } from "../managedDataActions";
import { inspectSourceInventory } from "../managedInventory";
import { attestSourceWorkbook } from "../managedLookupObservation";
import {
	beginSourceLookupWorkbookCheck,
	cancelWorkbookHandBack,
	discardSourceLookupWorkbookCheck,
	handBackWorkbookUploadAccess,
	readWorkbookHandBackProgress,
	recordSourceLookupWorkbookCheck,
	resumableSourceLookupWorkbookCheck,
	sourceWorkbookInspectionAccess,
	sourceWorkbookStatus,
} from "../reviewSourceLookupWorkbook";
import { reviewSeparateTable, separateLookupTable } from "../separateTable";
import { publishAppToHq } from "../service";
import { readWorkerLookupProjection } from "../workerLookupProjection";
import {
	acceptImport,
	connect,
	hqRowsOf,
	hqSaves,
	hqTableOf,
	type ManagedCopy,
	makeManagedCopy,
	publishRequests,
	rowsPath,
	servedLookupFieldDeclarations,
	serveRows,
	serveSource,
	serveTableList,
	serveTransferEvidence,
	withManagedPeer,
} from "./managedFixtures";
import { reloadHeadFor } from "./publishFixtures";

vi.mock("@/lib/commcare/encryption", () => ({ decrypt: vi.fn() }));
/** The one session both the begin action and the part route read. */
const signedIn = vi.hoisted(() => ({
	user: { id: "source-editor" },
	session: { id: "source-session" },
}));
vi.mock("@/lib/auth-utils", async (original) => ({
	...(await original<typeof import("@/lib/auth-utils")>()),
	getSession: async () => signedIn,
	requireSession: async () => signedIn,
}));
const h = setupAppStateTestDb("managed_lookup_observations_", {
	authSchema: "migrated",
});
const scope = {
	actorId: "source-editor",
	projectId: "program",
	role: "editor",
} as const;
const table = {
	id: "a".repeat(32),
	tag: "district",
	isGlobal: false,
	fields: ["name"],
	rows: [{ name: "North" }],
};
const origin = { server: "india", domain: "clinic" } as const;
const grant = { kind: "session", sessionId: "source-session" } as const;
const workbook = (
	group?: string,
	options: { indexed: boolean; value: string; global?: boolean } = {
		indexed: true,
		value: "North",
	},
	rows = [{ id: hqRowsOf(table)[0].id, value: options.value }],
	worker?: string,
	location?: string,
) => {
	const book = XLSX.utils.book_new();
	XLSX.utils.book_append_sheet(
		book,
		XLSX.utils.aoa_to_sheet([
			[
				"Delete(Y/N)",
				"table_id",
				"is_global?",
				"field 1",
				...(options.indexed ? ["field 1: is_indexed?"] : []),
			],
			[
				"N",
				"district",
				options.global ? "yes" : "no",
				"name",
				...(options.indexed ? ["yes"] : []),
			],
		]),
		"types",
	);
	XLSX.utils.book_append_sheet(
		book,
		XLSX.utils.aoa_to_sheet([
			[
				"UID",
				"Delete(Y/N)",
				"field: name",
				...(worker ? ["user 1"] : []),
				...(group ? ["group 1"] : []),
				...(location ? ["location 1"] : []),
			],
			...rows.map(({ id, value }) => [
				id,
				"N",
				value,
				...(worker ? [worker] : []),
				...(group ? [group] : []),
				...(location ? [location] : []),
			]),
		]),
		"district",
	);
	return XLSX.write(book, { bookType: "xlsx", type: "buffer" }) as Buffer;
};
/** Upload a chosen workbook as the builder does: the begin Server Action,
 * then each part as raw bytes to the workbook-upload route, both reading
 * `signedIn`'s session. */
async function uploadAsBuilder(
	projectId: string,
	tableId: string,
	review: unknown,
	bytes: Buffer,
) {
	const begun = await beginLookupWorkbookUploadAction(
		projectId,
		tableId,
		review,
		bytes.length,
	);
	if (!begun.ok) throw new Error(begun.message);
	for (let offset = 0; offset < bytes.length; offset += begun.partBytes) {
		const response = await appendWorkbookPart(
			new NextRequest(
				`http://localhost/api/projects/${encodeURIComponent(projectId)}/lookup/tables/${tableId}/workbook-uploads/${begun.id}?offset=${offset}`,
				{
					method: "POST",
					headers: {
						"content-type": "application/octet-stream",
						[lookupWorkbookReviewHeader]: encodeURIComponent(
							JSON.stringify(review),
						),
					},
					body: new Uint8Array(
						bytes.subarray(offset, offset + begun.partBytes),
					),
				},
			),
			{
				params: Promise.resolve({ projectId, tableId, uploadId: begun.id }),
			},
		);
		expect(response.status).toBe(200);
		await expect(response.json()).resolves.toEqual({
			ok: true,
			nextByte: Math.min(bytes.length, offset + begun.partBytes),
		});
	}
	return { id: begun.id };
}
afterEach(() => vi.unstubAllEnvs());
beforeEach(async () => {
	vi.stubEnv("BETTER_AUTH_SECRET", "native-lookup-source-test-secret");
	vi.mocked(decrypt).mockResolvedValue("fixture-key");
	await h.seedProjectMember(scope.actorId, scope.projectId, "editor");
	await connect(h, scope.actorId, "india", ["clinic"]);
	await sql`INSERT INTO auth_session(id,token,"userId","expiresAt","createdAt","updatedAt") VALUES
  (${grant.sessionId},'fixture-token',${scope.actorId},now()+interval '1 hour',now(),now())`.execute(
		h.db(),
	);
});

// A resumed review (throttled, changed during its pause) checks the workbook
// three times over HQ's restore, each a whole pass through the review's
// transactions: 3.8 to 4.4 s where it finished on a CI shard runner. Slower
// runners reached Vitest's 5 s default before the work ended, so that is no
// ceiling. 15 s is about three times the longest finish measured.
it.each([
	"unchanged",
	"becoming-global",
	"owner-edit",
	"signed-out",
	"throttled",
	"changed-during-pause",
] as const)(
	"requires a current assignment review from the new publisher (%s)",
	async (mode) => {
		const resumes = mode === "throttled" || mode === "changed-during-pause";
		const source = resumes
			? { ...table, rows: [{ name: "" }, { name: "007" }] }
			: table;
		const nativeRows = hqRowsOf(source);
		const local = await createLookupTable(scope, {
			name: "Districts",
			tag: table.tag,
			columns: [{ wireName: "name", label: "Name", dataType: "text" }],
		});
		const appId = "assigned-publisher-handoff";
		await h.seedAppWithBlueprint(canonicalTestBlueprint(appId), {
			id: appId,
			owner: scope.actorId,
			projectId: scope.projectId,
		});
		if (mode !== "becoming-global") {
			await sql`UPDATE lookup_tables SET worker_access='assigned' WHERE id=${local.id}`.execute(
				h.db(),
			);
		}
		const target = { ...origin, remoteId: table.id, tag: table.tag };
		const deployment = await sql<{
			id: string;
		}>`INSERT INTO app_deployments(app_id,project_id,server,domain,state,created_by)
			      VALUES (${appId},${scope.projectId},'india','clinic','preflight',${scope.actorId}) RETURNING id`.execute(
			h.db(),
		);
		await sql`INSERT INTO app_deployment_resources(deployment_id,kind,nova_resource_id,remote_id,pushed_identity,ownership)
		          VALUES (${deployment.rows[0].id},'lookup-table',${local.id},${target.remoteId},${target.tag},'nova-created')`.execute(
			h.db(),
		);
		const previous = canonicalLookupTable(hqTableOf(source), nativeRows);
		await h
			.db()
			.insertInto("project_space_resource_baselines")
			.values({
				project_id: scope.projectId,
				server: target.server,
				domain: target.domain,
				kind: "lookup-table",
				remote_id: target.remoteId,
				origin: "push",
				canonical: JSON.stringify(previous),
				digest: previous.digest,
				observed_at: new Date(),
				observed_by: "former-publisher",
				observed_from_app_id: appId,
				discarded_by: null,
				discarded_digest: null,
			})
			.execute();
		expect(await assignedWorkbookReviewTargets(scope, local.id)).toEqual([
			target,
		]);
		const connection = await getHqCredentials(scope.actorId, target.domain);
		if (!connection.ok) throw new Error("Expected the new publisher's own key");
		const revisions = await h
			.db()
			.selectFrom("lookup_tables")
			.select([
				"definition_revision as definitionRevision",
				"rows_revision as rowsRevision",
			])
			.where("id", "=", local.id)
			.executeTakeFirstOrThrow();
		const exact = {
			definitionRevision: String(revisions.definitionRevision),
			rowsRevision: String(revisions.rowsRevision),
		};
		const cursor = (actor: string = scope.actorId, version = exact) =>
			reviewedAssignedLookupCursor(
				{ ...scope, actorId: actor },
				local.id,
				target,
				connection.connectionDigest,
				version,
			);
		const definition = {
			id: target.remoteId,
			tag: target.tag,
			is_global: false,
			item_attributes: [],
			fields: [{ field_name: "name", properties: [] }],
		};
		await withHttpPeer(async (peer) => {
			const api = peer.get("https://india.commcarehq.org");
			const permission = api
				.intercept({ path: /^\/a\/clinic\/api\/device-log\/v1\/\?/ })
				.reply(200, { objects: [] });
			if (resumes) permission.persist();
			else permission.times(3);
			let secondRowRequests = 0;
			if (resumes) {
				serveTableList(peer, target.domain, [source], undefined, true);
				const fixture = `/a/clinic/api/fixture/v1/?fixture_type_id=${target.remoteId}`;
				api
					.intercept({
						path: (path) => path === fixture || path === `${fixture}&limit=1`,
					})
					.reply(500, { error: "A propertyless field has no occurrences" })
					.persist();
				api
					.intercept({ path: `${fixture}&offset=9007199254740991&limit=1` })
					.reply(200, {
						meta: {
							total_count: 2,
							next: null,
							offset: Number.MAX_SAFE_INTEGER,
						},
						objects: [],
					})
					.persist();
				for (const [ordinal, row] of nativeRows.entries()) {
					api
						.intercept({
							path: `/a/clinic/api/lookup_table_item/v1/${row.id}/`,
						})
						.reply(() => {
							if (ordinal === 1 && ++secondRowRequests % 2 === 1)
								return {
									statusCode: 429,
									data: "",
									responseOptions: { headers: { "Retry-After": "15" } },
								};
							return {
								statusCode: 200,
								data: {
									id: row.id,
									data_type_id: source.id,
									sort_key: ordinal,
									item_attributes: {},
									fields: {
										name: {
											field_list:
												ordinal === 0
													? []
													: [{ field_value: "007", properties: {} }],
										},
									},
								},
							};
						})
						.persist();
				}
			} else {
				serveTableList(peer, target.domain, [table]);
				serveTableList(peer, target.domain, [table]);
				serveTableList(peer, target.domain, [table]);
				serveRows(peer, target.domain, table);
				serveRows(peer, target.domain, table);
			}
			const servedDefinition = api
				.intercept({
					path: `/a/clinic/api/lookup_table/v1/${target.remoteId}/`,
				})
				.reply(200, definition);
			if (resumes) servedDefinition.persist();
			else servedDefinition.times(2);
			api
				.intercept({ path: "/a/clinic/api/group/v1/?limit=100" })
				.reply(200, {
					meta: { next: null, total_count: 1 },
					objects: [{ id: "team-id", name: "North team", domain: "clinic" }],
				})
				.persist();
			if (mode !== "changed-during-pause")
				api.intercept({ path: "/a/clinic/api/group/v1/team-id/" }).reply(200, {
					id: "team-id",
					name: "North team",
					domain: "clinic",
				});
			for (const path of [
				"domain_usernames/v1/?limit=1000",
				"location/v2/?limit=100",
			]) {
				api.intercept({ path: `/a/clinic/api/${path}` }).reply(200, {
					meta: { next: null, total_count: 0 },
					objects: [],
				});
			}
			const restore = (
				token: string,
				fixture: boolean,
				since?: string,
				before?: () => Promise<void>,
				persistent = false,
			) => {
				const query = new URLSearchParams({ overwrite_cache: "true" });
				if (since) query.set("since", since);
				const response = api
					.intercept({
						path: `/a/clinic/phone/restore/?${query}`,
						headers: { authorization: "ApiKey account:fixture-key" },
					})
					.reply(async () => {
						await before?.();
						return {
							statusCode: 200,
							data: `<OpenRosaResponse xmlns="http://openrosa.org/http/response">
					<message nature="ota_restore_success"/>
					<Sync xmlns="http://commcarehq.org/sync"><restore_id>${token}</restore_id></Sync>
					<Registration xmlns="http://openrosa.org/user/registration"><username>account</username><uuid>successor-editor</uuid>
					<user_data><data key="commcare_user_type">web</data><data key="commcare_project">clinic</data></user_data></Registration>
					<fixture user_id="successor-editor" id="user-groups"><groups/></fixture>
					${fixture ? '<schema id="item-list:district"><indices><index>name</index></indices></schema><fixture indexed="true" user_id="successor-editor" id="item-list:district"><district_list/></fixture>' : ""}
					</OpenRosaResponse>`,
						};
					});
				if (persistent) response.persist();
			};
			restore("successor-full", true);
			restore(
				"successor-inspect",
				mode === "changed-during-pause",
				"successor-full",
				undefined,
				mode === "throttled",
			);
			if (mode !== "changed-during-pause")
				restore(
					"successor-confirm",
					mode === "owner-edit",
					"successor-inspect",
					mode === "signed-out"
						? async () => {
								await sql`DELETE FROM auth_session WHERE id=${grant.sessionId}`.execute(
									h.db(),
								);
							}
						: undefined,
				);

			expect(await cursor()).toBeUndefined();
			const started = await beginAssignedWorkbookReview(
				scope,
				local.id,
				target,
				grant.sessionId,
			);
			if (!started.ok) throw new Error(started.message);
			const selection = {
				server: target.server,
				domain: target.domain,
				reviewId: started.reviewId,
			};
			const native = resumes
				? workbook(
						"North team",
						{ indexed: true, value: "" },
						nativeRows.map((row, index) => ({
							id: row.id,
							value: source.rows[index].name,
						})),
					)
				: workbook("North team");
			let reviewed: Buffer | { uploadId: string } = native;
			if (mode === "unchanged" || resumes) {
				// The builder's own path for a publish review's workbook.
				const uploaded = await uploadAsBuilder(
					scope.projectId,
					local.id,
					{ purpose: "publish", review: selection.reviewId },
					native,
				);
				reviewed = { uploadId: uploaded.id };
			}
			const inspect = () =>
				inspectAssignedWorkbookReview(
					scope,
					local.id,
					selection,
					grant.sessionId,
					reviewed,
				);
			if (resumes) {
				if (Buffer.isBuffer(reviewed))
					throw new Error("Expected a retained upload");
				const { uploadId } = reviewed;
				const progress = async () =>
					(
						await sql<{ rows: string; verified: number | null }>`
					SELECT g.next_ordinal AS rows,u.inventory_rechecked AS verified
					FROM lookup_workbook_uploads u JOIN lookup_generations g
					ON g.project_id=u.project_id AND g.table_id=u.table_id AND g.id=u.owner_observation_id
					WHERE u.id=${uploadId} AND g.state='paused'`.execute(h.db())
					).rows;
				await expect(inspect()).rejects.toThrow("same workbook");
				expect(await progress()).toEqual([{ rows: "1", verified: null }]);
				if (mode === "changed-during-pause") {
					await expect(inspect()).rejects.toThrow("start a new review");
					expect(secondRowRequests).toBe(1);
					expect(await cursor()).toBeUndefined();
					return;
				}
				await expect(inspect()).rejects.toThrow("same workbook");
				expect(await progress()).toEqual([{ rows: "2", verified: 1 }]);
			}
			const inspected = await inspect();
			if (!inspected.ok)
				throw new Error(
					`${inspected.message} Requests: ${JSON.stringify(
						peer
							.getCallHistory()
							?.calls()
							.map(({ path }) => path),
					)}`,
				);
			expect(inspected).toMatchObject({
				ok: true,
				rows: resumes ? 2 : 1,
				assignedRows: resumes ? 2 : 1,
				indexedFields: ["name"],
				assignmentDigest: canonicalJsonDigest(
					nativeRows.map(({ id }) => [
						id,
						[
							["user", []],
							["group", ["team-id"]],
							["location", []],
						],
					]),
				),
			});
			expect(await cursor()).toBeUndefined();
			const answer = confirmAssignedWorkbookReview(
				scope,
				local.id,
				selection,
				grant.sessionId,
				inspected.digest,
			);
			const confirmed =
				mode === "unchanged" ||
				mode === "becoming-global" ||
				mode === "throttled";
			if (mode === "signed-out")
				await expect(answer).rejects.toThrow("Your sign-in has ended");
			else expect(await answer).toMatchObject({ ok: confirmed });
			if (confirmed) {
				expect(await cursor()).toMatchObject({
					workerId: "successor-editor",
					baseToken: "successor-full",
					continuationToken: "successor-confirm",
				});
				expect(await cursor("former-publisher")).toBeUndefined();
				expect(
					await cursor(scope.actorId, { ...exact, rowsRevision: "999" }),
				).toBeUndefined();
			} else expect(await cursor()).toBeUndefined();
		});
	},
	15_000,
);

it.each([
	"indexed",
	"unindexed",
	"local-conflict",
	"assigned-empty",
	"unmapped",
	"deleted-unmapped",
	"matches-nova",
	"native-still-old",
	"interrupted-before",
	"interrupted-after-local-edit",
] as const)(
	"reviews dormant HQ assignments without replacing Nova row edits (%s)",
	async (mode) => {
		const indexed = mode !== "unindexed";
		const admin = { ...scope, role: "owner" } as const;
		await h.seedProjectMember(admin.actorId, admin.projectId, admin.role);
		const source = {
			...table,
			isGlobal: true,
			indexedNamesInRestore: indexed ? ["name"] : [],
		};
		const { tableId, columns } = await makeManagedCopy(
			h,
			admin,
			source,
			origin,
		);
		const original = await readManagedTableReview(admin.projectId, tableId);
		if (!original) throw new Error("Expected the original HQ source.");
		await withManagedPeer(async (peer) => {
			serveTransferEvidence(peer, origin.domain, source);
			expect(
				await manageLookupTableInNova(admin, tableId, original.reviewDigest),
			).toMatchObject({ ok: true });
		});
		const initial = await getLookupTable(admin, tableId);
		const row = initial.rows[0];
		if (!row) throw new Error("Expected the original row.");
		await updateLookupRow(admin, {
			tableId,
			rowId: row.id,
			expectedTableRevision: initial.tableRevision,
			values: { [columns.name]: "Nova’s pending wording" },
		});
		const deleted = mode === "deleted-unmapped";
		const unmapped = mode === "unmapped" || deleted;
		const uncertain =
			mode === "interrupted-before" || mode === "interrupted-after-local-edit";
		const stillOld =
			mode === "native-still-old" || mode === "interrupted-before";
		const matchingReview = mode === "matches-nova" || stillOld || uncertain;
		const conflicts = mode === "local-conflict" || mode === "assigned-empty";
		if (deleted) {
			const latest = await getLookupTable(admin, tableId);
			await deleteLookupRow(admin, {
				tableId,
				rowId: row.id,
				expectedTableRevision: latest.tableRevision,
			});
		}
		if (mode === "assigned-empty")
			await sql`UPDATE lookup_tables SET worker_access='assigned' WHERE id=${tableId}`.execute(
				h.db(),
			);
		const team = v7();
		if (!unmapped) {
			await sql`INSERT INTO worker_groups(project_id,id,name) VALUES (${admin.projectId},${team},'North team')`.execute(
				h.db(),
			);
			await sql`INSERT INTO worker_group_targets(project_id,group_id,server,domain,remote_id,confirmed_name)
			VALUES (${admin.projectId},${team},${origin.server},${origin.domain},'team-id','North team')`.execute(
				h.db(),
			);
		}
		const unrelatedTeam = v7();
		if (mode === "local-conflict") {
			await sql`INSERT INTO worker_groups(project_id,id,name) VALUES (${admin.projectId},${unrelatedTeam},'Another team')`.execute(
				h.db(),
			);
			await sql`INSERT INTO lookup_row_assignments(project_id,table_id,row_id,kind,principal_id)
			VALUES (${admin.projectId},${tableId},${row.id},'group',${unrelatedTeam})`.execute(
				h.db(),
			);
		}
		if (matchingReview) {
			await sql`UPDATE lookup_json_destinations SET retained_policy=retained_policy ||
				'{"assignmentEvidence":true,"settledOwnerEdges":true}'::jsonb
				WHERE project_id=${admin.projectId} AND table_id=${tableId}`.execute(
				h.db(),
			);
			await sql`INSERT INTO lookup_row_assignments(project_id,table_id,row_id,kind,principal_id)
				VALUES (${admin.projectId},${tableId},${row.id},'group',${team})`.execute(
				h.db(),
			);
		}
		const target = { ...origin, remoteId: source.id, tag: source.tag };
		const key = { projectId: admin.projectId, tableId, ...origin };
		const prior = await readLookupJsonDestination(h.db(), key);
		if (uncertain) {
			const nativeId = prior.ledger?.rows[0]?.remoteId;
			const before = prior.retainedPolicy?.ownerDigest;
			if (!nativeId || !before)
				throw new Error("Missing retained worksheet row.");
			const ownerDigest = await withAppTx((tx) =>
				retainedLookupOwnerDigest(tx, admin.projectId, tableId, origin),
			);
			const intended = {
				tag: source.tag,
				ownerDigest,
				directoryDigest: "original scoped names",
				nativeAssignmentDigest: canonicalJsonDigest([
					[
						nativeId,
						[
							["user", []],
							["group", ["team-id"]],
							["location", []],
						],
					],
				]),
			};
			await h.withTransaction(async (tx) => {
				const admitted = await journalLookupJsonOperation(tx, key, {
					expectedRevision: prior.revision,
					appId: "synthetic-app",
					actorUserId: admin.actorId,
					entry: {
						kind: "update-assignments",
						remoteId: source.id,
						beforeDigest: before,
						...intended,
					},
				});
				if (admitted.kind !== "journaled") throw new Error(admitted.kind);
				await settleLookupJsonOperationInTransaction(
					tx,
					key,
					admitted.operationId,
					{
						kind: "uncertain",
					},
				);
				await sql`UPDATE lookup_json_operations SET admitted_at=now()-interval '10 minutes'
					WHERE id=${admitted.operationId}::uuid`.execute(tx);
			});
			if (!stillOld) {
				await sql`INSERT INTO worker_groups(project_id,id,name)
					VALUES (${admin.projectId},${unrelatedTeam},'Later selection')`.execute(
					h.db(),
				);
				await sql`UPDATE lookup_row_assignments SET principal_id=${unrelatedTeam}
					WHERE project_id=${admin.projectId} AND table_id=${tableId}`.execute(
					h.db(),
				);
			}
		}
		expect(prior.retainedPolicy?.assignmentEvidence).toBe(
			matchingReview ? true : undefined,
		);
		expect(initial.workerAccess ?? "all").toBe("all");
		expect(await assignedWorkbookReviewTargets(admin, tableId)).toEqual([
			target,
		]);

		await withHttpPeer(async (peer) => {
			const api = peer.get("https://india.commcarehq.org");
			serveTableList(peer, target.domain, [source], undefined, true);
			serveRows(peer, target.domain, source);
			serveRows(peer, target.domain, source);
			api
				.intercept({ path: /^\/a\/clinic\/api\/device-log\/v1\/\?/ })
				.reply(200, { objects: [] })
				.persist();
			api
				.intercept({ path: `/a/clinic/api/lookup_table/v1/${source.id}/` })
				.reply(200, {
					id: source.id,
					tag: source.tag,
					is_global: true,
					item_attributes: [],
					fields: [{ field_name: "name", properties: [] }],
				})
				.persist();
			api
				.intercept({ path: "/a/clinic/api/group/v1/?limit=100" })
				.reply(200, {
					meta: { next: null, total_count: 1 },
					objects: [{ id: "team-id", name: "North team", domain: "clinic" }],
				})
				.persist();
			if (!stillOld)
				api.intercept({ path: "/a/clinic/api/group/v1/team-id/" }).reply(200, {
					id: "team-id",
					name: "North team",
					domain: "clinic",
				});
			for (const path of [
				"domain_usernames/v1/?limit=1000",
				"location/v2/?limit=100",
			])
				api.intercept({ path: `/a/clinic/api/${path}` }).reply(200, {
					meta: { next: null, total_count: 0 },
					objects: [],
				});
			const restore = (token: string, fixture: boolean) =>
				`<OpenRosaResponse xmlns="http://openrosa.org/http/response"><message nature="ota_restore_success"/><Sync xmlns="http://commcarehq.org/sync"><restore_id>${token}</restore_id></Sync><Registration xmlns="http://openrosa.org/user/registration"><username>account</username><uuid>late-editor</uuid><user_data><data key="commcare_user_type">web</data><data key="commcare_project">clinic</data></user_data></Registration><fixture user_id="late-editor" id="user-groups"><groups/></fixture>${fixture ? `${indexed ? '<schema id="item-list:district"><indices><index>name</index></indices></schema>' : ""}<fixture ${indexed ? 'indexed="true" ' : ""}user_id="late-editor" id="item-list:district"><district_list><district><name>North</name></district></district_list></fixture>` : ""}</OpenRosaResponse>`;
			const full = "/a/clinic/phone/restore/?overwrite_cache=true";
			api.intercept({ path: full }).reply(200, restore("late-open", true));
			api
				.intercept({ path: `${full}&since=late-open` })
				.reply(200, restore("late-inspect", false));
			api
				.intercept({ path: `${full}&since=late-inspect` })
				.reply(200, restore("late-confirm", false));
			const review = await beginAssignedWorkbookReview(
				admin,
				tableId,
				target,
				grant.sessionId,
			);
			const reviewMode = matchingReview
				? { matchNova: true }
				: { retainGlobal: true };
			expect(review).toMatchObject({ ok: true, ...reviewMode });
			if (!review.ok) throw new Error(review.message);
			const selection = {
				server: target.server,
				domain: target.domain,
				reviewId: review.reviewId,
			};
			const checked = await inspectAssignedWorkbookReview(
				admin,
				tableId,
				selection,
				grant.sessionId,
				workbook(stillOld ? undefined : "North team", {
					indexed,
					value: "North",
					global: true,
				}),
			);
			expect(checked).toMatchObject({
				ok: true,
				...reviewMode,
				assignedRows: stillOld ? 0 : 1,
			});
			if (!checked.ok) throw new Error(checked.message);
			const confirm = confirmAssignedWorkbookReview(
				admin,
				tableId,
				selection,
				grant.sessionId,
				checked.digest,
			);
			if (conflicts)
				await expect(confirm).rejects.toThrow(
					matchingReview
						? "differ from the current Nova selections"
						: "different assignments",
				);
			else expect(await confirm).toEqual({ ok: true });
		});
		const saved = await getLookupTable(admin, tableId);
		expect(saved.rows).toMatchObject(
			deleted
				? []
				: [
						{
							id: row.id,
							values: { [columns.name]: "Nova’s pending wording" },
						},
					],
		);
		const { rows: owners } =
			await sql`SELECT row_id,principal_id FROM lookup_row_assignments WHERE table_id=${tableId}`.execute(
				h.db(),
			);
		expect(owners).toEqual(
			unmapped || mode === "assigned-empty"
				? []
				: [
						{
							row_id: row.id,
							principal_id:
								mode === "local-conflict" ||
								mode === "interrupted-after-local-edit"
									? unrelatedTeam
									: team,
						},
					],
		);
		const retained = await readLookupJsonDestination(h.db(), key);
		expect(retained.ledger).toEqual(prior.ledger);
		if (conflicts) {
			expect(retained).toEqual(prior);
			return;
		}
		expect(retained.retainedPolicy).toMatchObject({
			global: true,
			assignmentEvidence: true,
			settledOwnerEdges: true,
			ownershipCursor: { continuationToken: "late-confirm" },
		});
		if (stillOld) {
			expect(retained.retainedPolicy?.ownerDigest).toBe(
				prior.retainedPolicy?.ownerDigest,
			);
			const { rows: original } = await sql`SELECT retained_owner_edges
				FROM lookup_json_destination_rows WHERE table_id=${tableId}`.execute(
				h.db(),
			);
			expect(original).toEqual([{ retained_owner_edges: null }]);
		}
		if (uncertain) {
			expect(retained.open).toBeNull();
			const { rows: settled } =
				await sql`SELECT state FROM lookup_json_operations
				WHERE table_id=${tableId}`.execute(h.db());
			expect(settled).toEqual([
				{ state: stillOld ? "not-applied" : "applied" },
			]);
		}
		if (unmapped) {
			const policy = retained.retainedPolicy;
			if (!policy) throw new Error("Expected retained policy.");
			expect(policy.unmappedOwnerEdges).toBe(true);
			const { rows: retainedOwners } = await sql`SELECT retained_owner_edges
				FROM lookup_json_destination_rows WHERE table_id=${tableId}`.execute(
				h.db(),
			);
			expect(retainedOwners).toEqual([
				{
					retained_owner_edges: [["group", "", null, "team-id"]],
				},
			]);
			await withAppTx(async (tx) => {
				expect(
					await verifyRetainedOwnerEdges(
						tx,
						admin.projectId,
						tableId,
						target,
						policy,
						undefined,
						true,
					),
				).toBe(true);
				expect(
					await verifyRetainedOwnerEdges(
						tx,
						admin.projectId,
						tableId,
						target,
						policy,
					),
				).toBe(deleted);
			});
			expect(await assignedWorkbookReviewTargets(admin, tableId)).toEqual([
				target,
			]);
		}
	},
);

it("compares mapped lookup owners by their native IDs across local apps", async () => {
	const admin = { ...scope, role: "owner" } as const;
	await h.seedProjectMember(admin.actorId, admin.projectId, admin.role);
	const source = { ...table, isGlobal: true, indexedNamesInRestore: ["name"] };
	const { tableId } = await makeManagedCopy(h, admin, source, origin);
	const original = await readManagedTableReview(admin.projectId, tableId);
	if (!original) throw new Error("Expected the original HQ source.");
	await withManagedPeer(async (peer) => {
		serveTransferEvidence(peer, origin.domain, source);
		expect(
			await manageLookupTableInNova(admin, tableId, original.reviewDigest),
		).toMatchObject({ ok: true });
	});
	const [row] = (await getLookupTable(admin, tableId)).rows;
	const people = [
		{ app: "owner-source", persona: asUuid(v7()) },
		{ app: "owner-alias", persona: asUuid(v7()) },
	];
	for (const { app, persona } of people) {
		await h.seedAppWithBlueprint(
			editDoc(canonicalTestBlueprint(app), (draft) => {
				draft.personas = {
					[persona]: { uuid: persona, name: "District worker" },
				};
				draft.personaOrder = [persona];
			}),
			{ id: app, owner: admin.actorId, projectId: admin.projectId },
		);
		const {
			rows: [deployment],
		} = await sql<{ id: string }>`
			INSERT INTO app_deployments(app_id,project_id,server,domain,state,created_by)
			VALUES (${app},${admin.projectId},${origin.server},${origin.domain},'preflight',${admin.actorId}) RETURNING id
		`.execute(h.db());
		await sql`
			INSERT INTO app_deployment_resources(deployment_id,kind,nova_resource_id,remote_id,pushed_identity,ownership)
			VALUES (${deployment.id},'worker',${persona},'native-worker','district-worker','nova-created')
		`.execute(h.db());
	}
	const [first, second] = people;
	const nativeEdges = JSON.stringify([
		["worker", first.app, first.persona, "native-worker"],
	]);
	await sql`UPDATE lookup_json_destination_rows SET retained_owner_edges=${nativeEdges}::jsonb
		WHERE project_id=${admin.projectId} AND table_id=${tableId}`.execute(
		h.db(),
	);
	await sql`UPDATE lookup_json_destinations SET retained_policy=retained_policy || '{"settledOwnerEdges":true}'::jsonb
		WHERE project_id=${admin.projectId} AND table_id=${tableId}`.execute(
		h.db(),
	);

	const compare = async () => {
		const { retainedPolicy } = await readLookupJsonDestination(h.db(), {
			projectId: admin.projectId,
			tableId,
			...origin,
		});
		if (!retainedPolicy) throw new Error("Expected retained policy.");
		return withAppTx((tx) =>
			verifyRetainedOwnerEdges(
				tx,
				admin.projectId,
				tableId,
				origin,
				retainedPolicy,
			),
		);
	};
	for (const { app, persona } of [second, first]) {
		await sql`INSERT INTO lookup_row_assignments(project_id,table_id,row_id,kind,app_id,principal_id)
			VALUES (${admin.projectId},${tableId},${row.id},'worker',${app},${persona})`.execute(
			h.db(),
		);
		expect(await compare()).toBe(true);
	}
	await sql`UPDATE app_deployment_resources SET remote_id='another-native-worker'
		WHERE kind='worker' AND nova_resource_id=${second.persona}`.execute(h.db());
	expect(await compare()).toBe(false);
	await sql`UPDATE app_deployment_resources SET superseded_at=now()
		WHERE kind='worker' AND nova_resource_id=${second.persona}`.execute(h.db());
	expect(await compare()).toBe(false);
});

it("keeps who CommCare HQ gives each surviving row to when a person discards an HQ edit", async () => {
	const admin = { ...scope, role: "owner" } as const;
	await h.seedProjectMember(admin.actorId, admin.projectId, admin.role);
	const source = { ...table, isGlobal: true, indexedNamesInRestore: ["name"] };
	const { tableId } = await makeManagedCopy(h, admin, source, origin);
	const original = await readManagedTableReview(admin.projectId, tableId);
	if (!original) throw new Error("Expected the original HQ source.");
	await withManagedPeer(async (peer) => {
		serveTransferEvidence(peer, origin.domain, source);
		expect(
			await manageLookupTableInNova(admin, tableId, original.reviewDigest),
		).toMatchObject({ ok: true });
	});
	const [row] = (await getLookupTable(admin, tableId)).rows;
	const app = "discard-owner";
	const persona = asUuid(v7());
	await h.seedAppWithBlueprint(
		editDoc(canonicalTestBlueprint(app), (draft) => {
			draft.personas = {
				[persona]: { uuid: persona, name: "District worker" },
			};
			draft.personaOrder = [persona];
		}),
		{ id: app, owner: admin.actorId, projectId: admin.projectId },
	);
	const {
		rows: [deployment],
	} = await sql<{ id: string }>`
		INSERT INTO app_deployments(app_id,project_id,server,domain,state,created_by)
		VALUES (${app},${admin.projectId},${origin.server},${origin.domain},'preflight',${admin.actorId}) RETURNING id
	`.execute(h.db());
	await sql`
		INSERT INTO app_deployment_resources(deployment_id,kind,nova_resource_id,remote_id,pushed_identity,ownership)
		VALUES (${deployment.id},'worker',${persona},'native-worker','district-worker','nova-created')
	`.execute(h.db());
	await sql`UPDATE lookup_json_destination_rows
		SET retained_owner_edges=${JSON.stringify([["worker", app, persona, "native-worker"]])}::jsonb
		WHERE project_id=${admin.projectId} AND table_id=${tableId}`.execute(
		h.db(),
	);
	await sql`UPDATE lookup_json_destinations SET retained_policy=retained_policy || '{"settledOwnerEdges":true}'::jsonb
		WHERE project_id=${admin.projectId} AND table_id=${tableId}`.execute(
		h.db(),
	);
	await sql`INSERT INTO lookup_row_assignments(project_id,table_id,row_id,kind,app_id,principal_id)
		VALUES (${admin.projectId},${tableId},${row.id},'worker',${app},${persona})`.execute(
		h.db(),
	);
	const key = { projectId: admin.projectId, tableId, ...origin };
	const ownersStillMatch = async () => {
		const { retainedPolicy } = await readLookupJsonDestination(h.db(), key);
		if (!retainedPolicy) throw new Error("Expected retained policy.");
		return withAppTx((tx) =>
			verifyRetainedOwnerEdges(
				tx,
				admin.projectId,
				tableId,
				origin,
				retainedPolicy,
			),
		);
	};
	expect(await ownersStillMatch()).toBe(true);

	/* A person edited the row in CommCare HQ and another row appeared there;
	 * the publish showed both and the person chose Nova's version. */
	const before = await readLookupJsonDestination(h.db(), key);
	const { ledger, revision } = before;
	if (!ledger || revision === null)
		throw new Error("Expected the adopted ledger.");
	const [held] = ledger.rows;
	const addedInHq = "f".repeat(32);
	expect(
		await withAppTx((tx) =>
			reviseLookupJsonBaselineForDiscard(tx, key, {
				expectedRevision: revision,
				remoteTableId: ledger.remoteTableId,
				rows: [
					{ id: held.remoteId, sortKey: held.sortKey, digest: "b".repeat(64) },
					{
						id: addedInHq,
						sortKey: held.sortKey + 1,
						digest: "c".repeat(64),
					},
				],
			}),
		),
	).toBe(true);

	const after = await readLookupJsonDestination(h.db(), key);
	expect(after.ledger?.rows).toContainEqual(
		expect.objectContaining({
			novaRowId: held.novaRowId,
			remoteId: held.remoteId,
			digest: "b".repeat(64),
		}),
	);
	const { rows: edges } = await sql<{
		remote_row_id: string;
		retained_owner_edges: unknown;
	}>`SELECT remote_row_id, retained_owner_edges FROM lookup_json_destination_rows
		WHERE project_id=${admin.projectId} AND table_id=${tableId}`.execute(
		h.db(),
	);
	expect(
		Object.fromEntries(
			edges.map((edge) => [edge.remote_row_id, edge.retained_owner_edges]),
		),
	).toEqual({
		[held.remoteId]: [["worker", app, persona, "native-worker"]],
		[addedInHq]: null,
	});
	expect(await ownersStillMatch()).toBe(true);
});

it("reads 501 assigned tables and the selected worker's groups even without an indexed worker", async () => {
	const appId = "many-worker-tables";
	const persona = asUuid(v7());
	const remoteWorker = {
		id: "mobile-north",
		username: "north@clinic.commcarehq.org",
	};
	await h.seedAppWithBlueprint(
		editDoc(canonicalTestBlueprint(appId), (draft) => {
			draft.personas = { [persona]: { uuid: persona, name: "North worker" } };
			draft.personaOrder = [persona];
		}),
		{ id: appId, owner: scope.actorId, projectId: scope.projectId },
	);
	const deployment = await sql<{
		id: string;
	}>`INSERT INTO app_deployments(app_id,project_id,server,domain,state,created_by)
		VALUES (${appId},${scope.projectId},'india','clinic','preflight',${scope.actorId}) RETURNING id`.execute(
		h.db(),
	);
	await sql`INSERT INTO app_deployment_resources(deployment_id,kind,nova_resource_id,remote_id,pushed_identity,ownership)
		VALUES (${deployment.rows[0].id},'worker',${persona},${remoteWorker.id},${remoteWorker.username},'nova-created')`.execute(
		h.db(),
	);
	const sources = Array.from({ length: 501 }, (_, index) => ({
		...table,
		id: index.toString(16).padStart(32, "0"),
		tag: `district_${index}`,
		fields: index === 0 ? ["name", "order_code", "name"] : table.fields,
		rows: [],
	}));
	const copies: ManagedCopy[] = [];
	for (const source of sources)
		copies.push(await makeManagedCopy(h, scope, source, origin));
	await withHttpPeer(async (peer) => {
		const api = peer.get("https://india.commcarehq.org");
		serveTableList(peer, "clinic", sources);
		serveTableList(peer, "clinic", sources);
		// HQ can restore this worker even when bulk-user cannot find them.
		const tables = sources
			.map(({ tag }, index) => {
				const fields =
					index === 0
						? '<name zone="valley">North 0</name><order_code>1</order_code><name zone="valley">North 0</name>'
						: `<name>North ${index}</name>`;
				return `<fixture user_id="${remoteWorker.id}" id="item-list:${tag}"><${tag}_list><${tag}>${fields}</${tag}></${tag}_list></fixture>`;
			})
			.join("");
		const question = new URLSearchParams({
			as: remoteWorker.username,
			overwrite_cache: "true",
		});
		api
			.intercept({
				method: "GET",
				path: `/a/clinic/phone/restore/?${question}`,
			})
			.reply(
				200,
				`<OpenRosaResponse xmlns="http://openrosa.org/http/response"><message nature="ota_restore_success"/>
			 <Sync xmlns="http://commcarehq.org/sync"><restore_id>assigned-region</restore_id></Sync>
			 <Registration xmlns="http://openrosa.org/user/registration"><username>north</username><uuid>${remoteWorker.id}</uuid>
			 <user_data><data key="commcare_user_type">commcare</data><data key="commcare_project">clinic</data></user_data></Registration>
			 <fixture user_id="${remoteWorker.id}" id="user-groups"><groups><group id="north"><name>North team</name></group></groups></fixture>
			 ${tables}</OpenRosaResponse>`,
			);
		const result = await readWorkerLookupProjection(
			{
				scope: {
					appId,
					projectId: scope.projectId,
					actorUserId: scope.actorId,
				},
				personaUuid: persona,
				target: origin,
				grant,
			},
			copies.map(({ tableId }) => tableId),
			true,
		);
		expect(result.definitions).toHaveLength(501);
		expect(result.groupScope?.ownerIds).toEqual([remoteWorker.id, "north"]);
		for (const [index, copy] of copies.entries()) {
			const definition = result.definitions.find(
				({ id }) => id === copy.tableId,
			);
			const rows = result.rowsByTable.get(copy.tableId);
			if (!definition || rows?.length !== 1)
				throw new Error("Expected the worker's selected table and row.");
			expect(
				workerFixtureRow(
					{ ...definition, rowElementName: definition.tag },
					rows[0],
				).children,
			).toEqual(
				index === 0
					? [
							{
								name: "name",
								value: "North 0",
								attributes: { zone: "valley" },
							},
							{ name: "order_code", value: "1", attributes: {} },
							{
								name: "name",
								value: "North 0",
								attributes: { zone: "valley" },
							},
						]
					: [{ name: "name", value: `North ${index}`, attributes: {} }],
			);
		}
		const calls = peer
			.getCallHistory()
			?.calls()
			.map(({ fullUrl }) => fullUrl);
		expect(
			calls?.filter((url) => url.includes("/phone/restore/")),
		).toHaveLength(1);
		expect(calls?.filter((url) => url.includes("/lookup_table/"))).toHaveLength(
			2,
		);
	});
}, 90_000);

it.each([false, true])(
	"checks source workbook under the current credential and revision, including revocation during its read (%s)",
	async (revoked) => {
		const { tableId } = await makeManagedCopy(h, scope, table, origin);
		const data = workbook();
		await withHttpPeer(async (peer) => {
			serveTableList(peer, "clinic", [table]);
			serveRows(
				peer,
				"clinic",
				table,
				undefined,
				revoked
					? async () => {
							await sql`DELETE FROM auth_session WHERE id=${grant.sessionId}`.execute(
								h.db(),
							);
						}
					: undefined,
			);
			peer
				.get("https://india.commcarehq.org")
				.intercept({
					method: "GET",
					path: `/a/clinic/api/lookup_table/v1/${table.id}/`,
				})
				.reply(200, {
					id: table.id,
					tag: table.tag,
					is_global: false,
					item_attributes: [],
					fields: [{ field_name: "name", properties: [] }],
				});
			const result = attestSourceWorkbook({ scope, grant, tableId }, data);
			if (revoked) await expect(result).rejects.toThrow();
			else
				expect(await result).toMatchObject({
					rows: 1,
					assignedRows: 0,
					indexedFields: ["name"],
					source: "selected-workbook",
				});
		});
		const saved = await h
			.db()
			.selectFrom("lookup_tables")
			.select(["hq_canonical", "hq_source_observation"])
			.where("id", "=", tableId)
			.executeTakeFirstOrThrow();
		expect(saved.hq_canonical?.source).toMatchObject({
			distribution: "assigned",
			indexEvidence: "unobserved",
		});
		if (revoked) expect(saved.hq_source_observation).toBeNull();
		else
			expect(saved.hq_source_observation?.receipt).toMatchObject({
				rows: 1,
				indexedFields: ["name"],
			});
		const manifest = await getLookupManifest(scope);
		expect(JSON.stringify(manifest)).not.toContain("workbookDigest");
	},
);

it.each([
	"record",
	"moved",
	"recover",
	"recover-reordered",
	"recover-after-throttle",
	"recover-mid-read",
	"recover-mid-recheck",
	"recover-detached-properties",
	"hand-back",
	"hand-back-cancel",
] as const)(
	"checks and optionally recovers the staged workbook against HQ's current rows (%s)",
	async (mode) => {
		const assignmentChanged = mode === "moved";
		const reorder = mode === "recover-reordered";
		const midRead = mode === "recover-mid-read";
		const midRecheck = mode === "recover-mid-recheck";
		const resume = mode === "recover-after-throttle" || midRead || midRecheck;
		const handBack = mode.startsWith("hand-back");
		const cancelHandBack = mode === "hand-back-cancel";
		const recover = handBack || mode.startsWith("recover");
		const richRows = mode === "recover-detached-properties";
		const multiRow = richRows || midRead || midRecheck;
		const fixtureTable = multiRow
			? {
					...table,
					rows: Array.from({ length: richRows ? 128 : 2 }, (_, i) => ({
						name: i === 0 ? "North" : `District ${i + 1}`,
					})),
				}
			: table;
		const fixtureRows = hqRowsOf(fixtureTable);
		const expectedCount = fixtureRows.length;
		const inventoryCountChecks = {
			record: 4,
			moved: 4,
			recover: 5,
			"recover-reordered": 3,
			"recover-after-throttle": 8,
			"recover-mid-read": 5,
			"recover-mid-recheck": 7,
			"recover-detached-properties": 4,
			"hand-back": 4,
			"hand-back-cancel": 3,
		}[mode];
		const actor = handBack ? { ...scope, role: "owner" as const } : scope;
		let heldRow: string | undefined;
		let handBackDigest: string | undefined;
		if (handBack)
			await h.seedProjectMember(actor.actorId, actor.projectId, actor.role);
		const original = handBack ? { ...table, isGlobal: true } : fixtureTable;
		const { tableId, columns } = await makeManagedCopy(
			h,
			actor,
			original,
			origin,
		);
		if (handBack) {
			await withManagedPeer(async (peer) => {
				serveTransferEvidence(peer, origin.domain, original);
				const digest = (await readManagedTableReview(actor.projectId, tableId))
					?.reviewDigest;
				if (!digest) throw new Error("Expected source review");
				expect(
					await manageLookupTableInNova(actor, tableId, digest),
				).toMatchObject({ ok: true });
			});
			const owned = await getLookupTable(actor, tableId);
			const row = owned.rows.at(0);
			if (!row) throw new Error("Expected Nova’s original row identity");
			heldRow = row.id;
			await updateLookupRow(actor, {
				tableId,
				rowId: row.id,
				expectedTableRevision: owned.tableRevision,
				values: { [columns.name]: "Unpublished Nova edit" },
			});
			handBackDigest = (await readManagedTableReview(actor.projectId, tableId))
				?.reviewDigest;
			if (!handBackDigest) throw new Error("Expected hand-back review");
			const digest = handBackDigest;
			await withHttpPeer(async (peer) => {
				serveTableList(peer, origin.domain, [table], undefined, true);
				const api = peer.get("https://india.commcarehq.org");
				api
					.intercept({
						path: (path) => path.startsWith(rowsPath(origin.domain, table)),
					})
					.reply(500, { error: "An occurrence is empty." })
					.persist();
				api
					.intercept({ path: `/a/clinic/api/lookup_table/v1/${table.id}/` })
					.reply(200, {
						id: table.id,
						tag: table.tag,
						is_global: false,
						item_attributes: [],
						fields: [{ field_name: "name", properties: [] }],
					})
					.persist();
				api
					.intercept({ path: "/a/clinic/phone/restore/?overwrite_cache=true" })
					.reply(
						200,
						`<OpenRosaResponse xmlns="http://openrosa.org/http/response"><message nature="ota_restore_success"/><Sync xmlns="http://commcarehq.org/sync"><restore_id>current</restore_id></Sync><Registration xmlns="http://openrosa.org/user/registration"><username>account</username><uuid>source-worker</uuid><user_data><data key="commcare_user_type">web</data><data key="commcare_project">clinic</data></user_data></Registration><fixture id="user-groups" user_id="source-worker"><groups/></fixture><fixture user_id="source-worker" id="item-list:district"><district_list/></fixture></OpenRosaResponse>`,
					);
				expect(
					await letHqManageLookupTable(actor, tableId, digest, grant),
				).toMatchObject({
					ok: false,
					reason: "unsupported",
					message: expect.stringContaining("open a workbook review"),
				});
			});
		}
		if (richRows) {
			const built = buildDoc({
				appName: "Visits",
				modules: [
					{
						name: "Visits",
						forms: [
							{
								name: "Survey",
								type: "survey",
								fields: [{ kind: "text", id: "note" }],
							},
						],
					},
				],
			});
			const prompt = Object.values(built.fields).find(
				(field) => field.kind === "text",
			);
			if (!prompt)
				throw new Error(
					"The fixture needs a question to display the lookup value.",
				);
			const blueprint = editDoc(built, (doc) => {
				doc.fields[prompt.uuid] = {
					...prompt,
					label: {
						parts: [
							{
								kind: "value",
								expression: tableLookup(tableId, columns.name, {
									kind: "match-all",
								}),
							},
						],
					},
				};
			});
			const appId = "district-review-questions";
			await h.seedAppWithBlueprint(blueprint, {
				id: appId,
				owner: scope.actorId,
				projectId: scope.projectId,
			});
			await repairLookupReferenceEdges(appId);
		}
		if (recover && !handBack) {
			await sql`UPDATE lookup_tables SET hq_canonical=jsonb_set(hq_canonical,'{source,inventory}','"unavailable"')
				WHERE id=${tableId}`.execute(h.db());
			const budget = await sql`UPDATE lookup_storage_budgets SET bulk_slots=1
				WHERE project_id=${scope.projectId}`.execute(h.db());
			expect(budget.numAffectedRows).toBe(BigInt(1));
		}
		const access = { scope: actor, grant, tableId };
		const selected = workbook(
			undefined,
			{ indexed: false, value: "" },
			multiRow
				? fixtureRows.map(({ id }, i) => ({
						id,
						value: fixtureTable.rows[i].name,
					}))
				: undefined,
		);
		const [row] = fixtureRows;
		const ordinaryDigest = "a".repeat(64);
		let ordinary: string | null = null;
		if (reorder) {
			const { connectionEpoch } = await withAppTx((tx) =>
				lockInventoryScope(tx, access),
			);
			const definition = hqTableOf(table);
			const { run } = await beginInventory(access, {
				...origin,
				remoteId: table.id,
				connectionEpoch,
				canonicalDefinition: lookupDefinitionDigest(definition),
				definitionDigest: lookupSourceDefinitionDigest(
					{ server: origin.server, username: "account", apiKey: "test-key" },
					origin.domain,
					definition,
				),
				reconcileDefinition: true,
			});
			await stageInventoryPage(run, {
				start: 0,
				offset: 1,
				throughDigest: ordinaryDigest,
				rows: [{ sourceId: row.id, attributes: {}, fields: { name: [] } }],
			});
			await pauseInventory(run);
			ordinary = run.id;
		}
		await withHttpPeer(async (peer) => {
			serveTableList(peer, "clinic", [table]);
			serveTableList(peer, "clinic", [table]);
			if (!recover || resume) serveTableList(peer, "clinic", [table]);
			const api = peer.get("https://india.commcarehq.org");
			if (multiRow) {
				api
					.intercept({
						path: `/a/clinic/api/fixture/v1/?fixture_type_id=${table.id}&limit=1`,
					})
					.reply(200, {
						meta: { next: null, total_count: expectedCount },
						objects: [{ ...row, fixture_type: table.tag }],
					});
			} else {
				if (!recover)
					api
						.intercept({
							path: `/a/clinic/api/fixture/v1/?fixture_type_id=${table.id}`,
						})
						.reply(500, { error: "An occurrence is empty." });
				if (recover && !reorder && !handBack)
					api
						.intercept({
							path: `/a/clinic/api/fixture/v1/?fixture_type_id=${table.id}&limit=1`,
						})
						.reply(500, { error: "An occurrence is empty." });
			}
			api
				.intercept({
					path: `/a/clinic/api/fixture/v1/?fixture_type_id=${table.id}&offset=9007199254740991&limit=1`,
				})
				.reply(200, {
					meta: {
						offset: Number.MAX_SAFE_INTEGER,
						total_count: expectedCount,
						next: null,
					},
					objects: [],
				})
				.times(inventoryCountChecks);
			api
				.intercept({ path: `/a/clinic/api/lookup_table/v1/${table.id}/` })
				.reply(200, {
					id: table.id,
					tag: table.tag,
					is_global: false,
					item_attributes: [],
					fields: [{ field_name: "name", properties: [] }],
				})
				.persist();
			const detail = {
				id: row.id,
				data_type_id: table.id,
				sort_key: 7,
				item_attributes: {},
				fields: { name: { field_list: [] } },
			};
			const detailPath = `/a/clinic/api/lookup_table_item/v1/${row.id}/`;
			if (multiRow) {
				for (const [index, candidate] of fixtureRows.entries()) {
					const path = `/a/clinic/api/lookup_table_item/v1/${candidate.id}/`;
					const result = {
						...detail,
						id: candidate.id,
						sort_key: index,
						fields: {
							name: {
								field_list: [
									{
										field_value: candidate.fields.name,
										properties:
											richRows && index === 0 ? { zone: "valley" } : {},
									},
								],
							},
						},
					};
					if ((midRead || midRecheck) && index === 1) {
						if (midRecheck) api.intercept({ path }).reply(200, result);
						api.intercept({ path }).reply(
							429,
							{},
							{
								headers: { "Retry-After": "15" },
							},
						);
					}
					api
						.intercept({ path })
						.reply(200, result)
						.times(midRecheck && index === 1 ? 1 : 2);
				}
			} else {
				api.intercept({ path: detailPath }).reply(200, detail);
				if (cancelHandBack) {
					api
						.intercept({ path: detailPath })
						.reply(429, {}, { headers: { "Retry-After": "15" } });
				} else if (resume) {
					api.intercept({ path: detailPath }).reply(
						429,
						{},
						{
							headers: { "Retry-After": "15" },
						},
					);
					api.intercept({ path: detailPath }).reply(200, detail);
				} else
					api.intercept({ path: detailPath }).reply(200, {
						...detail,
						sort_key: reorder ? 8 : detail.sort_key,
					});
				// Opening the recovered generation still proves current permission on its first row.
				if (recover && !reorder && !handBack)
					api.intercept({ path: detailPath }).reply(200, detail);
			}
			const nativeRestore = (id: string, fixture: boolean) =>
				`<OpenRosaResponse xmlns="http://openrosa.org/http/response">
					<message nature="ota_restore_success"/>
					<Sync xmlns="http://commcarehq.org/sync"><restore_id>${id}</restore_id></Sync>
					<Registration xmlns="http://openrosa.org/user/registration"><username>account</username><uuid>source-worker</uuid>
					<user_data><data key="commcare_user_type">web</data><data key="commcare_project">clinic</data></user_data></Registration>
					<fixture user_id="source-worker" id="user-groups"><groups/></fixture>
					${fixture ? '<fixture user_id="source-worker" id="item-list:district"><district_list/></fixture>' : ""}
				</OpenRosaResponse>`;
			api
				.intercept({ path: "/a/clinic/phone/restore/?overwrite_cache=true" })
				.reply(200, nativeRestore("workbook-start", true));
			if (!reorder && !cancelHandBack) {
				api
					.intercept({ path: "/a/clinic/phone/restore/?overwrite_cache=true" })
					.reply(async () => {
						if (recover) {
							const lease =
								await sql`SELECT 1 FROM lookup_generations g JOIN lookup_workbook_uploads u
								ON u.project_id=g.project_id AND u.table_id=g.table_id AND u.owner_observation_id=g.id
								WHERE g.project_id=${scope.projectId} AND g.table_id=${tableId} AND g.state='staging'
								AND g.lease_until>clock_timestamp()+interval '5 minutes'`.execute(
									h.db(),
								);
							expect(lease.rows).toHaveLength(1);
						}
						return {
							statusCode: 200,
							data: nativeRestore("workbook-current", true),
						};
					});
				api
					.intercept({
						path: "/a/clinic/phone/restore/?overwrite_cache=true&since=workbook-start",
					})
					.reply(200, nativeRestore("workbook-delta", assignmentChanged))
					.times(resume ? 2 : 1);
			}
			const handBackReview = handBackDigest
				? await beginLookupHandBackWorkbookReview(
						actor,
						tableId,
						handBackDigest,
						grant,
					)
				: undefined;
			if (handBackReview && !handBackReview.ok)
				throw new Error(handBackReview.message);
			const token =
				handBackReview?.token ?? (await beginSourceLookupWorkbookCheck(access));
			if (mode === "record") {
				const prior = JSON.parse(
					Buffer.from(token.split(".")[0], "base64url").toString("utf8"),
				);
				prior.directories = {
					user: "a".repeat(64),
					group: null,
					location: null,
				};
				const payload = Buffer.from(JSON.stringify(prior)).toString(
					"base64url",
				);
				const mac = createHmac("sha256", "native-lookup-source-test-secret")
					.update("nova/assigned-source-review/v1\0")
					.update(payload)
					.digest("base64url");
				const previous = `${payload}.${mac}`;
				const expiredId = "4b644e19-652b-43b0-86f1-d2fb3069aabd";
				await expect(
					recordSourceLookupWorkbookCheck(access, expiredId, previous),
				).rejects.toMatchObject({
					name: "LookupError",
					message: expect.stringContaining("download its current workbook"),
				});
				await expect(
					appendLookupWorkbookUpload(
						sourceWorkbookInspectionAccess(access, previous),
						expiredId,
						0,
						selected,
					),
				).rejects.toMatchObject({ name: "LookupError" });
			}
			const uploadAccess = handBackDigest
				? handBackWorkbookUploadAccess(access, token)
				: sourceWorkbookInspectionAccess(access, token);
			// The builder's own path: what the action and the route store
			// must be what the check below reads under the review's access.
			const upload = await uploadAsBuilder(
				actor.projectId,
				tableId,
				handBackDigest
					? {
							purpose: "hand-back",
							review: token,
							reviewDigest: handBackDigest,
						}
					: { purpose: "inspect", review: token },
				selected,
			);
			if (handBackDigest) {
				const uploaded = { uploadId: upload.id, reviewToken: token };
				const blocked = await letHqManageLookupTable(
					actor,
					tableId,
					handBackDigest,
					grant,
					{ ...uploaded, downloadedDuringReview: false },
				);
				expect(blocked).toMatchObject({ ok: false, reason: "unsupported" });
				expect((await getLookupTable(actor, tableId)).hq?.managedBy).toBe(
					"nova",
				);
				const completed = await letHqManageLookupTable(
					actor,
					tableId,
					handBackDigest,
					grant,
					{ ...uploaded, downloadedDuringReview: true },
				);
				if (cancelHandBack) {
					expect(completed).toMatchObject({ ok: false, reason: "unavailable" });
					const progress = await readWorkbookHandBackProgress(access);
					expect(progress).toMatchObject({
						uploadId: upload.id,
						running: false,
						resumable: true,
						rowsRead: 1,
					});
					const reopened = await beginLookupHandBackWorkbookReview(
						actor,
						tableId,
						handBackDigest,
						grant,
					);
					expect(reopened).toMatchObject({
						ok: true,
						token,
						uploadId: upload.id,
					});
					const current = await getLookupTable(actor, tableId);
					if (!current.rows[0])
						throw new Error("The current owned table was replaced.");
					await updateLookupRow(actor, {
						tableId,
						rowId: current.rows[0].id,
						expectedTableRevision: current.tableRevision,
						values: { [columns.name]: "Edited during pause" },
					});
					expect(await readWorkbookHandBackProgress(access)).toMatchObject({
						uploadId: upload.id,
						resumable: false,
					});
					await cancelWorkbookHandBack(access, upload.id);
					expect(await readWorkbookHandBackProgress(access)).toBeNull();
					expect((await getLookupTable(actor, tableId)).hq?.managedBy).toBe(
						"nova",
					);
					return;
				}
				expect(completed).toMatchObject({
					ok: true,
					table: { hq: { managedBy: "commcare-hq" } },
				});
				const restored = await readInventoryPiece(access);
				expect(restored.item?.rowId).toBe(heldRow);
				expect(JSON.parse(restored.item?.part ?? "{}")).toMatchObject({
					sourceId: row.id,
					fields: { name: [] },
				});
				return;
			}
			let resumedGeneration: string | undefined;
			if (resume) {
				await expect(
					recordSourceLookupWorkbookCheck(access, upload.id, token, true),
				).rejects.toMatchObject({
					name: "LookupError",
					message: expect.stringContaining(
						"resume the check using the same workbook",
					),
				});
				const staged = await sql<{
					id: string;
				}>`SELECT id FROM lookup_generations
					WHERE project_id=${scope.projectId} AND table_id=${tableId}
					AND state='paused' AND next_ordinal=${midRecheck ? 2 : 1}`.execute(
					h.db(),
				);
				expect(staged.rows).toHaveLength(1);
				resumedGeneration = staged.rows[0].id;
				const checked = await sql<{
					inventory_rechecked: number | null;
				}>`SELECT inventory_rechecked
				  FROM lookup_workbook_uploads WHERE id=${upload.id} AND owner_observation_id=${resumedGeneration}`.execute(
					h.db(),
				);
				expect(checked.rows).toEqual([
					{ inventory_rechecked: midRecheck ? 1 : null },
				]);
				if (midRecheck) {
					const former = await openWorkbookOwnerObservation(
						uploadAccess,
						upload.id,
						true,
					);
					await sql`UPDATE lookup_bulk_reservations SET expires_at=clock_timestamp()-interval '1 second'
						WHERE project_id=${scope.projectId} AND object_id=${former.observer.attempt}`.execute(
						h.db(),
					);
					const successor = await openWorkbookOwnerObservation(
						uploadAccess,
						upload.id,
						true,
					);
					try {
						expect(successor.observer.attempt).toBe(former.observer.attempt);
						expect(successor.observer.runnerId).not.toBe(
							former.observer.runnerId,
						);
						await releaseWorkbookObservationSlot(
							former.reservation,
							former.observer,
						);
						const held = await sql<{
							state: string;
						}>`SELECT state FROM lookup_bulk_reservations
							WHERE project_id=${scope.projectId} AND object_id=${successor.observer.attempt}`.execute(
							h.db(),
						);
						expect(held.rows).toEqual([{ state: "working" }]);
					} finally {
						await releaseWorkbookObservationSlot(
							successor.reservation,
							successor.observer,
						);
					}
				}
			}
			const extra = midRecheck
				? await stageInlineLookupWorkbook(uploadAccess, selected)
				: null;
			const elapsed = midRecheck
				? vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31 * 60_000)
				: undefined;
			try {
				if (extra) {
					expect(await sourceWorkbookStatus(access)).toEqual({
						recovery: { uploadId: upload.id, review: token },
						receipt: null,
					});
					await expect(
						recordSourceLookupWorkbookCheck(access, extra, token, true),
					).rejects.toMatchObject({ name: "LookupError" });
					await expect(
						recordSourceLookupWorkbookCheck(access, upload.id, token),
					).rejects.toMatchObject({ name: "LookupError" });
				}
				const observed = recordSourceLookupWorkbookCheck(
					access,
					upload.id,
					token,
					recover,
				);
				if (reorder)
					await expect(observed).rejects.toMatchObject({ name: "LookupError" });
				else if (assignmentChanged)
					await expect(observed).rejects.toThrow("changed");
				else
					await expect(observed).resolves.toMatchObject({
						rows: expectedCount,
						assignedRows: 0,
						indexedFields: [],
						source: "selected-workbook",
					});
			} finally {
				elapsed?.mockRestore();
			}
			if (resume)
				expect(await resumableSourceLookupWorkbookCheck(access)).toBeNull();
			if (recover && !reorder) {
				const status = await inspectSourceInventory(
					access,
					(scope) => readInventoryStatus(access, scope),
					false,
				);
				expect(status.active?.totalRows).toBe(expectedCount);
				if (resume) expect(status.active?.generationId).toBe(resumedGeneration);
				if (richRows) {
					const column = await h
						.db()
						.selectFrom("lookup_columns")
						.select(["id", "repeated"])
						.where("table_id", "=", tableId)
						.where("wire_name", "=", "name")
						.executeTakeFirstOrThrow();
					// The saved scalar reader kept its ID. The physical occurrence
					// representation carries its independently verified zone property.
					expect(column).toEqual({ id: columns.name, repeated: true });
				}
				const inventory = await readInventoryPiece(access);
				expect(inventory.item?.rowId).toMatch(/^[0-9a-f-]{36}$/);
				expect(JSON.parse(inventory.item?.part ?? "{}")).toMatchObject({
					sourceId: row.id,
					fields: {
						name: multiRow
							? [
									{
										value: "North",
										properties: richRows ? { zone: "valley" } : {},
									},
								]
							: [],
					},
				});
			}
		});
		if (cancelHandBack) return;
		const held = await h
			.db()
			.selectFrom("lookup_tables")
			.select(["hq_source_observation", "active_generation_id"])
			.where("id", "=", tableId)
			.executeTakeFirstOrThrow();
		if (reorder) {
			expect(held).toEqual({
				hq_source_observation: null,
				active_generation_id: null,
			});
			const staged =
				await sql`SELECT state, next_ordinal FROM lookup_generations
				WHERE project_id=${scope.projectId} AND table_id=${tableId}
				AND id<>${ordinary} ORDER BY next_ordinal DESC`.execute(h.db());
			expect(staged.rows).toEqual([{ state: "paused", next_ordinal: "1" }]);
			const prior =
				await sql`SELECT state, next_ordinal, through_digest FROM lookup_generations WHERE id=${ordinary}`.execute(
					h.db(),
				);
			expect(prior.rows).toEqual([
				{ state: "paused", next_ordinal: "1", through_digest: ordinaryDigest },
			]);
		} else if (assignmentChanged) expect(held.hq_source_observation).toBeNull();
		else
			expect(held.hq_source_observation).toMatchObject({
				receipt: { rows: expectedCount, assignedRows: 0 },
				assignmentDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
			});
	},
	/* A recovery stages, rechecks and transfers the workbook through Postgres;
	 * the detached-properties case does it for 128 rich rows. */
	30_000,
);

it.each(["user", "location"] as const)(
	"rechecks the live %s directory when a confirmed workbook check resumes",
	async (kind) => {
		const { tableId } = await makeManagedCopy(h, scope, table, origin);
		const access = { scope, grant, tableId };
		const [row] = hqRowsOf(table);
		const archived = workbook(
			undefined,
			{ indexed: false, value: "North" },
			undefined,
			kind === "user" ? "ada" : undefined,
			kind === "location" ? "north" : undefined,
		);
		await withHttpPeer(async (peer) => {
			const api = peer.get("https://india.commcarehq.org");
			for (let i = 0; i < 3; i++) serveTableList(peer, "clinic", [table]);
			const userDirectory = "/a/clinic/api/domain_usernames/v1/?limit=1000";
			const locationDirectory = "/a/clinic/api/location/v2/?limit=100";
			const directory = kind === "user" ? userDirectory : locationDirectory;
			const ownerId = kind === "user" ? "mobile-ada" : "location-north";
			const original = kind === "user" ? "ada" : "north";
			for (const name of [original, original, "renamed"])
				api.intercept({ path: directory }).reply(200, {
					meta: { next: null, total_count: 1 },
					objects: [
						kind === "user"
							? { user_id: ownerId, user_name: name }
							: {
									location_id: ownerId,
									site_code: name,
									last_modified: "2026-12-05T14:00:00",
								},
					],
				});
			for (const path of [
				"/a/clinic/api/group/v1/?limit=100",
				kind === "user" ? locationDirectory : userDirectory,
			])
				api
					.intercept({ path })
					.reply(200, { meta: { next: null, total_count: 0 }, objects: [] });
			api
				.intercept({ path: `/a/clinic/api/lookup_table/v1/${table.id}/` })
				.reply(200, {
					id: table.id,
					tag: table.tag,
					is_global: false,
					item_attributes: [],
					fields: [{ field_name: "name", properties: [] }],
				})
				.persist();
			api
				.intercept({
					path: `/a/clinic/api/fixture/v1/?fixture_type_id=${table.id}&offset=9007199254740991&limit=1`,
				})
				.reply(200, {
					meta: { offset: Number.MAX_SAFE_INTEGER, next: null, total_count: 1 },
					objects: [],
				})
				.times(8);
			api
				.intercept({ path: `/a/clinic/api/lookup_table_item/v1/${row.id}/` })
				.reply(200, {
					id: row.id,
					data_type_id: table.id,
					item_attributes: {},
					sort_key: 0,
					fields: {
						name: { field_list: [{ field_value: "North", properties: {} }] },
					},
				})
				.times(2);
			const restore = (cursor: string, hasTable: boolean) =>
				`<OpenRosaResponse xmlns="http://openrosa.org/http/response">
				<message nature="ota_restore_success"/><Sync xmlns="http://commcarehq.org/sync"><restore_id>${cursor}</restore_id></Sync>
				<Registration xmlns="http://openrosa.org/user/registration"><username>account</username><uuid>source-worker</uuid>
				<user_data><data key="commcare_user_type">web</data><data key="commcare_project">clinic</data></user_data></Registration>
				<fixture user_id="source-worker" id="user-groups"><groups/></fixture>
				${hasTable ? '<fixture user_id="source-worker" id="item-list:district"><district_list/></fixture>' : ""}
			</OpenRosaResponse>`;
			const restorePath = "/a/clinic/phone/restore/?overwrite_cache=true";
			api
				.intercept({ path: restorePath })
				.reply(200, restore("review-start", true));
			api
				.intercept({ path: restorePath })
				.reply(429, "Paused", { headers: { "Retry-After": "15" } });
			api
				.intercept({ path: `${restorePath}&since=review-start` })
				.reply(200, restore("review-delta", false));
			const token = await beginSourceLookupWorkbookCheck(access);
			const uploadId = await stageInlineLookupWorkbook(
				sourceWorkbookInspectionAccess(access, token),
				archived,
			);
			await expect(
				recordSourceLookupWorkbookCheck(access, uploadId, token, true),
			).rejects.toThrow("resume the check using the same workbook");
			const owners = () =>
				sql<{
					remote_id: string | null;
				}>`SELECT remote_id FROM lookup_workbook_owner_names
		  WHERE project_id=${scope.projectId} AND upload_id=${uploadId} AND kind=${kind}`.execute(
					h.db(),
				);
			expect((await owners()).rows).toEqual([{ remote_id: ownerId }]);
			await expect(
				recordSourceLookupWorkbookCheck(access, uploadId, token, true),
			).rejects.toThrow("names changed during this workbook review");
			expect((await owners()).rows).toEqual([{ remote_id: null }]);
			const saved = await h
				.db()
				.selectFrom("lookup_tables")
				.select(["hq_source_observation", "active_generation_id"])
				.where("id", "=", tableId)
				.executeTakeFirstOrThrow();
			expect(saved).toEqual({
				hq_source_observation: null,
				active_generation_id: null,
			});
			await discardSourceLookupWorkbookCheck(access, uploadId, token);
			const privateTables = [
				["lookup_workbook_uploads", "id", uploadId],
				["lookup_workbook_owner_names", "upload_id", uploadId],
				["lookup_workbook_owner_directory_snapshots", "table_id", tableId],
				["lookup_generations", "table_id", tableId],
			] as const;
			for (const [relation, column, value] of privateTables) {
				const retained = await sql`SELECT 1 FROM ${sql.table(relation)}
				WHERE project_id=${scope.projectId} AND ${sql.ref(column)}=${value}`.execute(
					h.db(),
				);
				expect(retained.rows).toEqual([]);
			}
		});
	},
);

// A check of the source workbook, then a takeover review confirmed three
// times (twice paused by HQ's limiter, then finished), each its own pass over
// HQ's tables and the review's transactions: 4.0 to 5.3 s where it finished
// on a CI shard runner. Slower runners reached Vitest's 5 s default before
// the work ended, so that is no ceiling. 15 s is about three times the
// longest finish measured.
it("resumes both final detail passes for a recovered global workbook and adopts those native row IDs", async () => {
	const admin = { ...scope, role: "owner" } as const;
	await h.seedProjectMember(admin.actorId, admin.projectId, admin.role);
	const source = {
		...table,
		isGlobal: true,
		rows: [{ name: "" }, { name: "007" }],
	};
	const { tableId } = await makeManagedCopy(h, admin, source, origin);
	const access = { scope: admin, tableId, grant };
	const rows = hqRowsOf(source);
	const bytes = workbook(
		undefined,
		{ indexed: false, value: "", global: true },
		rows.map((row, i) => ({ id: row.id, value: source.rows[i].name })),
	);
	await withHttpPeer(async (peer) => {
		const host = peer.get("https://india.commcarehq.org");
		const base = "/a/clinic/api";
		const fixture = `${base}/fixture/v1/?fixture_type_id=${source.id}`;
		const detail = `${base}/lookup_table_item/v1/`;
		const nativeDefinition = {
			id: source.id,
			tag: source.tag,
			is_global: true,
			item_attributes: [],
			fields: servedLookupFieldDeclarations(source),
		};
		serveTableList(peer, origin.domain, [source], undefined, true);
		host
			.intercept({ path: `${base}/lookup_table/v1/${source.id}/` })
			.reply(200, nativeDefinition)
			.persist();
		host
			.intercept({
				path: (path) => path === fixture || path === `${fixture}&limit=1`,
			})
			.reply(500, { error: "A propertyless field has no occurrences" })
			.persist();
		host
			.intercept({ path: `${fixture}&offset=9007199254740991&limit=1` })
			.reply(200, {
				meta: {
					total_count: rows.length,
					next: null,
					offset: Number.MAX_SAFE_INTEGER,
				},
				objects: [],
			})
			.persist();
		let secondDetailRequests = 0;
		let throttle = false;
		for (const [ordinal, row] of rows.entries()) {
			host
				.intercept({ path: `${detail}${row.id}/` })
				.reply(() => {
					if (ordinal === 1 && throttle && ++secondDetailRequests % 2 === 1) {
						return {
							statusCode: 429,
							data: "",
							responseOptions: { headers: { "Retry-After": "15" } },
						};
					}
					return {
						statusCode: 200,
						data: {
							id: row.id,
							data_type_id: source.id,
							sort_key: 7 + ordinal,
							item_attributes:
								ordinal === 0 ? { retired: "retained value" } : {},
							fields: {
								name: {
									field_list:
										ordinal === 0
											? []
											: [{ field_value: "007", properties: {} }],
								},
							},
						},
					};
				})
				.persist();
		}
		const restorePath = "/a/clinic/phone/restore/?overwrite_cache=true";
		const restore = (token: string, include: boolean) =>
			`<OpenRosaResponse xmlns="http://openrosa.org/http/response">
				<message nature="ota_restore_success"/><Sync xmlns="http://commcarehq.org/sync"><restore_id>${token}</restore_id></Sync>
				<Registration xmlns="http://openrosa.org/user/registration"><username>account</username><uuid>web-worker</uuid>
				<user_data><data key="commcare_user_type">web</data><data key="commcare_project">clinic</data></user_data></Registration>
				<fixture user_id="web-worker" id="user-groups"><groups/></fixture>
				${include ? '<fixture user_id="web-worker" id="item-list:district"><district_list><district/><district><name>007</name></district></district_list></fixture>' : ""}
			</OpenRosaResponse>`;
		let count = 0;
		host
			.intercept({ path: restorePath })
			.reply(() => ({
				statusCode: 200,
				data: restore(`full-${++count}`, true),
			}))
			.persist();
		host
			.intercept({
				path: (path) => path.startsWith(`${restorePath}&since=full-`),
			})
			.reply(() => ({
				statusCode: 200,
				data: restore(`delta-${++count}`, false),
			}))
			.persist();

		const observation = await beginSourceLookupWorkbookCheck(access);
		const firstAccess = sourceWorkbookInspectionAccess(access, observation);
		const firstUpload = await stageInlineLookupWorkbook(firstAccess, bytes);
		await expect(
			recordSourceLookupWorkbookCheck(access, firstUpload, observation, true),
		).resolves.toMatchObject({ rows: 2, indexedFields: [] });
		const review = await readManagedTableReview(admin.projectId, tableId);
		if (!review) throw new Error("Expected the recovered source review.");
		expect(review.definition.hq?.source?.recoveredFromWorkbook).toBe(true);
		const opened = await beginLookupTakeoverWorkbookReview(
			admin,
			tableId,
			review.reviewDigest,
			grant,
		);
		if (!opened.ok) throw new Error(opened.message);
		const uploadAccess = takeoverWorkbookUploadAccess(
			admin,
			tableId,
			grant,
			review.reviewDigest,
			opened.token,
		);
		const uploadId = await stageInlineLookupWorkbook(uploadAccess, bytes);
		const confirm = () =>
			manageLookupTableInNova(admin, tableId, review.reviewDigest, grant, {
				uploadId,
				reviewToken: opened.token,
				downloadedDuringReview: true,
			});
		throttle = true;
		await expect(confirm()).resolves.toMatchObject({
			ok: false,
			message: expect.stringContaining("same workbook"),
		});
		const progress = () =>
			sql<{ rows: string; verified: number | null }>`
			SELECT g.next_ordinal AS rows, u.inventory_rechecked AS verified
			FROM lookup_workbook_uploads u JOIN lookup_generations g
				ON g.project_id=u.project_id AND g.table_id=u.table_id AND g.id=u.owner_observation_id
			WHERE u.id=${uploadId} AND g.state='paused'`.execute(h.db());
		expect((await progress()).rows).toEqual([{ rows: "1", verified: null }]);
		await expect(confirm()).resolves.toMatchObject({
			ok: false,
			message: expect.stringContaining("same workbook"),
		});
		expect((await progress()).rows).toEqual([{ rows: "2", verified: 1 }]);
		const afterOpening = vi
			.spyOn(Date, "now")
			.mockReturnValue(Date.now() + 31 * 60_000);
		try {
			await expect(
				beginLookupTakeoverWorkbookReview(
					admin,
					tableId,
					review.reviewDigest,
					grant,
				),
			).resolves.toEqual({ ok: true, token: opened.token, uploadId });
			await expect(confirm()).resolves.toMatchObject({
				ok: true,
				table: { hq: { managedBy: "nova" } },
			});
		} finally {
			afterOpening.mockRestore();
		}
		expect(secondDetailRequests).toBe(4);
		const destination = await readLookupJsonDestination(h.db(), {
			projectId: admin.projectId,
			...origin,
			tableId,
		});
		expect(
			destination.ledger?.rows.map((row) => [row.remoteId, row.sortKey]),
		).toEqual(rows.map(({ id }, i) => [id, i + 7]));
		expect((await progress()).rows).toEqual([]);
	});
}, 15_000);

it.each([
	"match",
	"match-and-delete",
	"match-and-reassign",
	"match-and-edit-and-reassign",
	"match-and-reassign-before-narrowing",
	"match-and-reassign-resume",
	"assignment-changed",
	"revoked",
	"session-revoked-between-workers",
	"worker-rows-changed",
	"wrong-target",
	"separate",
	"separate-changed",
	"separate-global",
	"separate-global-changed",
	"staged-takeover",
	"global-dormant-takeover",
	"asymmetric-global-takeover",
	"asymmetric-global-index-count-mismatch",
	"unrelated-owner-change",
	"selected-owner-change",
	"web-namesake",
	"web-namesake-replaced-worker",
	"separate-staged",
] as const)(
	"transfers or copies the selected assigned source only with current scoped principals and worker restores (%s)",
	async (mode) => {
		const separates = mode.startsWith("separate");
		const globalDormant = mode === "global-dormant-takeover";
		const narrowsDormant = mode === "match-and-reassign-before-narrowing";
		const extraIndex = mode === "asymmetric-global-index-count-mismatch";
		const asymmetric = mode === "asymmetric-global-takeover" || extraIndex;
		const staged = mode === "staged-takeover" || mode === "separate-staged";
		const globalRows =
			asymmetric ||
			globalDormant ||
			narrowsDormant ||
			mode === "separate-global" ||
			mode === "separate-global-changed";
		const changed =
			mode === "assignment-changed" ||
			mode === "separate-changed" ||
			mode === "separate-global-changed";
		const deletesAssignedRow = mode === "match-and-delete";
		const resumesAssignment = mode === "match-and-reassign-resume";
		const editsAndReassigns = mode === "match-and-edit-and-reassign";
		const reassignsRow =
			mode === "match-and-reassign" ||
			editsAndReassigns ||
			resumesAssignment ||
			narrowsDormant;
		const publishes = mode === "match" || deletesAssignedRow || reassignsRow;
		const takesOver =
			publishes ||
			mode === "unrelated-owner-change" ||
			mode === "web-namesake" ||
			mode === "staged-takeover" ||
			mode === "asymmetric-global-takeover" ||
			globalDormant;
		const reachesFinalRevision = takesOver || changed || separates;
		const admin = { ...scope, role: separates ? "editor" : "owner" } as const;
		await h.seedProjectMember(admin.actorId, admin.projectId, admin.role);
		const source = {
			...table,
			isGlobal: globalRows,
			...(asymmetric && {
				fields: ["name", "name"],
				fieldProperties: { name: ["lang"] },
				exactFieldDeclarations: [
					{ name: "name", properties: [] },
					{ name: "name", properties: ["lang"] },
				],
			}),
			rows: [{ name: "North" }, { name: "North" }, { name: "South" }],
		};
		const { tableId, columns } = await makeManagedCopy(
			h,
			admin,
			source,
			origin,
		);
		const [ada, bea] = [asUuid(v7()), asUuid(v7())];
		const appId = "source-assignments";
		const readsLookup = separates || publishes;
		let blueprint = readsLookup
			? buildDoc({
					appName: "Assigned districts",
					modules: [
						{
							name: "Visits",
							forms: [
								{
									name: "Survey",
									type: "survey",
									fields: [{ kind: "text", id: "note" }],
								},
							],
						},
					],
				})
			: canonicalTestBlueprint(appId);
		if (readsLookup) {
			const prompt = Object.values(blueprint.fields).find(
				(field) => field.kind === "text",
			);
			if (!prompt)
				throw new Error("Expected a field that reads the assigned table");
			blueprint = editDoc(blueprint, (doc) => {
				doc.fields[prompt.uuid] = {
					...prompt,
					label: {
						parts: [
							{
								kind: "value",
								expression: tableLookup(tableId, columns.name, {
									kind: "match-all",
								}),
							},
						],
					},
				};
			});
		}
		const app = editDoc(blueprint, (draft) => {
			draft.personas = {
				[ada]: { uuid: ada, name: readsLookup ? "Ada" : "Worker" },
				[bea]: { uuid: bea, name: readsLookup ? "Bea" : "Worker" },
			};
			draft.personaOrder = [ada, bea];
		});
		await h.seedAppWithBlueprint(app, {
			id: appId,
			owner: separates ? "copy-app-owner" : scope.actorId,
			projectId: scope.projectId,
		});
		if (readsLookup) await repairLookupReferenceEdges(appId);
		const users = [
			{ id: "mobile-ada", username: "ada@clinic.commcarehq.org", uuid: ada },
			{ id: "mobile-bea", username: "bea@clinic.commcarehq.org", uuid: bea },
		];
		for (const domain of ["clinic", "nearby"]) {
			const d = await sql<{
				id: string;
			}>`INSERT INTO app_deployments(app_id,project_id,server,domain,state,created_by) VALUES (${appId},${scope.projectId},'india',${domain},'preflight',${scope.actorId}) RETURNING id`.execute(
				h.db(),
			);
			for (const u of users)
				await sql`INSERT INTO app_deployment_resources(deployment_id,kind,nova_resource_id,remote_id,pushed_identity,ownership) VALUES (${d.rows[0].id},'worker',${u.uuid},${(domain === "nearby") === (mode === "wrong-target") ? u.id : `unrelated-${u.id}`},${u.username},'nova-created')`.execute(
					h.db(),
				);
		}
		const book = XLSX.utils.book_new();
		XLSX.utils.book_append_sheet(
			book,
			XLSX.utils.aoa_to_sheet([
				[
					"Delete(Y/N)",
					"table_id",
					"is_global?",
					"field 1",
					...(asymmetric
						? [
								"field 1: is_indexed?",
								"field 2",
								...(extraIndex ? ["field 2: is_indexed?"] : []),
								"field 2 : property 1",
							]
						: []),
				],
				[
					"N",
					source.tag,
					globalRows ? "yes" : "no",
					"name",
					...(asymmetric
						? ["yes", "name", ...(extraIndex ? ["yes"] : []), "lang"]
						: []),
				],
			]),
			"types",
		);
		XLSX.utils.book_append_sheet(
			book,
			XLSX.utils.aoa_to_sheet([
				[
					"UID",
					"Delete(Y/N)",
					"field: name",
					...(asymmetric ? ["name: lang 1", "field: name 1"] : []),
					"user 1",
				],
				...hqRowsOf(source).map((row, i) => [
					row.id,
					"N",
					source.rows[i].name,
					...(asymmetric ? ["", source.rows[i].name] : []),
					i === 1 ? "bea" : "ada",
				]),
			]),
			source.tag,
		);
		const bytes = XLSX.write(book, {
			bookType: "xlsx",
			type: "buffer",
		}) as Buffer;
		const review = await readManagedTableReview(scope.projectId, tableId);
		if (!review) throw new Error("Expected a source table");
		if (!separates && !globalRows)
			expect(
				await manageLookupTableInNova(
					admin,
					tableId,
					review.reviewDigest,
					grant,
				),
			).toMatchObject({ ok: false, reason: "unsupported" });
		const outcome = await withHttpPeer(async (peer) => {
			const host = "https://india.commcarehq.org";
			serveTableList(peer, "clinic", [source]);
			serveTableList(peer, "clinic", [source]);
			const listed = asymmetric
				? { ...source, fieldProperties: undefined }
				: source;
			serveRows(peer, "clinic", listed);
			serveRows(peer, "clinic", listed);
			const api = peer.get(host);
			api
				.intercept({
					method: "GET",
					path: `/a/clinic/api/fixture/v1/?fixture_type_id=${source.id}&limit=1`,
				})
				.reply(200, {
					meta: { offset: 0, next: "more", total_count: source.rows.length },
					objects: [
						{
							id: hqRowsOf(source)[0].id,
							fixture_type: source.tag,
							fields: source.rows[0],
						},
					],
				})
				.persist();
			api
				.intercept({
					method: "GET",
					path: `/a/clinic/api/lookup_table/v1/${source.id}/`,
				})
				.reply(200, {
					id: source.id,
					tag: source.tag,
					is_global: globalRows,
					item_attributes: [],
					fields: servedLookupFieldDeclarations(source),
				})
				.persist();
			if (!separates)
				for (const [sortKey, row] of hqRowsOf(source).entries())
					api
						.intercept({
							path: `/a/clinic/api/lookup_table_item/v1/${row.id}/`,
						})
						.reply(200, {
							id: row.id,
							data_type_id: source.id,
							sort_key: sortKey,
							item_attributes: {},
							fields: {
								name: {
									field_list: [
										{ field_value: row.fields.name, properties: {} },
									],
								},
							},
						})
						.persist();
			const currentDirectory =
				mode === "unrelated-owner-change"
					? [
							users[1],
							{ id: "mobile-claire", username: "claire@clinic.commcarehq.org" },
							users[0],
						]
					: mode === "selected-owner-change"
						? users.map((user, i) => ({
								...user,
								username: users[1 - i].username,
							}))
						: users;
			const namesake = mode.startsWith("web-namesake")
				? { id: "web-ada", username: "ada@another.commcarehq.org" }
				: undefined;
			const current =
				mode === "web-namesake-replaced-worker"
					? currentDirectory.map((user, i) =>
							i === 0 ? { ...user, id: "replacement-ada" } : user,
						)
					: currentDirectory;
			for (const directory of [users, current]) {
				const observed = namesake ? [...directory, namesake] : directory;
				api
					.intercept({ path: "/a/clinic/api/domain_usernames/v1/?limit=1000" })
					.reply(200, {
						meta: { next: null, total_count: observed.length },
						objects: observed.map(({ id, username }) => ({
							user_id: id,
							user_name: username.split("@")[0],
						})),
					});
			}
			for (const name of ["group/v1", "location/v2"]) {
				api.intercept({ path: `/a/clinic/api/${name}/?limit=100` }).reply(200, {
					meta: { next: null, total_count: 0 },
					objects: [],
				});
			}
			const restore = (
				name: string,
				id: string,
				mobile: boolean,
				rows: string[],
				cursor = "fresh",
				includeTable = true,
			) => {
				const schema = asymmetric
					? '<schema id="item-list:district"><indices><index>name</index></indices></schema>'
					: "";
				const markup = rows
					.map((value) => {
						const name = `<name>${value}</name>`;
						return `<district>${name}${asymmetric ? name : ""}</district>`;
					})
					.join("");
				const indexed = asymmetric ? ' indexed="true"' : "";
				const fixture = includeTable
					? `${schema}<fixture user_id="${id}" id="item-list:district"${indexed}><district_list>${markup}</district_list></fixture>`
					: "";
				return `<OpenRosaResponse xmlns="http://openrosa.org/http/response"><message nature="ota_restore_success"/><Sync xmlns="http://commcarehq.org/sync"><restore_id>${cursor}</restore_id></Sync><Registration xmlns="http://openrosa.org/user/registration"><username>${name}</username><uuid>${id}</uuid><user_data><data key="commcare_user_type">${mobile ? "commcare" : "web"}</data><data key="commcare_project">clinic</data></user_data></Registration><fixture user_id="${id}" id="user-groups"><groups/></fixture>${fixture}</OpenRosaResponse>`;
			};
			if (namesake) {
				const query = new URLSearchParams({
					as: users[0].username,
					overwrite_cache: "true",
				});
				api
					.intercept({ path: `/a/clinic/phone/restore/?${query}` })
					.reply(
						200,
						restore(
							"ada",
							current[0].id,
							true,
							["North", "South"],
							"registration",
						),
					);
			}
			const reviewCursor = separates ? "fresh" : "review-before-download";
			const webRows = globalRows ? source.rows.map(({ name }) => name) : [];
			if (!separates)
				api
					.intercept({
						method: "GET",
						path: "/a/clinic/phone/restore/?overwrite_cache=true",
					})
					.reply(
						200,
						restore("account", "web-account", false, webRows, reviewCursor),
					);
			if (
				mode !== "wrong-target" &&
				mode !== "selected-owner-change" &&
				mode !== "web-namesake-replaced-worker"
			)
				api
					.intercept({
						method: "GET",
						path: "/a/clinic/phone/restore/?overwrite_cache=true",
					})
					.reply(200, restore("account", "web-account", false, webRows))
					.persist();
			if (reachesFinalRevision)
				api
					.intercept({
						method: "GET",
						path: `/a/clinic/phone/restore/?overwrite_cache=true&since=${reviewCursor}`,
					})
					.reply(
						200,
						restore("account", "web-account", false, webRows, "after", changed),
					);
			for (const [i, u] of (globalRows ||
			mode === "wrong-target" ||
			mode === "selected-owner-change" ||
			mode === "web-namesake-replaced-worker"
				? []
				: users
			).entries()) {
				const route = new URLSearchParams({
					as: u.username,
					overwrite_cache: "true",
				});
				if (mode === "worker-rows-changed" && i === 1) continue;
				if (mode === "session-revoked-between-workers") {
					if (i === 0)
						api
							.intercept({ path: `/a/clinic/phone/restore/?${route}` })
							.reply(async () => {
								await sql`DELETE FROM auth_session WHERE id=${grant.sessionId}`.execute(
									h.db(),
								);
								return {
									statusCode: 200,
									data: restore("ada", u.id, true, ["North", "South"]),
								};
							});
					continue;
				}
				if (mode === "revoked" && i === 1) {
					api
						.intercept({
							method: "GET",
							path: `/a/clinic/phone/restore/?${route}`,
						})
						.reply(403, "This worker's restore is unavailable.");
					continue;
				}
				api
					.intercept({
						method: "GET",
						path: `/a/clinic/phone/restore/?${route}`,
					})
					.reply(
						200,
						restore(
							u.username.split("@")[0],
							u.id,
							true,
							i === 1
								? ["North"]
								: mode === "worker-rows-changed"
									? ["North"]
									: ["North", "South"],
						),
					)
					.persist();
			}
			if (separates) {
				const preserveGlobalAssignments = globalRows ? true : undefined;
				const separate = await reviewSeparateTable(
					admin,
					tableId,
					grant,
					preserveGlobalAssignments,
				);
				if (!separate.ok) throw new Error(separate.message);
				expect(separate.review.sourceWorkbookRequired).toBe(true);
				let selected: Buffer | { uploadId: string } = bytes;
				if (staged) {
					const token = separate.review.sourceReviewToken;
					if (!token) throw new Error("Expected a signed workbook review");
					// The builder's own path for a source review's workbook.
					const upload = await uploadAsBuilder(
						admin.projectId,
						tableId,
						{
							purpose: "source",
							review: token,
							reviewDigest: separate.review.reviewDigest,
						},
						bytes,
					);
					selected = { uploadId: upload.id };
				}
				return separateLookupTable(
					admin,
					tableId,
					{
						...separate.review.suggested,
						appIds: [appId],
						reviewDigest: separate.review.reviewDigest,
						sourceReviewToken: separate.review.sourceReviewToken,
						sourceWorkbookConfirmed: true,
						preserveGlobalAssignments,
					},
					grant,
					selected,
				);
			}
			const opened = await beginLookupTakeoverWorkbookReview(
				admin,
				tableId,
				review.reviewDigest,
				grant,
			);
			if (!opened.ok) throw new Error(opened.message);
			let selected: { bytes: Buffer } | { uploadId: string } = { bytes };
			if (staged) {
				// The builder's own path for a takeover review's workbook.
				const upload = await uploadAsBuilder(
					admin.projectId,
					tableId,
					{
						purpose: "takeover",
						review: opened.token,
						reviewDigest: review.reviewDigest,
					},
					bytes,
				);
				selected = { uploadId: upload.id };
			}
			const uploaded = { ...selected, reviewToken: opened.token };
			expect(
				await manageLookupTableInNova(
					admin,
					tableId,
					review.reviewDigest,
					grant,
					{ ...uploaded, downloadedDuringReview: false },
				),
			).toMatchObject({ ok: false, reason: "unsupported" });
			const outcome = await manageLookupTableInNova(
				admin,
				tableId,
				review.reviewDigest,
				grant,
				{ ...uploaded, downloadedDuringReview: true },
			);
			const requested = peer.getCallHistory()?.calls() ?? [];
			if (extraIndex)
				expect(outcome).toMatchObject({ ok: false, reason: "review-moved" });
			if (requested.length === 0)
				throw new Error(
					`The source transfer finished before contacting HQ: ${JSON.stringify({ outcome, source: review.definition.hq?.source })}`,
				);
			if (
				mode === "selected-owner-change" ||
				mode === "web-namesake-replaced-worker"
			) {
				expect(outcome).toMatchObject({
					ok: false,
					message: expect.stringContaining("names changed"),
				});
				expect(
					requested.filter(({ searchParams }) => searchParams.as),
				).toHaveLength(namesake ? 1 : 0);
				expect(requested.some(({ searchParams }) => searchParams.since)).toBe(
					false,
				);
			}
			if (mode === "session-revoked-between-workers") {
				const workerRequests = requested.flatMap(({ searchParams }) =>
					searchParams.as ? [searchParams.as] : [],
				);
				expect(workerRequests).toEqual([users[0].username]);
				expect(requested.some(({ searchParams }) => searchParams.since)).toBe(
					false,
				);
			}
			if (mode === "worker-rows-changed") {
				const restores = requested.filter(
					({ path }) => path === "/a/clinic/phone/restore/",
				);
				expect(
					restores.some(
						({ searchParams }) =>
							searchParams.as === "ada@clinic.commcarehq.org",
					),
				).toBe(true);
				expect(
					restores.some(
						({ searchParams }) =>
							searchParams.as === "bea@clinic.commcarehq.org" ||
							searchParams.since,
					),
				).toBe(false);
			}
			return outcome;
		});
		const saved = await h
			.db()
			.selectFrom("lookup_tables")
			.select([
				"hq_taken_over_at",
				"worker_access",
				"hq_canonical",
				"fixture_layout",
			])
			.where("id", "=", tableId)
			.executeTakeFirstOrThrow();
		if (separates && !changed) {
			expect(outcome).toMatchObject({ ok: true });
			if (!outcome.ok || !("table" in outcome) || !outcome.table)
				throw new Error(JSON.stringify(outcome));
			expect(saved.hq_taken_over_at).toBeNull();
			const copy = lookupTableIdSchema.parse(outcome.table.id);
			expect(copy).not.toBe(tableId);
			const copied = await h
				.db()
				.selectFrom("lookup_tables")
				.select(["worker_access", "hq_remote_id"])
				.where("id", "=", copy)
				.executeTakeFirstOrThrow();
			expect(copied).toEqual({
				worker_access: globalRows ? "all" : "assigned",
				hq_remote_id: null,
			});
			const actual = await sql<{ source: string | null; persona: string }>`
				SELECT r.hq_row_id source,a.principal_id persona FROM lookup_rows r
				JOIN lookup_row_assignments a ON (a.project_id,a.table_id,a.row_id)=(r.project_id,r.table_id,r.id)
				WHERE r.table_id=${copy} ORDER BY r.order_key`.execute(h.db());
			expect(actual.rows).toEqual(
				[ada, bea, ada].map((persona) => ({ source: null, persona })),
			);
			const preview = () =>
				readWorkerLookupProjection(
					{
						scope: {
							projectId: scope.projectId,
							appId,
							actorUserId: scope.actorId,
						},
						grant,
						personaUuid: bea,
					},
					[copy],
				);
			expect((await preview()).rowsByTable.get(copy)).toHaveLength(
				globalRows ? 3 : 1,
			);
			if (globalRows) {
				const { tableRevision } = await getLookupTable(admin, copy);
				const { projectRevision } = await getLookupManifest(admin);
				await h.withTransaction(async (tx) =>
					applyLookupAuthoringBatchInTransaction(
						tx,
						await authorizeLookupWriteInTransaction(tx, admin, "edit"),
						{
							updateTables: [
								{
									tableId: copy,
									expectedTableRevision: tableRevision,
									workerAccess: "assigned",
									reviewed: { projectRevision, readerAppIds: [appId] },
								},
							],
						},
					),
				);
				expect((await preview()).rowsByTable.get(copy)).toHaveLength(1);
			}
			return;
		}
		if (!takesOver) {
			expect(outcome).toMatchObject({ ok: false });
			expect(saved.hq_taken_over_at).toBeNull();
			return;
		}
		expect(outcome).toMatchObject({ ok: true });
		expect(saved.worker_access).toBe(globalRows ? "all" : "assigned");
		if (asymmetric)
			expect(saved.fixture_layout).toMatchObject({
				fields: [
					{ columnId: columns.name, indexed: true, properties: [] },
					{
						columnId: columns.name,
						indexed: false,
						properties: [expect.any(String)],
					},
				],
			});
		expect(saved.hq_canonical).toMatchObject({
			assignmentCursor: {
				baseToken: "review-before-download",
				continuationToken: "after",
				workerId: "web-account",
			},
		});
		const actual = await sql<{
			row: string;
			persona: string;
		}>`SELECT r.hq_row_id "row",a.principal_id persona FROM lookup_rows r JOIN lookup_row_assignments a ON (a.project_id,a.table_id,a.row_id)=(r.project_id,r.table_id,r.id) WHERE r.table_id=${tableId} ORDER BY r.order_key`.execute(
			h.db(),
		);
		expect(actual.rows).toEqual(
			hqRowsOf(source).map((row, i) => ({
				row: row.id,
				persona: i === 1 ? bea : ada,
			})),
		);
		const predicted = await readWorkerLookupProjection(
			{
				scope: {
					projectId: scope.projectId,
					appId,
					actorUserId: scope.actorId,
				},
				grant,
				personaUuid: bea,
			},
			[tableId],
		);
		expect(predicted.rowsByTable.get(tableId)).toHaveLength(globalRows ? 3 : 1);

		if (publishes) {
			const key = { projectId: scope.projectId, ...origin, tableId };
			const destination = await readLookupJsonDestination(h.db(), key);
			expect(destination.retainedPolicy).toMatchObject({
				global: narrowsDormant,
				indexedDeclarations: [],
				ownershipCursor: { continuationToken: "after" },
			});
			if (
				!destination.ledger ||
				!destination.revision ||
				!destination.retainedPolicy
			)
				throw new Error("Expected the reviewed row and assignment ledger.");
			const rows = destination.ledger.rows.map(({ novaRowId }, i) => ({
				novaRowId,
				content: {
					itemAttributes: {},
					fields: {
						name: [
							{
								value: i === 1 ? "North clinic" : source.rows[i].name,
								properties: {},
							},
						],
					},
				},
			}));
			function restore(
				id: string,
				name: string,
				principal: string,
				cursor: string,
				values?: readonly string[],
			) {
				return `<OpenRosaResponse xmlns="http://openrosa.org/http/response"><message nature="ota_restore_success"/><Sync xmlns="http://commcarehq.org/sync"><restore_id>${cursor}</restore_id></Sync><Registration xmlns="http://openrosa.org/user/registration"><username>${name}</username><uuid>${id}</uuid><user_data><data key="commcare_user_type">${principal}</data><data key="commcare_project">clinic</data></user_data></Registration><fixture user_id="${id}" id="user-groups"><groups/></fixture>${values ? `<fixture user_id="${id}" id="item-list:district"><district_list>${values.map((value) => `<district><name>${value}</name></district>`).join("")}</district_list></fixture>` : ""}</OpenRosaResponse>`;
			}
			const verify = (beaRows: readonly string[]) =>
				withHttpPeer(async (peer) => {
					const api = peer.get("https://india.commcarehq.org");
					const full = "/a/clinic/phone/restore/?overwrite_cache=true";
					api
						.intercept({ path: full })
						.reply(200, restore("web-account", "account", "web", "begin", []));
					if (beaRows.length === 1)
						api
							.intercept({ path: `${full}&since=begin` })
							.reply(200, restore("web-account", "account", "web", "end"));
					for (const [index, user] of users.entries()) {
						const query = new URLSearchParams({
							as: user.username,
							overwrite_cache: "true",
						});
						api
							.intercept({ path: `/a/clinic/phone/restore/?${query}` })
							.reply(
								200,
								restore(
									user.id,
									user.username.split("@")[0],
									"commcare",
									"mobile",
									index === 0 ? ["North", "South"] : beaRows,
								),
							);
					}
					const connection = await getHqCredentials(
						scope.actorId,
						origin.domain,
					);
					if (
						!connection.ok ||
						!destination.revision ||
						!destination.retainedPolicy
					)
						throw new Error(
							"Expected the destination and its current connection.",
						);
					return verifyRetainedLookupPublish({
						creds: connection.creds,
						key,
						table: hqTableOf(source),
						revision: destination.revision,
						policy: destination.retainedPolicy,
						definition: {
							tag: source.tag,
							fields: [{ name: "name", properties: [] }],
							itemAttributes: [],
						},
						rows,
						authorize: async (tx) => {
							await lockProjectDataGrant(tx, scope.actorId, grant, [
								"nova.hq.write",
							]);
						},
					});
				});
			if (!narrowsDormant) {
				expect(await verify(["North", "North clinic"])).toEqual({
					kind: "not-verified",
				});
				expect(
					(await readLookupJsonDestination(h.db(), key)).retainedPolicy,
				).toEqual(destination.retainedPolicy);
				expect(await verify(["North clinic"])).toBeNull();
				expect(
					(await readLookupJsonDestination(h.db(), key)).retainedPolicy
						?.ownershipCursor?.continuationToken,
				).toBe("end");
			}

			const { projectRevision } = await getLookupManifest(admin);
			const held = await getLookupTable(admin, tableId);
			if (reassignsRow)
				await h.withTransaction(async (tx) =>
					applyLookupAuthoringBatchInTransaction(
						tx,
						await authorizeLookupWriteInTransaction(tx, admin, "edit"),
						{
							updateTables: [
								{
									tableId,
									expectedTableRevision: held.tableRevision,
									...(narrowsDormant && {
										workerAccess: "assigned" as const,
										reviewed: { projectRevision, readerAppIds: [appId] },
									}),
									rowOperations: [
										...(editsAndReassigns
											? [
													{
														kind: "update" as const,
														rowId: held.rows[0].id,
														cells: [
															{ columnId: columns.name, value: "North clinic" },
														],
													},
												]
											: []),
										{
											kind: "assign",
											rowId: held.rows[0].id,
											assignments: [{ kind: "worker", appId, id: bea }],
										},
									],
								},
							],
						},
					),
				);
			else
				await updateLookupRow(admin, {
					tableId,
					expectedTableRevision: held.tableRevision,
					rowId: held.rows[1].id,
					values: { [columns.name]: "North clinic" },
				});
			if (deletesAssignedRow) {
				const current = await getLookupTable(admin, tableId);
				await deleteLookupRow(admin, {
					tableId,
					rowId: current.rows[0].id,
					expectedTableRevision: current.tableRevision,
				});
			}
			hqSaves.reset();
			await withManagedPeer(async (peer) => {
				const remote = peer.get("https://india.commcarehq.org");
				const api = "/a/clinic/api";
				const nativeRows = hqRowsOf(source).map((row, sort_key) => ({
					id: row.id,
					fixture_type: source.tag,
					data_type_id: source.id,
					sort_key,
					item_attributes: {},
					fields: {
						name: {
							field_list: [
								{ field_value: source.rows[sort_key].name, properties: {} },
							],
						},
					},
				}));
				const [removed, edited] = nativeRows;
				const updated = editsAndReassigns ? removed : edited;
				const audienceUsers = editsAndReassigns
					? [
							...users,
							{ id: "mobile-claire", username: "claire@clinic.commcarehq.org" },
						]
					: users;
				let deleted = false;
				let newOwners = false;
				let nativeGlobal = narrowsDormant;
				let unavailableRestore = resumesAssignment;
				if (reassignsRow) {
					remote
						.intercept({ path: `${api}/domain_usernames/v1/?limit=1000` })
						.reply(200, {
							meta: { next: null, total_count: audienceUsers.length },
							objects: audienceUsers.map(({ id, username }) => ({
								user_id: id,
								user_name: username.split("@")[0],
							})),
						})
						.persist();
					if (editsAndReassigns || narrowsDormant) {
						remote
							.intercept({
								path: `${api}/fixture/v1/?fixture_type_id=${source.id}&offset=${Number.MAX_SAFE_INTEGER}&limit=1`,
							})
							.reply(() => ({
								statusCode: 200,
								data: {
									meta: {
										next: null,
										total_count: nativeRows.length,
										offset: Number.MAX_SAFE_INTEGER,
									},
									objects: [],
								},
							}))
							.persist();
					}
					if (!narrowsDormant) {
						const indexed = audienceUsers.map(({ id, username }) => ({
							id,
							username,
							primary_location: null,
						}));
						remote
							.intercept({ path: `${api}/user/v1/?limit=100` })
							.reply(200, {
								meta: { next: null, total_count: indexed.length },
								objects: indexed,
							})
							.persist();
						remote
							.intercept({ path: `${api}/user/v1/?limit=100&archived=true` })
							.reply(200, { meta: { next: null, total_count: 0 }, objects: [] })
							.persist();
					}
					remote
						.intercept({ path: "/a/clinic/fixtures/fixapi/", method: "POST" })
						.reply(async (request) => {
							const form = await readMultipartRequest(request);
							expect(form.get("replace")).toBe("false");
							const file = form.get("file-to-upload");
							if (!(file instanceof Blob))
								throw new Error("Expected the assignment workbook.");
							const carrier = XLSX.read(await file.arrayBuffer());
							if (narrowsDormant) {
								expect(nativeGlobal).toBe(true);
								const types = XLSX.utils.sheet_to_json<unknown[]>(
									carrier.Sheets.types,
									{ header: 1 },
								);
								expect(types[1][2]).toBe("yes");
							}
							const changes = XLSX.utils.sheet_to_json(
								carrier.Sheets[source.tag],
								{ header: 1, defval: "" },
							);
							expect(changes).toEqual([
								["UID", "Delete(Y/N)", "field: name", "user 1"],
								[
									removed.id,
									"N",
									editsAndReassigns ? "North clinic" : "North",
									"bea",
								],
							]);
							newOwners = true;
							return { statusCode: 200, data: { code: 200, message: "" } };
						});
				}
				if (deletesAssignedRow)
					remote
						.intercept({
							path: `${api}/lookup_table_item/v2/${removed.id}/`,
							method: "DELETE",
						})
						.reply(() => {
							deleted = true;
							nativeRows.shift();
							return { statusCode: 204, data: "" };
						});
				const tablePath = `${api}/lookup_table/v1/${source.id}/`;
				const nativeTable = () => ({
					id: source.id,
					tag: source.tag,
					is_global: nativeGlobal,
					fields: servedLookupFieldDeclarations(source),
					item_attributes: [],
				});
				remote
					.intercept({ path: `${api}/lookup_table/v1/?limit=1000` })
					.reply(() => ({
						statusCode: 200,
						data: { meta: { next: null }, objects: [nativeTable()] },
					}))
					.persist();
				remote
					.intercept({ path: tablePath })
					.reply(() => ({ statusCode: 200, data: nativeTable() }))
					.persist();
				if (narrowsDormant)
					remote
						.intercept({ path: tablePath, method: "PUT" })
						.reply(async (request) => {
							const body = JSON.parse(
								(await readHttpRequestBody(request)).toString("utf8"),
							);
							expect(body.is_global).toBe(false);
							expect(newOwners).toBe(true);
							nativeGlobal = false;
							return { statusCode: 204, data: "" };
						});
				remote
					.intercept({
						path: `${api}/device-log/v1/?limit=1&device_id=00000000000000000000000000000000`,
					})
					.reply(200, { objects: [] })
					.persist();
				remote
					.intercept({ path: rowsPath(origin.domain, source) })
					.reply(() => ({
						statusCode: 200,
						data: {
							meta: { next: null, total_count: nativeRows.length },
							objects: nativeRows,
						},
					}))
					.persist();
				for (const row of nativeRows)
					remote
						.intercept({ path: `${api}/lookup_table_item/v1/${row.id}/` })
						.reply(() =>
							deleted && row.id === removed.id
								? { statusCode: 404, data: "" }
								: { statusCode: 200, data: row },
						)
						.persist();
				if (!reassignsRow || editsAndReassigns)
					remote
						.intercept({
							path: `${api}/lookup_table_item/v2/${updated.id}/`,
							method: "PUT",
						})
						.reply(async (request) => {
							const body = JSON.parse(
								(await readHttpRequestBody(request)).toString("utf8"),
							);
							expect(body).toEqual({
								data_type_id: source.id,
								sort_key: updated.sort_key,
								item_attributes: {},
								fields: {
									name: {
										field_list: [
											{ field_value: "North clinic", properties: {} },
										],
									},
								},
							});
							updated.fields = body.fields;
							return { statusCode: 204, data: "" };
						});
				const full = "/a/clinic/phone/restore/?overwrite_cache=true";
				remote
					.intercept({ path: full })
					.reply(() => ({
						statusCode: 200,
						data: restore(
							"web-account",
							"account",
							"web",
							"published",
							nativeGlobal ? ["North", "North", "South"] : [],
						),
					}))
					.persist();
				remote
					.intercept({
						path: /^\/a\/clinic\/phone\/restore\/\?overwrite_cache=true&since=[\w-]+$/,
					})
					.reply(({ path }) => {
						const cursor = new URL(
							path,
							"https://india.commcarehq.org",
						).searchParams.get("since");
						return {
							statusCode: 200,
							data: restore("web-account", "account", "web", `next-${cursor}`),
						};
					})
					.persist();
				for (const [index, user] of audienceUsers.entries()) {
					const query = new URLSearchParams({
						as: user.username,
						overwrite_cache: "true",
					});
					remote
						.intercept({ path: `/a/clinic/phone/restore/?${query}` })
						.reply(() => {
							if (newOwners && unavailableRestore) {
								unavailableRestore = false;
								return { statusCode: 503, data: "worker restore unavailable" };
							}
							return {
								statusCode: 200,
								data: restore(
									user.id,
									user.username.split("@")[0],
									"commcare",
									"mobile",
									nativeGlobal
										? nativeRows.map(
												({ fields }) => fields.name.field_list[0].field_value,
											)
										: index > 1
											? []
											: index === 0
												? deleted || newOwners
													? ["South"]
													: [
															removed.fields.name.field_list[0].field_value,
															"South",
														]
												: newOwners
													? nativeRows
															.slice(0, 2)
															.map(
																({ fields }) =>
																	fields.name.field_list[0].field_value,
															)
													: [edited.fields.name.field_list[0].field_value],
								),
							};
						})
						.persist();
				}
				acceptImport(peer, origin.domain, 201);
				serveSource(peer, origin.domain, "source-shell");
				serveSource(peer, origin.domain, "source-shell");
				if (deletesAssignedRow || reassignsRow)
					serveSource(peer, origin.domain, "source-shell");
				if (resumesAssignment || narrowsDormant)
					serveSource(peer, origin.domain, "source-shell");
				if (narrowsDormant) serveSource(peer, origin.domain, "source-shell");
				acceptImport(peer, origin.domain, 200);
				serveSource(peer, origin.domain, "source-after-create-then-update");
				const send = (lookupContinuation?: string) =>
					publishAppToHq({
						lookupContinuation,
						...origin,
						requireHqImport: null,
						scope: {
							appId,
							projectId: scope.projectId,
							actorUserId: scope.actorId,
							role: "owner",
						},
						doc: app,
						compiledAtSeq: 0,
						reloadHead: reloadHeadFor(appId, scope.actorId),
						appName: app.appName,
						dataGrant: grant,
						confirm: [
							...PLAN_FEATURE_IDS.map((subject) => ({
								kind: "plan-feature" as const,
								subject,
							})),
							{ kind: "flat-location-fixture" },
							{ kind: "form-entry-sync-off" },
						],
					});
				let outcome = await send();
				if (deletesAssignedRow || reassignsRow) {
					expect(outcome).toMatchObject({
						landed: false,
						refusal: { failure: { code: "hq_lookup_coordination_needed" } },
					});
					if (outcome.landed)
						throw new Error("Expected the shared-table rewrite window.");
					const [request] = await pendingLookupRewrites(admin, tableId);
					if (!request)
						throw new Error("Expected the reviewed rewrite request.");
					expect(
						await startLookupRewrite(admin, tableId, request, grant.sessionId),
					).toEqual(expect.any(String));
					outcome = await send(outcome.refusal.lookupContinuation);
				}
				if (narrowsDormant) {
					expect(outcome).toMatchObject({
						landed: false,
						refusal: {
							failure: {
								message: expect.stringContaining("review a fresh workbook"),
							},
						},
					});
					if (outcome.landed)
						throw new Error("Expected review before narrowing.");
					expect(newOwners).toBe(true);
					expect(nativeGlobal).toBe(true);
					expect(
						(await readLookupJsonDestination(h.db(), key)).open,
					).toMatchObject({
						kind: "update-assignments",
						state: "admitted",
						acknowledged: true,
					});
					expect(
						publishRequests(peer).filter(
							(request) => !request.startsWith("GET "),
						),
					).toEqual([
						"POST /a/clinic/apps/api/import_app/",
						"POST /a/clinic/fixtures/fixapi/",
					]);
					// Let the interrupted operation's hold end before the builder
					// opens a new review and confirms its freshly downloaded file.
					await sql`UPDATE lookup_json_operations SET admitted_at=now()-interval '10 minutes'
						WHERE table_id=${tableId} AND kind='update-assignments'`.execute(
						h.db(),
					);
					const target = { ...origin, remoteId: source.id, tag: source.tag };
					const review = await beginAssignedWorkbookReview(
						admin,
						tableId,
						target,
						grant.sessionId,
					);
					if (!review.ok) throw new Error(review.message);
					expect(review).toMatchObject({ matchNova: true });
					const selection = { ...origin, reviewId: review.reviewId };
					const book = XLSX.read(
						workbook(
							undefined,
							{ indexed: false, value: "North", global: true },
							nativeRows.map((row) => ({
								id: row.id,
								value: row.fields.name.field_list[0].field_value,
							})),
							"bea",
						),
					);
					XLSX.utils.sheet_add_aoa(book.Sheets[source.tag], [["ada"]], {
						origin: "D4",
					});
					const checked = await inspectAssignedWorkbookReview(
						admin,
						tableId,
						selection,
						grant.sessionId,
						XLSX.write(book, { bookType: "xlsx", type: "buffer" }) as Buffer,
					);
					if (!checked.ok) throw new Error(checked.message);
					expect(checked).toMatchObject({ matchNova: true, assignedRows: 3 });
					expect(
						await confirmAssignedWorkbookReview(
							admin,
							tableId,
							selection,
							grant.sessionId,
							checked.digest,
						),
					).toEqual({ ok: true });
					const verified = await readLookupJsonDestination(h.db(), key);
					expect(verified.open).toBeNull();
					expect(verified.rewriteWindow).toBeUndefined();
					const beforeDigest = destination.retainedPolicy?.ownerDigest;
					const afterDigest = verified.retainedPolicy?.ownerDigest;
					expect(beforeDigest).toEqual(expect.any(String));
					expect(afterDigest).toEqual(expect.any(String));
					expect(afterDigest).not.toBe(beforeDigest);
					expect(nativeGlobal).toBe(true);
					outcome = await send(outcome.refusal.lookupContinuation);
					expect(outcome).toMatchObject({
						landed: false,
						refusal: { failure: { code: "hq_lookup_coordination_needed" } },
					});
					if (outcome.landed)
						throw new Error("Expected a window for the distribution change.");
					const [narrow] = await pendingLookupRewrites(admin, tableId);
					if (!narrow)
						throw new Error("Expected a review for the new distribution.");
					expect(
						await startLookupRewrite(admin, tableId, narrow, grant.sessionId),
					).toEqual(expect.any(String));
					outcome = await send(outcome.refusal.lookupContinuation);
				}
				if (resumesAssignment) {
					expect(outcome).toMatchObject({
						landed: false,
						refusal: { failure: { code: "hq_resource_state_unknown" } },
					});
					expect(
						(await readLookupJsonDestination(h.db(), key)).open,
					).toMatchObject({
						kind: "update-assignments",
						state: "admitted",
						acknowledged: true,
					});
					expect(
						publishRequests(peer).filter((request) =>
							request.startsWith("POST "),
						),
					).toEqual([
						"POST /a/clinic/apps/api/import_app/",
						"POST /a/clinic/fixtures/fixapi/",
					]);
					if (outcome.landed)
						throw new Error("Expected interrupted restore verification.");
					outcome = await send(outcome.refusal.lookupContinuation);
				}
				expect(
					outcome.landed,
					JSON.stringify({
						refusal: outcome.landed ? undefined : outcome.refusal,
						lastRequests: publishRequests(peer).slice(-10),
					}),
				).toBe(true);
				expect(deleted).toBe(deletesAssignedRow);
				expect(newOwners).toBe(reassignsRow);
				expect(
					publishRequests(peer).filter(
						(request) => !request.startsWith("GET "),
					),
				).toEqual([
					"POST /a/clinic/apps/api/import_app/",
					...(deletesAssignedRow
						? [`DELETE ${api}/lookup_table_item/v2/${removed.id}/`]
						: []),
					...(!reassignsRow || editsAndReassigns
						? [`PUT ${api}/lookup_table_item/v2/${updated.id}/`]
						: []),
					...(reassignsRow ? ["POST /a/clinic/fixtures/fixapi/"] : []),
					...(narrowsDormant ? [`PUT ${tablePath}`] : []),
					"POST /a/clinic/apps/api/import_app/",
				]);
			});
			const afterPublish = await readLookupJsonDestination(h.db(), key);
			expect(afterPublish.ledger?.rows.map(({ remoteId }) => remoteId)).toEqual(
				hqRowsOf(source)
					.slice(deletesAssignedRow ? 1 : 0)
					.map(({ id }) => id),
			);
			if (reassignsRow) {
				expect(afterPublish.retainedPolicy?.ownerDigest).not.toBe(
					destination.retainedPolicy.ownerDigest,
				);
				expect(afterPublish.open).toBeNull();
				expect(afterPublish.retainedPolicy?.global).toBe(false);
				const settled = await h
					.db()
					.selectFrom("lookup_json_operations")
					.select(["kind", "state", "remote_id"])
					.where("table_id", "=", tableId)
					.execute();
				expect(settled).toEqual([
					...(editsAndReassigns
						? [
								{
									kind: "update-row",
									state: "applied",
									remote_id: hqRowsOf(source)[0].id,
								},
							]
						: []),
					{
						kind: "update-assignments",
						state: "applied",
						remote_id: source.id,
					},
					...(narrowsDormant
						? [
								{
									kind: "update-distribution",
									state: "applied",
									remote_id: source.id,
								},
							]
						: []),
				]);
			} else
				expect(afterPublish.retainedPolicy?.ownerDigest).toBe(
					destination.retainedPolicy.ownerDigest,
				);
		}
		if (globalDormant) {
			const { tableRevision } = await getLookupTable(admin, tableId);
			const { projectRevision } = await getLookupManifest(admin);
			await h.withTransaction(async (tx) =>
				applyLookupAuthoringBatchInTransaction(
					tx,
					await authorizeLookupWriteInTransaction(tx, admin, "edit"),
					{
						updateTables: [
							{
								tableId,
								expectedTableRevision: tableRevision,
								workerAccess: "assigned",
								reviewed: { projectRevision, readerAppIds: [] },
							},
						],
					},
				),
			);
			const assigned = await readWorkerLookupProjection(
				{
					scope: {
						projectId: scope.projectId,
						appId,
						actorUserId: scope.actorId,
					},
					grant,
					personaUuid: bea,
				},
				[tableId],
			);
			expect(assigned.rowsByTable.get(tableId)).toHaveLength(1);
			expect(assigned.rowsByTable.get(tableId)?.map((row) => row.id)).toEqual(
				predicted.rowsByTable
					.get(tableId)
					?.slice(1, 2)
					.map((row) => row.id),
			);
		}
	},
);

it("stages immutable selected workbook ranges for one current review and refunds abandoned storage", async () => {
	const local = await createLookupTable(scope, {
		name: "Districts",
		tag: table.tag,
		columns: [{ wireName: "name", label: "Name", dataType: "text" }],
	});
	const access = {
		scope,
		grant,
		tableId: local.id,
		purpose: "publish",
		review: "selected-review",
		requireReview: async () => true,
	} as const;
	const first = Buffer.alloc(lookupWorkbookPartBytes, 1);
	const second = Buffer.alloc(lookupWorkbookPartBytes, 3);
	const last = Buffer.from([5, 7, 9]);
	const bytes = first.length + second.length + last.length;
	const { id, partBytes } = await beginLookupWorkbookUpload(access, bytes);
	expect(partBytes).toBe(first.length);
	await expect(readLookupWorkbookUpload(access, id)).rejects.toThrow();
	await expect(
		appendLookupWorkbookUpload(access, id, first.length, second),
	).rejects.toThrow();
	await expect(
		appendLookupWorkbookUpload(access, id, 0, first),
	).resolves.toEqual({ nextByte: first.length });
	await expect(
		appendLookupWorkbookUpload(access, id, 0, first),
	).resolves.toEqual({ nextByte: first.length });
	await expect(
		appendLookupWorkbookUpload(access, id, 0, second),
	).rejects.toThrow();
	await expect(
		appendLookupWorkbookUpload(access, id, first.length, second),
	).resolves.toEqual({
		nextByte: first.length + second.length,
	});
	await expect(
		appendLookupWorkbookUpload(access, id, first.length + second.length, last),
	).resolves.toEqual({ nextByte: bytes });
	await expect(
		readLookupWorkbookUpload({ ...access, review: "different-review" }, id),
	).rejects.toThrow();
	const readable = await readLookupWorkbookUpload(access, id);
	expect(readable.size).toBe(bytes);
	expect(await readable.read(first.length - 2, 5)).toEqual(
		Buffer.from([1, 1, 3, 3, 3]),
	);
	expect(await readable.read(bytes - 1, 4)).toEqual(Buffer.from([9]));
	await sql`UPDATE lookup_workbook_uploads SET expires_at=clock_timestamp() WHERE id=${id}`.execute(
		h.db(),
	);
	await expect(readable.read(0, 1)).rejects.toThrow();
	await expect(
		withAppTx((tx) => reclaimLookupWorkbookUpload(tx, scope.projectId)),
	).resolves.toBe(true);
	await expect(
		withAppTx((tx) => reclaimLookupWorkbookUpload(tx, scope.projectId)),
	).resolves.toBe(true);
	await expect(
		withAppTx((tx) => reclaimLookupWorkbookUpload(tx, scope.projectId)),
	).resolves.toBe(false);
	const remaining =
		await sql`SELECT 1 FROM lookup_bulk_reservations WHERE object_id=${id}`.execute(
			h.db(),
		);
	expect(remaining.rows).toHaveLength(0);
});

it("rolls back the inline upload and its reservation when a later part is refused", async () => {
	const table = await createLookupTable(scope, {
		name: "Districts",
		tag: "district",
		columns: [{ wireName: "name", label: "Name", dataType: "text" }],
	});
	let reviewChecks = 0;
	const access = {
		scope,
		grant,
		tableId: table.id,
		purpose: "publish",
		review: "inline-review",
		requireReview: async () => ++reviewChecks !== 4,
	} as const;
	const bytes = Buffer.alloc(lookupWorkbookPartBytes + 1, 5);
	await expect(stageInlineLookupWorkbook(access, bytes)).rejects.toThrow(
		"no longer available",
	);
	expect(reviewChecks).toBe(4);
	const abandoned =
		await sql`SELECT 1 FROM lookup_workbook_uploads WHERE project_id=${scope.projectId}
		UNION ALL SELECT 1 FROM lookup_bulk_reservations WHERE project_id=${scope.projectId}`.execute(
			h.db(),
		);
	expect(abandoned.rows).toEqual([]);
	const id = await stageInlineLookupWorkbook(access, bytes);
	const complete = await readLookupWorkbookUpload(access, id);
	expect(await complete.read(lookupWorkbookPartBytes - 1, 2)).toEqual(
		Buffer.from([5, 5]),
	);
});

it.each(["expired", "interrupted"] as const)(
	"reclaims an %s owner directory before restarting under a one-directory budget",
	async (ended) => {
		const { tableId } = await makeManagedCopy(h, scope, table, origin);
		const credentials = {
			server: "india",
			username: "account",
			apiKey: "fixture-key",
		} as const;
		const access = { ...scope, tableId };
		const count = 1500;
		const users = Array.from({ length: count }, (_, offset) => ({
			user_id: `mobile-${offset}`,
			user_name: `worker-${offset}`,
		}));
		await sql`UPDATE lookup_storage_budgets SET capacity_bytes=used_bytes+2097152 WHERE project_id=${scope.projectId}`.execute(
			h.db(),
		);
		const capture = (interrupt = false) =>
			withHttpPeer(async (peer) => {
				const api = peer.get("https://india.commcarehq.org");
				let allowed = true;
				const root = "/a/clinic/api/domain_usernames/v1/?limit=1000";
				api
					.intercept({ path: root })
					.reply(200, {
						meta: { offset: 0, limit: 1000, next: "more", total_count: count },
						objects: users.slice(0, 1000),
					})
					.times(interrupt ? 1 : 2);
				api
					.intercept({ path: `${root}&offset=1000` })
					.reply(200, () => {
						if (interrupt) allowed = false;
						return {
							meta: {
								offset: 1000,
								limit: 1000,
								next: null,
								total_count: count,
							},
							objects: users.slice(1000),
						};
					})
					.times(interrupt ? 1 : 2);
				if (!interrupt) {
					for (const path of ["group/v1", "location/v2"]) {
						api
							.intercept({ path: `/a/clinic/api/${path}/?limit=100` })
							.reply(200, { objects: [] });
					}
				}

				return openWorkbookOwnerDirectory(
					credentials,
					"clinic",
					access,
					async () => {
						if (!allowed) throw new Error("Review revoked after first page");
					},
				);
			});
		if (ended === "interrupted") {
			await expect(capture(true)).rejects.toThrow(
				"Review revoked after first page",
			);
			const partial = await sql<{
				held: number;
				expired: boolean;
			}>`SELECT count(*)::int AS held,
			bool_and(s.expires_at<=clock_timestamp()) AS expired FROM lookup_workbook_owner_directory_snapshots s
			JOIN lookup_workbook_owner_directory_names n ON (n.project_id,n.snapshot_id)=(s.project_id,s.id)
			WHERE s.project_id=${scope.projectId}`.execute(h.db());
			expect(partial.rows).toEqual([{ held: 1000, expired: true }]);
		} else {
			const before = await capture();
			expect(before.user).not.toBeNull();
			await sql`UPDATE lookup_workbook_owner_directory_snapshots SET expires_at=now()-interval '1 minute' WHERE id=${before.user}::uuid`.execute(
				h.db(),
			);
		}
		const after = await capture();
		expect(after.user).not.toBeNull();
		const rows = await sql<{
			count: number;
			snapshots: number;
		}>`SELECT count(*)::int AS count, count(DISTINCT snapshot_id)::int AS snapshots
		FROM lookup_workbook_owner_directory_names WHERE project_id=${scope.projectId}`.execute(
			h.db(),
		);
		expect(rows.rows).toEqual([{ count, snapshots: 1 }]);
	},
);
