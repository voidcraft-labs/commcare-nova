import { sql } from "kysely";
import { schemaForDataType } from "@/lib/domain/expression/jsonSchema";
import { expect, makeCaseRow, test } from "../../sql/__tests__/setup";
import {
	down,
	submittedPropertyInventory,
	up,
} from "../20261210020000_submitted_property_values";

test("converts active and retired declarations and retains every stored spelling through recovery", async ({
	db,
}) => {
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
	expect(await submittedPropertyInventory(db)).toMatchObject({
		old_declarations: 4,
		new_declarations: 0,
		tagged_clocks: 2,
		requires_new_reader: 0,
	});
	await up(db);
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
	await down(db);
	expect(await declarations()).toEqual(
		types.map((type) => ({
			case_type: type,
			is_active: type === "active",
			schema: previous,
		})),
	);
	await up(db);
	for (const properties of [
		{ age: "" },
		{ seen: "10:00:00.000" },
		{ age: "007" },
	]) {
		await db
			.updateTable("cases")
			.set({ properties: JSON.stringify(properties) })
			.where("case_id", "=", "retired")
			.execute();
		expect((await submittedPropertyInventory(db)).requires_new_reader).toBe(1);
		await expect(down(db)).rejects.toThrow("forward recovery");
		expect((await rows())[1]).toEqual({ properties });
	}
});
