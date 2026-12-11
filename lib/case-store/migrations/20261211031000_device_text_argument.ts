import { type Kysely, sql } from "kysely";

/**
 * `nova_device_text_argument` is a value Core reads as text and nothing else
 * (`count-selected`, `is-selected`, `selected-at`, `index-of`,
 * `distinct-values`): its text, or Core's failure where the value is a
 * number, a yes or no or a date, as `XPathCountSelectedFunc.java::evalBody`,
 * `XPathSelectedFunc.java::multiSelected` and
 * `FunctionUtils.java::getSequence` fail.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`CREATE OR REPLACE FUNCTION public.nova_device_text_argument(value jsonb, function_name text)
	RETURNS text LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog AS $$
	BEGIN
		IF value IS NULL OR jsonb_typeof(value) IN ('string', 'null') THEN
			RETURN value #>> '{}';
		END IF;
		RAISE EXCEPTION '% reads this value as text, and it is not text.', function_name
			USING ERRCODE = '22023';
	END $$`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`DROP FUNCTION public.nova_device_text_argument(jsonb, text)`.execute(
		db,
	);
}
