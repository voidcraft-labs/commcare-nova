import {
	publishFromSession as publishAppToHq,
	publishSession,
} from "@/lib/deployment/__tests__/publishWithGrant";
/**
 * A lookup table CommCare HQ manages, through a publish and through the
 * services a person reaches it by (Refresh, Manage in Nova, the hand-back),
 * over real Postgres and a peer standing in for CommCare HQ.
 *
 * The lookup answers are written here in the shapes
 * `lib/commcare/hq/lookupTables.ts` reads (`managedFixtures.ts`); every app
 * source is CommCare HQ's own answer, retained by the proof lane.
 */

import { sql } from "kysely";
import type { MockAgent } from "undici";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readHttpRequestBody } from "@/__tests__/helpers/httpPeer";
import { testUuid } from "@/__tests__/helpers/uuid";
import { addFixtureField, editDoc } from "@/lib/__tests__/docHelpers";
import { decrypt } from "@/lib/commcare/encryption";
import { setupAppStateTestDb } from "@/lib/db/__tests__/appStateTestDb";
import {
	commitGuardedBatch,
	loadApp,
	repairLookupReferenceEdges,
} from "@/lib/db/apps";
import {
	CLOSED_FIELD,
	FORM,
	HELD,
	heldClosed,
	historicalOpening,
	SECOND_CLOSED_FIELD,
	SECOND_FORM,
	SECOND_HELD,
} from "@/lib/doc/__tests__/heldReservedNameFixture";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { admitMutationBatch } from "@/lib/doc/mutationAdmission";
import type { Mutation } from "@/lib/doc/types";
import type { BlueprintDoc, Expression } from "@/lib/domain";
import { openingDayLookupFacts } from "@/lib/domain/caseWriteMark";
import {
	dateCoerce,
	eq,
	formField,
	ifExpr,
	literal,
	matchAll,
	tableLookup,
	term,
} from "@/lib/domain/expression/builders";
import { slotContext } from "@/lib/domain/expression/context";
import { lookupTypeSnapshot } from "@/lib/domain/expression/lookupTypes";
import { checkExpression } from "@/lib/domain/expression/typeChecker";
import type { LookupTableId } from "@/lib/domain/lookupIds";
import { proseText } from "@/lib/domain/prose";
import { applyLookupAuthoringBatchInTransaction } from "@/lib/lookup/authoringBatch";
import { readHandBackInventoryStatus } from "@/lib/lookup/generations/read";
import { cancelInventory } from "@/lib/lookup/generations/store";
import { readManagedTableReview } from "@/lib/lookup/managed";
import {
	addLookupColumn,
	createLookupRow,
	createLookupTable,
	getLookupDefinitions,
	getLookupManifest,
	getLookupTable,
	updateLookupRow,
} from "@/lib/lookup/service";
import type { LookupScope } from "@/lib/lookup/types";
import { authorizeLookupWriteInTransaction } from "@/lib/lookup/writerTransaction";
import {
	CONNECT_TO_REFRESH_TABLE,
	cannotReadManagedTables,
	HAND_BACK_OFFERED,
	MANAGED_DATA_CHANGED,
	MANAGED_TABLE_HANDED_BACK_AFTER_CREATE,
	MANAGEMENT_NEEDS_ADMIN,
	MANAGEMENT_REVIEW_MOVED,
	managedColumnGoneItem,
	managedDataPassed,
	managedDataUnreadablePermission,
	managedHandBackPastInlineRead,
	managedTableGone,
	managedTablePastInlineRead,
	managedTableUnrepresentable,
	managedTakeOverPastInlineRead,
} from "@/lib/publish/managedData";
import { PLAN_FEATURE_IDS } from "@/lib/publish/planFeatures";
import { readLookupJsonDestination } from "../lookupJsonLedger";
import {
	LOOKUP_TABLE_NOT_FOUND,
	letHqManageLookupTable,
	type ManagedTableOutcome,
	manageLookupTableInNova,
	refreshManagedLookupTable,
	reviewUseHqTable,
	takeHqTableForLookupTable,
} from "../managedData";
import type { PublishOutcome } from "../service";
import type { DeploymentConfirmationKey, RemoteChangeDiscard } from "../types";
import {
	acceptImport,
	connect,
	HOST,
	hqRowsOf,
	hqSaves,
	type ManagedCopy,
	makeManagedCopy,
	publishRequests,
	readerOf,
	refuseRows,
	rowsPath,
	type ServedTable,
	serveAdoptedTable,
	servedLookupFieldDeclarations,
	serveRows,
	serveSource,
	serveTableList,
	serveTransferEvidence,
	sourcePath,
	tablesPath,
	takeWorkbook,
	withManagedPeer,
	workbookPath,
} from "./managedFixtures";
import { reloadHeadFor } from "./publishFixtures";

vi.mock("@/lib/commcare/encryption", () => ({ decrypt: vi.fn() }));
beforeEach(() => {
	hqSaves.reset();
	vi.mocked(decrypt).mockReset();
	vi.mocked(decrypt).mockResolvedValue("fixture-key");
});

const h = setupAppStateTestDb("managed_tables_", { authSchema: "migrated" });
const APP = "visits-app";
const PROJECT = "program";
const PUBLISHER = "publisher";
const ADMIN = "admin";
const DOMAIN = "clinic";
const TARGET = { server: "india", domain: DOMAIN } as const;
const EDITOR_LOOKUP: LookupScope = {
	projectId: PROJECT,
	actorId: PUBLISHER,
	role: "editor",
};
const ADMIN_LOOKUP: LookupScope = {
	projectId: PROJECT,
	actorId: ADMIN,
	role: "admin",
};
const TABLES = tablesPath(DOMAIN);
const SOURCE = sourcePath(DOMAIN);
const IMPORT = "/a/clinic/apps/api/import_app/";
const WORKBOOK = workbookPath(DOMAIN);

const facilities: ServedTable = {
	id: "a".repeat(32),
	tag: "facilities",
	fields: ["code", "name"],
	rows: [
		{ code: "001", name: "North" },
		{ code: "002", name: "South" },
	],
};
const ROWS = rowsPath(DOMAIN, facilities);

const CONFIRM_ALL: readonly DeploymentConfirmationKey[] = [
	...PLAN_FEATURE_IDS.map((subject) => ({
		kind: "plan-feature" as const,
		subject,
	})),
	{ kind: "flat-location-fixture" },
	{ kind: "connect-forwarder" },
	{ kind: "form-entry-sync-off" },
];

/** The Project's two members, each connected to CommCare HQ on `india`. */
async function members(): Promise<void> {
	await h.seedProjectMember(PUBLISHER, PROJECT, "editor");
	await h.seedProjectMember(ADMIN, PROJECT, "admin");
	await connect(h, PUBLISHER, "india", [DOMAIN]);
	await connect(h, ADMIN, "india", [DOMAIN, "north"]);
}

/** The app, reading a copy CommCare HQ manages in the target, made from `served`. */
async function seedApp(
	served: ServedTable = facilities,
): Promise<{ doc: BlueprintDoc; copy: ManagedCopy }> {
	await members();
	const copy = await makeManagedCopy(h, EDITOR_LOOKUP, served, TARGET);
	const doc = readerOf([copy]);
	await h.seedAppWithBlueprint(doc, {
		id: APP,
		owner: PUBLISHER,
		projectId: PROJECT,
	});
	return { doc, copy };
}

/** The review digest the table's confirmation answers now, as a person reads it before confirming. */
async function reviewDigestOf(tableId: LookupTableId): Promise<string> {
	const review = await readManagedTableReview(PROJECT, tableId);
	if (review === null)
		throw new Error(`No managed table ${tableId} to review.`);
	return review.reviewDigest;
}

/** Manage in Nova, confirmed over the table as it stands now. */
async function manageAsReviewed(
	scope: LookupScope,
	tableId: LookupTableId,
): Promise<ManagedTableOutcome> {
	if (scope.role !== "admin" && scope.role !== "owner")
		return manageLookupTableInNova(
			scope,
			tableId,
			await reviewDigestOf(tableId),
		);
	const stored = await h
		.db()
		.selectFrom("lookup_tables")
		.select("hq_domain")
		.where("id", "=", tableId)
		.executeTakeFirstOrThrow();
	return withManagedPeer(async (peer) => {
		serveTransferEvidence(peer, stored.hq_domain ?? DOMAIN, facilities);
		return manageLookupTableInNova(
			scope,
			tableId,
			await reviewDigestOf(tableId),
		);
	});
}

/** Let CommCare HQ manage it again, confirmed over the table as it stands now. */
async function handBackAsReviewed(
	scope: LookupScope,
	tableId: LookupTableId,
): Promise<ManagedTableOutcome> {
	return letHqManageLookupTable(scope, tableId, await reviewDigestOf(tableId));
}

function publish(
	doc: BlueprintDoc,
	discardRemoteChanges?: readonly RemoteChangeDiscard[],
): Promise<PublishOutcome> {
	return publishAppToHq({
		requireHqImport: null,
		scope: {
			appId: APP,
			projectId: PROJECT,
			actorUserId: PUBLISHER,
			role: "editor",
		},
		...TARGET,
		doc,
		compiledAtSeq: 0,
		reloadHead: reloadHeadFor(APP, PUBLISHER),
		appName: doc.appName,
		confirm: CONFIRM_ALL,
		discardRemoteChanges,
	});
}

function refusal(outcome: PublishOutcome) {
	if (outcome.landed) throw new Error("Expected the publish to stop");
	return outcome.refusal;
}

/**
 * The answers a first publish gets that creates `table` in the target from
 * Nova's copy: no table under its tag, then the table, read back once the
 * workbook is taken.
 */
function createPushingTable(
	peer: Parameters<typeof acceptImport>[0],
	table: ServedTable,
): void {
	serveTableList(peer, DOMAIN, []);
	acceptImport(peer, DOMAIN, 201);
	serveSource(peer, DOMAIN, "source-shell");
	takeWorkbook(peer, DOMAIN);
	serveTableList(peer, DOMAIN, [table]);
	serveRows(peer, DOMAIN, table);
	serveSource(peer, DOMAIN, "source-shell");
	acceptImport(peer, DOMAIN, 200);
	serveSource(peer, DOMAIN, "source-after-create-then-update");
}

