import { type Kysely, sql } from "kysely";
import { beforeEach, expect, test } from "vitest";
import { schemaForDataType } from "@/lib/domain/expression/jsonSchema";
import { restoreAppTestState } from "@/lib/preview/app-tests/retainedState";
import { castAnswerText } from "@/lib/preview/engine/answerCast";
import {
	restoredCaseValue,
	restoredLegacyWallClock,
} from "../../restoredCaseValue";
import { setupPerTestDatabase } from "../../sql/__tests__/perTestDatabase";
import { makeCaseRow } from "../../sql/__tests__/setup";
import type { Database } from "../../sql/database";
import {
	down as migrateDown,
	up as migrateUp,
	submittedPropertyInventory,
} from "../20261210020000_submitted_property_values";

// These migrations acquire exclusive locks on tables other suites use.
const isolated = setupPerTestDatabase({
	databaseNamePrefix: "pg_submitted_properties_",
	schema: "migrated",
});
const database = () => isolated.db as Kysely<Database>;
const up = (db: Kysely<Database>) => db.transaction().execute(migrateUp);
const down = (db: Kysely<Database>) => db.transaction().execute(migrateDown);

beforeEach(async () => {
	await sql`insert into public.apps (id, owner, project_id, app_name, app_name_lower)
  values ('app-test', 'project-test', 'project-test', 'app-test', 'app-test')`.execute(
		database(),
	);
});

