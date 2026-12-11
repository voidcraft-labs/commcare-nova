import { isJsonObject } from "../reader/jsonCursor";
import { sharedFormSyntax } from "../reader/syntaxRead";
import {
	isLegacyLookupProject,
	lookupEvaluateExtrasControl,
} from "../suite/case-list/deviceLookup";
import { alwaysReadLookupInstances } from "../xpath/formSyntax";
import {
	reachableLookupSuiteSources,
	type SuiteDetailSources,
	suiteLookupScope,
} from "./suiteDetailSources";

/**
 * An Android case list lookup whose arguments read the worker session where
 * no route into the list loads it. HQ's build declares a list's instances
 * from the list's own expressions and never scans a lookup argument
 * (`instances.py::InstancesHelper._get_all_xpaths_for_entry`,
 * `xml_models.py::Detail.get_all_xpaths`), and Android stops opening the list
 * when an argument it evaluates reads an instance the opening command does
 * not declare (`proof/android/test_case_list_lookup.py::
 * test_lookup_worker_argument_uses_the_opening_command_instances`). The
 * reader asks this of HQ's built suite, and Nova's emission of the suite its
 * own build gives without the hidden column it writes to load the session
 * (`suite/case-list/lookupSessionColumn.ts`), so the commit gate refuses only
 * a list that column cannot reach.
 */

/** Each argument name's last row: an earlier row of the name is shadowed. */
export function lastLookupExtraByName(
	extras: readonly unknown[],
): Map<string, number> {
	const last = new Map<string, number>();
	extras.forEach((extra, index) => {
		if (isJsonObject(extra) && typeof extra.key === "string")
			last.set(extra.key, index);
	});
	return last;
}

/** Whether Android sends the arguments as their text, unevaluated: a legacy
 *  project's list whose last evaluation control does not ask for
 *  evaluation. */
export function lookupSendsPlainText(
	extras: readonly unknown[],
	domain: string | undefined,
): boolean {
	if (!isLegacyLookupProject(domain)) return false;
	const index = lastLookupExtraByName(extras).get(
		lookupEvaluateExtrasControl.key,
	);
	const control = index === undefined ? undefined : extras[index];
	return (
		!isJsonObject(control) ||
		control.value !== lookupEvaluateExtrasControl.value
	);
}

/** Whether an argument Android evaluates, as a detail's `lookup_extras`
 *  stores it, necessarily reads the worker session. */
export function lookupArgumentsReadSession(
	extras: unknown,
	domain: string | undefined,
): boolean {
	if (!Array.isArray(extras) || lookupSendsPlainText(extras, domain))
		return false;
	const last = lastLookupExtraByName(extras);
	return extras.some((extra, index) => {
		if (
			!isJsonObject(extra) ||
			typeof extra.key !== "string" ||
			extra.key === lookupEvaluateExtrasControl.key ||
			last.get(extra.key) !== index ||
			typeof extra.value !== "string"
		)
			return false;
		const syntax = sharedFormSyntax(extra.value);
		return (
			syntax.ok &&
			syntax.node !== undefined &&
			alwaysReadLookupInstances(syntax.node).has("commcaresession")
		);
	});
}

/** The details a list's lookup stands on: its case list, and its Search
 *  results list. */
export function caseListLookupDetails(moduleIndex: number): readonly string[] {
	return [`m${moduleIndex}_case_short`, `m${moduleIndex}_search_short`];
}

/** The suite scopes a list's lookup runs in: the routes that first ask for
 *  each of its details. */
export function caseListLookupScopes(moduleIndex: number): readonly string[] {
	return caseListLookupDetails(moduleIndex).map(suiteLookupScope);
}

/** Whether every route the suite holds into the list leaves the worker
 *  session undeclared. A route the suite does not show is no evidence. */
export function lookupSessionUnloaded(
	sources: SuiteDetailSources | undefined,
	moduleIndex: number,
): boolean {
	return (
		reachableLookupSuiteSources(
			sources,
			caseListLookupScopes(moduleIndex),
		)?.get("commcaresession") === null
	);
}
