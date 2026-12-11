import { isDeepStrictEqual } from "node:util";
import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";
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

// Both spellings of a Time declaration: the one this migration replaces and
// the one it writes, so a count after the cutover reads the same properties.
const timeDeclarations = conversions
	.filter(({ before }) => before.format === "time")
	.flatMap(({ before, after }) => [before, after]);
// The spellings the live case rule below tags: a clock with `Z` or an offset.
const taggedClock =
	/^[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$/i;

interface CaseTables {
	readonly declarations: string;
	readonly records: string;
	readonly parked: string;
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
		{
			declarations: "public.case_type_schemas",
			records: live.rows[0].records,
			parked: "public.parked_case_values",
		},
		...namespaces.rows.map(({ namespace }) => ({
			declarations: `${namespace}.case_type_schemas`,
			records: `${namespace}.cases`,
			parked: `${namespace}.parked_case_values`,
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

/** Runs inside the migration batch's one transaction, after an earlier
 * migration of the batch has already locked the live case table: the table-wide
 * clock tagging below holds the serving revision's case reads until the batch
 * commits. The revision the batch admits reads the tags from its first request,
 * so they are written here, in the drained cutover
 * `docs/architecture/deployment.md` describes, not by a later script. */
export async function up<DB>(db: Kysely<DB>) {
	await lockTestCopies(db);
	for (const { declarations, records, parked } of await caseTables(db)) {
		await sql`
			alter table ${sql.table(records)}
				add column if not exists legacy_time_tags jsonb not null default '{}'::jsonb
		`.execute(db);
		// An archived entry has its own provenance. Its old value can be
		// restored after a newer value was written under the same name.
		await sql`
			alter table ${sql.table(parked)}
				add column if not exists legacy_time_tag boolean
		`.execute(db);
		await sql`
			update ${sql.table(parked)}
			set legacy_time_tag = true
			where from_type = 'time' and legacy_time_tag is null
				and jsonb_typeof(original_value) = 'string'
				and original_value #>> '{}' ~* '^[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$'
		`.execute(db);
		await sql`
			update ${sql.table(parked)} set legacy_time_tag = false where legacy_time_tag is null
		`.execute(db);
		await sql`alter table ${sql.table(parked)}
			alter column legacy_time_tag set default false,
			alter column legacy_time_tag set not null`.execute(db);
		// Older Z values retain their wall clocks. A pre-cutover value with
		// an explicit offset only needs provenance for safe rollback.
		// Keep the bytes for both kinds and never mark a later write.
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
					and c.properties->>p.name ~* '^[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$'
				group by c.app_id, c.case_id
			)
			update ${sql.table(records)} c
			set legacy_time_tags = c.legacy_time_tags || tags.lexemes
			from tags where c.app_id = tags.app_id and c.case_id = tags.case_id
		`.execute(db);
	}
	await retainedSnapshotClocks(db, "tag");
	await convert(db, false);
}

/** The Time properties of each case type an app declares in `table`. */
async function declaredClocks<DB>(
	db: Kysely<DB>,
	table: string,
	appId: string,
): Promise<ReadonlyMap<string, ReadonlySet<string>>> {
	const found = await sql<{ case_type: string; name: string }>`
		select s.case_type, p.name
		from ${sql.table(table)} s
		cross join lateral jsonb_each(s.schema->'properties') as p(name, declaration)
		where s.app_id = ${appId} and jsonb_typeof(s.schema->'properties') = 'object'
			and p.declaration in (
				select value from jsonb_array_elements(${JSON.stringify(timeDeclarations)}::jsonb)
			)
	`.execute(db);
	const declared = new Map<string, Set<string>>();
	for (const { case_type, name } of found.rows)
		declared.set(case_type, (declared.get(case_type) ?? new Set()).add(name));
	return declared;
}

type SnapshotClocks = "tag" | "count-untagged" | "count-tagged" | "untag";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Walk every device case snapshot `value` holds (an object with `rows` and
 * `indices`), whatever screen, history entry or pending frame holds it, and
 * settle the clocks of its rows exactly where the live case rule above
 * does: a `Z` or offset clock under a property the snapshot's own stored
 * types (`propertyTypes`), else the store's declarations, read as Time.
 * `tag` records each untagged one in the row's `legacy_time_tags`, as a live
 * case row holds it, and `untag` removes every row's tags, which the
 * previous reader does not know; each answers how many it changed. The
 * counts say how many such clocks are untagged, or tagged with their text.
 */
function settleSnapshotClocks(
	value: unknown,
	declared: ReadonlyMap<string, ReadonlySet<string>>,
	mode: SnapshotClocks,
): { readonly value: unknown; readonly clocks: number } {
	let clocks = 0;
	const walk = (node: unknown): unknown => {
		if (Array.isArray(node)) return node.map(walk);
		if (!isRecord(node)) return node;
		const snapshot = Array.isArray(node.rows) && Array.isArray(node.indices);
		const walked: Record<string, unknown> = Object.fromEntries(
			Object.entries(node).map(([key, child]) => [
				key,
				snapshot && key === "rows" ? child : walk(child),
			]),
		);
		if (!snapshot || !Array.isArray(node.rows)) return walked;
		const types = isRecord(node.propertyTypes) ? node.propertyTypes : {};
		walked.rows = node.rows.map((row: unknown) => {
			if (!isRecord(row) || !isRecord(row.properties)) return row;
			const caseType = typeof row.case_type === "string" ? row.case_type : "";
			const stored = isRecord(types[caseType]) ? types[caseType] : undefined;
			const tags = isRecord(row.legacy_time_tags) ? row.legacy_time_tags : {};
			if (mode === "untag") {
				if (row.legacy_time_tags === undefined) return row;
				clocks += Object.keys(tags).length;
				const { legacy_time_tags: _tags, ...untagged } = row;
				return untagged;
			}
			const added: Record<string, string> = {};
			for (const [key, text] of Object.entries(row.properties)) {
				const type =
					stored?.[key] ??
					(declared.get(caseType)?.has(key) ? "time" : undefined);
				if (
					type !== "time" ||
					typeof text !== "string" ||
					!taggedClock.test(text)
				)
					continue;
				if (tags[key] === undefined) {
					if (mode === "count-untagged") clocks += 1;
					if (mode === "tag") added[key] = text;
				} else if (mode === "count-tagged" && tags[key] === text) clocks += 1;
			}
			if (mode === "tag") clocks += Object.keys(added).length;
			return Object.keys(added).length === 0
				? row
				: { ...row, legacy_time_tags: { ...tags, ...added } };
		});
		return walked;
	};
	return { value: walk(value), clocks };
}

/**
 * The device snapshots Nova keeps beyond the live store: each submission
 * receipt's case patch (`form_submission_intents.result`, read again when the
 * same entry is submitted again) and each live App Test's worker sessions
 * (`app_test_sessions.state`), read against the declarations of the store
 * their cases come from: the live store, or the App Test's own namespace.
 * Every one held at the cutover was written before it, so each clock in it
 * is settled here as the live rows' are, and no reader tells an earlier
 * snapshot from a later one. `tag` and `untag` write each changed snapshot
 * back.
 */
async function retainedSnapshotClocks<DB>(
	db: Kysely<DB>,
	mode: SnapshotClocks,
): Promise<number> {
	const write = mode === "tag" || mode === "untag";
	let clocks = 0;
	const declarations = new Map<
		string,
		ReadonlyMap<string, ReadonlySet<string>>
	>();
	const declaredIn = async (table: string, appId: string) => {
		const key = JSON.stringify([table, appId]);
		const known = declarations.get(key);
		if (known) return known;
		const found = await declaredClocks(db, table, appId);
		declarations.set(key, found);
		return found;
	};
	let receipt: readonly string[] | null = null;
	for (;;) {
		const page = await sql<{
			app_id: string;
			project_id: string;
			created_by: string;
			entry_key: string;
			result: Record<string, unknown>;
		}>`
			select app_id, project_id, created_by, entry_key, result
			from public.form_submission_intents
			where jsonb_typeof(result->'caseDatabasePatch'->'rows') = 'array'
				and (${receipt === null}::boolean
					or (app_id, project_id, created_by, entry_key) > (
						${receipt?.[0] ?? ""}::text, ${receipt?.[1] ?? ""}::text,
						${receipt?.[2] ?? ""}::text, ${receipt?.[3] ?? ""}::text))
			order by app_id, project_id, created_by, entry_key
			limit 256`.execute(db);
		for (const row of page.rows) {
			const settled = settleSnapshotClocks(
				row.result,
				await declaredIn("public.case_type_schemas", row.app_id),
				mode,
			);
			clocks += settled.clocks;
			if (write && settled.clocks > 0)
				await sql`
					update public.form_submission_intents
					set result = ${JSON.stringify(settled.value)}::jsonb
					where app_id = ${row.app_id} and project_id = ${row.project_id}
						and created_by = ${row.created_by} and entry_key = ${row.entry_key}
				`.execute(db);
		}
		if (page.rows.length < 256) break;
		const last = page.rows[page.rows.length - 1];
		receipt = [last.app_id, last.project_id, last.created_by, last.entry_key];
	}
	const sessions = await sql<{
		id: string;
		app_id: string;
		state: Record<string, unknown>;
		declarations: string | null;
	}>`
		select test.id, test.app_id, test.state,
			to_regclass(format('%I.case_type_schemas', 'nova_app_test_' || replace(test.id::text, '-', '')))::text as declarations
		from public.app_test_sessions test
		where test.disposed_at is null
		order by test.id`.execute(db);
	for (const session of sessions.rows) {
		const settled = settleSnapshotClocks(
			session.state,
			await declaredIn(
				session.declarations ?? "public.case_type_schemas",
				session.app_id,
			),
			mode,
		);
		clocks += settled.clocks;
		if (write && settled.clocks > 0)
			await sql`
				update public.app_test_sessions
				set state = ${JSON.stringify(settled.value)}::jsonb
				where id = ${session.id}::uuid
			`.execute(db);
	}
	return clocks;
}

/** Read-only checkpoint inventory. Old schemas, including retired ones, may
 * still have tagged clocks. Their provenance cannot be inferred from "Z". */
async function inventory<DB>(
	db: Kysely<DB>,
	{ declarations, records, parked }: CaseTables,
) {
	const metadata = await sql<{ live: boolean; archive: boolean }>`
		select exists (
			select 1 from pg_attribute where attrelid = to_regclass(${records})
				and attname = 'legacy_time_tags' and not attisdropped
		) as live, exists (
			select 1 from pg_attribute where attrelid = to_regclass(${parked})
				and attname = 'legacy_time_tag' and not attisdropped
		) as archive
	`.execute(db);
	const liveTag = metadata.rows[0].live
		? sql`c.legacy_time_tags->d.name`
		: sql`null::jsonb`;
	const archivedTag = metadata.rows[0].archive
		? sql`p.legacy_time_tag`
		: sql`null::boolean`;
	// A rollback drops the markers. A future cutover can only rediscover a
	// clock from an exact matching value under a Time declaration.
	const unclassified = metadata.rows[0].live
		? sql`select count(*)::integer as count
			from ${sql.table(records)} c cross join lateral jsonb_each(c.legacy_time_tags) as tag(name,value)
			where tag.value #>> '{}' ~* 'Z$' and (
				c.properties->tag.name is distinct from tag.value or not exists (
					select 1 from declarations d
					where d.app_id = c.app_id and d.case_type = c.case_type
						and d.name = tag.name and d.before->>'format' = 'time'
				))`
		: sql`select 0 as count`;
	const result = await sql<{
		old_declarations: number;
		new_declarations: number;
		tagged_clocks: number;
		parked_tagged_clocks: number;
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
				${liveTag} as legacy_tag
			from declarations d join ${sql.table(records)} c using (app_id, case_type)
			where c.properties ? d.name
		), archived as (
			select from_type, original_value as value, ${archivedTag} as legacy_tag
			from ${sql.table(parked)} p
			where from_type in ('time', 'int', 'decimal', 'datetime', 'geopoint') or ${archivedTag} = true
		), unclassified as (${unclassified})
		select (select count(*)::integer from declarations where not converted) as old_declarations,
			(select count(*)::integer from declarations where converted) as new_declarations,
			count(*) filter (where before->>'format' = 'time' and (
				value #>> '{}' ~* '^[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+)?Z$'
				and (value = legacy_tag or not converted)
			))::integer + (select count from unclassified) as tagged_clocks,
			(select count(*)::integer from archived where value #>> '{}' ~* '^[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+)?Z$'
				and (legacy_tag = true or (from_type = 'time' and legacy_tag is null))) as parked_tagged_clocks,
			count(*) filter (where value = '""'::jsonb
				or (before->>'type' in ('number','integer') and jsonb_typeof(value) <> 'number')
				or (before->>'format' = 'time' and (
					(value #>> '{}') !~* '(Z|[+-][0-9]{2}:[0-9]{2})$'
					or (converted and value is distinct from legacy_tag)
				)))::integer + (select count(*)::integer from archived
					where (legacy_tag = true and from_type <> 'time' and value #>> '{}' ~* 'Z$')
						or value = '""'::jsonb
						or (from_type in ('int','decimal') and jsonb_typeof(value) <> 'number')
						or (from_type = 'time' and (
							(value #>> '{}') !~* '(Z|[+-][0-9]{2}:[0-9]{2})$' or legacy_tag = false
						))) + (select count from unclassified)
				as requires_new_reader
		from stored
	`.execute(db);
	return result.rows[0];
}

/** Whether this migration's columns are in place: the cutover has run. */
async function cutoverApplied<DB>(
	db: Kysely<DB>,
	records: string,
): Promise<boolean> {
	const found = await sql<{ applied: boolean }>`
		select exists (
			select 1 from pg_attribute where attrelid = to_regclass(${records})
				and attname = 'legacy_time_tags' and not attisdropped
		) as applied
	`.execute(db);
	return found.rows[0].applied;
}

/** A receipt or worker test may still carry a new value after the live
 * case has changed. An older renderer cannot continue that device state.
 * Before the cutover every retained snapshot was written by that renderer,
 * and the cutover settles each one's clocks (`retainedSnapshotClocks`), so
 * after it an untagged clock is a new value. */
async function retainedRuntimeClocks<DB>(
	db: Kysely<DB>,
	cutover: boolean,
): Promise<number> {
	if (!cutover) return 0;
	const found = await sql<{ count: number }>`
		with device_snapshots as (
			select intent.result->'caseDatabasePatch' as snapshot
			from public.form_submission_intents intent
			join public.apps app on app.id = intent.app_id and app.project_id = intent.project_id
			where jsonb_typeof(intent.result->'caseDatabasePatch'->'rows') = 'array'
			union all
			select retained.snapshot
			from public.app_test_sessions test
			cross join lateral jsonb_path_query(
				test.state, 'strict $.** ? (@.type() == "object" && @.rows.type() == "array" && @.indices.type() == "array")'
			) retained(snapshot)
			where test.disposed_at is null and test.expires_at > statement_timestamp()
		)
		select count(*)::integer as count
		from device_snapshots d
		where exists (
			select 1
			from jsonb_array_elements(d.snapshot->'rows') as saved(row)
			cross join lateral jsonb_each(saved.row->'properties') as leaf(name, value)
			cross join lateral (select
				d.snapshot->'propertyTypes'->(saved.row->>'case_type')->leaf.name as type,
				saved.row->'legacy_time_tags'->leaf.name as legacy
			) as reading
			where jsonb_typeof(leaf.value) = 'string' and (
				(reading.type = '"time"'::jsonb and leaf.value is distinct from reading.legacy)
				or (reading.type is distinct from '"time"'::jsonb and leaf.value = reading.legacy
					and (leaf.value #>> '{}') ~* 'Z$')
			)
		)
	`.execute(db);
	return found.rows[0].count;
}

/** The preceding writer validates every present property the case type
 * declares, including values a native type change retained. Use its JSON
 * Schema formats and bounds so rollback can't strand an otherwise editable case. */
async function oldWriterIncompatibleRows<DB>(
	db: Kysely<DB>,
	tables: CaseTables,
): Promise<number> {
	let ajv: Ajv2020 | undefined;
	const validators = new Map<
		string,
		{
			readonly keys: readonly string[];
			readonly accepts: ReturnType<Ajv2020["compile"]>;
		}
	>();
	let after: string | null = null;
	let incompatible = 0;
	for (;;) {
		const page = await sql<{
			case_id: string;
			properties: Record<string, unknown>;
			declared: Record<string, object>;
		}>`
			select c.case_id, c.properties, s.schema->'properties' as declared
			from ${sql.table(tables.records)} c
			join ${sql.table(tables.declarations)} s using (app_id, case_type)
			where (${after}::text is null or c.case_id > ${after}::text)
				and c.properties <> '{}'::jsonb and jsonb_typeof(s.schema->'properties') = 'object'
			order by c.case_id
			limit 256`.execute(db);
		for (const row of page.rows) {
			const signature = JSON.stringify(row.declared);
			let validator = validators.get(signature);
			if (validator === undefined) {
				if (ajv === undefined) {
					ajv = new Ajv2020({ strict: false, strictNumbers: true });
					addFormats(ajv);
				}
				const keys = Object.keys(row.declared);
				const properties = Object.fromEntries(
					Object.entries(row.declared).map(([key, schema]) => [
						key,
						conversions.find(({ after }) => isDeepStrictEqual(after, schema))
							?.before ?? schema,
					]),
				);
				validator = {
					keys,
					accepts: ajv.compile({ type: "object", properties }),
				};
				validators.set(signature, validator);
			}
			const present = Object.fromEntries(
				validator.keys.flatMap((key) =>
					Object.hasOwn(row.properties, key)
						? [[key, row.properties[key]]]
						: [],
				),
			);
			if (!validator.accepts(present)) incompatible += 1;
		}
		if (page.rows.length < 256) return incompatible;
		after = page.rows.at(-1)?.case_id ?? null;
	}
}

export async function submittedPropertyInventory<DB>(db: Kysely<DB>) {
	const tables = await caseTables(db);
	const totals = {
		old_declarations: 0,
		new_declarations: 0,
		tagged_clocks: 0,
		parked_tagged_clocks: 0,
		requires_new_reader: 0,
	};
	for (const tablesInSchema of tables) {
		const count = await inventory(db, tablesInSchema);
		for (const key of Object.keys(totals) as (keyof typeof totals)[])
			totals[key] += count[key];
	}
	const cutover = await cutoverApplied(db, tables[0].records);
	const retainedDeviceStates = await retainedRuntimeClocks(db, cutover);
	const retainedSnapshotClockCount = await retainedSnapshotClocks(
		db,
		cutover ? "count-tagged" : "count-untagged",
	);
	let oldWriterIncompatible = 0;
	for (const tablesInSchema of tables)
		oldWriterIncompatible += await oldWriterIncompatibleRows(
			db,
			tablesInSchema,
		);
	return {
		...totals,
		retained_device_states: retainedDeviceStates,
		retained_snapshot_clocks: retainedSnapshotClockCount,
		old_writer_incompatible_rows: oldWriterIncompatible,
		requires_new_reader: totals.requires_new_reader + retainedDeviceStates,
		test_namespaces: tables.length - 1,
	};
}

export async function down<DB>(db: Kysely<DB>) {
	await lockTestCopies(db);
	const result = await submittedPropertyInventory(db);
	if (result.requires_new_reader || result.old_writer_incompatible_rows)
		throw new Error(
			"Saved case values require forward recovery or restoration of the cutover checkpoint.",
		);
	await convert(db, true);
	await retainedSnapshotClocks(db, "untag");
	for (const { records, parked } of await caseTables(db)) {
		await sql`alter table ${sql.table(records)} drop column if exists legacy_time_tags`.execute(
			db,
		);
		await sql`alter table ${sql.table(parked)} drop column if exists legacy_time_tag`.execute(
			db,
		);
	}
}