// This journey performs several successive Postgres DDL cutovers and scans.
test("converts active and retired declarations and retains every stored spelling through recovery", {
	timeout: 25_000,
}, async () => {
	const db = database();
	const app = "app-test",
		project = "project-test";
	const previous = {
		type: "object",
		additionalProperties: false,
		properties: {
			age: { type: "integer", minimum: -2147483648, maximum: 2147483647 },
			seen: { type: "string", format: "time" },
			other: { type: "string" },
		},
	};
	const types = ["active", "retired"];
	for (const type of types) {
		await sql`insert into case_type_schemas (app_id,case_type,schema,synced_seq,retired_seq) values
			(${app},${type},${JSON.stringify(previous)}::jsonb,2,${type === "retired" ? 3 : null})`.execute(
			db,
		);
		await db
			.insertInto("cases")
			.values(
				makeCaseRow({
					app_id: app,
					project_id: project,
					case_type: type,
					case_id: type,
					properties: JSON.stringify({ age: 7, seen: "10:00:00.000Z" }),
				}),
			)
			.execute();
	}
	await sql`alter table public.parked_case_values drop column legacy_time_tag`.execute(
		db,
	);
	await sql`insert into public.parked_case_values
		(app_id,case_id,case_type,property,original_value,reason,from_type,to_type)
		values (${app},'active','active','seen','"07:50:00Z"'::jsonb,'Changed type','time','int')`.execute(
		db,
	);
	expect(await submittedPropertyInventory(db)).toMatchObject({
		old_declarations: 4,
		new_declarations: 0,
		tagged_clocks: 2,
		parked_tagged_clocks: 1,
		requires_new_reader: 0,
	});
	await up(db);
	const declarations = async () =>
		db
			.selectFrom("case_type_schemas")
			.select(["case_type", "is_active", "schema"])
			.where("app_id", "=", app)
			.orderBy("case_type")
			.execute();
	expect(await declarations()).toEqual(
		types.map((type) => ({
			case_type: type,
			is_active: type === "active",
			schema: {
				...previous,
				properties: {
					...previous.properties,
					age: schemaForDataType("int"),
					seen: schemaForDataType("time"),
				},
			},
		})),
	);
	expect(await submittedPropertyInventory(db)).toMatchObject({
		old_declarations: 0,
		new_declarations: 4,
		tagged_clocks: 2,
		parked_tagged_clocks: 1,
		requires_new_reader: 0,
	});
	const rows = async () =>
		db
			.selectFrom("cases")
			.select("properties")
			.where("app_id", "=", app)
			.orderBy("case_type")
			.execute();
	expect(await rows()).toEqual(
		types.map(() => ({ properties: { age: 7, seen: "10:00:00.000Z" } })),
	);
	expect(
		await db
			.selectFrom("parked_case_values")
			.select(["original_value", "legacy_time_tag"])
			.where("app_id", "=", app)
			.executeTakeFirstOrThrow(),
	).toEqual({ original_value: "07:50:00Z", legacy_time_tag: true });
	const declareClockAs = async (dataType: "time" | "text") => {
		await sql`update case_type_schemas set schema = jsonb_set(
			schema, '{properties,seen}', ${JSON.stringify(schemaForDataType(dataType))}::jsonb
		) where app_id = ${app} and case_type = 'active'`.execute(db);
	};
	await declareClockAs("text");
	expect((await submittedPropertyInventory(db)).requires_new_reader).toBe(1);
	await expect(down(db)).rejects.toThrow("forward recovery");
	await declareClockAs("time");
	const recordArchiveSource = (from_type: "time" | "text") =>
		db
			.updateTable("parked_case_values")
			.set({ from_type })
			.where("app_id", "=", app)
			.execute();
	await recordArchiveSource("text");
	expect((await submittedPropertyInventory(db)).requires_new_reader).toBe(1);
	await expect(down(db)).rejects.toThrow("forward recovery");
	await recordArchiveSource("time");
	await down(db);
	expect(await declarations()).toEqual(
		types.map((type) => ({
			case_type: type,
			is_active: type === "active",
			schema: previous,
		})),
	);
	await up(db);
	const sameClock = "10:00:00.000Z";
	await db
		.insertInto("cases")
		.values(
			makeCaseRow({
				app_id: app,
				project_id: project,
				case_type: "active",
				case_id: "new-clock",
				properties: JSON.stringify({ seen: sameClock }),
			}),
		)
		.execute();
	await up(db);
	const clocks = await db
		.selectFrom("cases")
		.select(["case_id", "properties", "legacy_time_tags"])
		.where("case_id", "in", ["active", "new-clock"])
		.orderBy("case_id")
		.execute();
	expect(clocks.map((clock) => clock.properties.seen)).toEqual([
		sameClock,
		sameClock,
	]);
	expect(clocks.map((clock) => clock.legacy_time_tags)).toEqual([
		{ seen: sameClock },
		{},
	]);
	const previousZone = process.env.TZ;
	try {
		process.env.TZ = "Asia/Kolkata";
		expect(
			clocks.map((clock) => {
				const value = restoredLegacyWallClock(
					clock,
					"seen",
					clock.properties.seen,
				);
				if (typeof value !== "string") throw new Error("Missing clock");
				return castAnswerText("time", value, "Asia/Kolkata");
			}),
		).toEqual([
			{ ok: true, text: "10:00:00.000" },
			{ ok: true, text: "15:30:00.000" },
		]);
	} finally {
		if (previousZone === undefined) delete process.env.TZ;
		else process.env.TZ = previousZone;
	}
	expect((await submittedPropertyInventory(db)).requires_new_reader).toBe(1);
	await expect(down(db)).rejects.toThrow("forward recovery");
	await db.deleteFrom("cases").where("case_id", "=", "new-clock").execute();
	const newArchive = ["10:00:00.000", "2.5"];
	for (const [index, fromType] of ["time", "decimal"].entries()) {
		await sql`insert into public.parked_case_values
			(app_id,case_id,case_type,property,original_value,reason,from_type,to_type)
			values (${app},'active','active',${`written_${fromType}`},
				${JSON.stringify(newArchive[index])}::jsonb,'Changed after cutover',${fromType},'int')`.execute(
			db,
		);
	}
	expect((await submittedPropertyInventory(db)).requires_new_reader).toBe(2);
	await expect(down(db)).rejects.toThrow("forward recovery");
	await db
		.deleteFrom("parked_case_values")
		.where("app_id", "=", app)
		.where("reason", "=", "Changed after cutover")
		.execute();
	for (const properties of [
		{ age: "" },
		{ seen: "10:00:00.000" },
		{ age: "007" },
	]) {
		await db
			.updateTable("cases")
			.set({ properties: JSON.stringify(properties), legacy_time_tags: "{}" })
			.where("case_id", "=", "retired")
			.execute();
		// down uses this same inventory before touching stored rows.
		expect((await submittedPropertyInventory(db)).requires_new_reader).toBe(1);
		expect((await rows())[1]).toEqual({ properties });
	}
});

