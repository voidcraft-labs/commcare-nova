/** The documents the case list and search readers' tests read back: one menu of patients, a
 *  registration form that writes the properties its columns show, and the list given. */
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
	type ModuleSpec,
} from "@/lib/__tests__/docHelpers";
import {
	type Column,
	type LanguageTag,
	plainColumn,
	type SearchInputDef,
	type Uuid,
} from "@/lib/domain";
import type { CaseListConfig, CaseSearchConfig } from "@/lib/domain/modules";

export const uuid = (n: number) =>
	`00000000-0000-4000-8000-${String(n).padStart(12, "0")}` as Uuid;

/** HQ offers a child tab only when a basic form adds that type of child.
 * The child also needs a menu so Case Management can keep that action. */
export function visitMenus(owner?: Uuid): ModuleSpec[] {
	return [
		{
			uuid: owner,
			name: "Add visits",
			caseType: "patient",
			caseListConfig: caseListConfig([{ field: "case_name", header: "Name" }]),
			forms: [
				{
					name: "Add visit",
					type: "followup",
					fields: [
						f({
							kind: "text",
							id: "visit_name",
							caseWrite: { caseType: "visit", property: "case_name" },
						}),
					],
				},
			],
		},
		{
			name: "Visits",
			caseType: "visit",
			caseListMenuItem: {},
			caseListConfig: caseListConfig([{ field: "case_name", header: "Name" }]),
			forms: [],
		},
	];
}

export function choiceLabelDoc() {
	const fra = "fra" as LanguageTag;
	const doc = buildDoc({
		caseTypes: [
			{
				name: "patient",
				properties: [
					{
						name: "stage",
						label: "Stage",
						data_type: "single_select",
						options: [{ value: "a", label: "Active" }],
					},
				],
			},
		],
		modules: [
			{
				name: "Patients",
				caseType: "patient",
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
							f({
								kind: "single_select",
								id: "stage",
								label: "Stage",
								options: [{ value: "a", label: "Active" }],
								caseWrite: { caseType: "patient", property: "stage" },
							}),
						],
					},
				],
				// A list column over the property is what makes its choices' labels app strings.
				caseListConfig: {
					columns: [
						plainColumn(uuid(1), "case_name", "Name"),
						plainColumn(uuid(2), "stage", "Stage"),
					],
					searchInputs: [],
				},
			},
		],
	});
	return editDoc(doc, (draft) => {
		draft.localization = {
			sourceLanguage: "eng" as LanguageTag,
			defaultLanguage: "eng" as LanguageTag,
			languageOrder: ["eng", fra] as LanguageTag[],
			wireCodes: { eng: "en", [fra]: "fr" },
			translations: { [fra]: {} },
		};
	});
}

export function patients(
	columns: Column[],
	options: {
		readonly listOrder?: Uuid[];
		readonly detailOrder?: Uuid[];
		readonly searchInputs?: SearchInputDef[];
		readonly search?: CaseSearchConfig;
		readonly list?: Partial<
			Pick<
				CaseListConfig,
				| "filter"
				| "tile"
				| "selection"
				| "calculatedSorts"
				| "optimizations"
				| "contextAboveForm"
				| "detailTile"
				| "detailTabs"
				| "searchCondition"
				| "searchFilters"
				| "deviceLookup"
			>
		>;
	} = {},
) {
	return buildDoc({
		modules: [
			{
				name: "Patients",
				caseType: "patient",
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
							f({
								kind: "text",
								id: "notes",
								caseWrite: { caseType: "patient", property: "notes" },
							}),
							f({
								kind: "date",
								id: "dob",
								caseWrite: { caseType: "patient", property: "dob" },
							}),
							f({
								kind: "text",
								id: "phone",
								caseWrite: { caseType: "patient", property: "phone" },
							}),
						],
					},
				],
				caseListConfig: {
					columns,
					searchInputs: options.searchInputs ?? [],
					...options.list,
					...(options.listOrder !== undefined && {
						listColumnOrder: options.listOrder,
					}),
					...(options.detailOrder !== undefined && {
						detailColumnOrder: options.detailOrder,
					}),
				},
				...(options.search !== undefined && {
					caseSearchConfig: options.search,
				}),
			},
		],
	});
}
