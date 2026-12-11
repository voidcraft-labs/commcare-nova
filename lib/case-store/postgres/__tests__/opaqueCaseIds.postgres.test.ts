// lib/case-store/postgres/__tests__/opaqueCaseIds.postgres.test.ts
//
// Acceptance coverage for opaque case identities: authored non-UUID
// ids — including URL-significant characters — are first-class
// through the storage layer, the identity column family holds its
// widened end state, and the default ordering is the durable
// `(opened_on, case_id)` fact rather than any id-shape assumption.
//
// Each test clones the production-migrated template and commits real transactions.

import { type Kysely, sql } from "kysely";
import { beforeEach, describe, expect, it } from "vitest";
import type { CaseType } from "@/lib/domain";
import { literal, matchAll, term } from "@/lib/domain/expression/builders";
import {
	CASEDB_READING,
	SEARCH_READING,
} from "@/lib/domain/expression/temporalType";
import type { Expression } from "@/lib/domain/expression/types";
import { proseText } from "@/lib/domain/prose";
import { HeuristicCaseGenerator } from "../../sample/heuristic";
import { setupPerTestDatabase } from "../../sql/__tests__/perTestDatabase";
import type { Database } from "../../sql/database";
import type { QueryArgs } from "../../store";
import { PostgresCaseStore } from "../store";

const APP_ID = "app-opaque-ids";
const PROJECT_A = "project-a";

/** An authored id exercising every URL-significant shape at once. */
const AUTHORED_ID =
	"nova-case-v1:9ac52723-445f-54a7-8c1b-7e90c985637b:external/1 %x:y+z";
const AUTHORED_PARENT_ID =
	"nova-case-v1:9ac52723-445f-54a7-8c1b-7e90c985637b:household #7";
const AUTHORED_SECOND_PARENT_ID =
	"nova-case-v1:9ac52723-445f-54a7-8c1b-7e90c985637b:household #8";

const dbHandle = setupPerTestDatabase({
	schema: "migrated",
	databaseNamePrefix: "opaque_ids_test_",
});

beforeEach(async () => {
	await sql`
		INSERT INTO apps (id, owner, project_id, app_name, app_name_lower)
		VALUES (${APP_ID}, 'opaque-actor', ${PROJECT_A}, 'Opaque ids', 'opaque ids')
	`.execute(dbHandle.db);
});

function makeStore(
	projectId: string,
	deviceRestoreKey?: string,
	ownerId: string = projectId,
): PostgresCaseStore {
	return new PostgresCaseStore({
		projectId,
		actorUserId: projectId,
		ownerId,
		deviceRestoreKey,
		db: dbHandle.db as unknown as Kysely<Database>,
		sampleGenerator: new HeuristicCaseGenerator(),
	});
}

const PATIENT: CaseType = {
	name: "patient",
	properties: [{ name: "name", label: proseText("Name"), data_type: "text" }],
};
const PATIENT_SCHEMAS: ReadonlyMap<string, CaseType> = new Map([
	[PATIENT.name, PATIENT],
]);

async function seedPatientSchema(store: PostgresCaseStore): Promise<void> {
	await store.applySchemaChange({
		appId: APP_ID,
		caseType: PATIENT.name,
		caseTypeSchemas: PATIENT_SCHEMAS,
	});
}

