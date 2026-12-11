// components/builder/shared/functionCallCopy.ts
//
// What the function card and its menu call each stored function, in Nova's
// voice: a label, a line saying what it gives, and a name for each
// argument. Keyed by every stored call name, so a function added to the
// table without its words fails to compile.

import type { CallFunction } from "@/lib/domain/expression";

export interface FunctionCopy {
	/** The menu's and the card's title. */
	readonly label: string;
	/** What the function gives, one short line. */
	readonly description: string;
	/** A name for each argument by position. A function that takes more
	 *  arguments than are named repeats its last `repeat` names. */
	readonly args: readonly string[];
	readonly repeat?: number;
}

export const FUNCTION_COPY: { readonly [F in CallFunction]: FunctionCopy } = {
	pi: {
		label: "Pi",
		description: "The number π, about 3.14159",
		args: [],
	},
	"format-date-for-calendar": {
		label: "Write a date in another calendar",
		description: "A date as text in the Ethiopian or Nepali calendar",
		args: ["Date", "Calendar", "Format"],
	},
	boolean: {
		label: "Yes or no",
		description: "Yes when a value is present and not zero",
		args: ["Value"],
	},
	number: {
		label: "Number from a value",
		description: "A value read as a number, or blank when it isn't one",
		args: ["Value"],
	},
	int: {
		label: "Whole number",
		description: "A number with its fraction dropped",
		args: ["Number"],
	},
	string: {
		label: "Text from a value",
		description: "A value written as text",
		args: ["Value"],
	},
	"boolean-from-string": {
		label: "Yes or no from text",
		description: "Yes when the text is “true” or “1”",
		args: ["Text"],
	},
	abs: {
		label: "Absolute value",
		description: "A number without its sign",
		args: ["Number"],
	},
	ceiling: {
		label: "Round up",
		description: "The smallest whole number at or above a number",
		args: ["Number"],
	},
	floor: {
		label: "Round down",
		description: "The largest whole number at or below a number",
		args: ["Number"],
	},
	round: {
		label: "Round",
		description: "The nearest whole number, halves rounded up",
		args: ["Number"],
	},
	log: {
		label: "Natural logarithm",
		description: "The logarithm of a number to base e",
		args: ["Number"],
	},
	log10: {
		label: "Logarithm base 10",
		description: "The logarithm of a number to base 10",
		args: ["Number"],
	},
	sqrt: {
		label: "Square root",
		description: "The square root of a number",
		args: ["Number"],
	},
	exp: {
		label: "Exponential",
		description: "e raised to a number",
		args: ["Number"],
	},
	sin: {
		label: "Sine",
		description: "The sine of an angle in radians",
		args: ["Angle"],
	},
	cos: {
		label: "Cosine",
		description: "The cosine of an angle in radians",
		args: ["Angle"],
	},
	tan: {
		label: "Tangent",
		description: "The tangent of an angle in radians",
		args: ["Angle"],
	},
	asin: {
		label: "Arcsine",
		description: "The angle in radians whose sine is a number",
		args: ["Number"],
	},
	acos: {
		label: "Arccosine",
		description: "The angle in radians whose cosine is a number",
		args: ["Number"],
	},
	atan: {
		label: "Arctangent",
		description: "The angle in radians whose tangent is a number",
		args: ["Number"],
	},
	pow: {
		label: "Power",
		description: "A number raised to another",
		args: ["Number", "Power"],
	},
	atan2: {
		label: "Angle of a point",
		description: "The angle in radians of a point from its two coordinates",
		args: ["Y", "X"],
	},
	"string-length": {
		label: "Length of text",
		description: "How many characters a text holds",
		args: ["Text"],
	},
	"upper-case": {
		label: "Uppercase",
		description: "Text with every letter in capitals",
		args: ["Text"],
	},
	"lower-case": {
		label: "Lowercase",
		description: "Text with every letter in small letters",
		args: ["Text"],
	},
	"normalize-space": {
		label: "Tidy spaces",
		description: "Text without leading, trailing or repeated spaces",
		args: ["Text"],
	},
	contains: {
		label: "Contains",
		description: "Yes when one text appears inside another",
		args: ["Text", "Part"],
	},
	"ends-with": {
		label: "Ends with",
		description: "Yes when a text ends with another",
		args: ["Text", "Ending"],
	},
	"substring-before": {
		label: "Text before",
		description: "The part of a text before the first match",
		args: ["Text", "Match"],
	},
	"substring-after": {
		label: "Text after",
		description: "The part of a text after the first match",
		args: ["Text", "Match"],
	},
	translate: {
		label: "Swap characters",
		description: "Text with each listed character replaced by its partner",
		args: ["Text", "Characters", "Replacements"],
	},
	replace: {
		label: "Replace a pattern",
		description: "Text with every match of a pattern replaced",
		args: ["Text", "Pattern", "Replacement"],
	},
	substr: {
		label: "Part of text",
		description: "The characters of a text from one position to another",
		args: ["Text", "Start", "End"],
	},
	sum: {
		label: "Sum",
		description: "The total of several values",
		args: ["Values"],
	},
	position: {
		label: "Source row position",
		description: "The candidate’s place in the source before sorting",
		args: ["Question"],
	},
	"is-selected": {
		label: "Is selected",
		description: "Yes when a choice is among the selected choices",
		args: ["Selected choices", "Choice"],
	},
	"count-selected": {
		label: "Number selected",
		description: "How many choices are selected",
		args: ["Selected choices"],
	},
	"selected-at": {
		label: "Selected choice at",
		description: "The selected choice at a position, starting at 0",
		args: ["Selected choices", "Position"],
	},
	join: {
		label: "Join with a separator",
		description: "Several values written as one text, with a separator between",
		args: ["Separator", "Value"],
		repeat: 1,
	},
	"join-chunked": {
		label: "Join in groups",
		description:
			"Text written in groups of a set size, with a separator between",
		args: ["Separator", "Group size", "Value"],
		repeat: 1,
	},
	depend: {
		label: "Value that updates with others",
		description:
			"A value recalculated whenever any of the listed values change",
		args: ["Value", "Depends on"],
		repeat: 1,
	},
	min: {
		label: "Smallest",
		description: "The smallest of several numbers",
		args: ["Number"],
		repeat: 1,
	},
	max: {
		label: "Largest",
		description: "The largest of several numbers",
		args: ["Number"],
		repeat: 1,
	},
	cond: {
		label: "First matching condition",
		description: "The value of the first condition that holds",
		args: ["When", "Use", "Otherwise"],
	},
	random: {
		label: "Random number",
		description: "A new number from 0 up to 1 each time it runs",
		args: [],
	},
	uuid: {
		label: "Unique ID",
		description: "A new random ID each time it runs",
		args: ["Length"],
	},
	"device-datetime-default": {
		label: "Device date and time",
		description: "The device’s date and time when the form opens",
		args: ["Value"],
	},
	distance: {
		label: "Distance",
		description: "The distance in meters between two places",
		args: ["From", "To"],
	},
	"closest-point-on-polygon": {
		label: "Nearest point on an area",
		description: "The point on an area’s edge closest to a place",
		args: ["Place", "Area"],
	},
	"is-point-inside-polygon": {
		label: "Inside an area",
		description: "Yes when a place lies inside an area",
		args: ["Place", "Area"],
	},
	sort: {
		label: "Sort a list",
		description: "Space-separated values in order",
		args: ["Values", "Ascending"],
	},
	"sort-by": {
		label: "Sort a list by another",
		description: "Values ordered by a second list of keys",
		args: ["Values", "Keys", "Ascending"],
	},
	"distinct-values": {
		label: "Distinct values",
		description: "Each value once, in the order first seen",
		args: ["Values"],
	},
	"index-of": {
		label: "Position in a list",
		description: "Where a value first appears in a list, starting at 0",
		args: ["List", "Value"],
	},
	checklist: {
		label: "Checklist",
		description: "Yes when the number of conditions that hold is in a range",
		args: ["At least", "At most", "Condition"],
		repeat: 1,
	},
	"weighted-checklist": {
		label: "Weighted checklist",
		description:
			"Yes when the weights of the conditions that hold add up to a range",
		args: ["At least", "At most", "Condition", "Weight"],
		repeat: 2,
	},
	checksum: {
		label: "Check digit",
		description: "The check digit of a number, by a scheme such as verhoeff",
		args: ["Scheme", "Number"],
	},
	"encrypt-string": {
		label: "Encrypt text",
		description: "Text encrypted with a key",
		args: ["Text", "Key", "Method"],
	},
	"decrypt-string": {
		label: "Decrypt text",
		description: "Text decrypted with a key",
		args: ["Text", "Key", "Method"],
	},
	"json-property": {
		label: "Value from JSON",
		description: "One property of a JSON object written as text",
		args: ["JSON text", "Property"],
	},
	"id-compress": {
		label: "Short ID",
		description: "A number written as a short ID from your own characters",
		args: [
			"Number",
			"Growth characters",
			"Lead characters",
			"Body characters",
			"Length",
		],
	},
	sleep: {
		label: "Wait, then a value",
		description: "A value given after a pause of some milliseconds",
		args: ["Milliseconds", "Value"],
	},
};

/** The name of argument `index` of `fn`. */
export function argumentName(
	fn: CallFunction,
	index: number,
	count: number,
): string {
	// A condition, then its value, for each pair; the last stands alone.
	if (fn === "cond")
		return index === count - 1 ? "Otherwise" : index % 2 === 0 ? "When" : "Use";
	const copy = FUNCTION_COPY[fn];
	if (index < copy.args.length) return copy.args[index] ?? "Value";
	const repeat = copy.repeat ?? 1;
	const tail = copy.args.slice(copy.args.length - repeat);
	return tail[(index - copy.args.length) % repeat] ?? "Value";
}
