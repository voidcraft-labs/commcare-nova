// The request key belongs to the field. A case property path is a separate setting.

import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	SEARCH_INPUT_NAME_REJECTION,
	searchInputDefSchema,
	searchInputNameRefusal,
	simpleSearchInputDef,
} from "@/lib/domain";

const named = (name: string) =>
	simpleSearchInputDef(
		testUuid("search-input-name"),
		name,
		"First name",
		"text",
		"first-name",
	);

interface Issue {
	readonly message: string;
	readonly errors?: readonly (readonly Issue[])[];
}

/** Every message a parse refusal holds, through the union's arms. */
function messages(issues: readonly Issue[]): string[] {
	return issues.flatMap((issue) => [
		issue.message,
		...(issue.errors ?? []).flatMap((arm) => messages(arm)),
	]);
}

describe("a Search field's name", () => {
	it.each([
		"first-name",
		"first_name",
		"_private",
		"a-",
		"A1-b_2",
		"-first",
		"1st",
		"region.name",
		"region:name",
		"region/name",
		"region name",
		"a\tb",
		"a\u007fb",
		" left",
		"zone\\#id",
		"région",
		'worker "zone"',
	])("admits %j", (name) => {
		expect(searchInputDefSchema.safeParse(named(name)).success).toBe(true);
		expect(searchInputNameRefusal(name)).toBeUndefined();
	});

	it.each([
		"",
		" ",
		"right ",
		"a=b",
		"zone#id",
		"worker's zone",
		"a\nb",
		"a\t",
		"a\n",
		"\u0000",
	])("refuses %j with the sentence that says what a name holds", (name) => {
		const parsed = searchInputDefSchema.safeParse({
			...named("first-name"),
			name,
		});
		expect(parsed.success).toBe(false);
		expect(searchInputNameRefusal(name)).toBe(SEARCH_INPUT_NAME_REJECTION);
		expect(messages(parsed.error?.issues ?? [])).toContain(
			SEARCH_INPUT_NAME_REJECTION,
		);
	});
});