test("can reverse the cutover with preexisting explicitly zoned Time values", {
	timeout: 20_000,
}, async () => {
	const db = database();
	const time = "09:15:00.000+05:30";
	const schema = {
		type: "object",
		additionalProperties: false,
		properties: { time: { type: "string", format: "time" } },
	};
	await sql`INSERT INTO case_type_schemas (app_id,case_type,schema,synced_seq)
		VALUES ('app-test','offset',${JSON.stringify(schema)}::jsonb,2)`.execute(
		db,
	);
	await db
		.insertInto("cases")
		.values(
			makeCaseRow({
				app_id: "app-test",
				project_id: "project-test",
				case_id: "offset-case",
				case_type: "offset",
				properties: JSON.stringify({ time }),
			}),
		)
		.execute();
	await sql`ALTER TABLE public.parked_case_values DROP COLUMN legacy_time_tag`.execute(
		db,
	);
	await sql`INSERT INTO public.parked_case_values
		(app_id,case_id,case_type,property,original_value,reason,from_type,to_type)
		VALUES ('app-test','offset-case','offset','kept-time',${JSON.stringify(time)}::jsonb,'Changed type','time','int')`.execute(
		db,
	);
	expect((await submittedPropertyInventory(db)).requires_new_reader).toBe(0);
	await up(db);
	expect((await submittedPropertyInventory(db)).requires_new_reader).toBe(0);
	const row = await db
		.selectFrom("cases")
		.select(["properties", "legacy_time_tags"])
		.where("case_id", "=", "offset-case")
		.executeTakeFirstOrThrow();
	expect(row.legacy_time_tags).toEqual({ time });
	// Historic explicit offsets still reach the normal receiving cast.
	expect(restoredLegacyWallClock(row, "time", row.properties.time)).toBe(time);
	await down(db);
	expect((await submittedPropertyInventory(db)).old_declarations).toBe(1);
	const after = await db
		.selectFrom("cases")
		.select("properties")
		.where("case_id", "=", "offset-case")
		.executeTakeFirstOrThrow();
	expect(after.properties.time).toBe(time);
});