describe("opaque case ids — storage end state", () => {
	it("holds the widened identity family: text columns, generated-id default, intact FK", async () => {
		const family = await sql<{
			table_name: string;
			column_name: string;
			data_type: string;
		}>`
			SELECT table_name, column_name, data_type FROM information_schema.columns
			 WHERE (table_name, column_name) IN (
				('cases', 'case_id'), ('cases', 'parent_case_id'),
				('case_indices', 'case_id'), ('case_indices', 'ancestor_id'),
				('parked_case_values', 'case_id')
			 )
			 ORDER BY table_name, column_name
		`.execute(dbHandle.db);
		expect(family.rows).toEqual([
			{
				table_name: "case_indices",
				column_name: "ancestor_id",
				data_type: "text",
			},
			{ table_name: "case_indices", column_name: "case_id", data_type: "text" },
			{ table_name: "cases", column_name: "case_id", data_type: "text" },
			{ table_name: "cases", column_name: "parent_case_id", data_type: "text" },
			{
				table_name: "parked_case_values",
				column_name: "case_id",
				data_type: "text",
			},
		]);

		const caseIdDefault = await sql<{ def: string }>`
			SELECT pg_get_expr(d.adbin, d.adrelid) AS def
			  FROM pg_attrdef d
			  JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
			 WHERE d.adrelid = 'public.cases'::regclass AND a.attname = 'case_id'
		`.execute(dbHandle.db);
		expect(caseIdDefault.rows[0]?.def).toBe("(uuidv7())::text");

		const fk = await sql<{ def: string }>`
			SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
			 WHERE conname = 'parked_case_values_case_id_fkey'
		`.execute(dbHandle.db);
		expect(fk.rows[0]?.def).toBe(
			"FOREIGN KEY (case_id) REFERENCES cases(case_id) ON DELETE CASCADE",
		);
	});

	it("mints a UUID-shaped text id when no explicit id is supplied", async () => {
		const store = makeStore(PROJECT_A);
		await seedPatientSchema(store);
		const { caseId } = await store.insert({
			appId: APP_ID,
			row: {
				case_type: "patient",
				case_name: "Generated",
				status: "open",
				properties: { name: "Generated" },
			},
		});
		expect(caseId).toMatch(
			/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/,
		);
	});
});

