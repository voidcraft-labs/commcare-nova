import type { Kysely, Transaction } from "kysely";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig, f } from "@/lib/__tests__/docHelpers";
import {
	buildCaseTypeMap,
	type CasePropertyRenameReport,
} from "@/lib/case-store";
import { PostgresCaseStore } from "@/lib/case-store/postgres/store";
import { HeuristicCaseGenerator } from "@/lib/case-store/sample/heuristic";
import type { Database } from "@/lib/case-store/sql/database";
import { commitGuardedBatchProposal } from "@/lib/db/__tests__/admittedWriterTestHelpers";
import {
	HELD_CLOSED_RENAME,
	heldClosed,
} from "@/lib/doc/__tests__/heldReservedNameFixture";
import { invertCasePropertyRenameMutation } from "@/lib/doc/casePropertyRenames";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import type { Mutation } from "@/lib/doc/types";
import { setupAppStateTestDb } from "./appStateTestDb";

const OWNER = "rename-owner";
const PROJECT = "rename-project";
const CASE_ID = "rename-case";

const h = setupAppStateTestDb("rename_commit_");

function fixture() {
	return buildDoc({
		appName: "Rename app",
		caseTypes: [
			{
				name: "patient",
				properties: [
					{ name: "case_name", label: "Name", data_type: "text" },
					{ name: "a", label: "A", data_type: "text" },
					{ name: "b", label: "B", data_type: "text" },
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
						name: "Register patient",
						type: "registration",
						fields: [
							f({
								kind: "text",
								id: "name_question",
								caseWrite: {
									caseType: "patient",
									property: "case_name",
								},
							}),
							f({
								kind: "text",
								id: "a_question",
								caseWrite: { caseType: "patient", property: "a" },
							}),
							f({
								kind: "text",
								id: "b_question",
								caseWrite: { caseType: "patient", property: "b" },
							}),
						],
					},
				],
			},
		],
	});
}

