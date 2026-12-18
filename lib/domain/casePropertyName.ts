import { z } from "zod";
import {
	hasInterpolatedNamePeriod,
	isPortableName,
	pathStepIssue,
} from "./portableName";
import { submittedElementNameNeedsAndroid } from "./submittedAnswerName";

/**
 * The one accepted Nova vocabulary for an authored case-property name.
 *
 * The pattern is the portable CommCare property identifier grammar. HQ’s
 * Data Dictionary limits the names it catalogs to 255 characters. The old
 * detail aliases use Nova's standard property names. The saved `name`
 * leaf is also readable separately because a device can hold it as a
 * custom property even though HQ treats a write to it as a rename.
 */
export const BASIC_CASE_PROPERTY_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_-]*$/;
// This shape is representable in exported JSON Schema as well. The worker's
// character table and HQ's Unicode word-character rule both apply below.
export const AUTHORED_CASE_PROPERTY_NAME_PATTERN =
	/^[A-Za-z][A-Za-z0-9_\u0080-\uFFFF-]*$/;

/** HQ's form editor and submission reader enforce libxml's NCName byte limit. */
export const MAX_HQ_CASE_PROPERTY_NAME_BYTES = 50_000;
export const HQ_CASE_PROPERTY_NAME_LENGTH_MESSAGE =
	"CommCare HQ accepts up to 50,000 UTF-8 bytes in a submitted case property name. Shorten the property name.";

export function casePropertyNameFitsHqSubmission(name: string): boolean {
	return (
		name.length <= Math.floor(MAX_HQ_CASE_PROPERTY_NAME_BYTES / 3) ||
		(name.length <= MAX_HQ_CASE_PROPERTY_NAME_BYTES &&
			new TextEncoder().encode(name).length <= MAX_HQ_CASE_PROPERTY_NAME_BYTES)
	);
}

/** Core reads the child of a restored case by one unqualified path step.
 * The expression checker also checks the app's actual worker platforms. */
export function isWorkerCasePropertyName(value: string): boolean {
	return (
		isPortableName(value, ["web-apps"]) || isPortableName(value, ["android"])
	);
}

/** React's Server Action decoder drops exactly this own key from Preview
 * snapshots. An absent property would silently change what the form reads. */
export function isReadableCasePropertyName(value: string): boolean {
	return value !== "__proto__" && isWorkerCasePropertyName(value);
}

/** HQ interpolates a Children tab's filter and a column's mapping conditions.
 * Keep these checks on case properties so the shared path check preserves
 * the lookup names already admitted in these slots. */
export function casePropertyPathIssue(name: string, slot: string) {
	if (
		(slot === "case_detail_tab_filter" ||
			slot === "case_list_mapping_condition") &&
		hasInterpolatedNamePeriod(name)
	)
		return "interpolated-period";
	return pathStepIssue(name, slot);
}

/** HQ's validate_property checks every part of a Case Management path.
 * Keep the same boundary on a saved write, including a held reserved key. */
export function isCaseWritePropertyName(value: string): boolean {
	return (
		/^[A-Za-z][\p{L}\p{N}_-]*$/u.test(value) &&
		isReadableCasePropertyName(value)
	);
}

/** Formplayer reads the generated element in a form's submitted instance
 * as ASCII. A Unicode case property write needs an Android-readable name. */
export function advancedCasePropertyNeedsAndroid(value: string): boolean {
	return (
		submittedElementNameNeedsAndroid(value) &&
		isCaseWritePropertyName(value) &&
		isPortableName(value, ["android"])
	);
}

const casePropertyNameSchema = z
	.string()
	.min(1, "Case property name must not be empty.")
	.refine((value) => value !== "date-opened" && value !== "external-id", {
		error:
			"Use Nova's canonical standard property name: date_opened or external_id.",
	});

export const readCasePropertyNameSchema = casePropertyNameSchema.refine(
	isReadableCasePropertyName,
	"Nova can't read that property name in Preview. You can choose another property.",
);

export const caseWritePropertyNameSchema = casePropertyNameSchema
	.regex(
		AUTHORED_CASE_PROPERTY_NAME_PATTERN,
		"Case property name must start with a letter and contain only letters, digits, underscores, or hyphens.",
	)
	.refine(
		isCaseWritePropertyName,
		"Use a case property name that CommCare can read.",
	);
/** Why an authored property can't be called `name`: CommCare HQ saves an
 * update of `name` as the case's name (`update_strategy.py::_apply_update_action`)
 * and reads `name` in a column, a sort and its search as the case's name
 * (`detail_screen.py::CASE_PROPERTY_MAP`,
 * `case_search/const.py::INDEXED_METADATA_BY_KEY`), so no property of that
 * name reaches HQ. Nova names the case's name `case_name` everywhere. */
export const AUTHORED_NAME_PROPERTY_REFUSAL =
	"CommCare HQ saves a property called name as the case's name, which Nova calls case_name. You can use case_name for the case's name, or choose another name for a property of your own.";
export const authoredCasePropertyNameSchema =
	caseWritePropertyNameSchema.refine((value) => value !== "name", {
		error: AUTHORED_NAME_PROPERTY_REFUSAL,
	});
export const formCasePropertyNameSchema = readCasePropertyNameSchema.refine(
	(value) => value !== "name",
	{ error: AUTHORED_NAME_PROPERTY_REFUSAL },
);

/** The pickers for writes, choices and simple Search targets share the
 * authored name schema. Formula pickers see every read. */
export function hasAuthoredCasePropertyName(property: {
	readonly name: string;
}): boolean {
	return authoredCasePropertyNameSchema.safeParse(property.name).success;
}

/** HQ's Case List editor requires an ASCII word for a property field or
 * sort key (details/utils.js::isValidPropertyName). Keep Nova's canonical
 * names for the standard properties here too. */
export function hasColumnPropertyName(property: {
	readonly name: string;
}): boolean {
	return (
		BASIC_CASE_PROPERTY_NAME_PATTERN.test(property.name) &&
		hasAuthoredCasePropertyName(property)
	);
}

export type AuthoredCasePropertyName = z.infer<
	typeof authoredCasePropertyNameSchema
>;
