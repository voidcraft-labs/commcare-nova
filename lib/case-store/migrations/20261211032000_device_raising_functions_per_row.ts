import { type Kysely, sql } from "kysely";

/**
 * The device functions a value can make fail are evaluated only for a row.
 *
 * Core evaluates a case list's filter, columns and sort keys once per case,
 * so a list with no cases is empty even when a call in it fails for every
 * case. Postgres evaluates an IMMUTABLE call whose arguments are all decided
 * before the query runs while it plans the statement, and a STABLE one while
 * it estimates a comparison with a column and as a filter checked before the
 * first row; it evaluates a VOLATILE call only where a row reaches it. A
 * filter such as `count-selected(5) > 0` therefore failed the read and the
 * count of a list with no cases. Each function here fails on some value an
 * author can write, so each is VOLATILE. `nova_device_date_text` reads
 * `nova_device_date_parts` and follows it, since Postgres folds an IMMUTABLE
 * SQL function over a VOLATILE body instead of inlining it. No index,
 * constraint or generated column uses any of them.
 *
 * `nova_device_json_property` reads malformed JSON as `''` but decodes a
 * `\u0000` escape to U+0000, which the `nova_device_utf16_text` read of its
 * answer cannot hold as Postgres text, so it is VOLATILE too: a list with no
 * cases is then empty, though with a case the store fails where Core answers.
 *
 * The other device functions stay IMMUTABLE: they answer every value
 * (`nova_case_math` and `nova_device_float_math` keep Java's special values),
 * and they raise only for an operation or a byte length the compiler never
 * passes, or, for `nova_device_utf16_text`, a U+0000 that only
 * `nova_device_json_property` produces.
 *
 * `ALTER FUNCTION` takes no table lock and leaves running statements alone;
 * the five-second lock timeout bounds the wait for the catalog row.
 */
export const RAISING_DEVICE_FUNCTIONS = [
	"nova_device_text_argument(jsonb, text)",
	"nova_device_select_at(bytea[], bigint)",
	"nova_device_sort_selection(bytea[], bytea[], boolean)",
	"nova_device_join_chunked(bytea, bytea, bigint)",
	"nova_device_verhoeff(bytea, bytea)",
	"nova_device_id_compress(integer, bytea, bytea, bytea, integer)",
	"nova_device_weighted_checklist(double precision, double precision, boolean[], double precision[], boolean)",
	"nova_device_date_parts(text)",
	"nova_device_date_text(text)",
	"nova_device_json_property(bytea, bytea)",
] as const;

export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`SET LOCAL lock_timeout = '5s'`.execute(db);
	for (const fn of RAISING_DEVICE_FUNCTIONS)
		await sql`ALTER FUNCTION ${sql.raw(`public.${fn}`)} VOLATILE`.execute(db);
	await sql`SET LOCAL lock_timeout = 0`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	for (const fn of RAISING_DEVICE_FUNCTIONS)
		await sql`ALTER FUNCTION ${sql.raw(`public.${fn}`)} IMMUTABLE`.execute(db);
}