describe("opaque case ids — CRUD, relations, and parking", () => {
	it("carries an authored URL-significant id through create, read, update, and close", async () => {
		const store = makeStore(PROJECT_A);
		await seedPatientSchema(store);

		const { caseId } = await store.insert({
			appId: APP_ID,
			row: {
				case_id: AUTHORED_ID,
				case_type: "patient",
				case_name: "Authored",
				status: "open",
				properties: { name: "Authored" },
			},
		});
		expect(caseId).toBe(AUTHORED_ID);
		expect(
			(
				await store.query({
					reading: SEARCH_READING,
					appId: APP_ID,
					caseType: "patient",
				})
			).map((row) => row.case_id),
		).toEqual([AUTHORED_ID]);

		await store.update({
			appId: APP_ID,
			caseId: AUTHORED_ID,
			patch: { properties: { name: "Renamed" } },
		});
		await store.close({ appId: APP_ID, caseId: AUTHORED_ID });

		const row = await sql<{
			case_id: string;
			status: string;
			properties: { name: string };
		}>`
			SELECT case_id, status, properties FROM public.cases
			 WHERE case_id = ${AUTHORED_ID}
		`.execute(dbHandle.db);
		expect(row.rows[0]).toMatchObject({
			case_id: AUTHORED_ID,
			status: "closed",
			properties: { name: "Renamed" },
		});
	});

	it("derives relation edges between authored ids and rebuilds them on reparent", async () => {
		const store = makeStore(PROJECT_A);
		await seedPatientSchema(store);
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: AUTHORED_PARENT_ID,
				case_type: "patient",
				case_name: "Parent",
				status: "open",
				properties: { name: "Parent" },
			},
		});
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: AUTHORED_SECOND_PARENT_ID,
				case_type: "patient",
				case_name: "Second parent",
				status: "open",
				properties: { name: "Second parent" },
			},
		});
		await store.insert({
			appId: APP_ID,
			parentRelationship: "extension",
			row: {
				case_id: AUTHORED_ID,
				case_type: "patient",
				case_name: "Child",
				status: "open",
				parent_case_id: AUTHORED_PARENT_ID,
				properties: { name: "Child" },
			},
		});

		const edges = await sql<{
			case_id: string;
			ancestor_id: string;
			relationship: string;
		}>`
			SELECT case_id, ancestor_id, relationship FROM public.case_indices
		`.execute(dbHandle.db);
		expect(edges.rows).toEqual([
			{
				case_id: AUTHORED_ID,
				ancestor_id: AUTHORED_PARENT_ID,
				relationship: "extension",
			},
		]);

		const untypedUpdate = store.update.bind(store) as (args: {
			appId: string;
			caseId: string;
			patch: { parent_case_id: string };
		}) => Promise<void>;
		await expect(
			untypedUpdate({
				appId: APP_ID,
				caseId: AUTHORED_ID,
				patch: { parent_case_id: AUTHORED_SECOND_PARENT_ID },
			}),
		).rejects.toThrow("requires parentRelationship");
		expect(
			(
				await sql<{ ancestor_id: string }>`
					SELECT ancestor_id FROM public.case_indices
					WHERE case_id = ${AUTHORED_ID}
				`.execute(dbHandle.db)
			).rows,
		).toEqual([{ ancestor_id: AUTHORED_PARENT_ID }]);

		await sql`
			UPDATE public.case_indices
			SET relationship = 'child'
			WHERE case_id = ${AUTHORED_ID}
		`.execute(dbHandle.db);
		await store.update({
			appId: APP_ID,
			caseId: AUTHORED_ID,
			parentRelationship: "extension",
			patch: { parent_case_id: AUTHORED_PARENT_ID },
		});
		expect(
			(
				await sql<{ relationship: string }>`
					SELECT relationship FROM public.case_indices
					WHERE case_id = ${AUTHORED_ID}
				`.execute(dbHandle.db)
			).rows,
		).toEqual([{ relationship: "extension" }]);

		await store.update({
			appId: APP_ID,
			caseId: AUTHORED_ID,
			parentRelationship: "extension",
			patch: { parent_case_id: AUTHORED_SECOND_PARENT_ID },
		});
		const reparented = await sql<{
			ancestor_id: string;
			relationship: string;
		}>`
			SELECT ancestor_id, relationship FROM public.case_indices
			WHERE case_id = ${AUTHORED_ID}
		`.execute(dbHandle.db);
		expect(reparented.rows).toEqual([
			{
				ancestor_id: AUTHORED_SECOND_PARENT_ID,
				relationship: "extension",
			},
		]);

		await store.update({
			appId: APP_ID,
			caseId: AUTHORED_ID,
			patch: { parent_case_id: null },
		});
		const cleared = await sql<{ n: string }>`
			SELECT count(*) AS n FROM public.case_indices
		`.execute(dbHandle.db);
		expect(Number(cleared.rows[0]?.n)).toBe(0);
	});

	it("parks values against an authored id and cascades the park on case deletion", async () => {
		const store = makeStore(PROJECT_A);
		await seedPatientSchema(store);
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: AUTHORED_ID,
				case_type: "patient",
				case_name: "Parked",
				status: "open",
				properties: { name: "Parked" },
			},
		});
		await store.applySchemaChange({
			appId: APP_ID,
			caseType: "patient",
			property: "name",
			change: { kind: "retype", fromType: "text", toType: "int" },
			caseTypeSchemas: new Map([
				[
					"patient",
					{
						name: "patient",
						properties: [
							{ name: "name", label: proseText("Name"), data_type: "int" },
						],
					},
				],
			]),
		});

		const held = await sql<{ case_id: string }>`
			SELECT case_id FROM public.parked_case_values
		`.execute(dbHandle.db);
		expect(held.rows).toEqual([{ case_id: AUTHORED_ID }]);

		await sql`DELETE FROM public.cases WHERE case_id = ${AUTHORED_ID}`.execute(
			dbHandle.db,
		);
		const cascaded = await sql<{ n: string }>`
			SELECT count(*) AS n FROM public.parked_case_values
		`.execute(dbHandle.db);
		expect(Number(cascaded.rows[0]?.n)).toBe(0);
	});
});