/** The answers a first publish of an app holding no Project data CommCare HQ is sent gets. */
function createAndFill(peer: Parameters<typeof acceptImport>[0]): void {
	acceptImport(peer, DOMAIN, 201);
	serveSource(peer, DOMAIN, "source-shell");
	acceptImport(peer, DOMAIN, 200);
	serveSource(peer, DOMAIN, "source-after-create-then-update");
}

async function lookupMappings() {
	return h
		.db()
		.selectFrom("app_deployment_resources")
		.select(["nova_resource_id", "ownership", "adopted_at", "adopted_by"])
		.where("kind", "=", "lookup-table")
		.execute();
}

async function copyOf(copy: ManagedCopy) {
	const table = await getLookupTable(EDITOR_LOOKUP, copy.tableId);
	return {
		hq: table.hq,
		revisions: [table.definitionRevision, table.rowsRevision],
		rows: table.rows.map((row) => row.values),
	};
}

describe("a publish to the project space that manages the table", () => {
	it("sends no workbook and writes no mapping for a table it left as it is", async () => {
		const { doc } = await seedApp();
		await withManagedPeer(async (peer) => {
			serveTableList(peer, DOMAIN, [facilities]);
			serveRows(peer, DOMAIN, facilities);
			createAndFill(peer);
			const outcome = await publish(doc);
			expect(outcome.landed, JSON.stringify(outcome)).toBe(true);
			expect(
				outcome.checks.find((check) => check.id === "managed-data"),
			).toEqual({
				id: "managed-data",
				title: "Data managed in CommCare HQ",
				status: "passed",
				detail: managedDataPassed({ domain: DOMAIN, here: 1, elsewhere: 0 }),
				items: ["facilities"],
			});
			expect(outcome.checks.some((check) => check.id === "project-data")).toBe(
				false,
			);
			expect(publishRequests(peer)).toEqual([
				`GET ${TABLES}`,
				`GET ${ROWS}`,
				`POST ${IMPORT}`,
				`GET ${SOURCE}`,
				`POST ${IMPORT}`,
				`GET ${SOURCE}`,
			]);
		});
		expect(await lookupMappings()).toEqual([]);
	});

	it("refreshes the copy before the export boundary reads it, so the app goes out over CommCare HQ's rows", async () => {
		// The copy holds no row: a choice list over it would never open, and
		// the boundary refuses it. CommCare HQ's table holds two.
		const { doc, copy } = await seedApp({ ...facilities, rows: [] });
		await withManagedPeer(async (peer) => {
			serveTableList(peer, DOMAIN, [facilities]);
			serveRows(peer, DOMAIN, facilities);
			createAndFill(peer);
			const outcome = await publish(doc);
			expect(outcome.landed, JSON.stringify(outcome)).toBe(true);
		});
		expect((await copyOf(copy)).rows).toHaveLength(2);
	});

	it("is refused by the boundary where CommCare HQ's table holds no row either", async () => {
		const empty = { ...facilities, rows: [] };
		const { doc } = await seedApp(empty);
		await withManagedPeer(async (peer) => {
			serveTableList(peer, DOMAIN, [empty]);
			serveRows(peer, DOMAIN, empty);
			const { failure } = refusal(await publish(doc));
			expect(failure.code).toBe("app_not_ready");
			// Project data refuses every edit to the table, so the item sends
			// the person where its rows are changed.
			expect(failure.details).toHaveLength(1);
			expect(failure.details[0]).toContain("which has no rows");
			expect(
				failure.details[0].endsWith(
					`CommCare HQ manages this table in ${DOMAIN}. You can add rows to it there, then refresh Nova's copy on the table's page, or choose another table for its choices.`,
				),
			).toBe(true);
			expect(failure.details[0]).not.toContain("Project data");
		});
	});

	it("stops before sending anything where a column the app reads is gone, the copy untouched", async () => {
		const { doc, copy } = await seedApp();
		const before = await copyOf(copy);
		const shrunk = {
			...facilities,
			fields: ["code"],
			rows: facilities.rows.map(({ code }) => ({ code })),
		};
		await withManagedPeer(async (peer) => {
			serveTableList(peer, DOMAIN, [shrunk]);
			serveRows(peer, DOMAIN, shrunk);
			expect(refusal(await publish(doc))).toMatchObject({
				phase: "preflight",
				failure: {
					code: "hq_managed_data_changed",
					message: MANAGED_DATA_CHANGED,
					details: [managedColumnGoneItem("name", "facilities", 1)],
				},
			});
			expect(publishRequests(peer)).toEqual([`GET ${TABLES}`, `GET ${ROWS}`]);
		});
		expect(await copyOf(copy)).toEqual(before);
	});

	it("stops where CommCare HQ refuses the rows read, naming the permissions it needs", async () => {
		const { doc } = await seedApp();
		await withManagedPeer(async (peer) => {
			serveTableList(peer, DOMAIN, [facilities]);
			refuseRows(peer, DOMAIN, facilities, 403);
			expect(refusal(await publish(doc)).failure).toEqual({
				code: "hq_resource_state_unknown",
				message: managedDataUnreadablePermission(DOMAIN),
				details: [],
			});
		});
	});
});

