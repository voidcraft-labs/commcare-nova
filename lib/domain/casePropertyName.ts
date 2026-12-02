import { z } from "zod";
import { isPortableName } from "./portableName";
import { submittedElementNameNeedsAndroid } from "./submittedAnswerName";

/**
 * The one accepted Nova vocabulary for an authored case-property name.
 *
 * The pattern is the portable CommCare property identifier grammar and the
 * length bound is the platform's case-property storage limit. The three
 * rejected spellings are pre-cutover CommCare detail aliases, not alternate
 * Nova names. Runtime code never normalizes them: frozen migration code may
 * recognize its own historical inputs, while every live authoring and storage
 * boundary accepts only the final spelling.
 */
export const BASIC_CASE_PROPERTY_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_-]*$/;
// This shape is representable in exported JSON Schema as well. The worker's
// character table and HQ's Unicode word-character rule both apply below.
export const AUTHORED_CASE_PROPERTY_NAME_PATTERN =
	/^[A-Za-z][A-Za-z0-9_\u0080-\uFFFF-]*$/;

export function isReadableCasePropertyName(value: string): boolean {
	return (
		/^[A-Za-z][\p{L}\p{N}_-]*$/u.test(value) &&
		(isPortableName(value, ["web-apps"]) || isPortableName(value, ["android"]))
	);
}

/** Only Advanced Case Management can author a Unicode property write.
 * Formplayer reads the generated element in a form's submitted instance
 * as ASCII, so Android must also be able to read its name. */
export function advancedCasePropertyNeedsAndroid(value: string): boolean {
	return (
		submittedElementNameNeedsAndroid(value) &&
		isReadableCasePropertyName(value) &&
		isPortableName(value, ["android"])
	);
}
export const MAX_AUTHORED_CASE_PROPERTY_NAME_LENGTH = 255;

export const readCasePropertyNameSchema = z
	.string()
	.min(1, "Case property name must not be empty.")
	.regex(
		AUTHORED_CASE_PROPERTY_NAME_PATTERN,
		"Case property name must start with a letter and contain only letters, digits, underscores, or hyphens.",
	)
	.refine(
		isReadableCasePropertyName,
		"Use a case property name that CommCare can read.",
	)
	.refine(
		(value) =>
			value !== "name" && value !== "date-opened" && value !== "external-id",
		{
			error:
				"Use Nova's canonical standard property name: case_name, date_opened, or external_id.",
		},
	);
export const authoredCasePropertyNameSchema = readCasePropertyNameSchema.max(
	MAX_AUTHORED_CASE_PROPERTY_NAME_LENGTH,
	`Case property name must be ${MAX_AUTHORED_CASE_PROPERTY_NAME_LENGTH} characters or fewer.`,
);

export type AuthoredCasePropertyName = z.infer<
	typeof authoredCasePropertyNameSchema
>;