test("converts existing App Test copies and includes their new values in the recovery check", async () => {
	const db = database();
	const testId = "412fe879-b45b-4af9-9d6f-c7c7f83a920e";
	const namespace = "nova_app_test_412fe879b45b4af99d6fc7c7f83a920e";
	const apps = sql.table(`${namespace}.apps`);
	const declarations = sql.table(`${namespace}.case_type_schemas`);
	const cases = sql.table(`${namespace}.cases`);
	const parked = sql.table(`${namespace}.parked_case_values`);
	await sql`select public.nova_create_app_test_namespace(${testId}::uuid)`.execute(
		db,
	);
	await sql`alter table ${cases} drop column legacy_time_tags`.execute(db);
	await sql`alter table ${parked} drop column legacy_time_tag`.execute(db);
	await sql`insert into ${apps} (id,owner,project_id,app_name,app_name_lower)
		values ('app-test','project-test','project-test','App Test','app test')`.execute(
		db,
	);
	const previous = {
		type: "object",
		additionalProperties: false,
		properties: {
			weight: { type: "number" },
			seen: { type: "string", format: "time" },
		},
	};
	await sql`insert into ${declarations} (app_id,case_type,schema,synced_seq)
		values ('app-test','patient',${JSON.stringify(previous)}::jsonb,1)`.execute(
		db,
	);
	await sql`insert into ${cases} (app_id,project_id,owner_id,case_type,case_id,case_name,properties)
		values ('app-test','project-test','project-test','patient','patient-1','Patient','{"weight":7,"seen":"10:00:00.000Z"}')`.execute(
		db,
	);
	expect(await submittedPropertyInventory(db)).toMatchObject({
		test_namespaces: 1,
		old_declarations: 2,
		tagged_clocks: 1,
		requires_new_reader: 0,
	});
	await up(db);
	expect(
		(await sql`select schema from ${declarations}`.execute(db)).rows,
	).toEqual([
		{
			schema: {
				...previous,
				properties: {
					weight: schemaForDataType("decimal"),
					seen: schemaForDataType("time"),
				},
			},
		},
	]);
	expect(
		(await sql`select legacy_time_tags from ${cases}`.execute(db)).rows,
	).toEqual([{ legacy_time_tags: { seen: "10:00:00.000Z" } }]);
	await sql`update ${cases} set properties = '{"weight":"7","seen":"10:00:00.000"}'::jsonb,
		legacy_time_tags = '{}'::jsonb`.execute(db);
	expect(await submittedPropertyInventory(db)).toMatchObject({
		test_namespaces: 1,
		old_declarations: 0,
		new_declarations: 2,
		requires_new_reader: 2,
	});
	await expect(down(db)).rejects.toThrow("forward recovery");
}, 20_000);

test("requires the new reader for retained worker clocks after the live case is gone", async () => {
	const db = database();
	const app = "forms-with-retained-device-clock";
	const project = "clock-project";
	const testId = "ce9af6b9-de4d-4a22-9ce4-a0208bb1d257";
	const previousText = "10:00:00.000Z";
	const deviceState = {
		propertyTypes: { person: { answer: "time", note: "text" } },
		rows: [
			{
				case_id: "removed-person",
				case_type: "person",
				properties: { answer: previousText, note: previousText },
				legacy_time_tags: {},
			},
		],
		indices: [],
	};
	await sql`insert into public.apps (id, owner, project_id, app_name, app_name_lower)
		values (${app}, 'worker', ${project}, 'Clock app', 'clock app')`.execute(
		db,
	);
	const receipt = JSON.stringify({ caseDatabasePatch: deviceState });
	await sql`insert into public.form_submission_intents
		(app_id, project_id, created_by, entry_key, form_uuid, app_mutation_seq, request_digest, result)
		values (${app}, ${project}, 'worker', 'entry', '65eb5bd2-5e15-4a02-afc8-aab7384e2ddf', 1, 'digest', ${receipt}::jsonb)`.execute(
		db,
	);
	const testState = JSON.stringify({ screen: { entryCases: deviceState } });
	await sql`insert into public.app_test_sessions
		(id, app_id, project_id, created_by, request_id, request_digest, blueprint_seq,
		 blueprint_digest, runtime_version, snapshot, state)
		values (${testId}::uuid, ${app}, ${project}, 'worker', 'request', 'digest', 1,
		 'digest', 21, '{}'::jsonb, ${testState}::jsonb)`.execute(db);

	expect(await submittedPropertyInventory(db)).toMatchObject({
		retained_device_states: 2,
		requires_new_reader: 2,
	});
	await expect(down(db)).rejects.toThrow("forward recovery");

	await sql`update public.app_test_sessions set expires_at = statement_timestamp() - interval '1 second'
		where id = ${testId}::uuid`.execute(db);
	await sql`update public.form_submission_intents set result =
		jsonb_set(result, '{caseDatabasePatch,rows,0,legacy_time_tags,answer}', to_jsonb(${previousText}::text))
		where app_id = ${app}`.execute(db);
	await sql`update public.form_submission_intents set result =
		jsonb_set(result, '{caseDatabasePatch,propertyTypes,person,answer}', '"text"'::jsonb)
		where app_id = ${app}`.execute(db);
	// Soft-deleted apps can still be restored with their submission receipts.
	await sql`update public.apps set deleted_at = statement_timestamp() where id = ${app}`.execute(
		db,
	);
	expect(await submittedPropertyInventory(db)).toMatchObject({
		retained_device_states: 1,
		requires_new_reader: 1,
	});
	await sql`update public.form_submission_intents set result =
		result #- '{caseDatabasePatch,rows,0,legacy_time_tags,answer}' where app_id = ${app}`.execute(
		db,
	);
	expect(await submittedPropertyInventory(db)).toMatchObject({
		retained_device_states: 0,
		requires_new_reader: 0,
	});
}, 20_000);

