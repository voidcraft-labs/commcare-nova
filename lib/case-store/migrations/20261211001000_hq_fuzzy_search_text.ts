import { type Kysely, sql } from "kysely";
import caseRules from "./20261211001000_hq_fuzzy_case_rules.json";

const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;

export async function up(db: Kysely<unknown>): Promise<void> {
	await sql
		.raw(`
		CREATE FUNCTION nova_hq_python_lower(value text) RETURNS text
		LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE
		SET search_path = pg_catalog AS $lower$
		DECLARE
			letters text[];
			lowered text[];
			i integer;
			previous integer;
			following integer;
			cased constant text := ${quote(caseRules.cased)};
			ignorable constant text := ${quote(caseRules.ignorable)};
		BEGIN
			-- Only capital sigma needs neighboring characters. Inspect the
			-- original letter array and write the result to a separate string.
			IF strpos(value, 'Σ') > 0 THEN
				letters := string_to_array(value, NULL);
				lowered := letters;
				FOR i IN 1..cardinality(letters) LOOP
					IF letters[i] = 'Σ' THEN
						previous := i - 1;
						WHILE previous > 0 AND strpos(ignorable, letters[previous]) > 0 LOOP
							previous := previous - 1;
						END LOOP;
						IF previous > 0 AND strpos(cased, letters[previous]) > 0 THEN
							following := i + 1;
							WHILE following <= cardinality(letters) AND strpos(ignorable, letters[following]) > 0 LOOP
								following := following + 1;
							END LOOP;
							IF following > cardinality(letters) OR strpos(cased, letters[following]) = 0 THEN
								lowered[i] := 'ς';
							END IF;
						END IF;
					END IF;
				END LOOP;
				value := array_to_string(lowered, '');
			END IF;
			RETURN translate(replace(value, 'İ', 'i̇'), ${quote(caseRules.source)}, ${quote(caseRules.lowercase)});
		END
		$lower$;
	`)
		.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`DROP FUNCTION nova_hq_python_lower(text)`.execute(db);
}
