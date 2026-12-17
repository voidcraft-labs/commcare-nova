/** Real SDK dispatch through private work, migrated authorization and publication. */
import type { Client } from "@modelcontextprotocol/client";
import { sql } from "kysely";
import { expect, it, vi } from "vitest";
import { testUuid as profileUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	type FieldSpec,
	f,
} from "@/lib/__tests__/docHelpers";
import { beginWork, getWorkSnapshot } from "@/lib/agent/authoring/session";
import { readCheckpointReceipt } from "@/lib/agent/change-set/commit";
import { canonicalJsonDigest } from "@/lib/agent/change-set/digest";
import {
	beginSessionChangeSet,
	loadChangeSetSteps,
	lookupStageRequest,
} from "@/lib/agent/change-set/store";
import { parseWorkRevision } from "@/lib/agent/change-set/workRevision";
import { ChangeSetMutationWorkspace } from "@/lib/agent/change-set/workspace";
import {
	readToolLookupCatalog,
	readToolLookupDefinitions,
} from "@/lib/agent/lookupContext";
import { buildAppStateMessage } from "@/lib/agent/prompts";
import { SHARED_TOOL_REGISTRY } from "@/lib/agent/sharedToolRegistry";
import { withProjectContext } from "@/lib/case-store";
import { getCaseStoreDatabase } from "@/lib/case-store/postgres/connection";
import { placementsToHold } from "@/lib/commcare/placementHolds";
import { setupAppStateTestDb } from "@/lib/db/__tests__/appStateTestDb";
import {
	prepareGenesisCandidate,
	writePreparedGenesisInTransaction,
} from "@/lib/db/appGenesis";
import { loadApp } from "@/lib/db/apps";
import { diffDocsToMutations } from "@/lib/doc/diffDocsToMutations";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import { appliedBatch } from "@/lib/doc/mutations";
import { emptyBlueprintDoc } from "@/lib/doc/scaffolds";
import type {
	BlueprintDoc,
	CaseOperationWrite,
	PersistableDoc,
} from "@/lib/domain";
import {
	formField,
	literal,
	matchAll,
	tableLookup,
	term,
} from "@/lib/domain/expression/builders";
import { proseText } from "@/lib/domain/prose";
import { log } from "@/lib/logger";
import { createLookupTable } from "@/lib/lookup/service";
import { sectionEntryDoc } from "@/lib/preview/engine/__tests__/fixtures/sectionEntry";
import { registerSharedTool } from "../adapters/sharedToolAdapter";
import { MAX_RESULT_SIZE_CHARS } from "../resultSize";
import { SCOPES } from "../scopes";
import { registerGetApp } from "../tools/getApp";
import { registerWorkTools } from "../tools/work";
import type { ToolContext } from "../types";
import { withMcpClient } from "./client";
import { promptDoc } from "./promptFixtures";
import { resultContentText, resultText } from "./resultText";

const h = setupAppStateTestDb("mcp_shared_", { authSchema: "migrated" });
const ACTOR = "editor";
const PROJECT = "shared";
const context = {
	userId: ACTOR,
	scopes: ["nova.read", "nova.write"],
	authKind: "oauth" as const,
};
function registerFor(
	context: ToolContext,
): Parameters<typeof withMcpClient>[0] {
	return (server) => {
		registerWorkTools(server, context);
		for (const entry of SHARED_TOOL_REGISTRY)
			registerSharedTool(server, entry, context);
	};
}
const register = registerFor(context);
async function seedCanonical(doc: BlueprintDoc) {
	await h.seedProjectMember("creator", PROJECT, "owner");
	const candidate = prepareGenesisCandidate({
		appId: doc.appId,
		projectId: PROJECT,
		mutations: diffDocsToMutations(emptyBlueprintDoc(doc.appId), doc),
	});
	await h.withTransaction((tx) =>
		writePreparedGenesisInTransaction(tx, {
			candidate,
			actorUserId: "creator",
			runId: crypto.randomUUID(),
			status: "complete",
		}),
	);
	await h.seedProjectMember(ACTOR, PROJECT, "editor");
	return doc;
}
async function seed() {
	return seedCanonical(promptDoc());
}
async function call(
	client: Client,
	name: string,
	input: Record<string, unknown>,
) {
	const result = await client.callTool({ name, arguments: input });
	if (result.isError) {
		const cause = vi.mocked(log.error).mock.calls.at(-1)?.[1];
		if (cause instanceof Error) throw cause;
	}
	expect(result.isError, resultContentText(result)).not.toBe(true);
	return JSON.parse(resultContentText(result));
}
async function begin(client: Client, appId?: string) {
	return call(client, "begin_work", {
		request_id: crypto.randomUUID(),
		...(appId
			? { app_id: appId }
			: { new_app: { name: "Clinic intake", project_id: PROJECT } }),
	});
}
async function save(client: Client, workId: string) {
	const work = await call(client, "get_work", { work_id: workId });
	return call(client, "save_work", {
		work_id: workId,
		expected_revision: work.revision,
		request_id: crypto.randomUUID(),
	});
}
async function changes(appId: string, includeBaseline = false) {
	let query = h
		.db()
		.selectFrom("app_changes")
		.selectAll()
		.where("app_id", "=", appId);
	if (!includeBaseline) query = query.where("kind", "!=", "fold-baseline");
	return query.orderBy("seq").execute();
}

