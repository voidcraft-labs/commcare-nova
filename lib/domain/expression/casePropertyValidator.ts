import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";
import {
	type CaseTypeJsonSchema,
	SUBMITTED_DECIMAL_FORMAT,
} from "./jsonSchema";
import { numericAnswerText } from "./numberLiteral";

/** The case store and explicit test populations admit the same saved values. */
export function createCasePropertyValidator(): Ajv2020 {
	const ajv = new Ajv2020({
		strict: false,
		strictNumbers: true,
		ownProperties: true,
	});
	addFormats(ajv);
	ajv.addFormat(SUBMITTED_DECIMAL_FORMAT, (text: string) => {
		// A Java long or double's native spelling fits comfortably in 32 characters.
		if (text.length > 32) return false;
		const value = Number(text);
		return Number.isFinite(value) && numericAnswerText(value) === text;
	});
	return ajv;
}

/** Ajv's allSchemaProperties drops the exact __proto__ key, even from an
 * own-only map. Apply its type with a literal pattern at compilation. The
 * durable schema still records every name under properties. */
export function compileCasePropertyValidator(
	ajv: Ajv2020,
	schema: CaseTypeJsonSchema,
) {
	if (!Object.hasOwn(schema.properties, "__proto__"))
		return ajv.compile(schema);
	const { ["__proto__"]: declared, ...properties } = schema.properties;
	return ajv.compile({
		...schema,
		properties,
		patternProperties: { "^__proto__$": declared },
	});
}
