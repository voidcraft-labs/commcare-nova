/** The deep-link journey owns a fresh app and two real cases per attempt.
 * A distractor sorts first, so falling back to the first case cannot pass. */
import { produce } from "immer";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig, f } from "@/lib/__tests__/docHelpers";
import { asUuid, NEW_APP_SETTINGS, simpleSearchInputDef } from "@/lib/domain";
import { literal, term } from "@/lib/domain/expression";
import { buildUrl } from "@/lib/routing/location";
import { buildFormLinksBlueprint, FORM_LINKS_SEED } from "./formLinksSeed";

export const DEEP_LINKS_SEED = {
	appName: "Smoke · Deep links",
	moduleName: FORM_LINKS_SEED.moduleName,
	moduleUuid: FORM_LINKS_SEED.moduleUuid,
	target: FORM_LINKS_SEED.followUp,
	caseType: FORM_LINKS_SEED.caseType,
	registration: {
		moduleName: "Intake",
		formName: "Register patient",
		formUuid: asUuid("d8dc23a4-0839-454a-9ce0-e00d28a8e2ef"),
		fieldLabel: "Patient name",
	},
	distractorName: "A different patient",
	selectedName: "Z selected patient",
	renamedId: "selected_patient_follow_up",
} as const;

export function buildDeepLinksBlueprint(appId: string) {
	const doc = buildFormLinksBlueprint(appId);
	const { registration, caseType } = DEEP_LINKS_SEED;
	const intake = buildDoc({
		appId,
		modules: [
			{
				uuid: "deep-links-intake",
				name: registration.moduleName,
				caseType,
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						uuid: registration.formUuid,
						name: registration.formName,
						type: "registration",
						postSubmit: "app_home",
						fields: [
							f({
								uuid: "deep-links-registration-name",
								kind: "text",
								id: "patient_name",
								label: registration.fieldLabel,
								caseWrite: { caseType, property: "case_name" },
							}),
						],
					},
				],
			},
		],
	});
	return produce(doc, (draft) => {
		draft.appName = DEEP_LINKS_SEED.appName;
		draft.moduleOrder.push(...intake.moduleOrder);
		Object.assign(draft.modules, intake.modules);
		Object.assign(draft.formOrder, intake.formOrder);
		Object.assign(draft.forms, intake.forms);
		Object.assign(draft.fields, intake.fields);
		Object.assign(draft.fieldOrder, intake.fieldOrder);
		Object.assign(draft.fieldParent, intake.fieldParent);
	});
}
export function deepLinksRoute(appId: string) {
	return buildUrl(`/build/${appId}`, {
		kind: "app-setup",
		section: "deep-links",
	});
}

export const BATCH_DEEP_LINK_SEED = {
	appName: "Smoke · Batch deep link",
	moduleName: "Batch visits",
	formName: "Close visits",
	formUuid: testUuid("deep-links-batch-close"),
	entryPointUuid: testUuid("deep-links-batch-endpoint"),
	caseType: "visit",
	fieldLabel: "Reason",
	fixtureLabel: "Records sent by the link",
} as const;

export function buildBatchDeepLinkBlueprint(
	appId: string,
	search: "none" | "inline" | "filtered" = "none",
) {
	const seed = BATCH_DEEP_LINK_SEED;
	const inline = search !== "none";
	return buildDoc(
		{
			appId,
			appName: seed.appName,
			caseTypes: [
				{
					name: seed.caseType,
					properties:
						search === "filtered"
							? [
									{
										name: "region",
										label: { parts: [{ kind: "text", text: "Region" }] },
										data_type: "text",
									},
								]
							: [],
				},
			],
			appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "web-apps" },
			modules: [
				{
					name: seed.moduleName,
					caseType: seed.caseType,
					...(inline && {
						caseSearchConfig: {
							formsReadSearch: true,
							...(search === "filtered" && {
								searchButtonDisplayCondition: { kind: "match-none" },
							}),
						},
					}),
					caseListConfig: {
						...caseListConfig([{ field: "case_name", header: "Name" }]),
						selection: { kind: "multiple", maximum: 2 },
						...(search === "filtered" && {
							searchFilters: [
								{
									uuid: testUuid("batch-link-search-prefix"),
									target: { kind: "property", property: "region" },
									value: term(literal("north")),
								},
							],
						}),
						...(inline && {
							searchInputs: [
								simpleSearchInputDef(
									testUuid("batch-link-search-name"),
									"name",
									"Name",
									"text",
									"case_name",
								),
							],
						}),
					},
					forms: [
						{
							uuid: seed.formUuid,
							name: seed.formName,
							type: "close",
							postSubmit: "app_home",
							fields: [
								f({ kind: "text", id: "reason", label: seed.fieldLabel }),
								...(inline
									? [
											f({
												kind: "text",
												id: "search_count",
												label: seed.fixtureLabel,
												default_value:
													"count(instance('results:inline')/results/case)",
											}),
										]
									: []),
							],
						},
					],
				},
			],
		},
		(doc) => {
			doc.forms[seed.formUuid].entryPoint = {
				uuid: seed.entryPointUuid,
				id: "close_visits",
			};
		},
	);
}