it("constructs a new app through separate module, form and question calls, then publishes once", async () => {
	await h.seedProjectMember(ACTOR, PROJECT, "editor");
	await withMcpClient(register, async (client) => {
		const tools = await client.listTools();
		expect(tools.tools.some((tool) => tool.name === "create_app")).toBe(false);
		const opened = await begin(client);
		const work_id = opened.work_id;
		expect(await h.db().selectFrom("apps").selectAll().execute()).toEqual([]);
		const module = await call(client, "create_module", {
			work_id,
			request_id: "module",
			name: "Intake",
		});
		expect(module).toMatchObject({ ok: true, saved: false, work_id });
		const form = await call(client, "create_form", {
			work_id,
			request_id: "form",
			moduleUuid: module.moduleUuid,
			name: "Patient intake",
			type: "survey",
		});
		const incomplete = await save(client, work_id);
		expect(incomplete.success).toBe(false);
		expect(await h.db().selectFrom("apps").selectAll().execute()).toEqual([]);
		const fieldArgs = {
			work_id,
			request_id: "question",
			moduleUuid: module.moduleUuid,
			formUuid: form.formUuid,
			fields: [{ id: "name", kind: "text", label: "Patient name" }],
		};
		const fields = await call(client, "add_fields", fieldArgs);
		expect(await call(client, "add_fields", fieldArgs)).toEqual(fields);
		const privateForm = await call(client, "get_form", {
			work_id,
			moduleUuid: module.moduleUuid,
			formUuid: form.formUuid,
		});
		expect(privateForm.form.fields).toHaveLength(1);
		const status = await call(client, "get_work", { work_id });
		const saveArgs = {
			work_id,
			request_id: "birth",
			expected_revision: status.revision,
		};
		const saved = await call(client, "save_work", saveArgs);
		expect(saved.success).toBe(true);
		expect(await call(client, "save_work", saveArgs)).toEqual(saved);
		const apps = await h.db().selectFrom("apps").selectAll().execute();
		expect(apps).toHaveLength(1);
		const app = await loadApp(apps[0].id);
		expect(app?.blueprint.fields[fields.fields[0].uuid]).toMatchObject({
			id: "name",
			label: proseText("Patient name"),
		});
		expect(await changes(apps[0].id, true)).toHaveLength(1);
		expect(await call(client, "get_work", { work_id })).toMatchObject({
			app_id: apps[0].id,
			pending_changes: 0,
		});
	});
});

it("keeps edits private and reads either version explicitly", async () => {
	const doc = await seed();
	const moduleUuid = doc.moduleOrder[0];
	const formUuid = doc.formOrder[moduleUuid][0];
	await withMcpClient(register, async (client) => {
		const { work_id } = await begin(client, doc.appId);
		const address = { moduleUuid, formUuid };
		const result = await call(client, "add_fields", {
			work_id,
			request_id: "add",
			...address,
			fields: [{ id: "note", kind: "text", label: "Note" }],
		});
		expect(result.saved).toBe(false);
		expect(
			(await call(client, "get_form", { app_id: doc.appId, ...address })).form
				.fields,
		).toHaveLength(1);
		expect(
			(await call(client, "get_form", { work_id, ...address })).form.fields,
		).toHaveLength(2);
		expect(await changes(doc.appId)).toEqual([]);
		expect((await save(client, work_id)).success).toBe(true);
		expect(
			(await loadApp(doc.appId))?.blueprint.fieldOrder[formUuid],
		).toHaveLength(2);
		expect(await changes(doc.appId)).toHaveLength(1);
	});
});

it("reauthorizes work and exact retries after membership loss", async () => {
	const doc = await seed();
	await withMcpClient(register, async (client) => {
		const { work_id } = await begin(client, doc.appId);
		const args = { work_id, request_id: "module", name: "Pending" };
		await call(client, "create_module", args);
		await sql`DELETE FROM auth_member WHERE "userId" = ${ACTOR}`.execute(
			h.db(),
		);
		for (const [name, input] of [
			["create_module", args],
			["get_work", { work_id }],
		] as const) {
			const result = await client.callTool({ name, arguments: input });
			expect(result.isError).toBe(true);
			expect(JSON.parse(resultContentText(result)).error_type).toBe(
				"not_found",
			);
		}
		expect(await changes(doc.appId)).toEqual([]);
	});
});

it("discards only the requested candidate and retains exact prior receipts", async () => {
	const doc = await seed();
	await withMcpClient(register, async (client) => {
		const { work_id } = await begin(client, doc.appId);
		const original = await call(client, "create_module", {
			work_id,
			request_id: "first",
			name: "First",
		});
		const status = await call(client, "get_work", { work_id });
		const args = {
			work_id,
			request_id: "discard",
			expected_revision: status.revision,
		};
		const discarded = await call(client, "discard_work", args);
		await call(client, "create_module", {
			work_id,
			request_id: "second",
			name: "Second",
		});
		expect(await call(client, "discard_work", args)).toEqual(discarded);
		expect(
			await call(client, "create_module", {
				work_id,
				request_id: "first",
				name: "First",
			}),
		).toEqual(original);
		const current = await call(client, "get_work", { work_id });
		expect(current.pending_changes).toBeGreaterThan(0);
		expect(
			current.app.modules.some(
				(module: { name: string }) => module.name === "Second",
			),
		).toBe(true);
		expect(
			current.app.modules.some(
				(module: { name: string }) => module.name === "First",
			),
		).toBe(false);
		expect(await changes(doc.appId)).toEqual([]);
	});
});

it("preserves nested refinements after transport admission without advancing private work", async () => {
	const doc = await seed();
	await withMcpClient(register, async (client) => {
		const { work_id } = await begin(client, doc.appId);
		const before = await call(client, "get_work", { work_id });
		const result = await client.callTool({
			name: "configure_connect",
			// Each role once is a refinement the transport's schema can't state.
			arguments: {
				work_id,
				request_id: "invalid-connect",
				roles: ["learn", "learn"],
			},
		});
		expect(result.isError).toBe(true);
		expect(JSON.parse(resultContentText(result))).toMatchObject({
			error_type: "invalid_input",
			message: expect.stringMatching(/each Connect role once/i),
		});
		const after = await call(client, "get_work", { work_id });
		expect(after.pending_changes).toBe(before.pending_changes);
		expect(after.app).toEqual(before.app);
		expect(await changes(doc.appId)).toEqual([]);
	});
});