describe("Manage in Nova, and the publish after it", () => {
	it("stamps the definition and writes no row, so every open page refetches the table", async () => {
		const { copy } = await seedApp();
		const before = await getLookupManifest(EDITOR_LOOKUP);
		const rowsBefore = (await copyOf(copy)).rows;
		const outcome = await manageAsReviewed(ADMIN_LOOKUP, copy.tableId);
		if (!outcome.ok) throw new Error(outcome.message);
		const entryBefore = before.tables.find(
			(table) => table.id === copy.tableId,
		);
		expect(BigInt(outcome.table.tableRevision)).toBeGreaterThan(
			BigInt(entryBefore?.tableRevision ?? "0"),
		);
		expect(outcome.table.hq).toMatchObject({
			managedBy: "nova",
			takenOverBy: ADMIN,
		});
		expect((await copyOf(copy)).rows).toEqual(rowsBefore);
		// An editor may not choose it.
		expect(await manageAsReviewed(EDITOR_LOOKUP, copy.tableId)).toMatchObject({
			ok: false,
			reason: "not-permitted",
		});
	});

	it("reviews and preserves HQ row details that the ordinary list hid before taking ownership", async () => {
		const current: ServedTable = {
			...facilities,
			rows: facilities.rows.map((row) => ({
				...row,
				old_field: "  previous value  ",
			})),
			dormantRow: {
				attribute: "old_row",
				field: "old_field",
				value: "  previous value  ",
			},
		};
		const { copy } = await seedApp(current);
		const rows = () =>
			h
				.db()
				.selectFrom("lookup_rows")
				.select(["id", "hq_row_id", "content"])
				.where("table_id", "=", copy.tableId)
				.orderBy("order_key")
				.execute();
		const before = await rows();
		const initial = await reviewDigestOf(copy.tableId);
		const transfer = (digest: string, detailedList = false) =>
			withManagedPeer(async (peer) => {
				serveTransferEvidence(peer, DOMAIN, current, detailedList);
				return manageLookupTableInNova(ADMIN_LOOKUP, copy.tableId, digest);
			});
		expect(await transfer(initial)).toMatchObject({
			ok: false,
			reason: "review-moved",
			message: expect.stringContaining("full row details"),
		});
		expect((await copyOf(copy)).hq?.managedBy).toBe("commcare-hq");
		const refreshed = await rows();
		expect(refreshed).toEqual(
			before.map((row) => ({
				...row,
				content: {
					dormant: {
						attributes: { old_row: "  previous value  " },
						fields: {
							old_field: [
								{ value: "  previous value  ", properties: { note: "kept" } },
							],
						},
					},
				},
			})),
		);
		const reviewed = await reviewDigestOf(copy.tableId);
		expect(reviewed).not.toBe(initial);
		expect(await transfer(reviewed, true)).toMatchObject({
			ok: true,
			table: { hq: { managedBy: "nova" } },
		});
		expect(await rows()).toEqual(refreshed);
	});

	it.each([0, 2] as const)(
		"transfers repeated global declarations without a workbook when %s are indexed",
		async (count) => {
			await members();
			const repeated: ServedTable = {
				...facilities,
				fields: ["name", "name"],
				rows: [{}, { name: "North" }],
				indexedNamesInRestore: Array<string>(count).fill("name"),
			};
			const copy = await makeManagedCopy(h, ADMIN_LOOKUP, repeated, TARGET);
			const review = await reviewDigestOf(copy.tableId);
			const outcome = await withManagedPeer(async (peer) => {
				serveTransferEvidence(peer, DOMAIN, repeated);
				return manageLookupTableInNova(ADMIN_LOOKUP, copy.tableId, review);
			});
			expect(outcome).toMatchObject({
				ok: true,
				table: { hq: { managedBy: "nova" } },
			});
			const held = await h
				.db()
				.selectFrom("lookup_tables")
				.select(["fixture_layout", "worker_access"])
				.where("id", "=", copy.tableId)
				.executeTakeFirstOrThrow();
			const declaration = {
				columnId: copy.columns.name,
				indexed: count === 2,
				properties: [],
			};
			expect(held).toEqual({
				fixture_layout: { fields: [declaration, declaration] },
				worker_access: "all",
			});
		},
	);

	it("updates an indexed table by its native row ID and verifies the indexed worker restore", async () => {
		const indexed = { ...facilities, indexedNamesInRestore: ["code"] };
		const { doc, copy } = await seedApp(indexed);
		await withManagedPeer(async (peer) => {
			serveTransferEvidence(peer, DOMAIN, indexed);
			expect(
				await manageLookupTableInNova(
					ADMIN_LOOKUP,
					copy.tableId,
					await reviewDigestOf(copy.tableId),
				),
			).toMatchObject({ ok: true });
		});
		const loaded = await getLookupTable(EDITOR_LOOKUP, copy.tableId);
		await updateLookupRow(EDITOR_LOOKUP, {
			tableId: copy.tableId,
			expectedTableRevision: loaded.tableRevision,
			rowId: loaded.rows[0].id,
			values: {
				[copy.columns.code]: "001",
				[copy.columns.name]: "North clinic",
			},
		});
		await withManagedPeer(async (peer) => {
			const hq = peer.get(HOST);
			const api = `/a/${DOMAIN}/api`;
			const rows = hqRowsOf(indexed).map(({ id, fields }, index) => ({
				id,
				fixture_type: indexed.tag,
				data_type_id: indexed.id,
				sort_key: index,
				item_attributes: {},
				fields: Object.fromEntries(
					Object.entries(fields).map(([key, value]) => [
						key,
						{ field_list: [{ field_value: value, properties: {} }] },
					]),
				),
			}));
			serveTableList(peer, DOMAIN, [indexed], HOST, true);
			hq.intercept({ path: `${api}/lookup_table/v1/${indexed.id}/` })
				.reply(200, {
					id: indexed.id,
					tag: indexed.tag,
					is_global: true,
					fields: servedLookupFieldDeclarations(indexed),
					item_attributes: [],
				})
				.persist();
			hq.intercept({
				path: `${api}/device-log/v1/?limit=1&device_id=00000000000000000000000000000000`,
			})
				.reply(200, { objects: [] })
				.persist();
			hq.intercept({ path: ROWS })
				.reply(() => ({
					statusCode: 200,
					data: {
						meta: { next: null, total_count: rows.length },
						objects: rows,
					},
				}))
				.persist();
			for (const row of rows)
				hq.intercept({ path: `${api}/lookup_table_item/v1/${row.id}/` })
					.reply(() => ({ statusCode: 200, data: row }))
					.persist();

			const changed = rows[0];
			hq.intercept({
				path: `${api}/lookup_table_item/v2/${changed.id}/`,
				method: "PUT",
			}).reply(async (request) => {
				const write = JSON.parse(
					(await readHttpRequestBody(request)).toString("utf8"),
				);
				expect(write).toEqual({
					data_type_id: indexed.id,
					sort_key: changed.sort_key,
					item_attributes: {},
					fields: {
						code: { field_list: [{ field_value: "001", properties: {} }] },
						name: {
							field_list: [{ field_value: "North clinic", properties: {} }],
						},
					},
				});
				changed.fields = write.fields;
				return { statusCode: 204, data: "" };
			});
			const full = `/a/${DOMAIN}/phone/restore/?overwrite_cache=true`;
			const base = (cursor: string, fixtures: string) =>
				`<OpenRosaResponse xmlns="http://openrosa.org/http/response"><message nature="ota_restore_success"/><Sync xmlns="http://commcarehq.org/sync"><restore_id>${cursor}</restore_id></Sync><Registration xmlns="http://openrosa.org/user/registration"><username>account</username><uuid>editor-id</uuid><user_data><data key="commcare_user_type">web</data><data key="commcare_project">${DOMAIN}</data></user_data></Registration><fixture id="user-groups" user_id="editor-id"><groups/></fixture>${fixtures}</OpenRosaResponse>`;
			hq.intercept({ path: full })
				.reply(() => ({
					statusCode: 200,
					data: base(
						"indexed-full",
						`<schema id="item-list:facilities"><indices><index>code</index></indices></schema><fixture id="item-list:facilities" user_id="editor-id" indexed="true"><facilities_list>${rows.map(({ fields }) => `<facilities><code>${fields.code.field_list[0].field_value}</code><name>${fields.name.field_list[0].field_value}</name></facilities>`).join("")}</facilities_list></fixture>`,
					),
				}))
				.persist();
			hq.intercept({ path: `${full}&since=indexed-full` })
				.reply(200, base("indexed-verified", ""))
				.persist();
			acceptImport(peer, DOMAIN, 201);
			serveSource(peer, DOMAIN, "source-shell");
			serveSource(peer, DOMAIN, "source-shell");
			acceptImport(peer, DOMAIN, 200);
			serveSource(peer, DOMAIN, "source-after-create-then-update");
			const outcome = await publish(doc);
			expect(outcome.landed, JSON.stringify(outcome)).toBe(true);
			expect(
				publishRequests(peer).filter((request) => !request.startsWith("GET ")),
			).toEqual([
				`POST ${IMPORT}`,
				`PUT ${api}/lookup_table_item/v2/${changed.id}/`,
				`POST ${IMPORT}`,
			]);
		});
		const destination = await readLookupJsonDestination(h.db(), {
			projectId: PROJECT,
			...TARGET,
			tableId: copy.tableId,
		});
		expect(destination.retainedPolicy).toMatchObject({
			global: true,
			indexedDeclarations: [0],
			indexedFieldSequence: ["code"],
			ownershipCursor: { continuationToken: "indexed-verified" },
		});
		expect(
			destination.retainedPolicy?.needsRestoreVerification,
		).toBeUndefined();
		expect(destination.ledger?.rows.map((row) => row.remoteId)).toEqual(
			hqRowsOf(indexed).map((row) => row.id),
		);
	});

	it.each([
		{ change: "the first", original: [] },
		{ change: "another", original: ["code"] },
	])(
		"stops before sending anything when adding $change index to a table taken over from HQ",
		async ({ original }) => {
			/* The table goes on through CommCare HQ's JSON resources, which cannot
			 * set an index (`lookupJson.ts`): sending its rows would leave CommCare
			 * HQ's table indexed as it was, not as the author set it. */
			const source = { ...facilities, indexedNamesInRestore: original };
			const { doc, copy } = await seedApp(source);
			await withManagedPeer(async (peer) => {
				serveTransferEvidence(peer, DOMAIN, source);
				expect(
					await manageLookupTableInNova(
						ADMIN_LOOKUP,
						copy.tableId,
						await reviewDigestOf(copy.tableId),
					),
				).toMatchObject({ ok: true });
			});
			const loaded = await getLookupTable(EDITOR_LOOKUP, copy.tableId);
			await h
				.db()
				.transaction()
				.execute(async (tx) =>
					applyLookupAuthoringBatchInTransaction(
						tx,
						await authorizeLookupWriteInTransaction(tx, EDITOR_LOOKUP, "edit"),
						{
							updateTables: [
								{
									tableId: copy.tableId,
									expectedTableRevision: loaded.tableRevision,
									columnOperations: [
										{
											kind: "update",
											columnId: copy.columns.name,
											indexed: true,
										},
									],
								},
							],
						},
					),
				);
			await withManagedPeer(async (peer) => {
				serveTableList(peer, DOMAIN, [source], HOST, true);
				expect(refusal(await publish(doc))).toMatchObject({
					phase: "preflight",
					failure: {
						code: "hq_table_content_unsupported",
						details: [
							"“facilities” has different indexed columns in Nova and CommCare HQ. Changing the index through a workbook would replace the table and its row IDs. You can restore the original index in Project data.",
						],
					},
				});
				expect(
					publishRequests(peer).filter(
						(request) => !request.startsWith("GET "),
					),
				).toEqual([]);
			});
		},
	);

	it("pushes the table as adopted by the person who took it over, at that moment", async () => {
		const { doc, copy } = await seedApp();
		const taken = await manageAsReviewed(ADMIN_LOOKUP, copy.tableId);
		if (!taken.ok) throw new Error(taken.message);
		await withManagedPeer(async (peer) => {
			serveAdoptedTable(peer, DOMAIN, facilities);
			acceptImport(peer, DOMAIN, 201);
			serveSource(peer, DOMAIN, "source-shell");
			serveSource(peer, DOMAIN, "source-shell");
			acceptImport(peer, DOMAIN, 200);
			serveSource(peer, DOMAIN, "source-after-create-then-update");
			const outcome = await publish(doc);
			expect(outcome.landed, JSON.stringify(outcome)).toBe(true);
			expect(
				publishRequests(peer).filter((request) => !request.startsWith("GET ")),
			).toEqual([`POST ${IMPORT}`, `POST ${IMPORT}`]);
		});
		const [mapping] = await lookupMappings();
		expect(mapping).toMatchObject({
			nova_resource_id: copy.tableId,
			ownership: "adopted",
			adopted_by: ADMIN,
		});
		expect(mapping?.adopted_at?.toISOString()).toBe(
			taken.table.hq?.takenOverAt,
		);
	});

	it("stops with the change first where CommCare HQ's rows moved since the last refresh, and names the hand-back", async () => {
		const { doc, copy } = await seedApp();
		const taken = await manageAsReviewed(ADMIN_LOOKUP, copy.tableId);
		if (!taken.ok) throw new Error(taken.message);
		const moved = {
			...facilities,
			rows: [{ code: "001", name: "North (renamed in HQ)" }],
		};
		await withManagedPeer(async (peer) => {
			serveAdoptedTable(peer, DOMAIN, moved, false);
			const stopped = refusal(await publish(doc));
			expect(stopped.failure.code).toBe("hq_changed");
			expect(stopped.remoteChanges).toEqual([
				expect.objectContaining({
					kind: "lookup-table",
					novaResourceId: copy.tableId,
					baselineKnown: true,
				}),
			]);
			expect(stopped.remoteChanges[0]?.parts.at(-1)).toBe(HAND_BACK_OFFERED);
			expect(
				publishRequests(peer).filter((request) => !request.startsWith("GET ")),
			).toEqual([]);
		});
	});

	it("applies an exact review of an edited HQ row while retaining both original row IDs", async () => {
		const { doc, copy } = await seedApp();
		const taken = await manageAsReviewed(ADMIN_LOOKUP, copy.tableId);
		if (!taken.ok) throw new Error(taken.message);
		const moved = {
			...facilities,
			rows: [{ code: "001", name: "Edited in HQ" }, facilities.rows[1]],
		};
		const discard = await withManagedPeer(async (peer) => {
			serveAdoptedTable(peer, DOMAIN, moved, false);
			const stopped = refusal(await publish(doc));
			expect(stopped.failure.code).toBe("hq_changed");
			const [change] = stopped.remoteChanges;
			expect(change.requiresReview).toBeUndefined();
			return {
				kind: change.kind,
				novaResourceId: change.novaResourceId,
				observedDigest: change.observedDigest,
			};
		});
		await withManagedPeer(async (peer) => {
			serveAdoptedTable(
				peer,
				DOMAIN,
				{
					...moved,
					rows: [{ code: "001", name: "Changed again" }, moved.rows[1]],
				},
				false,
			);
			const stopped = refusal(await publish(doc, [discard]));
			expect(stopped.remoteChanges[0].observedDigest).not.toBe(
				discard.observedDigest,
			);
			expect(
				publishRequests(peer).every((request) => request.startsWith("GET ")),
			).toBe(true);
		});
		await withManagedPeer(async (peer) => {
			const hq = peer.get(HOST);
			const api = `/a/${DOMAIN}/api`;
			const rows = hqRowsOf(moved).map(({ id, fields }, index) => ({
				id,
				fixture_type: facilities.tag,
				data_type_id: facilities.id,
				sort_key: index,
				item_attributes: {},
				fields: Object.fromEntries(
					Object.entries(fields).map(([key, value]) => [
						key,
						{ field_list: [{ field_value: value, properties: {} }] },
					]),
				),
			}));
			const updated: string[] = [];
			serveTableList(peer, DOMAIN, [facilities], HOST, true);
			hq.intercept({ path: `${api}/lookup_table/v1/${facilities.id}/` })
				.reply(200, {
					id: facilities.id,
					tag: facilities.tag,
					is_global: true,
					fields: servedLookupFieldDeclarations(facilities),
					item_attributes: [],
				})
				.persist();
			hq.intercept({
				path: `${api}/device-log/v1/?limit=1&device_id=00000000000000000000000000000000`,
			})
				.reply(200, { objects: [] })
				.persist();
			hq.intercept({ path: ROWS })
				.reply(() => ({
					statusCode: 200,
					data: {
						meta: { next: null, total_count: rows.length },
						objects: rows,
					},
				}))
				.persist();
			for (const row of rows)
				hq.intercept({ path: `${api}/lookup_table_item/v1/${row.id}/` })
					.reply(() => ({
						statusCode: 200,
						data: row,
					}))
					.persist();
			hq.intercept({
				path: `${api}/lookup_table_item/v2/${rows[0].id}/`,
				method: "PUT",
			}).reply(async (request) => {
				const write = JSON.parse(
					(await readHttpRequestBody(request)).toString("utf8"),
				);
				expect(write).toMatchObject({
					data_type_id: facilities.id,
					sort_key: rows[0].sort_key,
					fields: {
						name: { field_list: [{ field_value: "North", properties: {} }] },
					},
				});
				rows[0].fields = write.fields;
				updated.push(rows[0].id);
				return { statusCode: 204, data: "" };
			});
			acceptImport(peer, DOMAIN, 201);
			serveSource(peer, DOMAIN, "source-shell");
			serveSource(peer, DOMAIN, "source-shell");
			acceptImport(peer, DOMAIN, 200);
			serveSource(peer, DOMAIN, "source-after-create-then-update");
			const outcome = await publish(doc, [discard]);
			expect(outcome.landed, JSON.stringify(outcome)).toBe(true);
			expect(updated).toEqual([hqRowsOf(facilities)[0].id]);
			const mapped = await h
				.db()
				.selectFrom("lookup_json_destination_rows")
				.select("remote_row_id")
				.where("table_id", "=", copy.tableId)
				.orderBy("sort_key")
				.execute();
			expect(mapped.map((row) => row.remote_row_id)).toEqual(
				hqRowsOf(facilities).map((row) => row.id),
			);
		});
	});

	it("takes CommCare HQ's rows on the hand-back, and the next publish leaves the table out", async () => {
		const { doc, copy } = await seedApp();
		const taken = await manageAsReviewed(ADMIN_LOOKUP, copy.tableId);
		if (!taken.ok) throw new Error(taken.message);
		const now = {
			...facilities,
			rows: [{ code: "009", name: "Only row" }],
		};
		await withManagedPeer(async (peer) => {
			serveTableList(peer, DOMAIN, [now]);
			serveRows(peer, DOMAIN, now);
			const back = await handBackAsReviewed(ADMIN_LOOKUP, copy.tableId);
			if (!back.ok) throw new Error(back.message);
			expect(back.table.hq?.managedBy).toBe("commcare-hq");
		});
		expect((await copyOf(copy)).rows).toEqual([
			{ [copy.columns.code]: "009", [copy.columns.name]: "Only row" },
		]);
		await withManagedPeer(async (peer) => {
			serveTableList(peer, DOMAIN, [now]);
			serveRows(peer, DOMAIN, now);
			createAndFill(peer);
			expect((await publish(doc)).landed).toBe(true);
			expect(publishRequests(peer)).not.toContain(`POST ${WORKBOOK}`);
		});
	});

	it("stops before lookup delivery where the table was handed back while the publish got ready", async () => {
		const { doc, copy } = await seedApp();
		const taken = await manageAsReviewed(ADMIN_LOOKUP, copy.tableId);
		if (!taken.ok) throw new Error(taken.message);
		await withManagedPeer(async (peer) => {
			serveAdoptedTable(peer, DOMAIN, facilities);
			// Preflight has passed when the empty app is made: the hand-back
			// lands in that moment, as a second tab's would.
			acceptImport(peer, DOMAIN, 201, {
				before: async () => {
					await h
						.db()
						.updateTable("lookup_tables")
						.set({ hq_taken_over_at: null, hq_taken_over_by: null })
						.where("id", "=", copy.tableId)
						.execute();
				},
			});
			serveSource(peer, DOMAIN, "source-shell");
			expect(refusal(await publish(doc))).toMatchObject({
				phase: "resources",
				failure: {
					code: "managed_table_handed_back",
					message: MANAGED_TABLE_HANDED_BACK_AFTER_CREATE,
				},
			});
			expect(
				publishRequests(peer).filter((request) => !request.startsWith("GET ")),
			).toEqual([`POST ${IMPORT}`]);
		});
		expect(await lookupMappings()).toEqual([]);
	});

	it("names no hand-back where CommCare HQ deleted the table, since nothing is there to take", async () => {
		const { doc, copy } = await seedApp();
		const taken = await manageAsReviewed(ADMIN_LOOKUP, copy.tableId);
		if (!taken.ok) throw new Error(taken.message);
		await withManagedPeer(async (peer) => {
			serveAdoptedTable(peer, DOMAIN, facilities);
			acceptImport(peer, DOMAIN, 201);
			serveSource(peer, DOMAIN, "source-shell");
			serveSource(peer, DOMAIN, "source-shell");
			acceptImport(peer, DOMAIN, 200);
			serveSource(peer, DOMAIN, "source-after-create-then-update");
			expect((await publish(doc)).landed).toBe(true);
		});
		await withManagedPeer(async (peer) => {
			serveSource(peer, DOMAIN, "source-after-create-then-update");
			serveTableList(peer, DOMAIN, []);
			const stopped = refusal(await publish(doc));
			expect(stopped.failure.code).toBe("hq_changed");
			expect(stopped.remoteChanges).toEqual([
				expect.objectContaining({
					kind: "lookup-table",
					novaResourceId: copy.tableId,
				}),
			]);
			expect(stopped.remoteChanges[0]?.parts).not.toContain(HAND_BACK_OFFERED);
		});
	});

	it("names no hand-back for a table taken over from another project space that changed in this one", async () => {
		await members();
		const copy = await makeManagedCopy(h, EDITOR_LOOKUP, facilities, {
			server: "india",
			domain: "north",
		});
		const doc = readerOf([copy]);
		await h.seedAppWithBlueprint(doc, {
			id: APP,
			owner: PUBLISHER,
			projectId: PROJECT,
		});
		const taken = await manageAsReviewed(ADMIN_LOOKUP, copy.tableId);
		if (!taken.ok) throw new Error(taken.message);
		await withManagedPeer(async (peer) => {
			createPushingTable(peer, facilities);
			const outcome = await publish(doc);
			expect(outcome.landed, JSON.stringify(outcome)).toBe(true);
		});
		const moved = {
			...facilities,
			rows: [{ code: "001", name: "North (renamed in HQ)" }],
		};
		await withManagedPeer(async (peer) => {
			serveSource(peer, DOMAIN, "source-after-create-then-update");
			serveTableList(peer, DOMAIN, [moved]);
			serveRows(peer, DOMAIN, moved);
			const stopped = refusal(await publish(doc));
			expect(stopped.failure.code).toBe("hq_changed");
			expect(stopped.remoteChanges[0]?.parts.length).toBeGreaterThan(0);
			// The hand-back would take north's version, not this change.
			expect(stopped.remoteChanges[0]?.parts).not.toContain(HAND_BACK_OFFERED);
		});
	});
});

