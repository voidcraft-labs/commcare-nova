import android from "./androidNameRanges.json";
import type { Platform } from "./platforms";
import web from "./portableNameRanges.json";

/** Inclusive start/end pairs generated from the worker's character table. */
function containsUnit(pairs: readonly number[], unit: number): boolean {
	let low = 0;
	let high = pairs.length / 2;
	while (low < high) {
		const middle = (low + high) >>> 1;
		const start = pairs[middle * 2];
		const end = pairs[middle * 2 + 1];
		if (unit < start) high = middle;
		else if (unit > end) low = middle + 1;
		else return true;
	}
	return false;
}

/** API 23 is the oldest supported Android client. Both workers parse with
 * Core's Lexer, but ART and Formplayer's JVM classify some units differently.
 * The Core probe in proof/android/lookup_names exercises those runtimes. */
function tableFor(platforms: readonly Platform[] | undefined) {
	return platforms === undefined || platforms.includes("android")
		? android
		: web;
}

export function isPortableNameStart(
	unit: number,
	platforms?: readonly Platform[],
): boolean {
	return containsUnit(tableFor(platforms).initial, unit);
}

export function isPortableNameContinuation(
	unit: number,
	platforms?: readonly Platform[],
): boolean {
	const table = tableFor(platforms);
	return (
		containsUnit(table.initial, unit) ||
		containsUnit(table.continuationOnly, unit)
	);
}

export function isPortableName(
	name: string,
	platforms?: readonly Platform[],
): boolean {
	if (name.length === 0 || !isPortableNameStart(name.charCodeAt(0), platforms))
		return false;
	for (let i = 1; i < name.length; i++) {
		if (!isPortableNameContinuation(name.charCodeAt(i), platforms))
			return false;
	}
	return true;
}

/** HQ substitutes a context path for periods that are not next to a decimal digit. */
export function hasInterpolatedNamePeriod(name: string): boolean {
	return /(?<!\p{Nd})\.(?!\p{Nd})/u.test(name);
}

/** API 23 has a smaller character table than Formplayer's JVM. */
export function nameNeedsWebApps(name: string): boolean {
	return (
		!isPortableName(name, ["android"]) && isPortableName(name, ["web-apps"])
	);
}

/** HQ saves Search options and builds form and menu conditions through
 * js-xpath's NCName lexer (helpers/validators.py and views/modules.py). */
const CHECKED_CONDITIONS: ReadonlySet<string> = new Set([
	"module_display_condition",
	"form_display_condition",
	"search_button_display_condition",
	"excluded_owner_ids",
]);

export function isFormBuilderXPathName(name: string): boolean {
	return /^[A-Za-z_][A-Za-z0-9._-]*$/.test(name);
}

const DOT_INTERPOLATED_SLOTS: ReadonlySet<string> = new Set([
	"module_display_condition",
	"form_display_condition",
	"case_list_filter",
	"excluded_owner_ids",
	"search_input_required_when",
	"case_list_mapping_condition",
]);

/** Conditions go through HQ's own parser or path interpolation before the
 * worker reads them. In a form bind the same path goes straight to Core. */
export function pathStepIssue(name: string, slot: string) {
	if (CHECKED_CONDITIONS.has(slot) && !isFormBuilderXPathName(name))
		return "hq-unreadable-name";
	if (DOT_INTERPOLATED_SLOTS.has(slot) && hasInterpolatedNamePeriod(name))
		return "interpolated-period";
	return undefined;
}
