import { type Kysely, sql } from "kysely";

// Freeze the canonical property declarations consumed by this migration.
const decimalToken = String.raw`-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?`;
const previous = [
	{ type: "integer", minimum: -2147483648, maximum: 2147483647 },
	{ type: "number" },
	{ type: "string", format: "time" },
	{ type: "string", format: "date-time" },
	{ type: "string", pattern: `^${decimalToken}(?: ${decimalToken}){3}$` },
];
const conversions = previous.map((before) => ({
	before,
	after: {
		anyOf: [
			before.format === "time"
				? { type: "string", format: "iso-time" }
				: before,
			...(before.type === "number"
				? [{ type: "string", format: "nova-submitted-decimal" }]
				: []),
			{ const: "" },
		],
	},
}));

interface CaseTables {
	readonly declarations: string;
	readonly records: string;
}

async function caseTables<DB>(db: Kysely<DB>): Promise<CaseTables[]> {
	const live = await sql<{ records: string }>`
		select case when to_regclass('nova_case_runtime.cases') is null
			then 'public.cases' else 'nova_case_runtime.cases' end as records
	`.execute(db);
	const namespaces = await sql<{ namespace: string }>`
		select n.nspname as namespace from pg_class c
			join pg_namespace n on n.oid = c.relnamespace
		where n.nspname ~ '^nova_app_test_[0-9a-f]{32}$'
			and c.relname = 'case_type_schemas' and c.relkind = 'r'
		order by n.nspname`.execute(db);
	return [
		{ declarations: "public.case_type_schemas", records: live.rows[0].records },
		...namespaces.rows.map(({ namespace }) => ({
			declarations: `${namespace}.case_type_schemas`,
			records: `${namespace}.cases`,
		})),
	];
}

async function convert<DB>(db: Kysely<DB>, reverse: boolean) {
	const pairs = reverse
		? conversions.map(({ before, after }) => ({ before: after, after: before }))
		: conversions;
	for (const { declarations } of await caseTables(db)) {
		await sql`
			with changes as (select * from jsonb_to_recordset(${JSON.stringify(pairs)}::jsonb) as m(before jsonb, after jsonb))
			update ${sql.table(declarations)} s set schema = jsonb_set(s.schema, '{properties}', (
				select jsonb_object_agg(p.name, coalesce(c.after, p.declaration))
				from jsonb_each(s.schema->'properties') as p(name,declaration)
				left join changes c on c.before = p.declaration
			)) where exists (
				select 1 from jsonb_each(s.schema->'properties') as p(name,declaration)
				join changes c on c.before = p.declaration
			)
		`.execute(db);
	}
}

async function lockTestCopies<DB>(db: Kysely<DB>) {
	// Start, advance and disposal take a row lock on this table before
	// touching a copy. Wait for those transactions before listing copies.
	await sql`LOCK TABLE public.app_test_sessions IN EXCLUSIVE MODE`.execute(db);
}

export async function up<DB>(db: Kysely<DB>) {
	await lockTestCopies(db);
	for (const { declarations, records } of await caseTables(db)) {
		await sql`
			alter table ${sql.table(records)}
				add column if not exists legacy_time_tags jsonb not null default '{}'::jsonb
		`.execute(db);
		// Older Nova meant Z as a wall-clock storage tag. Record the exact
		// spelling per property before widening the schema, without rewriting
		// the property itself or tagging any values written after the cutover.
		await sql`
			with clock_properties as (
				select s.app_id, s.case_type, p.name
				from ${sql.table(declarations)} s
				cross join lateral jsonb_each(s.schema->'properties') as p(name,declaration)
				where p.declaration = '{"type":"string","format":"time"}'::jsonb
			), tags as (
				select c.app_id, c.case_id, jsonb_object_agg(p.name, c.properties->p.name) as lexemes
				from ${sql.table(records)} c
				join clock_properties p using (app_id, case_type)
				where jsonb_typeof(c.properties->p.name) = 'string'
					and c.properties->>p.name ~* '^[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+)?Z$'
				group by c.app_id, c.case_id
			)
			update ${sql.table(records)} c
			set legacy_time_tags = c.legacy_time_tags || tags.lexemes
			from tags where c.app_id = tags.app_id and c.case_id = tags.case_id
		`.execute(db);
	}
	await convert(db, false);
}

/** Read-only checkpoint inventory. Old schemas, including retired ones, may
 * still have tagged clocks. Their provenance cannot be inferred from "Z". */
async function inventory<DB>(
	db: Kysely<DB>,
	{ declarations, records }: CaseTables,
) {
	const result = await sql<{
		old_declarations: number;
		new_declarations: number;
		tagged_clocks: number;
		requires_new_reader: number;
	}>`
		with mapping as (
			select * from jsonb_to_recordset(${JSON.stringify(conversions)}::jsonb) as m(before jsonb, after jsonb)
		), declarations as (
			select s.app_id, s.case_type, p.name, m.before, m.after = p.declaration as converted
			from ${sql.table(declarations)} s cross join lateral jsonb_each(s.schema->'properties') as p(name,declaration)
			join mapping m on p.declaration in (m.before,m.after)
		), stored as (
			select d.before, d.converted, c.properties -> d.name as value,
				to_jsonb(c)->'legacy_time_tags'->d.name as legacy_tag
			from declarations d join ${sql.table(records)} c using (app_id, case_type)
			where c.properties ? d.name
		)
		select (select count(*)::integer from declarations where not converted) as old_declarations,
			(select count(*)::integer from declarations where converted) as new_declarations,
			count(*) filter (where before->>'format' = 'time' and (
				value = legacy_tag or (not converted and value #>> '{}' ~* '^[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+)?Z$')
			))::integer as tagged_clocks,
			count(*) filter (where value = '""'::jsonb
				or (before->>'type' in ('number','integer') and jsonb_typeof(value) <> 'number')
				or (before->>'format' = 'time' and (
					(value #>> '{}') !~* '(Z|[+-][0-9]{2}:[0-9]{2})$'
					or (converted and value is distinct from legacy_tag and value #>> '{}' ~* 'Z$')
				)))::integer
				as requires_new_reader
		from stored
	`.execute(db);
	return result.rows[0];
}

export async function submittedPropertyInventory<DB>(db: Kysely<DB>) {
	const tables = await caseTables(db);
	const totals = {
		old_declarations: 0,
		new_declarations: 0,
		tagged_clocks: 0,
		requires_new_reader: 0,
	};
	for (const tablesInSchema of tables) {
		const count = await inventory(db, tablesInSchema);
		for (const key of Object.keys(totals) as (keyof typeof totals)[])
			totals[key] += count[key];
	}
	return { ...totals, test_namespaces: tables.length - 1 };
}

export async function down<DB>(db: Kysely<DB>) {
	await lockTestCopies(db);
	if ((await submittedPropertyInventory(db)).requires_new_reader)
		throw new Error(
			"Saved case values require forward recovery or restoration of the cutover checkpoint.",
		);
	await convert(db, true);
	for (const { records } of await caseTables(db))
		await sql`alter table ${sql.table(records)} drop column if exists legacy_time_tags`.execute(
			db,
		);
}