describe("transferring a table that supplies the opening day", () => {
	const fromHq: ServedTable = {
		...facilities,
		fields: [...facilities.fields, "day"],
		rows: [{ code: "009", name: "East", day: "2026-05-08" }],
	};

	async function addOpeningDayColumn(tableId: LookupTableId) {
		await repairLookupReferenceEdges(APP);
		const table = await getLookupTable(EDITOR_LOOKUP, tableId);
		const { columnId } = await addLookupColumn(EDITOR_LOOKUP, {
			tableId,
			expectedTableRevision: table.tableRevision,
			column: { wireName: "day", label: "Day", dataType: "date" },
		});
		return { columnId, day: tableLookup(tableId, columnId, matchAll()) };
	}

	/** A second app already reads this table. Changing how it reads the
	 * opening day moves neither the reviewed app IDs nor the table revisions. */
	async function openingDayReader(
		copy: ManagedCopy,
		source:
			| "direct"
			| "hidden"
			| { kind: "hidden"; answerType: "date" | "datetime" }
			| { kind: "date" | "datetime" },
	) {
		const { tableId } = copy;
		const { day, columnId } = await addOpeningDayColumn(tableId);
		const text = tableLookup(tableId, copy.columns.name, matchAll());
		const calculated = source === "hidden";
		const answer = term(formField(CLOSED_FIELD));
		const doc = editDoc(
			historicalOpening(
				calculated ? answer : text,
				calculated ? "lookup" : true,
			),
			(draft) => {
				draft.appName = "Patient follow-up";
				if (calculated) {
					draft.fields[CLOSED_FIELD] = {
						uuid: CLOSED_FIELD,
						kind: "hidden",
						id: "visit_day",
						calculate: text,
					};
				} else if (typeof source === "object") {
					if (source.kind === "datetime")
						draft.appSettings.runsOnlyOn = "android";
					draft.fields[CLOSED_FIELD] = {
						uuid: CLOSED_FIELD,
						id: "visit_day",
						...(source.kind === "hidden"
							? source
							: { ...source, label: proseText("Visit day") }),
						default_value: day,
					};
				}
			},
		);
		const appId = await h.seedAppWithBlueprint(doc, {
			owner: PUBLISHER,
			projectId: PROJECT,
		});
		await repairLookupReferenceEdges(appId);
		async function save(value: Expression) {
			const edit: Mutation = calculated
				? {
						kind: "updateField",
						uuid: CLOSED_FIELD,
						targetKind: "hidden",
						patch: { calculate: value },
					}
				: {
						kind: "updateForm",
						uuid: FORM,
						patch: {},
						caseOperationPatch: {
							operation: "update-write",
							uuid: HELD,
							key: { property: "date_opened" },
							patch: { value },
						},
					};
			const verdict = mutationCommitVerdict(doc, admitMutationBatch([edit]), {
				kind: "available",
				...(await getLookupDefinitions(EDITOR_LOOKUP, [tableId])),
			});
			if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
			await commitGuardedBatch({
				appId,
				expectedProjectId: PROJECT,
				batchId: crypto.randomUUID(),
				actorUserId: PUBLISHER,
				kind: "autosave",
				mutations: verdict.mutations,
			});
			const saved = await loadApp(appId);
			const held = saved?.blueprint.forms[FORM]?.caseOperations?.find(
				({ uuid }) => uuid === HELD,
			);
			expect(held?.writes).toEqual([
				{ property: "date_opened", value: calculated ? answer : value },
			]);
		}
		return { save, day, columnId, appId };
	}

	function expectOpeningDayRefusal(result: ManagedTableOutcome) {
		if (result.ok)
			throw new Error("The transfer replaced a required Date column.");
		expect(result.reason).toBe("unsupported");
		expect(result.message).toContain("Patient follow-up");
		expect(result.message).toContain("Date opened");
	}

	it("refuses Use the table from CommCare HQ when another app writes the Date column directly", async () => {
		await members();
		const table = await createLookupTable(EDITOR_LOOKUP, {
			name: "Facilities",
			tag: facilities.tag,
			columns: [
				{ wireName: "code", label: "Code", dataType: "text" },
				{ wireName: "name", label: "Name", dataType: "text" },
			],
		});
		const [code, name] = table.columns;
		const tableId = table.id;
		await createLookupRow(EDITOR_LOOKUP, {
			tableId,
			expectedTableRevision: table.tableRevision,
			toIndex: 0,
			values: { [code.id]: "001", [name.id]: "North" },
		});
		const copy = { tableId, columns: { code: code.id, name: name.id } };
		const doc = readerOf([copy]);
		await h.seedAppWithBlueprint(doc, {
			id: APP,
			owner: PUBLISHER,
			projectId: PROJECT,
		});
		await withManagedPeer(async (peer) => {
			createPushingTable(peer, {
				...facilities,
				rows: facilities.rows.slice(0, 1),
			});
			const sent = await publish(doc);
			expect(sent.landed, JSON.stringify(sent)).toBe(true);
		});
		const { day, save } = await openingDayReader(copy, "direct");
		await save(day);
		const before = await getLookupTable(EDITOR_LOOKUP, tableId);
		await withManagedPeer(async (peer) => {
			serveTableList(peer, DOMAIN, [fromHq]);
			serveRows(peer, DOMAIN, fromHq);
			const review = await reviewUseHqTable(ADMIN_LOOKUP, tableId, TARGET);
			if (!review.ok) throw new Error(review.message);
			serveTableList(peer, DOMAIN, [fromHq]);
			serveRows(peer, DOMAIN, fromHq);
			expectOpeningDayRefusal(
				await takeHqTableForLookupTable(
					ADMIN_LOOKUP,
					tableId,
					TARGET,
					review.review.reviewDigest,
				),
			);
		});
		expect(await getLookupTable(EDITOR_LOOKUP, tableId)).toEqual(before);
	});

	it("refuses a hand-back when a Hidden Value switches to the Date column during the HQ read", async () => {
		const { copy } = await seedApp();
		const { tableId } = copy;
		const taken = await manageAsReviewed(ADMIN_LOOKUP, tableId);
		if (!taken.ok) throw new Error(taken.message);
		const { day, save } = await openingDayReader(copy, "hidden");
		const before = await getLookupTable(EDITOR_LOOKUP, tableId);
		await withManagedPeer(async (peer) => {
			// HQ has no day field. The referenced column would stay, empty, as Text.
			serveTableList(peer, DOMAIN, [facilities]);
			serveRows(peer, DOMAIN, facilities, HOST, () => save(day));
			expectOpeningDayRefusal(await handBackAsReviewed(ADMIN_LOOKUP, tableId));
		});
		expect(await getLookupTable(EDITOR_LOOKUP, tableId)).toEqual(before);
	});

	it.each([
		["a Hidden Value", "date"],
		["a Hidden Value", "datetime"],
		["a visible question", "date"],
		["a visible question", "datetime"],
	] as const)(
		"refuses a hand-back when Date opened uses %s starting from the Date column (%s)",
		async (source, type) => {
			const { copy } = await seedApp();
			const { tableId } = copy;
			const taken = await manageAsReviewed(ADMIN_LOOKUP, tableId);
			if (!taken.ok) throw new Error(taken.message);
			const field =
				source === "a Hidden Value"
					? { kind: "hidden" as const, answerType: type }
					: { kind: type };
			const { appId, save, day, columnId } = await openingDayReader(
				copy,
				field,
			);
			const answer = term(formField(CLOSED_FIELD));
			await save(field.kind === "datetime" ? dateCoerce(answer) : answer);
			const app = await loadApp(appId);
			if (!app) throw new Error("Missing the app that saves the opening day.");
			expect(app.blueprint.fields[CLOSED_FIELD]).toMatchObject({
				...field,
				default_value: day,
			});
			const before = await getLookupTable(EDITOR_LOOKUP, tableId);
			expect(
				before.columns.find((column) => column.id === columnId)?.dataType,
			).toBe("date");
			await withManagedPeer(async (peer) => {
				serveTableList(peer, DOMAIN, [fromHq]);
				serveRows(peer, DOMAIN, fromHq);
				expectOpeningDayRefusal(
					await handBackAsReviewed(ADMIN_LOOKUP, tableId),
				);
			});
			expect(await getLookupTable(EDITOR_LOOKUP, tableId)).toEqual(before);
			expect((await loadApp(appId))?.blueprint).toEqual(app.blueprint);
		},
	);

	it.each([
		["inferred", "Hidden Value", "directly", "one writer"],
		["inferred", "Hidden Value", "through a condition", "one writer"],
		["declared", "Hidden Value", "directly", "one writer"],
		["declared", "lookup", "directly", "one writer"],
		["declared", "lookup", "directly", "existing Text writer"],
		["declared", "History lookup", "directly", "existing Text writer"],
	] as const)(
		"blocks a hand-back only while a second form saves the table's day through a case property (%s Date, saved from a %s, read %s, %s)",
		async (type, source, read, writers) => {
			const { copy } = await seedApp();
			const { tableId } = copy;
			const taken = await manageAsReviewed(ADMIN_LOOKUP, tableId);
			if (!taken.ok) throw new Error(taken.message);
			const { day, columnId } = await addOpeningDayColumn(tableId);
			const history = await createLookupTable(EDITOR_LOOKUP, {
				name: "History",
				tag: "history",
				columns: [
					{ wireName: "flag", label: "Flag", dataType: "text" },
					{ wireName: "day", label: "Day", dataType: "date" },
				],
			});
			const [flag, otherDay] = history.columns;
			const alternate = testUuid("history-day");
			const historyDay = tableLookup(history.id, otherDay.id, matchAll());
			const oldWrite = testUuid("earlier-save");
			const stamp = term({
				kind: "form-case",
				caseType: "patient",
				property: "stamp",
			});
			const doc = editDoc(heldClosed({ secondForm: true }), (draft) => {
				draft.appName = "Patient follow-up";
				draft.caseTypes?.[0].properties.push({
					name: "stamp",
					label: proseText("Stamp"),
					...(type === "declared" && { data_type: "date" as const }),
				});
				draft.fields[CLOSED_FIELD] = {
					uuid: CLOSED_FIELD,
					kind: "hidden",
					id: "visit_day",
					answerType: "untyped",
					calculate: day,
				};
				addFixtureField(draft, FORM, {
					uuid: alternate,
					kind: "hidden",
					id: "history_day",
					answerType: "untyped",
					calculate: historyDay,
				});
				draft.fields[SECOND_CLOSED_FIELD] = {
					uuid: SECOND_CLOSED_FIELD,
					kind: "hidden",
					id: "opening_day",
					answerType: "untyped",
					calculate:
						read === "directly"
							? stamp
							: ifExpr(
									eq(
										tableLookup(history.id, flag.id, matchAll()),
										literal("x"),
									),
									stamp,
									stamp,
								),
				};
				const writer = draft.forms[FORM].caseOperations?.find(
					(op) => op.uuid === HELD,
				);
				const reader = draft.forms[SECOND_FORM].caseOperations?.find(
					(op) => op.uuid === SECOND_HELD,
				);
				if (!writer || !reader) throw new Error("Missing the case updates.");
				if (writers === "existing Text writer") {
					// This older update already saves Text to stamp. The next
					// update still supplies a Date from a different column.
					const old = testUuid("earlier-answer");
					addFixtureField(draft, FORM, {
						uuid: old,
						kind: "hidden",
						id: "earlier_answer",
						answerType: "untyped",
						calculate: tableLookup(tableId, copy.columns.name, matchAll()),
					});
					draft.forms[FORM].caseOperations?.splice(1, 0, {
						uuid: oldWrite,
						id: "earlier_save",
						action: "update",
						caseType: "patient",
						target: { kind: "session" },
						placement: {
							kind: "save-to-case",
							path: ["nova_operations", "earlier_save"],
						},
						writes: [{ property: "stamp", value: term(formField(old)) }],
					});
				}
				writer.placement = {
					kind: "save-to-case",
					path: ["nova_operations", writer.id],
				};
				writer.writes = [
					{
						property: "stamp",
						value:
							source === "Hidden Value"
								? term(formField(CLOSED_FIELD))
								: source === "lookup"
									? day
									: historyDay,
					},
				];
				reader.placement = {
					kind: "save-to-case",
					path: ["nova_operations", reader.id],
				};
				reader.writes = [
					{
						property: "date_opened",
						value: term(formField(SECOND_CLOSED_FIELD)),
					},
				];
			});
			const appId = await h.seedAppWithBlueprint(doc, {
				owner: PUBLISHER,
				projectId: PROJECT,
			});
			await repairLookupReferenceEdges(appId);
			const handBack = () =>
				withManagedPeer(async (peer) => {
					serveTableList(peer, DOMAIN, [fromHq]);
					serveRows(peer, DOMAIN, fromHq);
					return handBackAsReviewed(ADMIN_LOOKUP, tableId);
				});
			const before = await getLookupTable(EDITOR_LOOKUP, tableId);
			const app = await loadApp(appId);
			if (!app) throw new Error("Missing the app that reads stamp.");
			const property = app.blueprint.caseTypes?.[0].properties.find(
				({ name }) => name === "stamp",
			);
			if (!property) throw new Error("Missing the stamp property.");
			expect(property.data_type).toBe(type === "declared" ? "date" : undefined);
			if (writers === "existing Text writer") {
				const { definitions } = await getLookupDefinitions(EDITOR_LOOKUP, [
					tableId,
					history.id,
				]);
				const tables = lookupTypeSnapshot(definitions);
				const facts = openingDayLookupFacts(doc, tables);
				const errors = [oldWrite, HELD].map((operationUuid) => {
					const operation = doc.forms[FORM].caseOperations?.find(
						(op) => op.uuid === operationUuid,
					);
					const value = operation?.writes?.[0].value;
					const slot = slotContext(
						doc,
						{
							entity: "form",
							uuid: FORM,
							slot: "case_operation_write_value",
							member: { operationUuid, property: "stamp" },
						},
						tables,
						{ facts },
					);
					if (!slot || !value) throw new Error("Missing a stamp assignment.");
					return checkExpression(value, slot).errors.map(({ code }) => code);
				});
				expect(errors[0]).toContain("expected-value");
				expect(errors[1]).toEqual([]);
			}
			if (source !== "History lookup") {
				expectOpeningDayRefusal(await handBack());
				expect(await getLookupTable(EDITOR_LOOKUP, tableId)).toEqual(before);
				expect((await loadApp(appId))?.blueprint).toEqual(app.blueprint);
				// The paired History lookup starts with the same earlier
				// mismatch, but its valid Date comes from a different table.
				if (writers === "existing Text writer") return;

				// Both tables still supply Hidden Values. Only the source of stamp
				// changes, and the second form can keep its unmarked opening day.
				await commitGuardedBatch({
					appId,
					expectedProjectId: PROJECT,
					batchId: crypto.randomUUID(),
					actorUserId: PUBLISHER,
					kind: "autosave",
					mutations: admitMutationBatch([
						{
							kind: "updateForm",
							uuid: FORM,
							patch: {},
							caseOperationPatch: {
								operation: "update-write",
								uuid: HELD,
								key: { property: "stamp" },
								patch: { value: term(formField(alternate)) },
							},
						},
					]),
				});
			}
			const back = await handBack();
			if (!back.ok) throw new Error(back.message);
			const after = await getLookupTable(EDITOR_LOOKUP, tableId);
			expect(after.hq?.managedBy).toBe("commcare-hq");
			expect(after.columns.find((c) => c.id === columnId)?.dataType).toBe(
				"text",
			);
			const saved = await loadApp(appId);
			expect(saved?.blueprint.forms[SECOND_FORM]).toEqual(
				doc.forms[SECOND_FORM],
			);
			if (writers === "existing Text writer")
				expect(saved?.blueprint).toEqual(app.blueprint);
		},
	);

	it("allows a hand-back when the case write converts the result to a date", async () => {
		const { copy } = await seedApp();
		const { tableId } = copy;
		const taken = await manageAsReviewed(ADMIN_LOOKUP, tableId);
		if (!taken.ok) throw new Error(taken.message);
		const { day, save, columnId } = await openingDayReader(copy, "direct");
		await save(dateCoerce(day));
		await withManagedPeer(async (peer) => {
			serveTableList(peer, DOMAIN, [fromHq]);
			serveRows(peer, DOMAIN, fromHq);
			const back = await handBackAsReviewed(ADMIN_LOOKUP, tableId);
			if (!back.ok) throw new Error(back.message);
		});
		const after = await getLookupTable(EDITOR_LOOKUP, tableId);
		expect(after.hq?.managedBy).toBe("commcare-hq");
		expect(
			after.columns.find((column) => column.id === columnId)?.dataType,
		).toBe("text");
		expect(after.rows[0].values[columnId]).toBe("2026-05-08");
	});
});

