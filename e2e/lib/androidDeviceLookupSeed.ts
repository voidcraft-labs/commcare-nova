import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, f } from "@/lib/__tests__/docHelpers";
import { columnSort, plainColumn } from "@/lib/domain";

export const ANDROID_DEVICE_LOOKUP = {
	appName: "Android Lookup Visits",
	moduleUuid: testUuid("android-device-lookup-menu"),
	moduleName: "Visits",
	caseType: "visit",
	action: "org.nova.proof.IDENTIFY",
	button: "Scan identifier",
	reachedName: "Zebra Quartz",
} as const;

export function buildAndroidDeviceLookupBlueprint(
	appId: string,
	automatic = false,
) {
	const seed = ANDROID_DEVICE_LOOKUP;
	return buildDoc({
		appId,
		appName: automatic ? `${seed.appName} Automatic` : seed.appName,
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
						...(automatic && { automatic: true as const }),
						label: seed.button,
						action: seed.action,
						resultHeading: "Match strength",
						extras: [{ name: "purpose", value: "Visit" }],
						responses: ["barcode"],
					},
				},
				forms: [
					{
						name: "Record visit",
						type: "followup",
						fields: [f({ kind: "text", id: "note", label: "Note" })],
					},
				],
			},
		],
	});
}
