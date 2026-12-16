import { type Kysely, sql } from "kysely";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import {
	buildCaseTypeMap,
	withProjectContext,
	withSchemaContext,
} from "@/lib/case-store";
import type { Database } from "@/lib/case-store/sql/database";
import { prepareMutationCandidate } from "@/lib/doc/commitVerdicts";
import { diffDocsToMutations } from "@/lib/doc/diffDocsToMutations";
import { admitMutationBatch } from "@/lib/doc/mutationAdmission";
import type { Mutation } from "@/lib/doc/types";
import { plainColumn, tileCell } from "@/lib/domain";
import { commitGuardedBatchProposal } from "./admittedWriterTestHelpers";
import { setupAppStateTestDb } from "./appStateTestDb";

const OWNER = "cleanup-owner";
const PROJECT = "cleanup-project";
const h = setupAppStateTestDb("property_removal_", { poolMax: 4 });

/** A case list drawn as tiles, grouped by whether each item's `unused`
 *  reads "review": the property's only reader. */
const groupedByUnused = {
	columns: [
		{
			...plainColumn(testUuid("grouped-name-column"), "case_name", "Name"),
			tile: tileCell(0, 0, 6, 1),
		},
	],
	searchInputs: [],
	tile: {
		grouping: {
			identifier: "parent",
			headerRows: 1,
			test: {
				kind: "match-text" as const,
				operation: "=" as const,
				value: { kind: "case-leaf" as const, leaf: { name: "unused" } },
				pattern: { kind: "text" as const, value: "review" },
			},
		},
	},
};

async function fixture(withWriter = false, groupedTiles = false) {
	const doc = buildDoc({
		caseTypes: [
			{
				name: "item",
				properties: [
					{ name: "case_name", label: "Name", data_type: "text" },
					{ name: "date_opened", label: "Opened", data_type: "datetime" },
					{ name: "unused", label: "Unused", data_type: "text" },
					{ name: "keep", label: "Keep", data_type: "text" },
				],
			},
		],
		modules: [
			{
				name: "Items",
				caseType: "item",
				caseListConfig: groupedTiles
					? groupedByUnused
					: caseListConfig([{ field: "case_name", header: "Name" }]),
				forms: [
					{
						name: "Add item",
						type: "registration",
						fields: [
							...(withWriter
								? [
										f({
											kind: "text",
											id: "unused_value",
											caseWrite: { caseType: "item", property: "unused" },
										}),
									]
								: []),
							f({
								kind: "text",
								id: "name",
								caseWrite: { caseType: "item", property: "case_name" },
							}),
						],
					},
				],
			},
		],
	});
	const appId = await h.seedAppWithBlueprint(doc, {
		owner: OWNER,
		projectId: PROJECT,
	});
	await (await withSchemaContext()).applySchemaChange({
		appId,
		caseType: "item",
		caseTypeSchemas: buildCaseTypeMap(doc),
		syncedSeq: 0,
	});
	const store = await withProjectContext(PROJECT, OWNER, OWNER);
	const db = h.db() as unknown as Kysely<Database>;
	const removal: Mutation = {
		kind: "removeCaseProperty",
		caseType: "item",
		property: "unused",
	};
	const remove = (
		hooks: Parameters<typeof commitGuardedBatchProposal>[1] = {},
		then: readonly Mutation[] = [],
	) =>
		commitGuardedBatchProposal(
			{
				appId,
				expectedProjectId: PROJECT,
				actorUserId: OWNER,
				batchId: crypto.randomUUID(),
				kind: "autosave",
				mutations: [removal, ...then],
			},
			hooks,
		);
	const insert = (properties: Record<string, string>) =>
		store.insert({
			appId,
			row: {
				case_id: "item-one",
				case_type: "item",
				case_name: "Item",
				status: "closed",
				properties,
			},
		});
	return { appId, db, doc, remove, insert };
}