describe("a publish of a table another project space manages", () => {
	it("stops before sending anything while Nova hasn't seen which of its columns are indexed", async () => {
		/* The publisher's connection is approved for the target alone, so the
		 * table's own project space can't be read. Nova's copy came from HQ's
		 * table list, which never says which fields are indexed, and a workbook
		 * must say so for each one
		 * (`fixtures/upload/workbook.py::_get_field_is_indexed`), so a guess
		 * would make a different table there. */
		await members();
		const copy = await makeManagedCopy(h, EDITOR_LOOKUP, facilities, {
			server: "india",
			domain: "north",
		});
		const doc = readerOf([copy]);
		await h.seedAppWithBlueprint(doc, {
			id: APP,
			owner: PUBLISHER,
			projectId: PROJECT,
		});
		const refreshedAt = (await copyOf(copy)).hq?.refreshedAt ?? "";
		await withManagedPeer(async (peer) => {
			const stopped = refusal(await publish(doc));
			expect(stopped).toMatchObject({
				phase: "preflight",
				failure: {
					code: "app_not_ready",
					details: [
						"“facilities” needs a verified data source for this destination. You can prepare its table in the project space, or create a separate table on its page in Project data.",
					],
				},
			});
			expect(publishRequests(peer)).toEqual([]);
		});
		expect(await copyOf(copy)).toMatchObject({ hq: { refreshedAt } });
	});
});