it("requires a clean checkpoint for organization rows and applies their effects immediately", async () => {
	const doc = await seed();
	await withMcpClient(register, async (client) => {
		const { work_id } = await begin(client, doc.appId);
		await call(client, "add_organization_levels", {
			work_id,
			request_id: "levels",
			levels: [
				{
					code: "district",
					name: "District",
					caseFlow: { workers: "none", ownsCases: false },
					addressBook: { reach: "own-branch" },
				},
			],
		});
		const organization = await call(client, "get_organization", { work_id });
		const early = await client.callTool({
			name: "create_location",
			arguments: {
				work_id,
				request_id: "early-place",
				name: "North",
				levelUuid: "District",
				expectedRevision: organization.revision,
			},
		});
		expect(early.isError).toBe(true);
		expect((await save(client, work_id)).success).toBe(true);
		const ready = await call(client, "get_organization", { work_id });
		const placeArgs = {
			work_id,
			request_id: "place",
			name: "North",
			levelUuid: "District",
			expectedRevision: ready.revision,
		};
		const placed = await call(client, "create_location", placeArgs);
		const canonical = await call(client, "get_organization", {
			app_id: doc.appId,
		});
		expect(canonical.locations).toEqual(
			expect.arrayContaining([expect.objectContaining({ name: "North" })]),
		);
		expect((await call(client, "get_work", { work_id })).pending_changes).toBe(
			0,
		);
		await call(client, "create_module", {
			work_id,
			request_id: "later-app-edit",
			name: "Pending",
		});
		const pending = await call(client, "get_work", { work_id });
		expect(await call(client, "create_location", placeArgs)).toEqual(placed);
		const collision = await client.callTool({
			name: "create_module",
			arguments: { work_id, request_id: "place", name: "Collision" },
		});
		expect(collision.isError).toBe(true);
		expect(JSON.parse(resultContentText(collision))).toMatchObject({
			error_type: "invalid_input",
		});
		expect((await call(client, "get_work", { work_id })).revision).toBe(
			pending.revision,
		);
	});
});

it("does not expose another member's pending work through reads or discovery", async () => {
	const doc = await seed();
	await h.seedProjectMember("colleague", PROJECT, "editor");
	const work = await withMcpClient(register, (client) =>
		begin(client, doc.appId),
	);
	await withMcpClient(
		(server) => registerWorkTools(server, { ...context, userId: "colleague" }),
		async (client) => {
			const result = await client.callTool({
				name: "get_work",
				arguments: { work_id: work.work_id },
			});
			expect(result.isError).toBe(true);
			expect(JSON.parse(resultContentText(result)).error_type).toBe(
				"not_found",
			);
			expect(await call(client, "list_work", { project_id: PROJECT })).toEqual({
				work: [],
			});
		},
	);
});

