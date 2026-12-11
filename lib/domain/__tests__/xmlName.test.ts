import Ajv from "ajv";
import { expect, it } from "vitest";
import { z } from "zod";
import { parseAuthoredJsonSchema } from "@/lib/agent/authoring/schema";
import { XML_NCNAME_PATTERN } from "../xmlName";

it("preserves XML name boundaries when an authoring client reconstructs its JSON Schema", () => {
	const source = z.string().regex(XML_NCNAME_PATTERN);
	const json = z.toJSONSchema(source, { io: "input", target: "draft-7" });
	const received = parseAuthoredJsonSchema(json);
	const published = new Ajv().compile(json);
	for (const [name, accepted] of [
		["_field-2", true],
		["é.valué", true],
		["\u{10000}", true],
		["row\u{effff}", true],
		["a\u0300", true],
		["\u0300a", false],
		["part:name", false],
		["abc\n", false],
		["\u{f0000}", false],
		["\ud800", false],
		["\udfff", false],
	] as const) {
		expect(source.safeParse(name).success).toBe(accepted);
		expect(received.safeParse(name).success).toBe(accepted);
		expect(published(name)).toBe(accepted);
	}
});