describe("Refresh from CommCare HQ, through its service", () => {
	it("takes CommCare HQ's changed rows", async () => {
		const { copy } = await seedApp();
		const grown = {
			...facilities,
			rows: [...facilities.rows, { code: "003", name: "East" }],
		};
		const outcome = await withManagedPeer(async (peer) => {
			serveTableList(peer, DOMAIN, [grown]);
			serveRows(peer, DOMAIN, grown);
			return refreshManagedLookupTable(EDITOR_LOOKUP, copy.tableId);
		});
		expect(outcome).toMatchObject({ ok: true, receipt: { changed: "rows" } });
		expect((await copyOf(copy)).rows).toHaveLength(3);
	});

	it("answers a table CommCare HQ grew past one inline read after one page with the paged refresh it needs, the copy as it was", async () => {
		const { copy } = await seedApp();
		const before = await copyOf(copy);
		const outcome = await withManagedPeer(async (peer) => {
			serveTableList(peer, DOMAIN, [facilities]);
			peer
				.get(HOST)
				.intercept({ path: ROWS, method: "GET" })
				.reply(200, {
					objects: facilities.rows.map((fields, index) => ({
						id: `row-${index}`,
						fixture_type: facilities.tag,
						fields,
					})),
					meta: { next: "more", offset: 0, total_count: 5_001 },
				});
			const answered = await refreshManagedLookupTable(
				EDITOR_LOOKUP,
				copy.tableId,
			);
			expect(
				(peer.getCallHistory()?.calls() ?? []).filter((call) =>
					call.fullUrl.includes("/api/fixture/v1/"),
				),
			).toHaveLength(1);
			return answered;
		});
		/* No sign-in grant rode the request, so the paged refresh that reads
		 * a table this size cannot start; nothing names a size as too large. */
		expect(outcome).toEqual({
			ok: false,
			reason: "needs-paged-refresh",
			message: managedTablePastInlineRead,
		});
		expect(await copyOf(copy)).toEqual(before);
	});

	it("takes the rows a later pass agrees on where a row was replaced between the first pass's pages, never the torn set", async () => {
		const { copy } = await seedApp();
		const row = (code: string, name: string) => ({
			id: `row-${code}`,
			fixture_type: facilities.tag,
			fields: { code, name },
		});
		/* The first pass reads North, then a page that HQ evaluated after North
		 * was deleted and East inserted: a set HQ never held. */
		const passes = [
			[[row("001", "North")], [row("003", "East")]],
			[[row("002", "South")], [row("003", "East")]],
			[[row("002", "South")], [row("003", "East")]],
		];
		const outcome = await withManagedPeer(async (peer) => {
			serveTableList(peer, DOMAIN, [facilities]);
			let pass = -1;
			peer
				.get(HOST)
				.intercept({
					path: (requested) => requested.startsWith(ROWS),
					method: "GET",
				})
				.reply((request) => {
					const offset = Number(
						new URL(request.path, HOST).searchParams.get("offset") ?? "0",
					);
					if (offset === 0) pass += 1;
					const pages = passes[Math.min(pass, passes.length - 1)] ?? [];
					return {
						statusCode: 200,
						data: JSON.stringify({
							objects: pages[offset] ?? [],
							meta: {
								next: offset === 0 ? "more" : null,
								offset,
								total_count: 2,
							},
						}),
					};
				})
				.times(6);
			return refreshManagedLookupTable(EDITOR_LOOKUP, copy.tableId);
		});
		expect(outcome).toMatchObject({ ok: true });
		const names = JSON.stringify((await copyOf(copy)).rows);
		expect(names).toContain("South");
		expect(names).toContain("East");
		expect(names).not.toContain("North");
	});

	const refusals: readonly [
		string,
		ServedTable | null,
		{ reason: string; message: string },
	][] = [
		[
			"a table gone",
			null,
			{ reason: "table-gone", message: managedTableGone("facilities", DOMAIN) },
		],
		[
			"a value past one inline copy, with no grant for the paged refresh",
			{ ...facilities, rows: [{ code: "001", name: "n".repeat(70_000) }] },
			{ reason: "needs-paged-refresh", message: managedTablePastInlineRead },
		],
		[
			"a character XML can't carry",
			{ ...facilities, rows: [{ code: "001", name: "North\u0002" }] },
			{
				reason: "unrepresentable-text",
				message: managedTableUnrepresentable("name"),
			},
		],
	];

	it.each(refusals)(
		"leaves the copy as it was for %s",
		async (_label, served, expected) => {
			const { copy } = await seedApp();
			const before = await copyOf(copy);
			const outcome = await withManagedPeer(async (peer) => {
				serveTableList(peer, DOMAIN, served === null ? [] : [served]);
				if (served !== null) serveRows(peer, DOMAIN, served);
				return refreshManagedLookupTable(EDITOR_LOOKUP, copy.tableId);
			});
			expect(outcome).toEqual({ ok: false, ...expected });
			expect(await copyOf(copy)).toEqual(before);
		},
	);

	it.each(["refresh", "hand-back"] as const)(
		"keeps the rows after the source removes the last column during %s",
		async (mode) => {
			const { copy } = await seedApp();
			if (mode === "hand-back") {
				const taken = await manageAsReviewed(ADMIN_LOOKUP, copy.tableId);
				if (!taken.ok) throw new Error(taken.message);
			}
			const before = await copyOf(copy);
			const bare = { ...facilities, fields: [], rows: [{}, {}, {}] };
			const outcome = await withManagedPeer(async (peer) => {
				serveTableList(peer, DOMAIN, [bare]);
				serveRows(peer, DOMAIN, bare);
				return mode === "hand-back"
					? handBackAsReviewed(ADMIN_LOOKUP, copy.tableId)
					: refreshManagedLookupTable(EDITOR_LOOKUP, copy.tableId);
			});
			expect(outcome).toMatchObject({ ok: true });
			const after = await copyOf(copy);
			expect(after.hq?.managedBy).toBe("commcare-hq");
			expect(after.hq?.remoteId).toBe(before.hq?.remoteId);
			expect(after.rows).toEqual([{}, {}, {}]);
		},
	);

	/** CommCare HQ's first page of `facilities`' rows, naming more rows than one inline read takes. */
	function servePastInlineRead(peer: MockAgent) {
		serveTableList(peer, DOMAIN, [facilities]);
		peer
			.get(HOST)
			.intercept({ path: ROWS, method: "GET" })
			.reply(200, {
				objects: facilities.rows.map((fields, index) => ({
					id: `row-${index}`,
					fixture_type: facilities.tag,
					fields,
				})),
				meta: { next: "more", offset: 0, total_count: 5_001 },
			});
	}

	it("leaves the table in Nova when an internal caller has no grant for a paged hand-back", async () => {
		const { copy } = await seedApp();
		const taken = await manageAsReviewed(ADMIN_LOOKUP, copy.tableId);
		if (!taken.ok) throw new Error(taken.message);
		const before = await copyOf(copy);
		const outcome = await withManagedPeer(async (peer) => {
			servePastInlineRead(peer);
			return handBackAsReviewed(ADMIN_LOOKUP, copy.tableId);
		});
		expect(outcome).toEqual({
			ok: false,
			reason: "unsupported",
			message: managedHandBackPastInlineRead,
		});
		expect(await copyOf(copy)).toEqual(before);
	});

	it("makes a paused hand-back cancellable by its signing-in administrator", async () => {
		const { copy } = await seedApp();
		expect(await manageAsReviewed(ADMIN_LOOKUP, copy.tableId)).toMatchObject({
			ok: true,
		});
		const before = await getLookupTable(EDITOR_LOOKUP, copy.tableId);
		const access = {
			scope: ADMIN_LOOKUP,
			tableId: copy.tableId,
			grant: await publishSession(ADMIN),
		};
		await withManagedPeer(async (peer) => {
			servePastInlineRead(peer);
			serveTableList(peer, DOMAIN, [facilities]);
			peer
				.get(HOST)
				.intercept({
					path: `/a/${DOMAIN}/phone/restore/?overwrite_cache=true`,
				})
				.reply(403, "The restore permission changed.");
			expect(
				await letHqManageLookupTable(
					ADMIN_LOOKUP,
					copy.tableId,
					await reviewDigestOf(copy.tableId),
					access.grant,
				),
			).toMatchObject({ ok: false, reason: "unavailable" });
		});
		const pending = await readHandBackInventoryStatus(access);
		expect(pending).toMatchObject({ rowsRead: 0 });
		if (!pending) throw new Error("The interrupted read was not retained.");
		const other = {
			...access,
			scope: { ...EDITOR_LOOKUP, role: "owner" },
			grant: await publishSession(PUBLISHER),
		};
		expect(await readHandBackInventoryStatus(other)).toBeNull();
		await cancelInventory(other, pending.generationId, true);
		expect(await readHandBackInventoryStatus(access)).toEqual(pending);
		await cancelInventory(access, pending.generationId, true);
		expect(await readHandBackInventoryStatus(access)).toBeNull();
		expect(await getLookupTable(EDITOR_LOOKUP, copy.tableId)).toEqual(before);
	});

	it("returns a large table to HQ with original row identities only after both staged reads", async () => {
		const { copy } = await seedApp();
		expect(await manageAsReviewed(ADMIN_LOOKUP, copy.tableId)).toMatchObject({
			ok: true,
		});
		const before = await getLookupTable(EDITOR_LOOKUP, copy.tableId);
		const expanded = {
			...facilities,
			rows: [
				...facilities.rows,
				...Array.from({ length: 4999 }, (_, i) => ({
					code: String(i + 3),
					name: `Facility ${i + 3}`,
				})),
			],
		};
		const rows = hqRowsOf(expanded);
		const grant = await publishSession(ADMIN);
		await withManagedPeer(async (peer) => {
			const hq = peer.get(HOST);
			const api = `/a/${DOMAIN}/api`;
			serveTableList(peer, DOMAIN, [expanded], HOST, true);
			const seen = new Map<string, number>();
			const pageLimit = 1000;
			hq.intercept({
				path: (path) => path === ROWS || path.startsWith(`${ROWS}&offset=`),
			})
				.reply(({ path }) => {
					const offset = Number(
						new URL(path, HOST).searchParams.get("offset") ?? 0,
					);
					const page = rows.slice(offset, offset + pageLimit);
					return {
						statusCode: 200,
						data: {
							meta: {
								offset,
								next: offset + page.length < rows.length ? "more" : null,
								total_count: rows.length,
							},
							objects: page.map(({ id, fields }) => ({
								id,
								fields,
								fixture_type: expanded.tag,
							})),
						},
					};
				})
				.persist();
			hq.intercept({ path: `${api}/lookup_table/v1/${expanded.id}/` })
				.reply(200, {
					id: expanded.id,
					tag: expanded.tag,
					is_global: true,
					item_attributes: [],
					fields: servedLookupFieldDeclarations(expanded),
				})
				.persist();
			const byId = new Map(
				rows.map((row, index) => [row.id, [row.fields, index] as const]),
			);
			hq.intercept({
				path: (path) => path.startsWith(`${api}/lookup_table_item/v1/`),
			})
				.reply(({ path }) => {
					const id = path.split("/").at(-2) ?? "";
					const entry = byId.get(id);
					if (!entry)
						throw new Error("The requested native row does not exist.");
					seen.set(id, (seen.get(id) ?? 0) + 1);
					const [fields, sortKey] = entry;
					return {
						statusCode: 200,
						data: {
							id,
							data_type_id: expanded.id,
							sort_key: sortKey,
							item_attributes: {},
							fields: Object.fromEntries(
								Object.entries(fields).map(([field, value]) => [
									field,
									{ field_list: [{ field_value: value, properties: {} }] },
								]),
							),
						},
					};
				})
				.persist();
			const restore = (cursor: string, includeFixture: boolean) =>
				`<OpenRosaResponse xmlns="http://openrosa.org/http/response"><message nature="ota_restore_success"/><Sync xmlns="http://commcarehq.org/sync"><restore_id>${cursor}</restore_id></Sync><Registration xmlns="http://openrosa.org/user/registration"><username>account</username><uuid>editor-id</uuid><user_data><data key="commcare_user_type">web</data><data key="commcare_project">${DOMAIN}</data></user_data></Registration><fixture id="user-groups" user_id="editor-id"><groups/></fixture>${includeFixture ? `<fixture id="item-list:facilities" user_id="editor-id"><facilities_list>${rows.map(({ fields }) => `<facilities><code>${fields.code}</code><name>${fields.name}</name></facilities>`).join("")}</facilities_list></fixture>` : ""}</OpenRosaResponse>`;
			const full = `/a/${DOMAIN}/phone/restore/?overwrite_cache=true`;
			hq.intercept({ path: full }).reply(200, restore("from-hq", true));
			hq.intercept({ path: `${full}&since=from-hq` }).reply(
				200,
				restore("still-hq", false),
			);
			const outcome = await letHqManageLookupTable(
				ADMIN_LOOKUP,
				copy.tableId,
				await reviewDigestOf(copy.tableId),
				grant,
			);
			expect(outcome).toMatchObject({
				ok: true,
				table: { hq: { managedBy: "commcare-hq" } },
			});
			expect(seen.size).toBe(5001);
			expect(new Set(seen.values())).toEqual(new Set([2]));
		});
		const held = await h
			.db()
			.selectFrom("lookup_tables")
			.select(["active_generation_id", "hq_taken_over_at", "row_count"])
			.where("id", "=", copy.tableId)
			.executeTakeFirstOrThrow();
		expect(held.row_count).toBe(5001);
		expect(held.hq_taken_over_at).toBeNull();
		expect(held.active_generation_id).toEqual(expect.any(String));
		const { rows: kept } = await sql<{
			row_id: string;
			source_id: string;
		}>`SELECT row_id, source_id FROM lookup_generation_rows
			WHERE table_id=${copy.tableId} AND generation_id=${held.active_generation_id}
			ORDER BY ordinal LIMIT 2`.execute(h.db());
		expect(kept).toEqual(
			before.rows.map(({ id }, i) => ({ row_id: id, source_id: rows[i].id })),
		);
	}, 180_000);

	it("refuses a takeover of a copy whose table grew past one inline read by sending the person to refresh it first", async () => {
		const { copy } = await seedApp();
		const before = await copyOf(copy);
		const outcome = await withManagedPeer(async (peer) => {
			servePastInlineRead(peer);
			return manageLookupTableInNova(
				ADMIN_LOOKUP,
				copy.tableId,
				await reviewDigestOf(copy.tableId),
			);
		});
		expect(outcome).toEqual({
			ok: false,
			reason: "needs-paged-refresh",
			message: managedTakeOverPastInlineRead,
		});
		expect(await copyOf(copy)).toEqual(before);
	});

	it("answers a table removed while CommCare HQ was read as not there", async () => {
		// No app reads this copy, so a person may remove it at any moment.
		await members();
		const copy = await makeManagedCopy(h, EDITOR_LOOKUP, facilities, TARGET);
		const outcome = await withManagedPeer(async (peer) => {
			peer
				.get(HOST)
				.intercept({
					path: TABLES,
					method: "GET",
					headers: { authorization: "ApiKey account:fixture-key" },
				})
				.reply(async () => {
					await h
						.db()
						.deleteFrom("lookup_tables")
						.where("id", "=", copy.tableId)
						.execute();
					return {
						statusCode: 200,
						data: JSON.stringify({
							meta: { next: null },
							objects: [
								{
									id: facilities.id,
									tag: facilities.tag,
									is_global: true,
									fields: facilities.fields.map((field) => ({
										field_name: field,
										properties: [],
									})),
								},
							],
						}),
					};
				});
			serveRows(peer, DOMAIN, facilities);
			return refreshManagedLookupTable(EDITOR_LOOKUP, copy.tableId);
		});
		expect(outcome).toEqual({
			ok: false,
			reason: "not-found",
			message: LOOKUP_TABLE_NOT_FOUND,
		});
	});

	it("cannot read where CommCare HQ refuses the rows", async () => {
		const { copy } = await seedApp();
		const outcome = await withManagedPeer(async (peer) => {
			serveTableList(peer, DOMAIN, [facilities]);
			refuseRows(peer, DOMAIN, facilities, 403);
			return refreshManagedLookupTable(EDITOR_LOOKUP, copy.tableId);
		});
		expect(outcome).toEqual({
			ok: false,
			reason: "cannot-read",
			message: cannotReadManagedTables(DOMAIN),
		});
	});

	it("cannot read with a connection on another server, and asks for one where there is none", async () => {
		const { copy } = await seedApp();
		await h
			.db()
			.updateTable("user_settings")
			.set({ commcare_server: "eu" })
			.where("user_id", "=", PUBLISHER)
			.execute();
		expect(
			await withManagedPeer(() =>
				refreshManagedLookupTable(EDITOR_LOOKUP, copy.tableId),
			),
		).toEqual({
			ok: false,
			reason: "cannot-read",
			message: cannotReadManagedTables(DOMAIN),
		});
		await h
			.db()
			.deleteFrom("user_settings")
			.where("user_id", "=", PUBLISHER)
			.execute();
		expect(
			await withManagedPeer(() =>
				refreshManagedLookupTable(EDITOR_LOOKUP, copy.tableId),
			),
		).toEqual({
			ok: false,
			reason: "not-connected",
			message: CONNECT_TO_REFRESH_TABLE,
		});
	});
});