describe("unused property removal at the canonical transaction", () => {
	it("restores a recreated property's position across persisted history without moving case values", async () => {
		const x = await fixture();
		await x.insert({ keep: "Original value" });
		await x.remove();
		const restored = {
			kind: "addCaseProperty",
			caseType: "item",
			property: {
				name: "unused",
				label: { parts: [{ kind: "text", text: "New description" }] },
				data_type: "text",
			},
		} satisfies Mutation;
		const moved = {
			kind: "moveCaseProperty",
			caseType: "item",
			property: "unused",
			after: "date_opened",
		} satisfies Mutation;
		async function commit(mutation: Mutation) {
			return commitGuardedBatchProposal({
				appId: x.appId,
				expectedProjectId: PROJECT,
				actorUserId: OWNER,
				batchId: crypto.randomUUID(),
				kind: "autosave",
				mutations: [mutation],
			});
		}
		const reborn = await commit(restored);
		expect(
			reborn.committedDoc.caseTypes?.[0]?.properties.map(({ name }) => name),
		).toEqual(["case_name", "date_opened", "keep", "unused"]);
		const persisted = await commit(moved);
		expect(
			persisted.committedDoc.caseTypes?.[0]?.properties.map(({ name }) => name),
		).toEqual(["case_name", "date_opened", "unused", "keep"]);
		const changes = await h
			.db()
			.selectFrom("app_changes")
			.select(["seq", "mutations"])
			.where("app_id", "=", x.appId)
			.orderBy("seq")
			.execute();
		expect(changes.map(({ seq }) => seq)).toEqual(["1", "2", "3"]);
		expect(changes[2]?.mutations).toEqual([moved]);
		let replay = x.doc;
		for (const { mutations } of changes)
			replay = prepareMutationCandidate(
				replay,
				admitMutationBatch(mutations),
			).nextDoc;
		expect(replay.fields).toEqual(x.doc.fields);
		expect(replay.caseTypes).toEqual(persisted.committedDoc.caseTypes);
		expect((await h.readAppRow(x.appId))?.case_types).toEqual(replay.caseTypes);
		expect(
			await x.db
				.selectFrom("cases")
				.select(["case_id", "properties"])
				.where("app_id", "=", x.appId)
				.execute(),
		).toEqual([
			{ case_id: "item-one", properties: { keep: "Original value" } },
		]);
	});

	it("removes an empty definition and its storage contract while preserving other saved values", async () => {
		const x = await fixture();
		await x.insert({ keep: "Collected value" });
		const result = await x.remove();
		expect(
			result.committedDoc.caseTypes
				?.find((type) => type.name === "item")
				?.properties.map((property) => property.name),
		).not.toContain("unused");
		const schema = await x.db
			.selectFrom("case_type_schemas")
			.select("schema")
			.where("app_id", "=", x.appId)
			.where("case_type", "=", "item")
			.executeTakeFirstOrThrow();
		expect(schema.schema).not.toHaveProperty("properties.unused");
		expect(
			(
				await x.db
					.selectFrom("cases")
					.select("properties")
					.where("app_id", "=", x.appId)
					.executeTakeFirstOrThrow()
			).properties,
		).toEqual({ keep: "Collected value" });
	});

	it("preserves a writer-derived property's schema and saved values when only its catalog annotation is removed", async () => {
		const x = await fixture(true);
		await x.insert({
			unused: "Collected before another author removes its annotation",
		});
		const before = await x.db
			.selectFrom("case_type_schemas")
			.select("schema")
			.where("app_id", "=", x.appId)
			.where("case_type", "=", "item")
			.executeTakeFirstOrThrow();
		const result = await x.remove();
		expect(
			result.committedDoc.caseTypes
				?.find((type) => type.name === "item")
				?.properties.map((property) => property.name),
		).not.toContain("unused");
		expect(
			await x.db
				.selectFrom("case_type_schemas")
				.select("schema")
				.where("app_id", "=", x.appId)
				.where("case_type", "=", "item")
				.executeTakeFirstOrThrow(),
		).toEqual(before);
		expect(
			(
				await x.db
					.selectFrom("cases")
					.select("properties")
					.where("app_id", "=", x.appId)
					.executeTakeFirstOrThrow()
			).properties,
		).toEqual({
			unused: "Collected before another author removes its annotation",
		});
	});

	it("refuses removing a property a tile grouping reads, without changing the document or schema", async () => {
		const x = await fixture(false, true);
		const before = await x.db
			.selectFrom("case_type_schemas")
			.selectAll()
			.where("app_id", "=", x.appId)
			.execute();
		await expect(x.remove()).rejects.toThrow(
			"item.unused is still used by the app",
		);
		expect((await h.readAppRow(x.appId))?.case_types).toEqual(x.doc.caseTypes);
		expect(
			await x.db
				.selectFrom("case_type_schemas")
				.selectAll()
				.where("app_id", "=", x.appId)
				.execute(),
		).toEqual(before);
	});

	it("removes a property whose only reader the same batch drops after the removal", async () => {
		const x = await fixture(false, true);
		const [items] = x.doc.moduleOrder;
		const ungrouped = editDoc(x.doc, (doc) => {
			doc.modules[items].caseListConfig = caseListConfig([
				{ field: "case_name", header: "Name" },
			]);
		});
		await x.remove({}, diffDocsToMutations(x.doc, ungrouped));
		const saved = (await h.readAppRow(x.appId))?.case_types as
			| { name: string; properties: { name: string }[] }[]
			| undefined;
		expect(
			saved
				?.find((caseType) => caseType.name === "item")
				?.properties.map((property) => property.name),
		).toEqual(["case_name", "date_opened", "keep"]);
	});

	it("allows removing a built-in catalog annotation while retaining lifecycle metadata", async () => {
		const x = await fixture();
		await x.insert({ keep: "Collected value" });
		const before = await x.db
			.selectFrom("cases")
			.selectAll()
			.where("app_id", "=", x.appId)
			.execute();
		await commitGuardedBatchProposal({
			appId: x.appId,
			expectedProjectId: PROJECT,
			actorUserId: OWNER,
			batchId: crypto.randomUUID(),
			kind: "autosave",
			mutations: [
				{
					kind: "removeCaseProperty",
					caseType: "item",
					property: "date_opened",
				},
			],
		});
		expect(
			await x.db
				.selectFrom("cases")
				.selectAll()
				.where("app_id", "=", x.appId)
				.execute(),
		).toEqual(before);
	});

	it("rolls the storage contract back when a later canonical write fails", async () => {
		const x = await fixture();
		const before = await x.db
			.selectFrom("case_type_schemas")
			.selectAll()
			.where("app_id", "=", x.appId)
			.execute();
		await expect(
			x.remove({
				beforeWrite: async () => {
					throw new Error("Controlled later failure");
				},
			}),
		).rejects.toThrow("Controlled later failure");
		expect(
			await x.db
				.selectFrom("case_type_schemas")
				.selectAll()
				.where("app_id", "=", x.appId)
				.execute(),
		).toEqual(before);
		await x.insert({ unused: "Still accepted after rollback" });
	});

	it.each(["live", "parked"] as const)(
		"refuses %s values without changing the document, schema, history or records",
		async (carrier) => {
			const x = await fixture();
			await x.insert(
				carrier === "live"
					? { unused: "", keep: "Collected value" }
					: { keep: "Collected value" },
			);
			if (carrier === "parked")
				await x.db
					.insertInto("parked_case_values")
					.values({
						id: crypto.randomUUID(),
						app_id: x.appId,
						case_id: "item-one",
						case_type: "item",
						property: "unused",
						original_value: JSON.stringify("Prior value"),
						reason: "type conversion",
						from_type: "text",
						to_type: "int",
						dismissed_at: new Date(),
						created_at: new Date(),
					})
					.execute();
			const before = await x.db
				.selectFrom("case_type_schemas")
				.selectAll()
				.where("app_id", "=", x.appId)
				.execute();
			const appBefore = await h
				.db()
				.selectFrom("apps")
				.select("mutation_seq")
				.where("id", "=", x.appId)
				.executeTakeFirstOrThrow();
			await expect(x.remove()).rejects.toThrow("saved or set-aside values");
			expect(
				await x.db
					.selectFrom("case_type_schemas")
					.selectAll()
					.where("app_id", "=", x.appId)
					.execute(),
			).toEqual(before);
			expect(
				await h
					.db()
					.selectFrom("apps")
					.select("mutation_seq")
					.where("id", "=", x.appId)
					.executeTakeFirstOrThrow(),
			).toEqual(appBefore);
			expect(
				(
					await x.db
						.selectFrom("cases")
						.select("properties")
						.where("app_id", "=", x.appId)
						.executeTakeFirstOrThrow()
				).properties,
			).toEqual(
				carrier === "live"
					? { unused: "", keep: "Collected value" }
					: { keep: "Collected value" },
			);
		},
	);

	it("waits for an in-flight production writer and refuses its newly collected value", async () => {
		const x = await fixture();
		const gate = await h.pool().connect();
		let write: Promise<unknown> | undefined;
		let remove: Promise<unknown> | undefined;
		try {
			await gate.query("SELECT pg_advisory_lock(742310)");
			await sql`CREATE FUNCTION pause_property_test_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(742310); RETURN NEW; END $$`.execute(
				x.db,
			);
			await sql`CREATE TRIGGER pause_property_test_insert BEFORE INSERT ON cases FOR EACH ROW EXECUTE FUNCTION pause_property_test_insert()`.execute(
				x.db,
			);
			write = x.insert({ unused: "Concurrent value" });
			const observedWrite = write.then(
				() => ({ ok: true }),
				(error) => ({ error }),
			);
			await expect
				.poll(async () =>
					Number(
						(
							await gate.query(
								"SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND objid = 742310 AND NOT granted",
							)
						).rows[0]?.count,
					),
				)
				.toBe(1);
			remove = x.remove();
			const observedRemoval = remove.then(
				() => ({ ok: true }),
				(error: Error) => ({ error: error.message }),
			);
			await expect
				.poll(async () =>
					Number(
						(
							await gate.query(
								"SELECT count(*) FROM pg_locks l JOIN pg_stat_activity a ON a.pid=l.pid WHERE a.datname=current_database() AND NOT l.granted",
							)
						).rows[0]?.count,
					),
				)
				.toBeGreaterThanOrEqual(2);
			await gate.query("SELECT pg_advisory_unlock(742310)");
			expect(await observedWrite).toEqual({ ok: true });
			expect(await observedRemoval).toEqual({
				error: expect.stringContaining("saved or set-aside values"),
			});
			expect(
				(
					await x.db
						.selectFrom("cases")
						.select("properties")
						.where("app_id", "=", x.appId)
						.executeTakeFirstOrThrow()
				).properties,
			).toEqual({ unused: "Concurrent value" });
		} finally {
			await gate.query("SELECT pg_advisory_unlock(742310)");
			await Promise.allSettled(
				[write, remove].filter((promise) => promise !== undefined),
			);
			gate.release();
		}
	});
});
