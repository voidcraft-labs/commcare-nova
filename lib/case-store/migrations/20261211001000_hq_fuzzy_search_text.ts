import { type Kysely, sql } from "kysely";
import caseRules from "./20261211001000_hq_fuzzy_case_rules.json";

const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;

export async function up(db: Kysely<unknown>): Promise<void> {
	const finalSigma = `(${caseRules.cased})(${caseRules.ignorable}*)Σ(?!${caseRules.ignorable}*${caseRules.cased})`;
	await sql
		.raw(`
		CREATE FUNCTION nova_hq_python_lower(value text) RETURNS text
		LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
		SET search_path = pg_catalog AS $lower$
			SELECT translate(
				replace(regexp_replace(value collate "C", ${quote(finalSigma)}, '\\1\\2ς', 'g'), 'İ', 'i̇'),
				${quote(caseRules.source)},
				${quote(caseRules.lowercase)}
			)
		$lower$;
	`)
		.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`DROP FUNCTION nova_hq_python_lower(text)`.execute(db);
}
