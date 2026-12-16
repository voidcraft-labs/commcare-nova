import { testUuid } from "@/__tests__/helpers/uuid";
import {
	type Column,
	imageMapColumn,
	type MediaAssetId,
	NEW_APP_SETTINGS,
	plainColumn,
	proseText,
	simpleSearchInputDef,
	tileCell,
} from "@/lib/domain";
import { literal, term } from "@/lib/domain/expression";
import { buildDoc, editDoc, f } from "./docHelpers";

const uuid = (name: string) => testUuid(`list-icon-visits-${name}`);
export const visitActionForm = uuid("visit");
export const visitActionModule = uuid("visits");

function caseListOf(columns: Column[]) {
	const order = columns.map((column) => column.uuid);
	return {
		columns,
		listColumnOrder: order,
		detailColumnOrder: [...order],
		searchInputs: [],
	};
}

export function listIconVisits(appId: string, assetId: MediaAssetId) {
	const form = uuid("visit");
	const label = uuid("mark");
	const endpoint = uuid("mark-link");
	const app = buildDoc({
		appId,
		appName: "Visit actions",
		caseTypes: [
			{
				name: "visit",
				properties: [
					{
						name: "visit_state",
						label: proseText("Visit status"),
						data_type: "text",
					},
				],
			},
		],
		appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "web-apps" },
		modules: [
			{
				uuid: uuid("visits"),
				name: "Visits",
				caseType: "visit",
				caseListConfig: caseListOf([
					plainColumn(uuid("name"), "case_name", "Visit"),
					imageMapColumn(
						uuid("action"),
						"visit_state",
						"Record visit",
						[
							{
								uuid: uuid("ready-icon"),
								value: "ready",
								match: "exact",
								altText: "Record visit",
								assetId,
							},
						],
						{ entryPointUuid: endpoint },
					),
					plainColumn(uuid("state-display"), "visit_state", "Visit status"),
				]),
				forms: [
					{
						uuid: form,
						name: "Record visit",
						type: "followup",
						fields: [
							f({
								uuid: label,
								kind: "text",
								id: "state",
								label: proseText("Record this visit"),
								default_value: "'visited'",
								caseWrite: { caseType: "visit", property: "visit_state" },
							}),
						],
					},
				],
			},
		],
	});
	return editDoc(app, (app) => {
		app.forms[form].entryPoint = { uuid: endpoint, id: "mark-visit" };
		app.forms[form].automaticSubmissionText = {
			carrier: { field: label, role: "field-label" },
		};
	});
}

export function listIconSearchRejection(appId: string, assetId: MediaAssetId) {
	const visits = listIconVisits(appId, assetId);
	const origin = visits.modules[visitActionModule];
	const destination = uuid("visit-search");
	const name = plainColumn(uuid("destination-name"), "case_name", "Visit");
	return editDoc(visits, (doc) => {
		doc.moduleOrder.push(destination);
		doc.formOrder[visitActionModule] = [];
		doc.formOrder[destination] = [visitActionForm];
		doc.modules[destination] = {
			...origin,
			uuid: destination,
			id: "visit_search",
			name: "Visit Search",
			caseSearchConfig: { formsReadSearch: true },
			caseListConfig: {
				...caseListOf([name]),
				searchInputs: [
					simpleSearchInputDef(
						uuid("destination-query"),
						"name",
						"Name",
						"text",
						"case_name",
					),
				],
				searchFilters: [
					{
						uuid: uuid("destination-first-visit"),
						target: { kind: "property", property: "case_name" },
						value: term(literal("First visit")),
					},
				],
			},
		};
		doc.modules[visitActionModule].caseListMenuItem = {};
	});
}

export function groupedListIconVisits(appId: string, assetId: MediaAssetId) {
	const visits = listIconVisits(appId, assetId);
	const [name, action, state] =
		visits.modules[visitActionModule].caseListConfig?.columns ?? [];
	if (action?.kind !== "image-map" || !name || !state)
		throw new Error(
			"The grouped fixture needs its two list fields and action.",
		);
	return editDoc(visits, (doc) => {
		doc.modules[visitActionModule].caseListConfig = {
			...caseListOf([
				{ ...action, tile: tileCell(0, 0, 3, 1) },
				{
					...action,
					uuid: uuid("body-action"),
					mapping: action.mapping.map((rule) => ({
						...rule,
						uuid: uuid(`body-${rule.uuid}`),
					})),
					tile: tileCell(0, 1, 3, 1),
				},
				{ ...name, tile: tileCell(3, 1, 5, 1) },
				{ ...state, tile: tileCell(8, 1, 4, 1) },
			]),
			tile: { grouping: { identifier: "parent", headerRows: 1 } },
		};
	});
}
