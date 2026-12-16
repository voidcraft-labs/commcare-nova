import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import {
	type CaseOperation,
	NEW_APP_SETTINGS,
	proseText,
	type TargetedCaseOperation,
} from "@/lib/domain";
import {
	actingUser,
	ancestorPath,
	datetimeLiteral,
	eq,
	exists,
	formField,
	idOf,
	literal,
	now,
	prop,
	relationStep,
	subcasePath,
	term,
	unowned,
} from "@/lib/domain/expression";

const FORM = testUuid("66666666-6666-4666-8666-666666666666");
const CREATE = testUuid("44444444-4444-4444-8444-444444444444");
const REPEAT = testUuid("22222222-2222-4222-8222-222222222222");
const TEXT = testUuid("11111111-1111-4111-8111-111111111111");
const KEY = testUuid("33333333-3333-4333-8333-333333333333");
const ENABLED = testUuid("operation-enabled");
const DESTINATION = testUuid("operation-destination");
const RECORDED_CLOCK = testUuid("operation-recorded-clock");
const RECORDED_ANSWER = testUuid("operation-recorded-answer");
export const operationScenarios = [
	"sequence",
	"conditional",
	"retype",
	"expression-retype",
	"repeat",
	"query",
	"key-query",
	"key",
	"link",
	"scalar",
	"relation",
	"nested",
] as const;
export type OperationScenario = (typeof operationScenarios)[number];
export function caseOperationFixture(scenario: OperationScenario) {
	const repeat =
		scenario === "repeat" || scenario === "query" || scenario === "key-query";
	const query = scenario === "query" || scenario === "key-query";
	const keyed = scenario === "key" || scenario === "key-query";
	const field = f({
		uuid: TEXT,
		kind: "text",
		id: "answer",
		label: proseText("Answer"),
	});
	const key = f({
		uuid: KEY,
		kind: "text",
		id: "key",
		label: proseText("Key"),
	});
	const create: CaseOperation = {
		uuid: CREATE,
		id: "create_visit",
		action: "create",
		caseType: "visit",
		target: keyed ? { kind: "new", idFrom: KEY } : { kind: "new" },
		name: term(formField(TEXT)),
		owner: actingUser(),
		writes: [
			{
				property: "source_id",
				value: term(
					prop("patient", scenario === "sequence" ? "nickname" : "case_name"),
				),
			},
		],
		links: [
			{
				identifier: "parent",
				targetType: "patient",
				target: { kind: "session" },
				relationship: "child",
			},
		],
		...(repeat ? { forEach: { repeat: REPEAT } } : {}),
		...(scenario === "conditional"
			? { condition: eq(formField(ENABLED), literal("yes")) }
			: {}),
	};
	const op = (
		id: string,
		patch: Omit<TargetedCaseOperation, "uuid" | "id">,
	): TargetedCaseOperation => ({
		uuid: testUuid(id),
		id,
		...patch,
	});
	const session = { kind: "session" } as const;
	const made = { kind: "op", opUuid: CREATE } as const;
	let operations: CaseOperation[];
	if (scenario === "retype" || scenario === "expression-retype") {
		const target =
			scenario === "retype"
				? session
				: { kind: "expression" as const, expr: term(formField(DESTINATION)) };
		operations = [
			op("promote", {
				action: "update",
				caseType: "patient",
				target,
				retype: "visit",
				writes: [{ property: "changed_type_at", value: now() }],
				condition: eq(formField(ENABLED), literal("yes")),
			}),
			op("rename_promoted", {
				action: "update",
				caseType: "visit",
				target,
				rename: term(formField(TEXT)),
			}),
			// A close of the loaded case is the form's own close: the
			// retype form is a close form, so only a close of a
			// case an expression names is an operation of its own.
			...(scenario === "expression-retype"
				? [
						op("finish_promoted", {
							action: "close",
							caseType: "visit",
							target,
						}),
					]
				: []),
		];
	} else if (scenario === "nested") {
		operations = [
			op("update_child", {
				action: "update",
				caseType: "patient",
				target: session,
				writes: [
					{ property: "nickname", value: term(prop("patient", "case_name")) },
				],
			}),
			op("update_parent", {
				action: "update",
				caseType: "household",
				target: {
					kind: "expression",
					expr: term(
						prop("patient", "case_id", ancestorPath(relationStep("parent"))),
					),
				},
				writes: [
					{
						property: "last_patient_id",
						value: term(prop("patient", "case_id")),
					},
				],
			}),
		];
	} else if (scenario === "relation") {
		operations = [
			op("mark_related", {
				action: "update",
				caseType: "patient",
				target: session,
				condition: exists(
					subcasePath("parent", "visit"),
					eq(prop("visit", "nickname"), formField(TEXT)),
				),
				writes: [
					{ property: "nickname", value: term(literal("Matched child")) },
				],
			}),
		];
	} else if (scenario === "link") {
		operations = [
			op("link_patient", {
				action: "update",
				caseType: "patient",
				target: session,
				links: [
					{
						identifier: "related",
						targetType: "patient",
						relationship: "child",
						target: { kind: "expression", expr: term(formField(DESTINATION)) },
					},
				],
			}),
		];
	} else if (scenario === "scalar") {
		operations = [
			op("rename_patient", {
				action: "update",
				caseType: "patient",
				target: session,
				rename: term(formField(TEXT)),
				owner: term(formField(DESTINATION)),
				writes: [{ property: "external_id", value: term(formField(KEY)) }],
			}),
		];
	} else if (keyed) {
		operations = [create];
	} else {
		operations = [
			create,
			op("tag_visit", {
				action: "update",
				caseType: "visit",
				target: made,
				owner: unowned(),
				...(repeat
					? {
							condition: exists(
								subcasePath("parent", "visit"),
								eq(prop("visit", "nickname"), formField(TEXT)),
							),
						}
					: {}),
				writes: [
					{
						property: "nickname",
						value: idOf(CREATE),
						condition: eq(formField(KEY), literal("write")),
					},
				],
				...(repeat ? { forEach: { repeat: REPEAT } } : {}),
			}),
			op("unlink_visit", {
				action: "update",
				caseType: "visit",
				target: made,
				links: [
					{
						identifier: "parent",
						targetType: "patient",
						target: null,
						relationship: "child",
					},
				],
				...(repeat ? { forEach: { repeat: REPEAT } } : {}),
			}),
			op("finish_visit", {
				action: "close",
				caseType: "visit",
				target: made,
				writes: [{ property: "final_note", value: term(literal("Finished")) }],
				...(repeat ? { forEach: { repeat: REPEAT } } : {}),
			}),
		];
	}
	if (scenario === "sequence")
		create.writes?.push({ property: "occurred_at", value: now() });
	if (scenario === "sequence")
		operations.unshift(
			op("before_ordinary", {
				action: "update",
				caseType: "patient",
				target: session,
				// The own case saves `nickname` from a question, and no other
				// change of the loaded patient may write what the own case does.
				writes: [
					{ property: "occurred_at", value: now() },
					{
						property: "reference_at",
						value: term(datetimeLiteral("2026-04-17T14:23:41+03:00")),
					},
				],
			}),
		);
	const built = buildDoc({
		appName: "Case operation evidence",
		// The sequence's date-and-time question runs on Android alone.
		...(scenario === "sequence"
			? { appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "android" } }
			: {}),
		caseTypes: [
			...["patient", "visit"].map((name) => ({
				name,
				...(name === "patient" && scenario === "nested"
					? { parent_type: "household" }
					: {}),
				...(name === "visit" && (scenario === "relation" || repeat)
					? { parent_type: "patient" }
					: {}),
				properties: [
					...["nickname", "source_id", "final_note"].map((name) => ({
						name,
						label: proseText(name),
						data_type: "text" as const,
					})),
					...(name === "visit" &&
					(scenario === "retype" || scenario === "expression-retype")
						? [
								{
									name: "changed_type_at",
									label: proseText("Changed type at"),
									data_type: "datetime" as const,
								},
							]
						: []),
					...(scenario === "retype"
						? [
								{
									name: "seen_on",
									label: proseText("Seen on"),
									data_type: (name === "patient" ? "date" : "text") as
										| "date"
										| "text",
								},
							]
						: []),
					...(scenario === "sequence"
						? [
								"occurred_at",
								"reference_at",
								"calculated_at",
								"defaulted_at",
								"visible_at",
							].map((name) => ({
								name,
								label: proseText(name),
								data_type: "datetime" as const,
							}))
						: []),
				],
			})),
			...(scenario === "nested"
				? [
						{
							name: "household",
							properties: [
								{
									name: "last_patient_id",
									label: proseText("Last patient ID"),
									data_type: "text" as const,
								},
							],
						},
					]
				: []),
		],
		modules: [
			...(scenario === "nested"
				? [
						{
							name: "Households",
							caseType: "household",
							caseListConfig: caseListConfig([
								{ field: "case_name", header: "Name" },
							]),
							forms: [
								{
									name: "Household overview",
									type: "followup" as const,
									fields: [f({ kind: "text", id: "household_note" })],
								},
							],
						},
					]
				: []),
			{
				name: "Patients",
				caseType: "patient",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						uuid: FORM,
						name: "Edit",
						type: scenario === "retype" ? "close" : "followup",
						// The close follows the promotion's condition, as the close of
						// the promoted case did before it was the form's own close.
						...(scenario === "retype" && {
							closeCondition: eq(formField(ENABLED), literal("yes")),
						}),
						fields: [
							f({ uuid: ENABLED, kind: "text", id: "enabled" }),
							f({ uuid: DESTINATION, kind: "text", id: "destination" }),
							...(repeat
								? [
										f({
											uuid: REPEAT,
											kind: "repeat",
											id: "items",
											...(query
												? {
														repeat_mode: "query_bound",
														data_source: { ids_query: "'first second'" },
													}
												: { repeat_mode: "user_controlled" }),
											children: [field, key],
										}),
									]
								: [field, key]),
							...(scenario === "sequence"
								? [
										f({
											kind: "hidden",
											id: "calculated_at",
											calculate: "now()",
											caseWrite: {
												caseType: "patient",
												property: "calculated_at",
											},
										}),
										f({
											kind: "hidden",
											id: "defaulted_at",
											default_value: "now()",
											caseWrite: {
												caseType: "patient",
												property: "defaulted_at",
											},
										}),
										f({
											kind: "datetime",
											id: "visible_at",
											relevant: "#form/enabled = 'yes'",
											default_value: "now()",
											caseWrite: {
												caseType: "patient",
												property: "visible_at",
											},
										}),
										f({
											kind: "text",
											id: "ordinary_note",
											caseWrite: { caseType: "patient", property: "nickname" },
										}),
										f({
											kind: "hidden",
											uuid: RECORDED_CLOCK,
											id: "recorded_clock",
											default_value:
												"format-date(now(), '%Y-%m-%d %H:%M:%S %Z')",
										}),
										f({
											kind: "hidden",
											uuid: RECORDED_ANSWER,
											id: "recorded_answer",
											calculate:
												"if(#form/visible_at = '', '', format-date(coalesce(#form/visible_at, ''), '%Y-%m-%d %H:%M:%S %Z'))",
										}),
										f({
											kind: "label",
											id: "recorded_display",
											label: {
												parts: [
													{ kind: "text", text: "Clock: " },
													{ kind: "field-ref", uuid: RECORDED_CLOCK },
													{ kind: "text", text: "; answer: " },
													{ kind: "field-ref", uuid: RECORDED_ANSWER },
												],
											},
										}),
									]
								: []),
						],
					},
				],
			},
			{
				name: "Visits",
				caseType: "visit",
				caseListMenuItem: {},
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [],
			},
		],
	});
	return editDoc(built, (doc) => {
		if (scenario === "nested") {
			doc.modules[doc.moduleOrder[1]].parentModuleUuid = doc.moduleOrder[0];
			doc.modules[doc.moduleOrder[1]].parentCaseModuleUuid = doc.moduleOrder[0];
		}
		// After the own case `buildDoc` gives the follow-up, which holds every
		// write the form's questions save to the loaded patient.
		doc.forms[FORM].caseOperations = [
			...(doc.forms[FORM].caseOperations ?? []),
			...operations,
		];
	});
}
