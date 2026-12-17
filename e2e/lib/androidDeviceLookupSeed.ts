import { produce } from "immer";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, f } from "@/lib/__tests__/docHelpers";
import { columnSort, type MediaAssetId, plainColumn } from "@/lib/domain";

import {
	concat,
	eq,
	literal,
	neq,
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
	recordingAddress: "http://127.0.0.1:3009/visits.wav",
	reachedName: "Zebra Quartz",
	reachedKey: "visit:Quartz",
	worker: { uuid: testUuid("android-lookup-worker"), name: "Practice scanner" },
} as const;

const lookupCountUuid = testUuid("android-device-lookup-count");
const restoredVisitsUuid = testUuid("android-device-lookup-restored-visits");

export function buildAndroidDeviceLookupBlueprint(
	appId: string,
	automatic = false,
	sharedRecording?: MediaAssetId,
) {
	const seed = ANDROID_DEVICE_LOOKUP;
	const doc = buildDoc({
		appId,
		appName: automatic ? `${seed.appName} Automatic` : seed.appName,
		appSettings: {
			showSavedForms: false,
			showIncompleteForms: false,
			runsOnlyOn: "android",
			...(automatic && { firstMenuLayout: "grid" }),
		},
		caseTypes: [{ name: seed.caseType, properties: [] }],
		modules: [
			{
				uuid: seed.moduleUuid,
				name: seed.moduleName,
				caseType: seed.caseType,
				// The automatic extra reads the worker in the actual menu's
				// suite scope. HQ discovers the session from menu relevance.
				...(automatic && {
					displayCondition: neq(
						term({ kind: "session-context", field: "username" }),
						term(literal("")),
					),
				}),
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
						...(!automatic && {
							resultFormula: concat(term(literal("visit:")), {
								kind: "call",
								fn: "substring-after",
								args: [
									term(prop(seed.caseType, "case_name")),
									term(literal(" ")),
								],
							}),
						}),
						extras: [
							{ name: "purpose", value: "Visit" },
							...(automatic
								? [
										{
											name: "restored_visits",
											uuid: restoredVisitsUuid,
											formula: {
												kind: "count" as const,
												via: {
													kind: "cases" as const,
													source: "casedb" as const,
													where: [
														eq(
															term({ kind: "case-row-type" }),
															term({
																kind: "case-type",
																caseType: seed.caseType,
															}),
														),
													],
												},
											},
										},
										{
											name: "worker",
											expression: {
												kind: "term" as const,
												term: {
													kind: "session-context" as const,
													field: "username" as const,
												},
											},
										},
									]
								: []),
						],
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
											kind: "field-ref",
											uuid: lookupCountUuid,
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
	if (!automatic) return doc;
	return produce(doc, (draft) => {
		draft.modules[seed.moduleUuid] = {
			...doc.modules[seed.moduleUuid],
			audioLabel: sharedRecording,
			mediaByLanguage: {
				eng: { audioAddressOverride: seed.recordingAddress },
			},
		};
		draft.personas = { [seed.worker.uuid]: seed.worker };
		draft.personaOrder = [seed.worker.uuid];
	});
}