test("settles the clocks of retained receipts and App Test sessions at the cutover", async () => {
	const db = database();
	const app = "app-test";
	const project = "project-test";
	const testId = "6f0c2d55-0c43-4f0e-9a3e-2f7b7c1d9a10";
	const namespace = "nova_app_test_6f0c2d550c434f0e9a3e2f7b7c1d9a10";
	const clock = "07:00:00.000Z";
	const previous = {
		type: "object",
		additionalProperties: false,
		properties: {
			arrival: { type: "string", format: "time" },
			note: { type: "string" },
		},
	};
	await sql`select public.nova_create_app_test_namespace(${testId}::uuid)`.execute(
		db,
	);
	await sql`insert into ${sql.table(`${namespace}.apps`)} (id,owner,project_id,app_name,app_name_lower)
		values (${app},${project},${project},'App Test','app test')`.execute(db);
	await sql`insert into ${sql.table(`${namespace}.case_type_schemas`)} (app_id,case_type,schema,synced_seq)
		values (${app},'visit',${JSON.stringify(previous)}::jsonb,1)`.execute(db);
	const visit = (properties: Record<string, string>) => ({
		case_id: "visit-1",
		app_id: app,
		case_type: "visit",
		owner_id: "worker",
		status: "open",
		opened_on: null,
		modified_on: null,
		closed_on: null,
		case_name: "Visit",
		external_id: null,
		parent_case_id: null,
		properties,
	});
	/* Saved before the cutover: no row carries a tag. The worker's device
	 * snapshot names no stored types, so the App Test's own declarations
	 * decide its clock; the form's entry snapshot and the receipt name
	 * theirs. A bare clock and a `Z` text that is no Time stay as they are. */
	const saved = visit({ arrival: clock, note: clock });
	const entryCases = {
		rows: [visit({ arrival: clock, note: "07:00:00.000" })],
		indices: [],
		propertyTypes: { visit: { arrival: "time", note: "text" } },
	};
	const state = {
		primarySessionId: "primary",
		sessionOrder: ["primary"],
		sessions: {
			primary: {
				language: "en",
				platform: "web-apps",
				androidDeviceId: "install",
				personaUuid: null,
				screen: { kind: "form", entryCases },
				history: [],
				selections: {},
				deviceCases: { rows: [saved], indices: [] },
			},
		},
	};
	await sql`insert into public.app_test_sessions
		(id, app_id, project_id, created_by, request_id, request_digest, blueprint_seq,
		 blueprint_digest, runtime_version, snapshot, state)
		values (${testId}::uuid, ${app}, ${project}, 'worker', 'request', 'digest', 1,
		 'digest', 21, '{}'::jsonb, ${JSON.stringify(state)}::jsonb)`.execute(db);
	await sql`insert into public.form_submission_intents
		(app_id, project_id, created_by, entry_key, form_uuid, app_mutation_seq, request_digest, result)
		values (${app}, ${project}, 'worker', 'entry', '65eb5bd2-5e15-4a02-afc8-aab7384e2ddf', 1, 'digest',
		 ${JSON.stringify({ caseDatabasePatch: entryCases })}::jsonb)`.execute(db);
	/* Left untagged, the cutover's reader would read each typed clock as an
	 * explicit UTC one, and a rollback check counts each snapshot holding one
	 * as holding new values. */
	expect(await submittedPropertyInventory(db)).toMatchObject({
		retained_device_states: 3,
		retained_snapshot_clocks: 0,
	});
	await up(db);
	const stored = async () => {
		const session = await sql<{ state: Record<string, unknown> }>`
			select state from public.app_test_sessions where id = ${testId}::uuid`.execute(
			db,
		);
		const receipt = await sql<{
			result: { caseDatabasePatch: typeof entryCases };
		}>`select result from public.form_submission_intents where app_id = ${app}`.execute(
			db,
		);
		return {
			session: restoreAppTestState(session.rows[0].state).sessions.primary,
			receipt: receipt.rows[0].result.caseDatabasePatch.rows[0],
		};
	};
	const settled = await stored();
	const tagged = { arrival: clock };
	expect(settled.session.deviceCases.rows[0].legacy_time_tags).toEqual(tagged);
	const entry = settled.session.screen;
	if (entry.kind !== "form") throw new Error("Expected the form's entry.");
	expect(entry.entryCases.rows[0].legacy_time_tags).toEqual(tagged);
	expect(settled.receipt).toMatchObject({ legacy_time_tags: tagged });
	// Each one reads the wall clock its worker was shown, as a live case does.
	for (const row of [
		settled.session.deviceCases.rows[0],
		entry.entryCases.rows[0],
	])
		expect(restoredCaseValue(row, "arrival", row.properties.arrival)).toBe(
			"07:00:00.000",
		);
	expect(
		restoredCaseValue(
			settled.session.deviceCases.rows[0],
			"note",
			settled.session.deviceCases.rows[0].properties.note,
		),
	).toBe(clock);
	expect(await submittedPropertyInventory(db)).toMatchObject({
		retained_device_states: 0,
		retained_snapshot_clocks: 3,
		requires_new_reader: 0,
	});
	// The reverse path leaves no tag the previous reader does not know.
	await down(db);
	const reversed = await stored();
	expect(reversed.session.deviceCases.rows[0]).not.toHaveProperty(
		"legacy_time_tags",
	);
	expect(reversed.receipt).not.toHaveProperty("legacy_time_tags");
	await up(db);
	expect((await stored()).session.deviceCases.rows[0].legacy_time_tags).toEqual(
		tagged,
	);
}, 25_000);