it("asks for conversion consent, leaves case data untouched while staged, and reports parking at save", async () => {
	const doc = buildDoc({
		appId: "conversion-app",
		appName: "Patient measurements",
		caseTypes: [
			{
				name: "patient",
				properties: [
					{ name: "case_name", label: "Name", data_type: "text" },
					{ name: "weight", label: "Weight", data_type: "decimal" },
					{ name: "unused", label: "Unused", data_type: "text" },
				],
			},
		],
		modules: [
			{
				name: "Patients",
				caseType: "patient",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						name: "Register",
						type: "registration",
						fields: [
							f({
								kind: "text",
								id: "patient_name",
								caseWrite: { caseType: "patient", property: "case_name" },
							}),
							f({
								kind: "decimal",
								id: "weight",
								caseWrite: { caseType: "patient", property: "weight" },
							}),
						],
					},
				],
			},
		],
	});
	await seedCanonical(doc);
	const store = await withProjectContext(PROJECT, ACTOR, ACTOR);
	await store.insert({
		appId: doc.appId,
		row: {
			case_id: "patient",
			case_type: "patient",
			case_name: "Patient",
			modified_on: new Date("2026-04-01T00:00:00Z"),
			properties: { weight: 1.5 },
		},
	});
	const db = await getCaseStoreDatabase();
	const beforeApp = await loadApp(doc.appId);
	const beforeCases = await db.selectFrom("cases").selectAll().execute();
	const moduleUuid = doc.moduleOrder[0];
	const formUuid = doc.formOrder[moduleUuid][0];
	const fieldUuid = doc.fieldOrder[formUuid][1];
	const args = {
		moduleUuid,
		formUuid,
		fieldUuid,
		updates: { kind: "int" },
	};
	await withMcpClient(register, async (client) => {
		const { work_id } = await begin(client, doc.appId);
		const consent = JSON.parse(
			resultText(
				await client.callTool({
					name: "edit_field",
					arguments: { ...args, work_id, request_id: "impact" },
				}),
			),
		);
		expect(consent).toMatchObject({
			needsConfirmation: {
				caseType: "patient",
				newlyHeldCases: 1,
				consequence:
					"Values move to Data to review; affected cases are excluded until review.",
				recovery:
					"Review the values in Case data or revert the property conversion.",
				confirmation: { confirmConversion: true },
				property: "weight",
				fromType: "decimal",
				toType: "int",
				totalWithValue: 1,
				uncastable: 1,
				alreadyHeld: 0,
				samples: [1.5],
			},
		});
		expect(await loadApp(doc.appId)).toEqual(beforeApp);
		expect(await db.selectFrom("cases").selectAll().execute()).toEqual(
			beforeCases,
		);
		expect(
			await db.selectFrom("parked_case_values").selectAll().execute(),
		).toEqual([]);
		expect(await changes(doc.appId)).toEqual([]);
		const confirmed = JSON.parse(
			resultText(
				await client.callTool({
					name: "edit_field",
					arguments: {
						...args,
						work_id,
						request_id: "convert",
						confirmConversion: true,
					},
				}),
			),
		);
		expect(confirmed).toMatchObject({
			ok: true,
			field: { uuid: fieldUuid, kind: "int" },
		});
		expect(await loadApp(doc.appId)).toEqual(beforeApp);
		expect(await db.selectFrom("cases").selectAll().execute()).toEqual(
			beforeCases,
		);
		expect(
			await db.selectFrom("parked_case_values").selectAll().execute(),
		).toEqual([]);
		await call(client, "remove_case_properties", {
			work_id,
			request_id: "remove-unused",
			properties: [{ caseType: "patient", property: "unused" }],
		});
		const state = await call(client, "get_work", { work_id });
		const saveArgs = {
			work_id,
			request_id: "save-conversion",
			expected_revision: state.revision,
		};
		const beforeEntities = await h
			.db()
			.selectFrom("blueprint_entities")
			.selectAll()
			.where("app_id", "=", doc.appId)
			.orderBy("uuid")
			.execute();
		const beforeEvents = await h
			.db()
			.selectFrom("events")
			.selectAll()
			.where("app_id", "=", doc.appId)
			.orderBy("id")
			.execute();
		await sql`CREATE FUNCTION reject_mcp_checkpoint() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'private late checkpoint failure'; END $$`.execute(
			h.db(),
		);
		await sql`CREATE TRIGGER reject_mcp_checkpoint BEFORE INSERT ON authoring_checkpoints FOR EACH ROW EXECUTE FUNCTION reject_mcp_checkpoint()`.execute(
			h.db(),
		);
		const rejected = await client.callTool({
			name: "save_work",
			arguments: saveArgs,
		});
		expect(rejected.isError).toBe(true);
		expect(await loadApp(doc.appId)).toEqual(beforeApp);
		expect(
			await h
				.db()
				.selectFrom("blueprint_entities")
				.selectAll()
				.where("app_id", "=", doc.appId)
				.orderBy("uuid")
				.execute(),
		).toEqual(beforeEntities);
		expect(await db.selectFrom("cases").selectAll().execute()).toEqual(
			beforeCases,
		);
		expect(
			await db.selectFrom("parked_case_values").selectAll().execute(),
		).toEqual([]);
		expect(await changes(doc.appId)).toEqual([]);
		expect(
			await h
				.db()
				.selectFrom("events")
				.selectAll()
				.where("app_id", "=", doc.appId)
				.orderBy("id")
				.execute(),
		).toEqual(beforeEvents);
		expect((await call(client, "get_work", { work_id })).revision).toBe(
			state.revision,
		);
		await sql`DROP TRIGGER reject_mcp_checkpoint ON authoring_checkpoints`.execute(
			h.db(),
		);
		const saved = await call(client, "save_work", saveArgs);
		expect(saved).toMatchObject({
			success: true,
			dataReview: {
				values: 1,
				location: "Case data",
				reasons: [expect.any(String)],
				additionalReasons: 0,
			},
		});
		expect(confirmed).not.toHaveProperty("summary");
		// Recover the window after canonical commit and before the ordinary
		// session recorded its response. The checkpoint owns this consequence.
		await h
			.db()
			.updateTable("authoring_session_requests")
			.set({ result_json: null })
			.where("ordinary_session_id", "=", work_id)
			.where("request_id", "=", "save-conversion")
			.execute();
		expect(await call(client, "save_work", saveArgs)).toEqual(saved);
		expect((await loadApp(doc.appId))?.blueprint.fields[fieldUuid].kind).toBe(
			"int",
		);
		expect(
			await db
				.selectFrom("parked_case_values")
				.select([
					"case_id",
					"property",
					"original_value",
					"from_type",
					"to_type",
					"dismissed_at",
				])
				.execute(),
		).toEqual([
			{
				case_id: "patient",
				property: "weight",
				original_value: 1.5,
				from_type: "decimal",
				to_type: "int",
				dismissed_at: null,
			},
		]);
		expect(
			await db
				.selectFrom("cases")
				.select(["case_id", "case_name", "properties"])
				.execute(),
		).toEqual([{ case_id: "patient", case_name: "Patient", properties: {} }]);
		expect(await changes(doc.appId)).toHaveLength(1);
	});
});

it("runs a saved worker journey through work-scoped MCP calls and refuses pending candidates", async () => {
	const doc = await seed();
	const formUuid = doc.formOrder[doc.moduleOrder[0]][0];
	await withMcpClient(register, async (client) => {
		const { work_id } = await begin(client, doc.appId);
		await call(client, "add_fields", {
			work_id,
			request_id: "journey-field",
			formUuid,
			fields: [{ id: "notes", kind: "text", label: "Notes" }],
		});
		expect((await save(client, work_id)).success).toBe(true);
		const args = {
			work_id,
			request_id: "journey",
			purpose: "Inspect saved intake entry",
		};
		const journey = await call(client, "start_app_test", args);
		try {
			expect(journey.testId).toEqual(expect.any(String));
			expect(await call(client, "start_app_test", args)).toEqual(journey);
		} finally {
			await call(client, "continue_app_test", {
				work_id,
				request_id: "finish-journey",
				testId: journey.testId,
				expectedStep: journey.step,
				action: { kind: "finish" },
			});
		}
		await call(client, "create_module", {
			work_id,
			request_id: "pending-module",
			name: "Unfinished",
		});
		const refused = await client.callTool({
			name: "start_app_test",
			arguments: { ...args, request_id: "pending-journey" },
		});
		expect(refused.isError).toBe(true);
		expect(JSON.parse(resultContentText(refused))).toMatchObject({
			error_type: "invalid_input",
			message: expect.stringContaining("Save the current app changes"),
		});
	});
});

