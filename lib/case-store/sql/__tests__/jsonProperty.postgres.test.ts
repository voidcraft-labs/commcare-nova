// `json-property` in the case store, held to what pinned org.json answers.
//
// A case list's filter, column or sort that reads `json-property` runs
// `nova_device_json_property` over the case text; Web Apps and Android run
// `new JSONObject(json).getString(key)` (org.json 20251224) and answer `''`
// on any `JSONException`. The vectors' answers are that jar's
// (`orgJsonPropertyVectors.ts`), shared with Preview's reader. Plausible
// failures: a `\u` escape read as four ASCII hexadecimal digits only, a
// number in non-ASCII digits read as text, an array a second comma ends read
// as malformed, and a value nested deeper than Postgres's stack read as
// blank.

import { sql } from "kysely";
import { describe, expect, it } from "vitest";
import { ORG_JSON_PROPERTY_VECTORS } from "@/lib/preview/xpath/__tests__/orgJsonPropertyVectors";
import { setupPerTestDatabase } from "./perTestDatabase";

const database = setupPerTestDatabase({
	schema: "migrated",
	databaseNamePrefix: "json_property_",
});

describe("json-property in the case store", () => {
	it.each(
		ORG_JSON_PROPERTY_VECTORS.map((vector) => [vector.name, vector] as const),
	)("answers as pinned org.json does: %s", async (_name, vector) => {
		const result = await sql<{ answer: string }>`
			select public.nova_device_utf16_text(public.nova_device_json_property(
				public.nova_device_utf16(${vector.json}::text),
				public.nova_device_utf16(${vector.key}::text))) as answer
		`.execute(database.db);
		expect(result.rows[0]?.answer).toBe(vector.answer);
	});
});
