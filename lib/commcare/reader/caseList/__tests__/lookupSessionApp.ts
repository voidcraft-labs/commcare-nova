/** A registration followed by a visit. The entry that first asks for the
 * list loads no session unless a column does. */
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, f, type ModuleSpec } from "@/lib/__tests__/docHelpers";
import {
	type BlueprintDoc,
	type CaseListDeviceLookup,
	type Column,
	NEW_APP_SETTINGS,
	plainColumn,
} from "@/lib/domain";

export const SESSION_LEFT_OUT = new Map([
	["lookup:m0_case_short", new Map([["commcaresession", null]])],
]);

export const SESSION_LOADED = new Map([
	[
		"lookup:m0_case_short",
		new Map([["commcaresession", "jr://instance/session"]]),
	],
]);

export const workerName = {
	kind: "term",
	term: { kind: "session-context", field: "username" },
} as const;

export function lookupSessionApp(
	columns: Column[] = [
		plainColumn(testUuid("lookup-column-name"), "case_name", "Name"),
	],
	shape: { tile?: true; webAppsOnly?: boolean; secondList?: true } = {},
	extras: CaseListDeviceLookup["extras"] = [
		{ name: "worker", expression: workerName },
	],
): BlueprintDoc {
	const menu = (
		name: string,
		listColumns: Column[],
		tile = false,
	): ModuleSpec => ({
		uuid: `lookup-column-menu-${name}`,
		name,
		caseType: "patient",
		caseListConfig: {
			columns: listColumns,
			searchInputs: [],
			...(tile && { tile: {} }),
			deviceLookup: {
				action: "org.nova.proof.CASE_LOOKUP",
				label: "Find a patient",
				responses: ["first"],
				evaluateExtras: true,
				extras,
			},
		},
		forms: [
			{
				name: "Register",
				type: "registration",
				fields: [
					f({
						kind: "text",
						id: "name",
						caseWrite: { caseType: "patient", property: "case_name" },
					}),
				],
			},
			{
				name: "Visit",
				type: "followup",
				fields: [f({ kind: "text", id: "note" })],
			},
		],
	});
	const modules = [menu("Patients", columns, shape.tile)];
	if (shape.secondList)
		modules.push(
			menu("Visits", [plainColumn(testUuid("visits"), "case_name", "Name")]),
		);
	return buildDoc({
		...(shape.webAppsOnly && {
			appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "web-apps" as const },
		}),
		modules,
	});
}