it("serves ordered journey actions with deferred section names and bounded retained evidence over the real MCP transport", async () => {
	const doc = await seedCanonical(sectionEntryDoc());
	await withMcpClient(register, async (client) => {
		const started = await call(client, "start_app_test", {
			app_id: doc.appId,
			request_id: "start",
			purpose: "Inspect selected assets",
		});
		const input = {
			app_id: doc.appId,
			request_id: "journey",
			testId: started.testId,
			expectedStep: 0,
			actions: [
				{ action: { kind: "menu", moduleUuid: "Visits" } },
				{ action: { kind: "form", formUuid: "Inspect" } },
				{ action: { kind: "section", sectionUuid: "second" } },
			],
		};
		const response = await call(client, "continue_app_test", input);
		expect(response).toMatchObject({
			step: 3,
			results: [
				{ step: 1 },
				{ step: 2 },
				{ step: 3, observation: { canSubmit: true } },
			],
		});
		expect(await call(client, "continue_app_test", input)).toEqual(response);
		const page = await call(client, "read_app_test", {
			app_id: doc.appId,
			testId: started.testId,
			limit: 2,
		});
		expect(page).toMatchObject({
			throughStep: 3,
			steps: [{ step: 0 }, { step: 1 }],
			nextCursor: { afterStep: 1, throughStep: 3 },
		});
		const rest = await call(client, "read_app_test", {
			app_id: doc.appId,
			testId: started.testId,
			...page.nextCursor,
		});
		expect(rest.steps).toMatchObject([{ step: 2 }, { step: 3 }]);
		await call(client, "continue_app_test", {
			app_id: doc.appId,
			request_id: "finish",
			testId: started.testId,
			expectedStep: 3,
			actions: [{ action: { kind: "finish" } }],
		});
	});
});

it.each(["oauth", "api-key"] as const)(
	"requires fresh Preview consent for %s reads, changes and committed-work replay",
	async (authKind) => {
		const doc = await seed();
		const allowed = {
			...context,
			authKind,
			scopes: [
				...context.scopes,
				SCOPES.previewSearchRead,
				SCOPES.previewSearchWrite,
			],
		};
		const selected = await withMcpClient(
			registerFor(allowed),
			async (client) => {
				const catalog = await call(client, "get_preview_search_settings", {
					app_id: doc.appId,
				});
				expect(catalog.profiles).toMatchObject([
					{ target: { kind: "local" }, revision: "0", caseListMap: null },
				]);
				const { work_id } = await begin(client, doc.appId);
				const input = {
					work_id,
					request_id: "confirmed-calendar",
					expectedRevision: "0",
					target: { kind: "local" },
					changes: {
						maximum: 500,
						timeZone: "Europe/Paris",
						caseListMap: true,
						propertyMatchers: { fuzzyProperties: [], ignoredText: [] },
					},
				};
				const receipt = await call(
					client,
					"set_preview_search_settings",
					input,
				);
				expect(receipt).toMatchObject({ ok: true, revision: "1" });
				expect(
					await call(client, "set_preview_search_settings", input),
				).toEqual(receipt);
				return input;
			},
		);
		await withMcpClient(
			registerFor({ ...context, authKind }),
			async (client) => {
				const denied = await client.callTool({
					name: "get_preview_search_settings",
					arguments: { app_id: doc.appId },
				});
				expect(denied.isError).toBe(true);
				expect(JSON.parse(resultContentText(denied))).toMatchObject({
					error_type: "scope_missing",
					required_scope: SCOPES.previewSearchRead,
				});
			},
		);
		await withMcpClient(
			registerFor({
				...context,
				authKind,
				scopes: [...context.scopes, SCOPES.previewSearchRead],
			}),
			async (client) => {
				const current = await call(client, "get_preview_search_settings", {
					app_id: doc.appId,
				});
				expect(current.profiles).toMatchObject([
					{ revision: "1", timeZone: "Europe/Paris", caseListMap: true },
				]);
				const replay = await client.callTool({
					name: "set_preview_search_settings",
					arguments: selected,
				});
				expect(replay.isError).toBe(true);
				expect(JSON.parse(resultContentText(replay))).toMatchObject({
					error_type: "scope_missing",
					required_scope: SCOPES.previewSearchWrite,
				});
			},
		);
	},
);

it("reads every destination and ordered rule through bounded MCP pages, and refuses a changed cursor", async () => {
	const doc = await seed();
	const names = Array.from(
		{ length: 14 },
		(_, i) => `clinic-${String(i).padStart(2, "0")}`,
	);
	const rules = Array.from({ length: 97 }, (_, i) => ({
		caseType: `${"\u0001".repeat(255)}p`,
		property: `${"\u0002".repeat(255)}q`,
		literal: "\u0003".repeat(251) + String(i).padStart(5, "0"),
	}));
	for (const domain of names) {
		await sql`INSERT INTO app_deployments (app_id,project_id,server,domain,state,created_by)
		VALUES (${doc.appId},${PROJECT},'eu',${domain},'uploaded',${ACTOR})`.execute(
			h.db(),
		);
	}
	const target = { kind: "destination", server: "eu", domain: names[12] };
	const values = {
		maximum: 1500,
		timeZone: "US/Eastern",
		propertyMatchers: {
			fuzzyProperties: [{ caseType: "person", property: "code", fuzzy: true }],
			ignoredText: rules,
		},
	};
	await sql`INSERT INTO preview_search_settings (project_id,server,domain,revision,settings)
		VALUES (${PROJECT},'eu',${target.domain},1,${JSON.stringify(values)}::jsonb)`.execute(
		h.db(),
	);
	await withMcpClient(
		registerFor({
			...context,
			scopes: [
				...context.scopes,
				SCOPES.previewSearchRead,
				SCOPES.previewSearchWrite,
			],
		}),
		async (client) => {
			const read = (args: Record<string, unknown>) =>
				call(client, "get_preview_search_settings", {
					app_id: doc.appId,
					...args,
				});
			const first = await read({});
			const second = await read({ cursor: first.nextCursor });
			expect(second.nextCursor).toBeNull();
			expect(
				[...first.profiles, ...second.profiles].map((p) => p.target.domain),
			).toEqual(names);
			let page = await read({ target });
			const firstCursor = page.nextCursor;
			const found: unknown[] = [];
			for (;;) {
				expect(JSON.stringify(page).length).toBeLessThan(MAX_RESULT_SIZE_CHARS);
				found.push(...page.rules);
				if (!page.nextCursor) break;
				page = await read({ target, cursor: page.nextCursor });
			}
			expect(found).toEqual([
				{
					list: "fuzzyProperties",
					index: 0,
					...values.propertyMatchers.fuzzyProperties[0],
				},
				...rules.map((r, index) => ({ list: "ignoredText", index, ...r })),
			]);
			const work = await begin(client, doc.appId);
			const result = await call(client, "set_preview_search_settings", {
				work_id: work.work_id,
				request_id: "one-setting",
				target,
				expectedRevision: "1",
				changes: { timeZone: "Europe/Paris" },
			});
			expect(result).toMatchObject({ ok: true, revision: "2" });
			expect(await read({ target, cursor: firstCursor })).toMatchObject({
				code: "restart",
			});
			expect(await read({ cursor: first.nextCursor })).toMatchObject({
				code: "restart",
			});
			const current = await read({ target });
			expect(current.profile).toMatchObject({
				revision: "2",
				timeZone: "Europe/Paris",
				matching: { fuzzyProperties: 1, ignoredText: rules.length },
			});
			const stored = await sql<{
				settings: unknown;
			}>`SELECT settings FROM preview_search_settings WHERE project_id=${PROJECT} AND server='eu' AND domain=${target.domain}`.execute(
				h.db(),
			);
			expect(stored.rows[0]?.settings).toEqual({
				...values,
				timeZone: "Europe/Paris",
			});
		},
	);
});

