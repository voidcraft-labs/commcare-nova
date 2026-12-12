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

/** Ajv omits __proto__ from its list of property names. Validate that
 * exact key through a fixed pattern when the catalog declares it. The
 * stored schema and the set of admitted keys stay unchanged. */
export function compileCasePropertyValidator(
	ajv: Ajv2020,
	schema: CaseTypeJsonSchema,
) {
	const own = Object.getOwnPropertyDescriptor(schema.properties, "__proto__");
	if (!own) return ajv.compile(schema);
	return ajv.compile({
		...schema,
		patternProperties: { "^__proto__$": own.value },
	});
}