describe("a change of who manages a table, and Refresh, against what moved while CommCare HQ was read", () => {
	const handedBackRows: ServedTable = {
		...facilities,
		rows: [{ code: "009", name: "Only row" }],
	};

	/** The app's table, taken over by the admin, so a hand-back would replace it. */
	async function takenOver(): Promise<ManagedCopy> {
		const { copy } = await seedApp();
		const taken = await manageAsReviewed(ADMIN_LOOKUP, copy.tableId);
		if (!taken.ok) throw new Error(taken.message);
		return copy;
	}

	/** The hand-back the admin confirmed, with `during` landing while CommCare HQ's rows are read. */
	async function handBackWhile(
		copy: ManagedCopy,
		during: () => Promise<void>,
	): Promise<ManagedTableOutcome> {
		const digest = await reviewDigestOf(copy.tableId);
		return withManagedPeer(async (peer) => {
			serveTableList(peer, DOMAIN, [handedBackRows]);
			serveRows(peer, DOMAIN, handedBackRows, HOST, during);
			return letHqManageLookupTable(ADMIN_LOOKUP, copy.tableId, digest);
		});
	}

	it("refuses a hand-back by an admin made an editor during the read, leaving the table as it was", async () => {
		const copy = await takenOver();
		const before = await getLookupTable(EDITOR_LOOKUP, copy.tableId);
		const outcome = await handBackWhile(copy, () =>
			h.seedProjectMember(ADMIN, PROJECT, "editor"),
		);
		expect(outcome).toEqual({
			ok: false,
			reason: "not-permitted",
			message: MANAGEMENT_NEEDS_ADMIN,
		});
		expect(await getLookupTable(EDITOR_LOOKUP, copy.tableId)).toEqual(before);
	});

	it("finds nothing to hand back for an admin removed from the Project during the read", async () => {
		const copy = await takenOver();
		const before = await getLookupTable(EDITOR_LOOKUP, copy.tableId);
		const outcome = await handBackWhile(copy, async () => {
			await sql`DELETE FROM auth_member WHERE "userId" = ${ADMIN}`.execute(
				h.db(),
			);
		});
		expect(outcome).toEqual({
			ok: false,
			reason: "not-found",
			message: LOOKUP_TABLE_NOT_FOUND,
		});
		expect(await getLookupTable(EDITOR_LOOKUP, copy.tableId)).toEqual(before);
	});

	it("keeps a collaborator's row edit made during the read, and says the table changed while the admin was deciding", async () => {
		const copy = await takenOver();
		const loaded = await getLookupTable(EDITOR_LOOKUP, copy.tableId);
		const edited = { [copy.columns.code]: "001", [copy.columns.name]: "Kept" };
		const outcome = await handBackWhile(copy, async () => {
			await updateLookupRow(EDITOR_LOOKUP, {
				tableId: copy.tableId,
				expectedTableRevision: loaded.tableRevision,
				rowId: loaded.rows[0].id,
				values: edited,
			});
		});
		expect(outcome).toEqual({
			ok: false,
			reason: "review-moved",
			message: MANAGEMENT_REVIEW_MOVED,
		});
		const after = await getLookupTable(EDITOR_LOOKUP, copy.tableId);
		expect(after.rows[0].values).toEqual(edited);
		expect(after.hq?.managedBy).toBe("nova");
	});

	it("reads nothing of CommCare HQ for a confirmation over apps that no longer read the table alone", async () => {
		const copy = await takenOver();
		const digest = await reviewDigestOf(copy.tableId);
		const second = await h.seedApp({ id: "stock-app", project_id: PROJECT });
		await h
			.db()
			.insertInto("lookup_table_references")
			.values({ project_id: PROJECT, table_id: copy.tableId, app_id: second })
			.execute();
		const before = await getLookupTable(EDITOR_LOOKUP, copy.tableId);
		await withManagedPeer(async (peer) => {
			expect(
				await letHqManageLookupTable(ADMIN_LOOKUP, copy.tableId, digest),
			).toEqual({
				ok: false,
				reason: "review-moved",
				message: MANAGEMENT_REVIEW_MOVED,
			});
			expect(
				await manageLookupTableInNova(ADMIN_LOOKUP, copy.tableId, digest),
			).toMatchObject({ ok: false, reason: "review-moved" });
			expect(publishRequests(peer)).toEqual([]);
		});
		expect(await getLookupTable(EDITOR_LOOKUP, copy.tableId)).toEqual(before);
	});

	it("finds nothing to refresh for an editor removed from the Project during the read", async () => {
		const { copy } = await seedApp();
		const before = await copyOf(copy);
		const outcome = await withManagedPeer(async (peer) => {
			serveTableList(peer, DOMAIN, [handedBackRows]);
			serveRows(peer, DOMAIN, handedBackRows, HOST, async () => {
				await sql`DELETE FROM auth_member WHERE "userId" = ${PUBLISHER}`.execute(
					h.db(),
				);
			});
			return refreshManagedLookupTable(EDITOR_LOOKUP, copy.tableId);
		});
		expect(outcome).toEqual({
			ok: false,
			reason: "not-found",
			message: LOOKUP_TABLE_NOT_FOUND,
		});
		expect(await copyOf(copy)).toEqual(before);
	});
});