it("pages the entire admitted installation inventory through the shared read and keeps get_app and the SA prompt compact", async () => {
	const count = 13_108;
	const installations = Array.from({ length: count }, (_, i) => ({
		uuid: profileUuid(`large-install-${i}`),
		name: i === 0 ? 'Visit🩺"'.repeat(19_000) : `Team ${i}`,
		languages: ["eng"],
		requiresPracticeWorker: i % 2 === 0,
	}));
	const doc = editDoc(promptDoc(), (doc) => {
		doc.appSettings.installationProfiles = Object.fromEntries(
			installations.map((p) => [p.uuid, p]),
		);
	});
	await seedCanonical(doc);
	const prompt = JSON.stringify(buildAppStateMessage(doc));
	expect(prompt.length).toBeLessThan(20_000);
	expect(prompt).not.toContain("Team 13107");
	await withMcpClient(
		(server) => {
			register(server);
			registerGetApp(server, context);
		},
		async (client) => {
			const overview = await call(client, "get_app", { app_id: doc.appId });
			expect(overview.app.settings.installationProfiles).toEqual({ count });
			expect(JSON.stringify(overview).length).toBeLessThan(20_000);
			const recovered = new Map<
				string,
				{ uuid: string; name: string; languages: unknown[] }
			>();
			let cursor: string | null = null;
			let firstContinuation: string | null = null;
			let text = "",
				parts = 0;
			do {
				const result = await client.callTool({
					name: "get_languages",
					arguments: {
						app_id: doc.appId,
						installations: cursor ? { cursor } : {},
					},
				});
				expect(result.isError).not.toBe(true);
				expect(JSON.stringify(result).length).toBeLessThan(13_000);
				const data = JSON.parse(resultContentText(result));
				expect(data.total).toBe(count);
				for (const item of data.installations) {
					if ("part" in item) {
						expect(item.part).toBe(++parts);
						text += item.text;
						if (item.part < item.parts) continue;
						const whole = JSON.parse(text);
						recovered.set(whole.uuid, whole);
						text = "";
						parts = 0;
					} else recovered.set(item.uuid, item);
				}
				cursor = data.nextCursor;
				firstContinuation ??= cursor;
			} while (cursor);
			expect(recovered.size).toBe(count);
			for (const profile of installations)
				expect(recovered.get(profile.uuid)).toEqual({
					...profile,
					languages: [{ language: "eng" }],
				});
			const { work_id } = await begin(client, doc.appId);
			const tail = installations[count - 1];
			await call(client, "update_app", {
				work_id,
				request_id: "tail-profile",
				installation_profile: {
					operation: "update",
					uuid: tail.uuid,
					patch: { name: "Tail team", languages: [{ language: "eng" }] },
				},
			});
			expect(firstContinuation).toBeTruthy();
			const stale = await client.callTool({
				name: "get_languages",
				arguments: { work_id, installations: { cursor: firstContinuation } },
			});
			expect(resultContentText(stale)).toContain(
				"installations or the page changed",
			);
		},
	);
}, 180_000);

/** A published app with a write marked when reading a Save to Case block. */
function heldReservedDoc(
	held: CaseOperationWrite = {
		property: "status",
		reservedName: true,
		value: { kind: "term", term: { kind: "literal", value: "reviewed" } },
	},
	...fields: FieldSpec[]
): {
	readonly doc: BlueprintDoc;
	readonly moduleUuid: string;
	readonly formUuid: string;
	readonly operationUuid: string;
	readonly answer: string;
} {
	const answer = profileUuid("held-reserved-answer");
	const operationUuid = profileUuid("held-reserved-update");
	const built = buildDoc({
		appId: "held-reserved-app",
		caseTypes: [
			{
				name: "patient",
				properties: [
					{ name: "nickname", label: "Nickname", data_type: "text" },
				],
			},
		],
		modules: [
			{
				name: "Patients",
				caseType: "patient",
				caseListConfig: caseListConfig([
					{ field: "nickname", header: "Nickname" },
				]),
				forms: [
					{
						name: "Review",
						type: "followup",
						fields: [
							f({
								uuid: answer,
								kind: "text",
								id: "nickname",
								label: proseText("Nickname"),
							}),
							...fields,
						],
					},
				],
			},
		],
	});
	const moduleUuid = built.moduleOrder[0];
	const formUuid = built.formOrder[moduleUuid][0];
	const withUpdate = editDoc(built, (draft) => {
		draft.forms[formUuid].caseOperations?.push({
			uuid: operationUuid,
			id: "review",
			action: "update",
			caseType: "patient",
			target: { kind: "session" },
			writes: [
				{
					property: "nickname",
					value: { kind: "term", term: { kind: "field", uuid: answer } },
				},
				held,
			],
		});
	});
	const holds = placementsToHold(withUpdate);
	const doc = appliedBatch(withUpdate, [
		{ kind: "holdPlacements", holds: structuredClone([...holds]) },
	]).doc;
	return { doc, moduleUuid, formUuid, operationUuid, answer };
}