test("fences rollback when a native retype leaves values the preceding writer cannot edit", async () => {
	const db = database();
	const app = "app-test";
	const declaration = {
		type: "object",
		additionalProperties: false,
		properties: {
			visit: schemaForDataType("datetime"),
			count: schemaForDataType("int"),
			notes: schemaForDataType("text"),
		},
	};
	await sql`insert into case_type_schemas (app_id,case_type,schema,synced_seq)
		values (${app},'visit',${JSON.stringify(declaration)}::jsonb,2)`.execute(
		db,
	);
	await db
		.insertInto("cases")
		.values(
			makeCaseRow({
				app_id: app,
				project_id: "project-test",
				case_type: "visit",
				case_id: "retained-props",
				properties: JSON.stringify({
					visit: "unknown",
					count: 7.5,
					notes: "keep this",
				}),
			}),
		)
		.execute();
	expect(await submittedPropertyInventory(db)).toMatchObject({
		requires_new_reader: 0,
		old_writer_incompatible_rows: 1,
	});
	await expect(down(db)).rejects.toThrow("forward recovery");
	const held = await db
		.selectFrom("cases")
		.select("properties")
		.where("case_id", "=", "retained-props")
		.executeTakeFirstOrThrow();
	expect(held.properties).toEqual({
		visit: "unknown",
		count: 7.5,
		notes: "keep this",
	});
});
