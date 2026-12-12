import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";
import { SUBMITTED_DECIMAL_FORMAT } from "./jsonSchema";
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