async function visitTable() {
	await h.seedProjectMember("creator", PROJECT, "owner");
	return createLookupTable(
		{ actorId: "creator", projectId: PROJECT, role: "owner" },
		{
			name: "Visits",
			tag: "visits",
			columns: [
				{ wireName: "note", label: "Note", dataType: "text" },
				{ wireName: "day", label: "Day", dataType: "date" },
			],
		},
	);
}

function openingDayWrite(
	app: PersistableDoc | undefined,
	formUuid: string,
	operationUuid: string,
) {
	return app?.forms[formUuid].caseOperations
		?.find((op) => op.uuid === operationUuid)
		?.writes?.find((write) => write.property === "date_opened");
}

async function openingDayCorrection() {
	const table = await visitTable();
	const [note, day] = table.columns;
	const property = "date_opened";
	const held = {
		property,
		reservedName: true as const,
		value: tableLookup(table.id, note.id, matchAll()),
	};
	const { doc, formUuid, operationUuid } = heldReservedDoc(held);
	await seedCanonical(doc);
	const input = {
		formUuid,
		operationUuid,
		operation: {
			id: "review",
			action: "update",
			caseType: "patient",
			target: { kind: "session" },
			writes: [
				{ property: "nickname", value: "#form/nickname" },
				{ property, value: "lookup('Visits', 'day', true())" },
			],
		},
	};
	const value = tableLookup(table.id, day.id, matchAll());
	return { doc, formUuid, operationUuid, input, held, property, value };
}

it("carries the corrected opening day into the next live private edit exactly once", async () => {
	const { doc, formUuid, operationUuid, input, property, value } =
		await openingDayCorrection();
	const host = { kind: "mcp" } as const;
	const { workId } = await beginWork({
		actorUserId: ACTOR,
		projectId: PROJECT,
		target: { appId: doc.appId },
		requestId: "begin",
		host,
	});
	const candidate = await beginSessionChangeSet({
		actorUserId: ACTOR,
		authoringSessionId: workId,
		projectId: PROJECT,
	});
	const scope = { projectId: PROJECT, actorId: ACTOR, role: "editor" };
	// MCP normally reopens the candidate on every request. Keep one workspace
	// here so the second tool must use the first tool's pending reduction.
	const workspace = await ChangeSetMutationWorkspace.open(
		{
			actorUserId: ACTOR,
			authoringSessionId: workId,
			authoringOrigin: host.kind,
			ordinaryAuthoring: { sessionId: workId, origin: host.kind },
			allowIdleAuthoringRead: true,
			runId: workId,
			lookupDefinitions: (ids) => readToolLookupDefinitions(scope, ids),
			lookupCatalog: () => readToolLookupCatalog(scope),
			conversionImpact: async () => {
				throw new Error("This edit does not convert fields.");
			},
		},
		candidate.id,
	);
	const first = await workspace.stageDispatch({
		toolName: "updateCaseOperation",
		requestId: "correct-opening-day",
		input,
	});
	expect(first.receipt?.disposition).toBe("staged");
	const name = "Patient visits";
	const second = await workspace.stageDispatch({
		toolName: "updateApp",
		requestId: "rename",
		input: { name },
	});
	expect(second.receipt?.disposition).toBe("staged");
	const steps = await loadChangeSetSteps(candidate.id);
	expect(steps).toHaveLength(2);
	expect(steps[0].mutations).toHaveLength(2);
	expect(steps[1].mutations).toEqual([{ kind: "setAppName", name }]);
	const live = toPersistableDoc(workspace.currentSnapshot().doc);
	expect(openingDayWrite(live, formUuid, operationUuid)).toEqual({
		property,
		value,
	});
	const reopened = await getWorkSnapshot({ actorUserId: ACTOR, workId, host });
	expect(toPersistableDoc(reopened.doc)).toEqual(live);
});

it("reopens and saves the same private edit when a Date column replaces a Text lookup for the opening day", async () => {
	const { doc, formUuid, operationUuid, input, held, property, value } =
		await openingDayCorrection();
	const opening = (app: PersistableDoc | undefined) =>
		openingDayWrite(app, formUuid, operationUuid);
	await withMcpClient(register, async (client) => {
		const { work_id } = await begin(client, doc.appId);
		const edit = {
			work_id,
			request_id: "correct-opening-day",
			...input,
		};
		const staged = await call(client, "update_case_operation", edit);
		expect(staged).toMatchObject({
			ok: true,
			saved: false,
			diagnostics: { canCommit: true },
			operationSemantics: {
				operations: expect.arrayContaining([
					expect.objectContaining({
						operationUuid,
						writes: ["nickname", property],
					}),
				]),
			},
		});
		expect(opening((await loadApp(doc.appId))?.blueprint)).toEqual(held);

		// Replay has no table catalog. Both the new value and the removal
		// of the old exception must travel in this operation's stage.
		const { candidateId } = parseWorkRevision(staged.revision);
		const commands = [{ value }, { reservedName: null }].map((patch) => ({
			kind: "updateForm",
			uuid: formUuid,
			patch: {},
			caseOperationPatch: {
				operation: "update-write",
				uuid: operationUuid,
				key: { property },
				...("reservedName" in patch && {
					openingAssignmentDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
				}),
				patch,
			},
		}));
		const [step] = await loadChangeSetSteps(candidateId);
		expect(step.mutations).toEqual(commands);
		expect(step.stages).toMatchObject([{ mutationStart: 0, mutationCount: 2 }]);
		const reopened = await getWorkSnapshot({
			actorUserId: ACTOR,
			workId: work_id,
			host: { kind: "mcp" },
		});
		const candidate = toPersistableDoc(reopened.doc);
		expect(opening(candidate)).toEqual({ property, value });
		const candidateDigest = canonicalJsonDigest(candidate);
		expect(staged.diagnostics.candidateDigest).toBe(candidateDigest);
		const request = await lookupStageRequest(candidateId, edit.request_id);
		expect(request?.receipt).toMatchObject({
			mutationDigest: step.mutationDigest,
			diagnostics: { candidateDigest },
		});

		// Recover from the private step if the session lost its response.
		await h
			.db()
			.updateTable("authoring_session_requests")
			.set({ result_json: null })
			.where("ordinary_session_id", "=", work_id)
			.where("request_id", "=", edit.request_id)
			.execute();
		expect(await call(client, "update_case_operation", edit)).toEqual(staged);
		const saved = await save(client, work_id);
		expect(saved.success).toBe(true);
		expect(await readCheckpointReceipt(candidateId)).toMatchObject({
			batchId: saved.batchId,
			mutationCount: 2,
			committedSnapshotDigest: candidateDigest,
		});
		expect(await changes(doc.appId)).toMatchObject([
			{ batch_id: saved.batchId, mutations: commands },
		]);
		expect((await loadApp(doc.appId))?.blueprint).toEqual(candidate);
	});
});

