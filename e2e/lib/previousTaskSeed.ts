/** Previous tasks and linked forms over saved real records. */
import { produce } from "immer";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	f,
	type ModuleSpec,
} from "@/lib/__tests__/docHelpers";
import type { BlueprintDoc } from "@/lib/domain";
import {
	eq,
	literal,
	matchAll,
	neq,
	prop,
} from "@/lib/domain/expression/builders";
import { buildUrl } from "@/lib/routing/location";

export const PREVIOUS_TASK_SEED = {
	appName: "Smoke previous tasks",
	formsFirst: {
		moduleUuid: testUuid("previous-forms-first"),
		formUuid: testUuid("previous-update"),
		moduleName: "Repair visits",
		formName: "Update repair",
		caseType: "repair",
		caseName: "Repair A",
		fieldLabel: "Repair state",
	},
	caseFirst: {
		moduleUuid: testUuid("previous-case-first"),
		closeFormUuid: testUuid("previous-close"),
		inspectFormUuid: testUuid("previous-inspect"),
		moduleName: "Ticket tasks",
		closeFormName: "Close ticket",
		inspectFormName: "Inspect ticket",
		caseType: "ticket",
		caseName: "Ticket A",
		otherCaseName: "Ticket B",
		fieldLabel: "Ticket state",
	},
} as const;

export function buildPreviousTaskBlueprint(appId: string): BlueprintDoc {
	const { formsFirst, caseFirst } = PREVIOUS_TASK_SEED;
	const doc = buildDoc({
		appId,
		appName: PREVIOUS_TASK_SEED.appName,
		caseTypes: [formsFirst, caseFirst].map(({ caseType }) => ({
			name: caseType,
			properties: [
				{ name: "condition", label: "State", data_type: "text" as const },
			],
		})),
		modules: [
			{
				uuid: formsFirst.moduleUuid,
				name: formsFirst.moduleName,
				caseType: formsFirst.caseType,
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Repair" },
					{ field: "condition", header: "State" },
				]),
				forms: [
					{
						uuid: formsFirst.formUuid,
						name: formsFirst.formName,
						type: "followup",
						fields: [
							f({
								kind: "text",
								id: "state",
								label: formsFirst.fieldLabel,
								caseWrite: {
									caseType: formsFirst.caseType,
									property: "condition",
								},
							}),
						],
						formLinks: [
							{
								condition: "#repair/condition = 'Transfer'",
								target: { type: "module", moduleUuid: formsFirst.moduleUuid },
							},
						],
					},
					{
						name: "Register repair",
						type: "registration",
						fields: [
							f({
								kind: "text",
								id: "name",
								label: "Repair name",
								caseWrite: {
									caseType: formsFirst.caseType,
									property: "case_name",
								},
							}),
						],
					},
				],
			},
			{
				uuid: caseFirst.moduleUuid,
				name: caseFirst.moduleName,
				caseType: caseFirst.caseType,
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Ticket" },
					{ field: "condition", header: "State" },
				]),
				forms: [
					{
						uuid: caseFirst.closeFormUuid,
						name: caseFirst.closeFormName,
						type: "close",
						postSubmit: "previous",
						fields: [
							f({
								kind: "text",
								id: "state",
								label: caseFirst.fieldLabel,
								caseWrite: {
									caseType: caseFirst.caseType,
									property: "condition",
								},
							}),
						],
					},
					{
						uuid: caseFirst.inspectFormUuid,
						name: caseFirst.inspectFormName,
						type: "followup",
						postSubmit: "module",
						fields: [
							f({
								kind: "text",
								id: "state",
								label: caseFirst.fieldLabel,
								caseWrite: {
									caseType: caseFirst.caseType,
									property: "condition",
								},
							}),
						],
					},
				],
			},
		],
	});
	const update = doc.forms[formsFirst.formUuid];
	if (update === undefined) {
		throw new Error("previousTaskSeed: the Update repair form did not build");
	}
	/* Its one destination has a condition, so the form may hold an
	 * otherwise: the Previous screen, where the form goes whenever the repair
	 * is not being transferred. */
	return produce(doc, (draft) => {
		draft.localization = {
			sourceLanguage: "eng",
			defaultLanguage: "eng",
			languageOrder: ["eng", "spa"],
			wireCodes: { eng: "en", spa: "es" },
			translations: { spa: {} },
		};
		draft.forms[formsFirst.formUuid] = {
			...update,
			otherwise: { kind: "destination", destination: "previous" },
		};
	});
}

export function previousTaskRoutes(appId: string) {
	return {
		formsFirst: buildUrl(`/build/${appId}`, {
			kind: "module",
			moduleUuid: PREVIOUS_TASK_SEED.formsFirst.moduleUuid,
		}),
		caseFirst: buildUrl(`/build/${appId}`, {
			kind: "module",
			moduleUuid: PREVIOUS_TASK_SEED.caseFirst.moduleUuid,
		}),
	};
}

