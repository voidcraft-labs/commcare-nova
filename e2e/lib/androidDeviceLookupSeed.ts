import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, f } from "@/lib/__tests__/docHelpers";
import { columnSort, plainColumn } from "@/lib/domain";
import {
	concat,
	formField,
	literal,
	prop,
	term,
} from "@/lib/domain/expression/builders";

export const ANDROID_DEVICE_LOOKUP = {
	appName: "Android Lookup Visits",
	moduleUuid: testUuid("android-device-lookup-menu"),
	moduleName: "Visits",
	caseType: "visit",
	action: "org.nova.proof.IDENTIFY",
	button: "Scan identifier",
	reachedName: "Zebra Quartz",
	reachedKey: "visit:Quartz",
} as const;

const lookupCountUuid = testUuid("android-device-lookup-count");

export function buildAndroidDeviceLookupBlueprint(appId: string) {
	const seed = ANDROID_DEVICE_LOOKUP;
	return buildDoc({
		appId,
		appName: seed.appName,
		appSettings: {
			showSavedForms: false,
			showIncompleteForms: false,
			runsOnlyOn: "android",
		},
		caseTypes: [{ name: seed.caseType, properties: [] }],
		modules: [
			{
				uuid: seed.moduleUuid,
				name: seed.moduleName,
				caseType: seed.caseType,
				caseListConfig: {
					columns: [
						plainColumn(
							testUuid("android-device-lookup-name"),
							"case_name",
							"Name",
							{
								sort: columnSort("asc", 0),
							},
						),
					],
					searchInputs: [],
					deviceLookup: {
						label: seed.button,
						action: seed.action,
						resultHeading: "Match strength",
						resultFormula: concat(term(literal("visit:")), {
							kind: "call",
							fn: "substring-after",
							args: [
								term(prop(seed.caseType, "case_name")),
								term(literal(" ")),
							],
						}),
						extras: [{ name: "purpose", value: "Visit" }],
						responses: ["barcode"],
					},
				},
				forms: [
					{
						name: "Record visit",
						type: "followup",
						fields: [
							f({ kind: "text", id: "note", label: "Note" }),
							f({
								kind: "hidden",
								id: "lookup_count",
								uuid: lookupCountUuid,
								calculate: {
									kind: "case-list-lookup-count",
									module: seed.moduleUuid,
								},
							}),
							f({
								kind: "label",
								id: "result_summary",
								label: {
									parts: [
										{ kind: "text", text: "Lookup returned " },
										{
											kind: "value",
											expression: term(formField(lookupCountUuid)),
										},
										{ kind: "text", text: " keys" },
									],
								},
							}),
						],
					},
				],
			},
		],
	});
}