describe("case-property rename through the guarded writer", () => {
	it("atomically swaps live and parked keys with one exact accepted command", async () => {
		const initial = fixture();
		const appId = await h.seedAppWithBlueprint(initial, {
			owner: OWNER,
			projectId: PROJECT,
		});
		const caseStore = new PostgresCaseStore({
			projectId: PROJECT,
			actorUserId: OWNER,
			ownerId: OWNER,
			db: h.db() as unknown as Kysely<Database>,
			sampleGenerator: new HeuristicCaseGenerator(),
		});
		const caseDb = h.db() as unknown as Kysely<Database>;
		await caseStore.applySchemaChange({
			appId,
			caseType: "patient",
			caseTypeSchemas: buildCaseTypeMap(initial),
			syncedSeq: 0,
		});
		await caseStore.insert({
			appId,
			row: {
				case_id: CASE_ID,
				case_type: "patient",
				case_name: "Patient",
				modified_on: new Date("2025-01-02T03:04:05.000Z"),
				properties: { a: "alpha", b: "bravo" },
			},
		});
		await caseDb
			.insertInto("parked_case_values")
			.values([
				{
					id: testUuid("10000000-0000-4000-8000-000000000001"),
					app_id: appId,
					case_id: CASE_ID,
					case_type: "patient",
					property: "a",
					original_value: JSON.stringify({ source: "a" }),
					reason: "keep-a",
					from_type: "text",
					to_type: "int",
					dismissed_at: null,
					created_at: new Date("2025-02-01T00:00:00.000Z"),
				},
				{
					id: testUuid("10000000-0000-4000-8000-000000000002"),
					app_id: appId,
					case_id: CASE_ID,
					case_type: "patient",
					property: "b",
					original_value: JSON.stringify({ source: "b" }),
					reason: "keep-b",
					from_type: "text",
					to_type: "date",
					dismissed_at: new Date("2025-03-01T00:00:00.000Z"),
					created_at: new Date("2025-02-02T00:00:00.000Z"),
				},
			])
			.execute();

		const liveBefore = await caseDb
			.selectFrom("cases")
			.selectAll()
			.where("app_id", "=", appId)
			.where("case_id", "=", CASE_ID)
			.executeTakeFirstOrThrow();
		const parkedBefore = await caseDb
			.selectFrom("parked_case_values")
			.selectAll()
			.where("app_id", "=", appId)
			.orderBy("id")
			.execute();
		const command = {
			kind: "renameCaseProperties",
			referenceScope: "all" as const,
			renames: [
				{ caseType: "patient", from: "a", to: "b" },
				{ caseType: "patient", from: "b", to: "a" },
			],
		} satisfies Mutation;
		const batchId = crypto.randomUUID();
		let prepared: CasePropertyRenameReport | undefined;

		const committed = await commitGuardedBatchProposal(
			{
				appId,
				expectedProjectId: PROJECT,
				batchId,
				mutations: [command],
				actorUserId: OWNER,
				kind: "autosave",
			},
			{
				beforeWrite: async ({ tx, nextDoc, seq, casePropertyRenamePlan }) => {
					if (casePropertyRenamePlan === undefined) {
						throw new Error("Guarded rename omitted its admitted plan.");
					}
					prepared = await caseStore.applyCasePropertyRenameInTransaction(
						tx as unknown as Transaction<Database>,
						{
							appId,
							desiredSeq: seq,
							caseTypeSchemas: buildCaseTypeMap(nextDoc),
							entries: casePropertyRenamePlan.entries,
						},
					);
				},
			},
		);
		if (prepared === undefined) {
			throw new Error("Guarded writer did not execute rename Phase A.");
		}

		expect(committed).toMatchObject({ seq: 1, deduped: false });
		const liveAfter = await caseDb
			.selectFrom("cases")
			.selectAll()
			.where("app_id", "=", appId)
			.where("case_id", "=", CASE_ID)
			.executeTakeFirstOrThrow();
		expect(liveAfter).toEqual({
			...liveBefore,
			properties: { a: "bravo", b: "alpha" },
		});
		const parkedAfter = await caseDb
			.selectFrom("parked_case_values")
			.selectAll()
			.where("app_id", "=", appId)
			.orderBy("id")
			.execute();
		expect(parkedAfter).toEqual([
			{ ...parkedBefore[0], property: "b" },
			{ ...parkedBefore[1], property: "a" },
		]);

		// Each question's answer is now saved to the other property: the own
		// case's write that reads it carries the swapped key.
		const committedDoc = committed.committedDoc;
		const savedTo = (questionId: string) => {
			const field = Object.values(committedDoc.fields).find(
				(candidate) => candidate.id === questionId,
			);
			return Object.values(committedDoc.forms)
				.flatMap((form) => form.caseOperations ?? [])
				.flatMap((operation) => operation.writes ?? [])
				.filter(
					(write) =>
						write.value.kind === "term" &&
						write.value.term.kind === "field" &&
						write.value.term.uuid === field?.uuid,
				)
				.map((write) => write.property);
		};
		expect(savedTo("a_question")).toEqual(["b"]);
		expect(savedTo("b_question")).toEqual(["a"]);

		const stream = await h
			.db()
			.selectFrom("app_changes")
			.select(["seq", "batch_id", "actor_id", "kind", "mutations"])
			.where("app_id", "=", appId)
			.execute();
		expect(stream).toEqual([
			{
				seq: "1",
				batch_id: batchId,
				actor_id: OWNER,
				kind: "autosave",
				mutations: [command],
			},
		]);
		expect((await h.readAppRow(appId))?.mutation_seq).toBe("1");
	});

	it("commits the undo of a rename of a held reserved name with the write's mark back", async () => {
		const initial = heldClosed();
		const appId = await h.seedAppWithBlueprint(initial, {
			owner: OWNER,
			projectId: PROJECT,
		});
		const caseStore = new PostgresCaseStore({
			projectId: PROJECT,
			actorUserId: OWNER,
			ownerId: OWNER,
			db: h.db() as unknown as Kysely<Database>,
			sampleGenerator: new HeuristicCaseGenerator(),
		});
		await caseStore.applySchemaChange({
			appId,
			caseType: "patient",
			caseTypeSchemas: buildCaseTypeMap(initial),
			syncedSeq: 0,
		});
		const commitRename = (mutation: Mutation) =>
			commitGuardedBatchProposal(
				{
					appId,
					expectedProjectId: PROJECT,
					batchId: crypto.randomUUID(),
					mutations: [mutation],
					actorUserId: OWNER,
					kind: "autosave",
				},
				{
					beforeWrite: async ({ tx, nextDoc, seq, casePropertyRenamePlan }) => {
						if (casePropertyRenamePlan === undefined) {
							throw new Error("Guarded rename omitted its admitted plan.");
						}
						await caseStore.applyCasePropertyRenameInTransaction(
							tx as unknown as Transaction<Database>,
							{
								appId,
								desiredSeq: seq,
								caseTypeSchemas: buildCaseTypeMap(nextDoc),
								entries: casePropertyRenamePlan.entries,
							},
						);
					},
				},
			);

		const renamed = await commitRename(HELD_CLOSED_RENAME);
		// The inverse the builder records for the rename (`store.ts`).
		const local = mutationCommitVerdict(
			initial,
			[HELD_CLOSED_RENAME],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!local.ok) throw new Error(JSON.stringify(local.findings));
		expect(renamed.committedDoc.forms).toEqual(
			toPersistableDoc(local.nextDoc).forms,
		);
		const undo = invertCasePropertyRenameMutation(
			HELD_CLOSED_RENAME,
			initial,
			local.nextDoc,
		);
		expect(undo.reservedNameWrites).toHaveLength(1);

		const undone = await commitRename(undo);
		expect(undone).toMatchObject({ seq: 2, deduped: false });
		expect(undone.committedDoc.forms).toEqual(toPersistableDoc(initial).forms);
		const stream = await h
			.db()
			.selectFrom("app_changes")
			.select(["seq", "mutations"])
			.where("app_id", "=", appId)
			.orderBy("seq")
			.execute();
		expect(stream).toEqual([
			{ seq: "1", mutations: [HELD_CLOSED_RENAME] },
			{ seq: "2", mutations: [undo] },
		]);
	});
});