/** Start queues both forms without writing any cases. Register report
 *  allocates the first case on this device. */
export function buildQueuedReportBlueprint(appId: string): BlueprintDoc {
	const moduleUuid = testUuid("reports-menu");
	const register = testUuid("register-report");
	const review = testUuid("review-report");
	return buildDoc({
		appId,
		appName: "Field reports",
		caseTypes: [{ name: "report", properties: [] }],
		modules: [
			{
				uuid: moduleUuid,
				name: "Reports",
				caseType: "report",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						name: "Start",
						type: "survey",
						fields: [f({ kind: "text", id: "site", label: "Site" })],
						formLinks: [register, review].map((formUuid) => ({
							target: { type: "form" as const, moduleUuid, formUuid },
						})),
					},
					{
						uuid: register,
						name: "Register report",
						type: "registration",
						postSubmit: "app_home",
						fields: [
							f({
								kind: "text",
								id: "name",
								label: "Report name",
								caseWrite: { caseType: "report", property: "case_name" },
							}),
						],
					},
					{
						uuid: review,
						name: "Review report",
						type: "survey",
						postSubmit: "app_home",
						fields: [f({ kind: "text", id: "note", label: "Review note" })],
					},
				],
			},
		],
	});
}

/** Check job passes its existing case to Add note or starts itself again.
 * Inspect can save a local change before the worker starts the self-link. */
export function buildJobNoteBlueprint(
	appId: string,
	link:
		| "implicit"
		| "explicit"
		| "mixed"
		| "this-form"
		| "filtered"
		| "filtered-form-only" = "implicit",
): BlueprintDoc {
	const list = () => caseListConfig([{ field: "case_name", header: "Name" }]);
	const filtered = link === "filtered" || link === "filtered-form-only";
	const readOnlyCheck = filtered || link === "mixed";
	const jobsList = list();
	const noteList = list();
	if (link === "mixed") jobsList.additionalCaseTypes = ["repair"];
	if (filtered) {
		noteList.filter = neq(prop("job", "case_name"), literal("Valve"));
		noteList.columns[0].visibleInDetail = false;
	}
	// Reading the job signs the opening without changing the device's cases.
	const check = readOnlyCheck
		? f({
				kind: "label",
				id: "current_note",
				label: {
					parts: [{ kind: "value", expression: "concat('Check ', #job/note)" }],
				},
			})
		: f({ kind: "text", id: "done", label: "Done" });
	return buildDoc(
		{
			appId,
			appName: "Job notes",
			caseTypes: ["job", ...(jobsList.additionalCaseTypes ?? [])].map(
				(name) => ({ name, properties: [{ name: "note", label: "Note" }] }),
			),
			modules: [
				{
					name: "Jobs",
					caseType: "job",
					caseListConfig: jobsList,
					forms: [
						{
							name: "Check job",
							type: readOnlyCheck ? "followup" : "close",
							closeCondition: readOnlyCheck ? undefined : "#form/done = 'yes'",
							fields: [check],
						},
						{
							name: "Inspect",
							type: "followup",
							postSubmit: link === "this-form" ? "module" : undefined,
							fields: [
								f({
									kind: "text",
									id: "inspection",
									...(link === "this-form" && {
										label: "Inspection",
										caseWrite: { caseType: "job", property: "note" },
									}),
								}),
							],
						},
					],
				},
				{
					name: "Notes",
					caseType: "job",
					caseListConfig: noteList,
					forms: [
						{
							name: "Add note",
							type: "followup",
							postSubmit: readOnlyCheck ? "app_home" : undefined,
							fields: [
								f({
									kind: "text",
									id: "note",
									label: "Note",
									// A case preload would sign this form even without its link.
									...(readOnlyCheck && { default_value: "'New note'" }),
									...(link !== "filtered-form-only" && {
										caseWrite: { caseType: "job", property: "note" },
									}),
								}),
							],
						},
					],
				},
			],
		},
		(candidate) => {
			const [jobs, notes] = candidate.moduleOrder;
			const [note] = candidate.formOrder[notes];
			if (filtered) {
				// Browse asks for a different case, so the command comes first.
				candidate.modules[notes].heldKind = "advanced";
				candidate.modules[notes].caseListMenuItem = { label: "Browse" };
			}
			if (link === "explicit") {
				candidate.forms[note].caseSelections = [
					{
						uuid: testUuid("job-choice"),
						tag: "job",
						name: "Job",
						caseType: "job",
						source: { kind: "choose", module: notes },
					},
				];
			}
			candidate.forms[candidate.formOrder[jobs][0]].formLinks = [
				{
					uuid: testUuid("add-job-note"),
					target:
						link === "this-form"
							? { type: "this-form" }
							: { type: "form", moduleUuid: notes, formUuid: note },
				},
			];
		},
	);
}