describe("opaque case ids — durable default ordering", () => {
	it("orders the unsorted list by (opened_on, case_id), never id shape", async () => {
		const store = makeStore(PROJECT_A);
		await seedPatientSchema(store);
		// Lexically DESCENDING ids with ASCENDING creation times: an
		// id-shape ordering would invert this list; the durable fact
		// keeps creation order. The two same-instant rows tie-break by
		// id ascending.
		const rows = [
			{ id: "zzz-last-id", openedOn: new Date(Date.UTC(2026, 0, 1)) },
			{ id: "mmm-middle-id", openedOn: new Date(Date.UTC(2026, 0, 2)) },
			{ id: "aaa-tie-2", openedOn: new Date(Date.UTC(2026, 0, 3)) },
			{ id: "aaa-tie-1", openedOn: new Date(Date.UTC(2026, 0, 3)) },
		];
		for (const { id, openedOn } of rows) {
			await store.insert({
				appId: APP_ID,
				row: {
					case_id: id,
					case_type: "patient",
					case_name: id,
					status: "open",
					opened_on: openedOn,
					properties: { name: id },
				},
			});
		}
		const listed = await store.query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "patient",
			caseTypeSchemas: PATIENT_SCHEMAS,
		});
		expect(listed.map((row) => row.case_id)).toEqual([
			"zzz-last-id",
			"mmm-middle-id",
			"aaa-tie-1",
			"aaa-tie-2",
		]);
	});

	it("tests authored XPath brackets on the restored open datum before sorting, paging, or selecting ids", async () => {
		const store = makeStore(PROJECT_A, "a".repeat(64));
		const otherWorker = makeStore(PROJECT_A, undefined, "other-owner");
		await seedPatientSchema(store);
		const items = [
			{ id: "closed", name: "A", status: "closed", owner: PROJECT_A },
			{ id: "unrestored", name: "B", status: "open", owner: "other-owner" },
			{ id: "first", name: "Zoe", status: "open", owner: PROJECT_A },
			{ id: "second", name: "Ada", status: "open", owner: PROJECT_A },
			{ id: "third", name: "May", status: "open", owner: PROJECT_A },
		] as const;
		for (const [index, item] of items.entries()) {
			await (item.owner === PROJECT_A ? store : otherWorker).insert({
				appId: APP_ID,
				row: {
					case_id: item.id,
					case_type: PATIENT.name,
					case_name: item.name,
					status: item.status,
					opened_on: new Date(Date.UTC(2026, 0, index + 1)),
					properties: { name: item.name },
				},
			});
		}
		await sql`INSERT INTO public.case_indices(case_id,ancestor_id,identifier,relationship,depth,target_case_type)
			VALUES ('first','closed','parent','child',1,'patient')`.execute(
			dbHandle.db,
		);
		const restoreScope = { ownerIds: [PROJECT_A] };
		const restored = await store.readDeviceCaseDatabase({
			appId: APP_ID,
			restoreScope,
		});
		expect(restored.rows.some(({ case_id }) => case_id === "closed")).toBe(
			true,
		);
		expect(
			restored.rows
				.filter(({ status }) => status !== "closed")
				.map(({ case_id }) => case_id),
		).toEqual(["first", "second", "third"]);
		await sql`UPDATE public.cases SET opened_on = '2025-12-01T00:00:00Z'
			WHERE app_id=${APP_ID} AND project_id=${PROJECT_A} AND case_id='third'`.execute(
			dbHandle.db,
		);
		const name = term({
			kind: "prop",
			caseType: PATIENT.name,
			property: "name",
		});
		const read: QueryArgs = {
			appId: APP_ID,
			caseType: PATIENT.name,
			caseTypeSchemas: PATIENT_SCHEMAS,
			reading: CASEDB_READING,
			restoreScope,
			sort: [
				{
					kind: "expression",
					expression: name,
					comparator: "text",
					direction: "asc",
					blanks: "last",
				},
			],
		};
		const second = term(literal(2.9));
		const position: Expression = { kind: "call", fn: "position", args: [] };
		const mixed: Expression = {
			kind: "if",
			cond: { kind: "eq", left: name, right: term(literal("Zoe")) },
			// biome-ignore lint/suspicious/noThenProperty: Canonical expression arm.
			then: matchAll(),
			else: second,
		};
		const ids = async (
			datumNodeTest: Expression,
			options: Partial<QueryArgs> = {},
		) =>
			(await store.query({ ...read, ...options, datumNodeTest })).map(
				(row) => row.case_id,
			);
		expect(await ids(second)).toEqual(["second"]);
		const openInRestore: Expression = {
			kind: "count",
			via: {
				kind: "cases",
				source: "casedb",
				where: [{ kind: "neq", left: name, right: term(literal("Closed")) }],
			},
		};
		const fixture = (predicate: Expression) =>
			store.readEndpointCaseFixture({
				appId: APP_ID,
				caseTypes: [PATIENT.name],
				caseIds: ["second"],
				workerRestoreScope: restoreScope,
				scalarDatum: {
					caseType: PATIENT.name,
					caseTypeSchemas: PATIENT_SCHEMAS,
					predicate,
				},
			});
		expect((await fixture(openInRestore)).selectableIds).toEqual([]);
		expect((await fixture(term(literal(1)))).selectableIds).toEqual(["second"]);

		expect(
			await ids({
				kind: "count",
				via: {
					kind: "cases",
					source: "casedb",
					where: [
						{ kind: "neq", left: name, right: term(literal("A")) },
						{ kind: "eq", left: position, right: term(literal(2)) },
						{ kind: "eq", left: name, right: term(literal("Ada")) },
					],
				},
			}),
		).toEqual(["first"]);
		const quotient: Expression = {
			kind: "arith",
			op: "div",
			left: term(literal(0.3)),
			right: term(literal(0.1)),
		};
		expect(await ids(quotient)).toEqual(["second"]);
		for (const [fn, args] of [
			["number", [term(literal("2"))]],
			["int", [term(literal("2.9"))]],
			["abs", [term(literal(-2))]],
			["ceiling", [term(literal(1.1))]],
			["floor", [term(literal(2.9))]],
			["round", [term(literal(1.5))]],
			["string-length", [term(literal("𐐀"))]],
			["number", [{ kind: "eq", left: position, right: second }]],
		] as const) {
			expect(await ids({ kind: "call", fn, args: args.slice() }), fn).toEqual(
				fn === "number" && args[0].kind === "eq" ? [] : ["second"],
			);
		}
		expect(
			await ids({
				kind: "call",
				fn: "number",
				args: [term(literal("not a number"))],
			}),
		).toEqual([]);
		expect(
			await ids({
				kind: "arith",
				op: "+",
				left: mixed,
				right: term(literal(1)),
			}),
		).toEqual(["third"]);

		const comparison: Expression = {
			kind: "lt",
			left: quotient,
			right: term(literal(3)),
		};
		expect(await ids(comparison)).toEqual(["second", "third", "first"]);
		expect(
			await ids({
				kind: "call",
				fn: "cond",
				args: [
					mixed.cond,
					matchAll(),
					matchAll(),
					term(literal(2)),
					term(literal(3)),
				],
			}),
		).toEqual(["second", "first"]);
		expect(
			await ids({
				kind: "call",
				fn: "boolean",
				args: [{ kind: "eq", left: name, right: term(literal("Zoe")) }],
			}),
		).toEqual(["first"]);
		expect(await ids(mixed, { limit: 1, offset: 1 })).toEqual(["first"]);
		expect(await ids({ kind: "call", fn: "position", args: [] })).toEqual([
			"second",
			"third",
			"first",
		]);
		expect(
			await ids(
				{ kind: "call", fn: "position", args: [] },
				{ datumOrder: true },
			),
		).toEqual(["first", "second", "third"]);
		expect(await ids(term(literal("2")))).toEqual([]);
		expect(await ids(second, { caseIds: ["third"] })).toEqual([]);
		expect(
			await store.count({
				...read,
				reading: { filter: "casedb" as const },
				datumNodeTest: mixed,
			}),
		).toBe(2);
		const all = await store.query({ ...read, openCaseDatum: true });
		expect(all.map(({ case_id }) => case_id)).toEqual([
			"second",
			"third",
			"first",
		]);
	});
});