it("saves a resumed Hidden Value edit whose single command already cleared the opening day exception", async () => {
	const table = await visitTable();
	const fieldUuid = profileUuid("visit-day");
	const write = { property: "date_opened", value: term(formField(fieldUuid)) };
	const held = { ...write, reservedName: true as const };
	const { doc, formUuid, operationUuid } = heldReservedDoc(held, {
		uuid: fieldUuid,
		kind: "hidden",
		id: "visit_day",
		calculate: term(literal("later")),
	});
	await seedCanonical(doc);
	const staged = await withMcpClient(register, async (client) => {
		const { work_id } = await begin(client, doc.appId);
		return call(client, "edit_field", {
			work_id,
			request_id: "use-visit-day",
			fieldUuid,
			updates: {
				calculate: "instance('visits')/visits_list/visits[true()][1]/day",
			},
		});
	});
	expect(staged).toMatchObject({ ok: true, saved: false });
	const before = await loadApp(doc.appId);
	expect(openingDayWrite(before?.blueprint, formUuid, operationUuid)).toEqual(
		held,
	);

	// Before the gate knew column types, changing this calculation cleared
	// the mark in the reducer. That private step had no case write patch.
	const { candidateId } = parseWorkRevision(staged.revision);
	const calculate = tableLookup(table.id, table.columns[1].id, matchAll());
	const command = {
		kind: "updateField",
		uuid: fieldUuid,
		targetKind: "hidden",
		patch: { calculate },
	};
	const [step] = await loadChangeSetSteps(candidateId);
	expect(step.mutations).toEqual([command]);
	await withMcpClient(register, async (client) => {
		const resumed = await call(client, "get_work", { work_id: staged.work_id });
		expect(resumed).toMatchObject({
			revision: staged.revision,
			pending_changes: 1,
			diagnostics: {
				candidateDigest: staged.diagnostics.candidateDigest,
				canCommit: true,
			},
		});
		const saved = await call(client, "save_work", {
			work_id: staged.work_id,
			request_id: "save-visit-day",
			expected_revision: resumed.revision,
		});
		expect(saved.success).toBe(true);
	});
	const after = await loadApp(doc.appId);
	expect(after?.blueprint.fields[fieldUuid]).toMatchObject({ calculate });
	expect(openingDayWrite(after?.blueprint, formUuid, operationUuid)).toEqual(
		write,
	);
	expect(canonicalJsonDigest(after?.blueprint)).toBe(
		staged.diagnostics.candidateDigest,
	);
	expect((await changes(doc.appId)).map((row) => row.mutations)).toEqual([
		[command],
	]);
});

it("keeps a reserved leaf brought in from CommCare HQ and refuses one an author adds", async () => {
	const { doc, moduleUuid, formUuid, operationUuid, answer } =
		heldReservedDoc();
	await seedCanonical(doc);
	const review = (extra: readonly Record<string, unknown>[]) => ({
		id: "review",
		action: "update",
		caseType: "patient",
		target: { kind: "session" },
		// The authored spelling of each value, as a model writes it.
		writes: [
			{ property: "nickname", value: "#form/nickname" },
			{ property: "status", value: "'checked'" },
			...extra,
		],
	});
	await withMcpClient(register, async (client) => {
		const { work_id } = await begin(client, doc.appId);
		// Private work keeps the author's edit and its finding; the save is
		// where the gate refuses it.
		const refused = await call(client, "update_case_operation", {
			work_id,
			request_id: "add-closed",
			moduleUuid,
			formUuid,
			operationUuid,
			operation: review([{ property: "closed", value: "'no'" }]),
		});
		expect(refused.diagnostics).toMatchObject({
			canCommit: false,
			findingCount: 1,
		});
		const unsaved = await save(client, work_id);
		expect(unsaved.success).toBe(false);
		expect(JSON.stringify(unsaved)).toContain(
			"Nova saves it only where an app brought in from CommCare HQ already does",
		);
		const kept = await call(client, "update_case_operation", {
			work_id,
			request_id: "edit-held",
			moduleUuid,
			formUuid,
			operationUuid,
			operation: review([]),
		});
		expect(kept).toMatchObject({ ok: true });
		expect((await save(client, work_id)).success).toBe(true);
	});
	const app = await loadApp(doc.appId);
	expect(
		app?.blueprint.forms[formUuid].caseOperations?.find(
			(operation) => operation.uuid === operationUuid,
		)?.writes,
	).toEqual([
		{
			property: "nickname",
			value: { kind: "term", term: { kind: "field", uuid: answer } },
		},
		{
			property: "status",
			reservedName: true,
			value: { kind: "term", term: { kind: "literal", value: "checked" } },
		},
	]);
});