export const PREVIOUS_VISIT_NOTE = testUuid("previous-visit-note");

/** The mixed list can supply a clinic to the link. Both shared entries
 * choose an open visit before the form command. Only one has a second
 * picker after its command, so Previous from Visit note can land either
 * on the menu or at that second picker. */
export function buildPreviousSharedCaseBlueprint(
	appId: string,
	extraChoice: "Visit note" | "Another note",
	completionList: "automatic" | "mixed" = "automatic",
): BlueprintDoc {
	const visits = testUuid("previous-visits");
	const list = () => {
		const config = caseListConfig([{ field: "case_name", header: "Name" }]);
		config.columns[0].visibleInDetail = false;
		return config;
	};
	// The Web Apps journey also has an ordinary case-first menu. Its two
	// commands share an implicit picker, without a named entry selection.
	const completion = testUuid("previous-completion");
	const finish = testUuid("previous-finish");
	const ordinary: ModuleSpec[] = [];
	if (extraChoice === "Another note")
		ordinary.push(
			{
				name: "Visit registration",
				caseType: "visit",
				caseListConfig: list(),
				forms: [
					{
						name: "Register completed visit",
						type: "registration",
						closeCondition: matchAll(),
						fields: [
							f({
								kind: "text",
								id: "name",
								label: "Visit name",
								caseWrite: { caseType: "visit", property: "case_name" },
							}),
						],
						formLinks: [
							{
								target: {
									type: "form",
									moduleUuid: completion,
									formUuid: finish,
								},
							},
						],
					},
				],
			},
			{
				uuid: completion,
				name: "Completion",
				caseType: "visit",
				caseListConfig:
					completionList === "mixed"
						? { ...list(), additionalCaseTypes: ["clinic"] }
						: list(),
				forms: [
					{
						uuid: finish,
						name: "Finish visit",
						type: "followup",
						fields: [f({ kind: "text", id: "finish", label: "Final note" })],
					},
					{
						name: "Inspect visit",
						type: "followup",
						fields: [
							f({
								kind: "text",
								id: "inspect",
								label: "Inspection note",
								caseWrite: { caseType: "visit", property: "note" },
							}),
						],
					},
				],
			},
		);
	return buildDoc(
		{
			appId,
			appName: "Shared visits",
			caseTypes: ["household", "visit", "clinic"].map((name) => ({
				name,
				properties: [{ name: "note", label: "Note" }],
			})),
			modules: [
				{
					name: "Households",
					caseType: "household",
					caseListConfig: list(),
					forms: [
						{
							name: "Record note",
							type: "followup",
							fields: [
								f({
									kind: "text",
									id: "note",
									label: "Note",
									caseWrite: { caseType: "household", property: "note" },
								}),
							],
						},
					],
				},
				{
					uuid: visits,
					name: "Visits",
					caseType: "visit",
					caseListConfig: {
						...list(),
						filter: eq(prop("visit", "note"), literal("Open")),
					},
					forms: [
						{
							uuid: PREVIOUS_VISIT_NOTE,
							name: "Visit note",
							type: "followup",
							postSubmit: "previous",
						},
						{ name: "Another note", type: "followup", postSubmit: "app_home" },
					],
				},
				{
					name: "Visits and clinics",
					caseType: "visit",
					caseListConfig: { ...list(), additionalCaseTypes: ["clinic"] },
					forms: [
						{
							name: "Begin visit",
							type: "followup",
							fields: [
								f({ kind: "text", id: "opening", label: "Opening note" }),
							],
							formLinks: [
								{
									target: {
										type: "form",
										moduleUuid: visits,
										formUuid: PREVIOUS_VISIT_NOTE,
									},
								},
							],
						},
					],
				},
				...ordinary,
			],
		},
		(doc) => {
			if (doc.modules[completion] && completionList === "automatic")
				doc.modules[completion].autoSelectSingle = true;
			const [households] = doc.moduleOrder;
			const [parent] = doc.formOrder[households];
			const selection = testUuid("previous-destination");
			doc.forms[parent].caseSelections = [
				{
					uuid: selection,
					tag: "destination",
					name: "Household",
					caseType: "household",
					source: { kind: "choose", module: households },
				},
			];
			doc.modules[visits].heldKind = "advanced";
			for (const entry of doc.formOrder[visits]) {
				const form = doc.forms[entry];
				form.shadowOf = {
					form: parent,
					selections: [
						{
							kind: "replace",
							selection,
							caseType: "visit",
							source: { kind: "choose", module: visits },
						},
					],
				};
				if (form.name === extraChoice)
					form.shadowOf.selections.push({
						kind: "add",
						uuid: testUuid("previous-other-visit"),
						tag: "second",
						name: "Other visit",
						caseType: "visit",
						source: { kind: "choose", module: visits },
					});
			}
		},
	);
}
