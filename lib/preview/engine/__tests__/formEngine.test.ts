/**
 * FormEngine runtime projections over schema-shaped field trees.
 *
 * The engine consumes an actual app document plus its active form projection.
 * These fixtures bind source in that document before exercising the runtime.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	type FieldSpec,
	f,
} from "@/lib/__tests__/docHelpers";
import { namedParentSearchDoc } from "@/lib/commcare/__tests__/searchEmissionFixture";
import { newCaseIdDatumId } from "@/lib/commcare/session";
import { formExpressionEmission } from "@/lib/commcare/xform/formExpressions";
import { serializeWire } from "@/lib/commcare/xpath/wire/serialize";
import type {
	CaseType,
	Field,
	FormType,
	ProseTemplate,
	SelectOptionsSource,
} from "@/lib/domain";
import {
	fieldPreload,
	makeTranslationUnitId,
	simpleSearchInputDef,
	translationUnitsById,
	USERCASE_CASE_TYPE,
} from "@/lib/domain";
import { selectedCaseEffectId } from "@/lib/domain/entryCaseIdentity";
import { eq, formField, literal, term } from "@/lib/domain/expression/builders";
import { formWireName } from "@/lib/domain/formWireName";
import { proseText } from "@/lib/domain/prose";
import { instantDatetimeValue } from "@/lib/domain/temporalValues";
import { createInProcessXPathWorkerFactory } from "../../xpath/inProcessWorkerClient";
import { XPathRuntime } from "../../xpath/workerClient";
import { deserializeXPathWorkerValue } from "../../xpath/workerProjection";
import { evaluateXPathWorkerRequest } from "../../xpath/workerRuntime";
import { SetvalueRefusal, type SetvalueRefusalDetails } from "../answerCast";
import type { CaseRow, SubmissionMutation } from "../caseDataBindingTypes";
import { buildEngineInput } from "../engineInput";
import {
	type CaseDataByType,
	FormEngine,
	type FormEngineAsyncEvaluator,
	type FormEngineInput,
} from "../formEngine";
import { formExpressionRuntime } from "../formExpressionRuntime";
import { previewAsMe } from "../identity";
import { engineFixtureInput } from "./fixtures/engineInput";
import { androidDevice, webAppsDevice } from "./fixtures/previewDevices";

const runtimes = new Set<XPathRuntime>();
function ownedRuntime(options: ConstructorParameters<typeof XPathRuntime>[0]) {
	const runtime = new XPathRuntime(options);
	runtimes.add(runtime);
	return runtime;
}
beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date("2026-05-06T12:00:00Z"));
});
afterEach(() => {
	for (const runtime of runtimes) runtime.dispose();
	runtimes.clear();
	vi.useRealTimers();
});

const ENTRY_KEY = "11111111-1111-4111-8111-111111111111";

/** The answer a submission hands its case operations for one question
 * outside any repeat, by its path of ids under the form (`group.question`). */
function submittedAnswer(
	mutation: SubmissionMutation,
	path: string,
): string | readonly string[] | undefined {
	return mutation.operationAnswers?.root.find(
		(entry) => entry.fieldUuid === testUuid(`form.${path}`),
	)?.value;
}

/** The answer each live row of a repeat outside any other repeat hands its
 * case operations for one of the repeat's questions, in row order. */
function rowAnswers(
	mutation: SubmissionMutation,
	repeatPath: string,
	questionPath: string,
): ReadonlyArray<string | readonly string[] | undefined> {
	const repeat = testUuid(`form.${repeatPath}`);
	const question = testUuid(`form.${repeatPath}.${questionPath}`);
	return (
		mutation.operationAnswers?.repeats
			.find((scope) => scope.repeat === repeat)
			?.iterations.map(
				(iteration) =>
					iteration.find((entry) => entry.fieldUuid === question)?.value,
			) ?? []
	);
}

/** Case data holding a single case type's property map — the common
 *  single-namespace shape of the engine's per-type case data. */
function caseDataFor(
	caseType: string,
	entries: ReadonlyArray<[string, string]>,
): CaseDataByType {
	return new Map([[caseType, new Map(entries)]]);
}

/** Convenience type for building field subtrees in test fixtures. The engine
 *  itself works on flat maps — this nested shape is purely for readability at
 *  the call site and is flattened by `dTree()` before construction. */
type DField = FieldSpec;

const patientFixtureType: CaseType = {
	name: "patient",
	properties: [
		{ name: "case_name", label: proseText("Name"), data_type: "text" },
		{ name: "age", label: proseText("Age"), data_type: "int" },
		{ name: "wake_time", label: proseText("Wake time"), data_type: "time" },
		{ name: "last_seen", label: proseText("Last seen"), data_type: "datetime" },
		{ name: "wake", label: proseText("Wake"), data_type: "time" },
		{ name: "seen", label: proseText("Seen"), data_type: "datetime" },
		{ name: "nickname", label: proseText("Nickname"), data_type: "text" },
		{ name: "hiv_status", label: proseText("HIV status"), data_type: "text" },
	],
};
const ancestorFixtureTypes: CaseType[] = [
	{ ...patientFixtureType, parent_type: "household" },
	{
		name: "household",
		parent_type: "village",
		properties: [{ name: "head_name", label: proseText("Head name") }],
	},
	{ name: "village", properties: [] },
];

function prose(...parts: ProseTemplate["parts"]): ProseTemplate {
	return { parts };
}

function inlineOptions(
	scope: string,
	options: ReadonlyArray<readonly [value: string, label: string]>,
): SelectOptionsSource {
	return {
		kind: "inline",
		options: options.map(([value, label]) => ({
			uuid: testUuid(`${scope}.${value}`),
			value,
			label: proseText(label),
		})),
	};
}

/** Bind fixture expressions only after their complete app and slot exist. */
function dTree(
	fields: DField[],
	formType: FormType = "registration",
	caseTypes: CaseType[] = [],
	caseType?: string,
	metadata: Pick<
		Parameters<typeof engineFixtureInput>[1],
		"form" | "module" | "userProperties"
	> = {},
): FormEngineInput {
	return engineFixtureInput(fields, {
		formUuid: testUuid("test-form-uuid"),
		formType,
		caseTypes,
		caseType,
		...metadata,
	});
}

/** Build the real in-process worker seam for one staged engine initialization.
 * The returned runtime remains caller-owned so rejection tests can dispose it
 * in `finally` and stay clean under async-leak detection. */
function fixedWorldEvaluator(engine: FormEngine, worldKey: string) {
	const runtime = ownedRuntime({
		workerFactory: createInProcessXPathWorkerFactory(),
	});
	const world = engine.createWorkerWorld(worldKey);
	const evaluateAsync = (async (
		source: string,
		path: string,
		resultMode: "scalar" | "nodeset-values-or-scalar" = "scalar",
		stateOverrides?: Parameters<FormEngineAsyncEvaluator>[3],
	) => {
		const result = await runtime.request({
			dayNumberEpoch: engine.dayNumberEpoch,
			entryKey: ENTRY_KEY,
			revision: 0,
			profile: "form",
			source,
			resultMode,
			instances: engine.workerInstances(path, world, stateOverrides),
		});
		if (!result.ok) throw new Error(result.error.code);
		engine.recordCaseBlanks(result.newCaseBlanks);
		if (result.nodesetValues !== undefined) {
			return {
				kind: "nodeset-values" as const,
				values: result.nodesetValues,
			};
		}
		return deserializeXPathWorkerValue(result.value);
	}) as FormEngineAsyncEvaluator;
	return { evaluateAsync, runtime };
}

describe("FormEngine", () => {
	it.each([
		["count", 1],
		["model-iteration", 0],
	] as const)(
		"uses the %s IDs carrier as the query context",
		async (placement, rows) => {
			const input = dTree(
				[
					{
						id: "assets",
						kind: "repeat",
						repeat_mode: "query_bound",
						placement,
						data_source: {
							ids_query: "if(count(/data/assets/*[1]) = 1, 'pump', '')",
						},
						children: [{ id: "note", kind: "text" }],
					},
				],
				"survey",
			);
			const engine = new FormEngine(
				input,
				undefined,
				undefined,
				undefined,
				null,
				undefined,
				{ stagedAsync: true },
			);
			const { evaluateAsync } = fixedWorldEvaluator(
				engine,
				`device-query-carrier-${placement}`,
			);
			await engine.initializeAsync(evaluateAsync);
			expect(engine.getRepeatCount("/data/assets")).toBe(rows);
		},
	);

	it("recalculates when a question used inside a contextual wildcard predicate changes", () => {
		const input = dTree(
			[
				{
					id: "payload",
					kind: "group",
					children: [
						{ id: "input", kind: "text" },
						{ id: "option", kind: "text", default_value: "'Retained note'" },
						{
							id: "observed",
							kind: "hidden",
							calculate: "string(../../*[input = 'yes']/option)",
						},
					],
				},
			],
			"survey",
		);
		const engine = new FormEngine(
			input,
			undefined,
			undefined,
			undefined,
			null,
			undefined,
			{ device: androidDevice() },
		);
		expect(engine.getState("/data/payload/observed").value).toBe("");
		engine.setValue("/data/payload/input", "yes");
		expect(engine.getState("/data/payload/observed").value).toBe(
			"Retained note",
		);
		engine.setValue("/data/payload/input", "no");
		expect(engine.getState("/data/payload/observed").value).toBe("");
	});

	it.each([
		["model-iteration", "2", ""],
		["count", "4", "pump tap"],
	] as const)(
		"reads the %s query repeat's actual children",
		async (placement, children, first) => {
			const input = dTree(
				[
					{ id: "inspect", kind: "text" },
					{
						id: "assets",
						kind: "repeat",
						repeat_mode: "query_bound",
						placement,
						data_source: { ids_query: "'pump tap'" },
						children: [
							{ id: "note", kind: "text", default_value: "'Visit note'" },
						],
					},
					{
						id: "nodes",
						kind: "hidden",
						calculate: "if(/data/inspect = 'yes', count(/data/assets/*), 0)",
					},
					{
						id: "first",
						kind: "hidden",
						calculate:
							"if(/data/inspect = 'yes', string(/data/assets/*[1]), '')",
					},
					{
						id: "same_note",
						kind: "hidden",
						calculate:
							"if(/data/inspect = 'yes', string(/data/assets/*[count(note) > 0][2]/note), '')",
					},
				],
				"survey",
			);
			const engine = new FormEngine(
				input,
				undefined,
				undefined,
				undefined,
				null,
				undefined,
				{ stagedAsync: true },
			);
			const { evaluateAsync } = fixedWorldEvaluator(
				engine,
				`device-form-wildcard-${placement}`,
			);
			await engine.initializeAsync(evaluateAsync);
			expect(engine.getRepeatCount("/data/assets")).toBe(2);
			await engine.setValueAsync("/data/inspect", "yes", evaluateAsync);
			expect(engine.getState("/data/nodes").value).toBe(children);
			expect(engine.getState("/data/first").value).toBe(first);
			expect(engine.getState("/data/same_note").value).toBe("Visit note");
		},
	);

	it.each([false, true])(
		"reads wildcard positions from the device's instance tree (worker: %s)",
		async (stagedAsync) => {
			const input = dTree(
				[
					{
						id: "payload",
						kind: "group",
						children: [
							{ id: "first", kind: "text", relevant: "false()" },
							{ id: "second", kind: "text", default_value: "'second value'" },
						],
					},
					{
						id: "children",
						kind: "hidden",
						calculate: "count(/data/payload/*)",
					},
					{
						id: "first",
						kind: "hidden",
						calculate: "string(/data/payload/*[1])",
					},
					{
						id: "second",
						kind: "hidden",
						calculate: "string(/data/payload/*[2])",
					},
					{ id: "scope", kind: "hidden", calculate: "count(/data/*)" },
				],
				"survey",
			);
			const engine = new FormEngine(
				input,
				undefined,
				undefined,
				undefined,
				null,
				undefined,
				{ stagedAsync },
			);
			const { evaluateAsync } = fixedWorldEvaluator(
				engine,
				"device-form-wildcard",
			);
			if (stagedAsync) await engine.initializeAsync(evaluateAsync);
			expect(engine.getState("/data/children").value).toBe("1");
			expect(engine.getState("/data/first").value).toBe("");
			expect(engine.getState("/data/second").value).toBe("second value");
			expect(engine.getState("/data/scope").value).toBe("1");
		},
	);

	it("keeps a generated photo link in the physical instance only while its question is relevant", async () => {
		const input = dTree(
			[
				{ id: "show", kind: "text", default_value: "'yes'" },
				{
					id: "payload",
					kind: "group",
					children: [
						{
							id: "photo",
							kind: "image",
							relevant: "/data/show = 'yes'",
							caseWrite: { caseType: "patient", property: "photo" },
						},
					],
				},
				{ id: "physical", kind: "hidden", calculate: "count(/data/payload/*)" },
			],
			"followup",
			[
				{
					name: "patient",
					properties: [{ name: "photo", label: proseText("Photo") }],
				},
			],
			"patient",
		);
		const engine = new FormEngine(
			input,
			"patient",
			caseDataFor("patient", [["case_name", "A patient"]]),
			undefined,
			null,
			undefined,
			{ stagedAsync: true, sessionData: { case_id: "patient-1" } },
		);
		const { evaluateAsync } = fixedWorldEvaluator(engine, "capture-companion");
		await engine.initializeAsync(evaluateAsync);
		const readLink = () =>
			evaluateAsync("string(/data/payload/*[2])", "/data/physical");
		expect(await readLink()).toBe("");
		await engine.setValueAsync(
			"/data/payload/photo",
			"site.jpg",
			evaluateAsync,
		);
		expect(await readLink()).toMatch(
			/\/api\/apps\/[^/]+\/attachments\/site\.jpg$/,
		);
		await engine.setValueAsync("/data/show", "no", evaluateAsync);
		expect(await readLink()).toBe("");
		await engine.setValueAsync("/data/show", "yes", evaluateAsync);
		expect(await readLink()).toMatch(/\/attachments\/site\.jpg$/);
		await engine.setValueAsync("/data/payload/photo", "", evaluateAsync);
		expect(await readLink()).toBe("");
	});

	it("reads the managed registration transaction's entry ID and current case name from the device instance", async () => {
		const input = dTree(
			[
				{
					id: "register",
					kind: "single_select",
					optionsSource: inlineOptions("registration-effect", [
						["yes", "Yes"],
						["no", "No"],
					]),
					default_value: "'yes'",
				},
				{
					id: "patient_name",
					kind: "text",
					caseWrite: { caseType: "patient", property: "case_name" },
				},
				{
					id: "physical",
					kind: "hidden",
					default_value: "string(/data/case/@case_id)",
				},
				{
					id: "current_id",
					kind: "hidden",
					calculate: "string(../case/@case_id)",
				},
				{
					id: "current_name",
					kind: "hidden",
					calculate: "string(/data/case/create/case_name)",
				},
			],
			"registration",
			[{ name: "patient", properties: [] }],
			"patient",
			{
				form: {
					openCondition: eq(
						term(formField(testUuid("form.register"))),
						term({
							kind: "choice",
							field: testUuid("form.register"),
							options: [testUuid("registration-effect.yes")],
						}),
					),
				},
			},
		);
		const caseId = "current-entry-patient";
		const engine = new FormEngine(
			input,
			"patient",
			undefined,
			undefined,
			null,
			undefined,
			{
				stagedAsync: true,
				sessionData: { [newCaseIdDatumId("patient")]: caseId },
			},
		);
		const { evaluateAsync } = fixedWorldEvaluator(engine, "generated-case");
		await engine.initializeAsync(evaluateAsync);
		const own = input.form.caseOperations?.find(
			({ action }) => action === "own",
		);
		if (own === undefined)
			throw new Error("Missing the registration's case operation.");
		expect(engine.initialCreateIds()?.[own.uuid]).toBe(caseId);
		const read = (path: string) =>
			evaluateAsync(`string(${path})`, "/data/physical");
		expect(await read("/data/case/@case_id")).toBe(caseId);
		expect(engine.getState("/data/physical").value).toBe("");
		expect(engine.getState("/data/current_id").value).toBe(caseId);
		expect(await read("/data/case/create/case_type")).toBe("patient");
		expect(await read("/data/case/create/case_name")).toBe("");
		expect(engine.getState("/data/current_name").value).toBe("");
		await engine.setValueAsync(
			"/data/patient_name",
			"  Patient name  ",
			evaluateAsync,
		);
		expect(await read("/data/case/create/case_name")).toBe("Patient name");
		expect(engine.getState("/data/current_name").value).toBe("Patient name");
		expect(await read("/data/case/@case_id")).toBe(caseId);
		await engine.setValueAsync("/data/register", "no", evaluateAsync);
		expect(await read("/data/case/@case_id")).toBe("");
		expect(await read("/data/case/create/case_name")).toBe("");
		expect(engine.getState("/data/current_id").value).toBe("");
		expect(engine.getState("/data/current_name").value).toBe("");
		await engine.setValueAsync("/data/register", "yes", evaluateAsync);
		expect(await read("/data/case/@case_id")).toBe(caseId);
		expect(await read("/data/case/create/case_name")).toBe("Patient name");
	});

	it("evaluates both trees when two linked case transactions share an index prefix", async () => {
		const input = dTree(
			[
				{ id: "note", kind: "text" },
				{
					id: "house",
					kind: "hidden",
					calculate: "string(/data/parents/parent/case/@case_id)",
				},
				{
					id: "village",
					kind: "hidden",
					calculate: "string(/data/parents/parent/host/case/@case_id)",
				},
				{
					id: "copied",
					kind: "hidden",
					calculate: "string(/data/parents/parent/host/case/update/outcome)",
				},
				{
					id: "paths",
					kind: "hidden",
					calculate: "count(/data/parents/parent)",
				},
			],
			"followup",
			[
				{ name: "patient", parent_type: "household", properties: [] },
				{
					name: "household",
					properties: [{ name: "note", label: proseText("Note") }],
				},
				{
					name: "village",
					properties: [{ name: "outcome", label: proseText("Outcome") }],
				},
			],
			"patient",
			{
				form: {
					caseOperations: [
						{
							uuid: testUuid("write-two-parent-paths"),
							id: "patient",
							action: "own",
							writes: [
								{
									property: "note",
									value: term(formField(testUuid("form.note"))),
									via: [{ identifier: "parent" }],
								},
								{
									property: "outcome",
									value: term(formField(testUuid("form.note"))),
									via: [
										{ identifier: "parent" },
										{ identifier: "host", throughCaseType: "village" },
									],
								},
							],
						},
					],
				},
			},
		);
		const records = [
			{ case_id: "patient-1", case_type: "patient", parent_case_id: "house-1" },
			{ case_id: "house-1", case_type: "household", parent_case_id: null },
			{ case_id: "village-1", case_type: "village", parent_case_id: null },
		] as const;
		const engine = new FormEngine(
			input,
			"patient",
			undefined,
			undefined,
			null,
			{
				rows: records.map((record) => ({
					...record,
					app_id: "test-app",
					case_name: record.case_id,
					status: "open",
					owner_id: null,
					external_id: null,
					opened_on: null,
					closed_on: null,
					modified_on: null,
					properties: {},
				})),
				indices: [
					{
						case_id: "patient-1",
						ancestor_id: "house-1",
						identifier: "parent",
						relationship: "child",
						depth: 1,
						target_case_type: "household",
					},
					{
						case_id: "house-1",
						ancestor_id: "village-1",
						identifier: "host",
						relationship: "extension",
						depth: 1,
						target_case_type: "village",
					},
				],
			},
			{ stagedAsync: true, sessionData: { case_id: "patient-1" } },
		);
		const { evaluateAsync } = fixedWorldEvaluator(
			engine,
			"two-linked-case-paths",
		);
		await engine.initializeAsync(evaluateAsync);
		expect(engine.getState("/data/house").value).toBe("house-1");
		expect(engine.getState("/data/village").value).toBe("village-1");
		expect(engine.getState("/data/paths").value).toBe("2");
		await engine.setValueAsync(
			"/data/note",
			"Updated through both paths",
			evaluateAsync,
		);
		expect(engine.getState("/data/copied").value).toBe(
			"Updated through both paths",
		);
	});

	it("preserves the clock on a generated case attribute while its update group is relevant", async () => {
		const input = dTree(
			[
				{ id: "enable", kind: "int", default_value: "1" },
				{
					id: "case_clock",
					kind: "hidden",
					calculate:
						"format-date(/data/record_changes/when_enabled/stamp/case/@date_modified, '%H:%M')",
				},
				{
					id: "expected_clock",
					kind: "hidden",
					calculate: "format-date(now(), '%H:%M')",
				},
			],
			"followup",
			[
				{
					name: "patient",
					properties: [{ name: "stamp", label: proseText("Stamp") }],
				},
			],
			"patient",
			{
				form: {
					caseOperations: [
						{
							uuid: testUuid("stamp-case"),
							id: "stamp",
							action: "update",
							caseType: "patient",
							target: { kind: "session" },
							modifiedAt: { kind: "now" },
							condition: eq(
								term(formField(testUuid("form.enable"))),
								term({ kind: "literal", value: 1 }),
							),
							writes: [
								{
									property: "stamp",
									value: term({ kind: "literal", value: "seen" }),
								},
							],
							placement: {
								kind: "save-to-case",
								path: ["record_changes", "when_enabled", "stamp"],
							},
						},
					],
				},
			},
		);
		const engine = new FormEngine(
			input,
			"patient",
			undefined,
			undefined,
			null,
			undefined,
			{
				stagedAsync: true,
				sessionData: { case_id: "patient-1" },
			},
		);
		const { evaluateAsync } = fixedWorldEvaluator(engine, "case-clock");
		await engine.initializeAsync(evaluateAsync);
		const clock = engine.getState("/data/expected_clock").value;
		expect(clock).toMatch(/^\d{2}:\d{2}$/);
		expect(clock).not.toBe("00:00");
		const modifiedAt =
			"/data/record_changes/when_enabled/stamp/case/@date_modified";
		const expectedTime = await evaluateAsync("now()", "/data/expected_clock");
		expect(await evaluateAsync(modifiedAt, "/data/case_clock")).toEqual(
			expectedTime,
		);
		// Core rounds a nodeset passed to format-date, even when its value is
		// a datetime. The field loses access to that date when the group hides.
		expect(engine.getState("/data/case_clock").value).toBe("00:00");
		await engine.setValueAsync("/data/enable", "0", evaluateAsync);
		expect(await evaluateAsync(modifiedAt, "/data/case_clock")).toBe("");
		expect(engine.getState("/data/case_clock").value).toBe("");
		await engine.setValueAsync("/data/enable", "1", evaluateAsync);
		expect(await evaluateAsync(modifiedAt, "/data/case_clock")).toEqual(
			expectedTime,
		);
		expect(engine.getState("/data/case_clock").value).toBe("00:00");
	});

	it.each([false, true])(
		"creates selected-case rows in control order (selected first: %s)",
		async (selectedFirst) => {
			const observer = testUuid("selected-case-count-observer");
			const operation = testUuid("open-for-each-selected");
			const entryKey = testUuid("selected-case-entry");
			const caseIds = term({
				kind: "form-node",
				node: {
					kind: "form-case-effect",
					operation,
					facet: { role: "case-id" },
				},
				spelling: "absolute",
			});
			const joined = {
				kind: "call",
				fn: "join",
				args: [term({ kind: "literal", value: " " }), caseIds],
			};

			const input = dTree(
				[
					{ id: "opening", kind: "hidden", default_value: joined },
					{ id: "seen", kind: "hidden", calculate: joined },
					{
						id: "observer",
						uuid: observer,
						kind: "repeat",
						repeat_mode: "count_bound",
						repeat_count: "1",
						children: [
							{
								id: "open_records",
								kind: "hidden",
								default_value: { kind: "count", via: caseIds },
							},
							{ id: "note", kind: "text" },
						],
					},
				],
				"followup",
				[
					{ name: "patient", properties: [] },
					{ name: "visit", parent_type: "patient", properties: [] },
				],
				"patient",
				{
					module: {
						caseListConfig: {
							...caseListConfig([]),
							selection: { kind: "multiple", maximum: 3 },
						},
					},
					form: {
						caseChangeGroups: [
							{
								group: "nova_selected_cases",
								defaultPosition: "first",
								beforeControlField: selectedFirst ? observer : "end",
							},
						],
						caseOperations: [
							{
								uuid: operation,
								id: "visit",
								action: "create",
								caseType: "visit",
								target: { kind: "new" },
								name: term({ kind: "literal", value: "Visit" }),
								links: [
									{
										identifier: "parent",
										target: { kind: "session" },
										targetType: "patient",
										relationship: "child",
									},
								],
								placement: {
									kind: "save-to-case",
									path: ["nova_selected_cases", "nova_operations", "visit"],
									runsPerSelectedCase: true,
								},
							},
						],
					},
				},
			);
			const [scope] =
				formExpressionRuntime(
					input.doc,
					input.formUuid,
					undefined,
					{},
				).deviceProgram()?.selectedScopes ?? [];
			if (scope === undefined)
				throw new Error("The form should have selected-case rows");
			const cases = ["patient-2", "patient-1"];
			const engine = new FormEngine(
				input,
				"patient",
				undefined,
				undefined,
				null,
				undefined,
				{
					stagedAsync: true,
					entryKey,
					selectedCases: { [scope.instance]: cases },
				},
			);
			const { evaluateAsync } = fixedWorldEvaluator(
				engine,
				"selected-case-entry",
			);
			await engine.initializeAsync(evaluateAsync);
			expect(engine.getState("/data/opening").value).toBe("");
			expect(engine.getState("/data/observer[0]/open_records").value).toBe(
				selectedFirst ? "2" : "0",
			);
			expect(engine.getState("/data/seen").value.split(" ")).toEqual(
				cases.map((id, index) =>
					selectedCaseEffectId(input.doc.appId, entryKey, operation, id, index),
				),
			);
		},
	);

	it("keeps each repeat's generated case ID through removing an earlier row", async () => {
		const operation = testUuid("open-each-member");
		const input = dTree(
			[
				{
					id: "members",
					kind: "repeat",
					children: [
						{ id: "name", kind: "text" },
						{
							id: "seen_id",
							kind: "hidden",
							calculate: "string(../nova_operations/member/case/@case_id)",
						},
					],
				},
			],
			"followup",
			[
				{ name: "household", properties: [] },
				{ name: "member", parent_type: "household", properties: [] },
			],
			"household",
			{
				form: {
					caseOperations: [
						{
							uuid: operation,
							id: "member",
							action: "create",
							caseType: "member",
							target: { kind: "new" },
							name: term(formField(testUuid("form.members.name"))),
							forEach: { repeat: testUuid("form.members") },
							links: [
								{
									identifier: "parent",
									target: { kind: "session" },
									targetType: "household",
									relationship: "child",
								},
							],
						},
					],
				},
			},
		);
		const entryKey = testUuid("repeat-case-entry");
		const engine = new FormEngine(
			input,
			"household",
			undefined,
			undefined,
			null,
			undefined,
			{
				stagedAsync: true,
				entryKey,
				sessionData: { case_id: "house" },
			},
		);
		const { evaluateAsync } = fixedWorldEvaluator(engine, "repeat-case-entry");
		await engine.initializeAsync(evaluateAsync);
		await engine.addRepeatAsync("/data/members", evaluateAsync);
		await engine.addRepeatAsync("/data/members", evaluateAsync);
		const first = engine.getState("/data/members[0]/seen_id").value;
		const second = engine.getState("/data/members[1]/seen_id").value;
		expect(first).toMatch(/^[0-9a-f-]{36}$/);
		expect(second).toMatch(/^[0-9a-f-]{36}$/);
		expect(second).not.toBe(first);
		const before = engine.computeOperationAnswers()?.repeats[0];
		expect(before?.rowKeys).toHaveLength(2);
		await engine.removeRepeatAsync("/data/members", 0, evaluateAsync);
		expect(engine.getState("/data/members[0]/seen_id").value).toBe(second);
		await engine.addRepeatAsync("/data/members", evaluateAsync);
		const later = engine.getState("/data/members[1]/seen_id").value;
		expect(later).toMatch(/^[0-9a-f-]{36}$/);
		expect([first, second]).not.toContain(later);
		expect(engine.computeOperationAnswers()?.repeats[0]?.rowKeys?.[0]).toBe(
			before?.rowKeys?.[1],
		);
	});

	it.each([false, true])(
		"evaluates generated metadata through the form entry lifecycle (worker: %s)",
		async (stagedAsync) => {
			const input = dTree(
				[
					{
						id: "copy_id",
						kind: "hidden",
						calculate: "/visit/meta/instanceID",
					},
					{ id: "worker_name", kind: "hidden", calculate: "../meta/username" },
					{ id: "form_root", kind: "hidden", calculate: "count(/visit)" },
					{
						id: "metadata_count",
						kind: "hidden",
						calculate: "count(/visit/meta/*)",
					},
					{
						id: "first_value",
						kind: "hidden",
						calculate: "string(/visit/meta/*[1])",
					},
					{
						id: "device",
						kind: "hidden",
						calculate: "string(/visit/meta/deviceID)",
					},
					{
						id: "opened",
						kind: "hidden",
						calculate: "format-date(/visit/meta/timeStart, '%Y-%m-%d')",
					},
					{
						id: "closed",
						kind: "hidden",
						calculate: "string(/visit/meta/timeEnd)",
					},
				],
				"survey",
				[],
				undefined,
				{ form: { dataRootName: "visit" } },
			);
			const identity = previewAsMe({ id: "metadata-worker", name: "Amara" });
			if (!identity) throw new Error("Expected a Preview worker.");
			const engine = new FormEngine(
				input,
				undefined,
				undefined,
				identity,
				null,
				undefined,
				{ stagedAsync },
			);
			const { evaluateAsync } = fixedWorldEvaluator(engine, "form-metadata");
			if (stagedAsync) await engine.initializeAsync(evaluateAsync);
			const read = (field: string) => engine.getState(`/visit/${field}`).value;
			const instanceId = read("copy_id");
			expect(instanceId).toMatch(/^[a-f0-9-]{36}$/);
			expect(read("worker_name")).toBe(identity.session.context.username);
			expect(read("metadata_count")).toBe("8");
			expect(read("form_root")).toBe("1");
			expect(read("first_value")).toBe(read("device"));
			expect(read("first_value")).not.toBe("");
			expect(read("opened")).toBe("2026-05-06");
			expect(read("closed")).toBe("");
			vi.setSystemTime(new Date("2026-05-07T12:00:00Z"));
			expect(
				stagedAsync
					? await engine.validateAllAsync(evaluateAsync)
					: engine.validateAll(),
			).toBe(true);
			expect(read("copy_id")).toBe(instanceId);
			expect(read("closed")).toContain("2026-05-07");

			const checkpoint = engine.entryCheckpoint();
			const reopened = new FormEngine(
				input,
				undefined,
				undefined,
				identity,
				null,
				undefined,
				{
					restoredEntry: { checkpoint, preserveAllValues: true },
				},
			);
			expect(reopened.getState("/visit/copy_id").value).toBe(instanceId);
			expect(reopened.getState("/visit/opened").value).toBe("2026-05-06");
			expect(new FormEngine(input).getState("/visit/copy_id").value).not.toBe(
				instanceId,
			);
		},
	);

	it.each(["android", "webapps"] as const)(
		"uses the held form sensor fix on %s",
		(platform) => {
			const input = dTree(
				[
					{
						id: "captured_location",
						kind: "hidden",
						calculate: "string(/visit/meta/location)",
					},
					{
						id: "meta_count",
						kind: "hidden",
						calculate: "count(/visit/meta/*)",
					},
				],
				"survey",
				[],
				undefined,
				{ form: { dataRootName: "visit", captureLocation: true } },
			);
			const device = platform === "android" ? androidDevice() : webAppsDevice();
			const locationFix = {
				latitude: 12.5,
				longitude: -73.25,
				altitude: 940,
				accuracy: 3,
			};
			const engine = new FormEngine(
				input,
				undefined,
				undefined,
				undefined,
				null,
				undefined,
				{ device, locationFix },
			);
			const expected = platform === "android" ? "12.5 -73.25 940.0 3.0" : "";
			expect(engine.getState("/visit/captured_location").value).toBe(expected);
			expect(engine.getState("/visit/meta_count").value).toBe("9");
			const resumed = new FormEngine(
				input,
				undefined,
				undefined,
				undefined,
				null,
				undefined,
				{
					device,
					locationFix: { ...locationFix, latitude: 13 },
					restoredEntry: {
						checkpoint: engine.entryCheckpoint(),
						preserveAllValues: true,
					},
				},
			);
			expect(resumed.getState("/visit/captured_location").value).toBe(expected);
			expect(resumed.submissionLocationFix()).toEqual(
				platform === "android" ? locationFix : undefined,
			);
		},
	);

	it("opens a hidden value with neither a calculate nor a default blank", () => {
		const engine = new FormEngine(
			dTree(
				[
					{ id: "bare", kind: "hidden" },
					{ id: "seeded", kind: "hidden", default_value: "'x'" },
				],
				"survey",
			),
		);
		expect(engine.getState("/data/bare").value).toBe("");
		expect(engine.getState("/data/seeded").value).toBe("x");
	});

	it.each(["phone", "email"])(
		"hands the case operations only participating answers after switching to %s",
		(method) => {
			const engine = new FormEngine(
				dTree(
					[
						{
							id: "name",
							kind: "hidden",
							calculate: "'Contact'",
							caseWrite: { caseType: "contact", property: "case_name" },
						},
						{ id: "method", kind: "text" },
						...(["phone", "email"] as const).map((kind) => ({
							id: `${kind}_group`,
							kind: "group" as const,
							relevant: `#form/method = '${kind}'`,
							children: [
								{
									id: kind,
									kind: "text" as const,
									caseWrite: { caseType: "contact", property: kind },
								},
							],
						})),
						{
							id: "saved_method",
							kind: "hidden",
							calculate: "#form/method",
							caseWrite: { caseType: "contact", property: "method" },
						},
					],
					"registration",
					[
						{
							name: "contact",
							properties: ["phone", "email", "method"].map((name) => ({
								name,
								label: proseText(name),
								data_type: "text" as const,
							})),
						},
					],
					"contact",
				),
				"contact",
			);
			engine.setValue("/data/method", "phone");
			engine.setValue("/data/phone_group/phone", "+1 202 555 0101");
			engine.setValue("/data/method", "email");
			engine.setValue("/data/email_group/email", "worker@example.org");
			engine.setValue("/data/method", method);
			const result = engine.computeSubmissionMutation({ entryKey: ENTRY_KEY });
			const other = method === "phone" ? "email" : "phone";
			expect(submittedAnswer(result, "saved_method")).toBe(method);
			expect(submittedAnswer(result, `${method}_group.${method}`)).toBe(
				method === "phone" ? "+1 202 555 0101" : "worker@example.org",
			);
			// A question that no longer participates reads blank to the case
			// operations, and keeps its answer for when it does again.
			expect(submittedAnswer(result, `${other}_group.${other}`)).toBe("");
			expect(engine.getState("/data/phone_group/phone").value).toBe(
				"+1 202 555 0101",
			);
			expect(engine.getState("/data/email_group/email").value).toBe(
				"worker@example.org",
			);
		},
	);
	it.each([false, true])(
		"retains datetime calculations and defaults with staged worker %s",
		async (stagedAsync) => {
			const names = ["calculated_at", "defaulted_at", "visible_at"];
			const input = dTree(
				[
					{
						id: "case_name",
						kind: "hidden",
						calculate: "'Timestamp record'",
						caseWrite: { caseType: "patient", property: "case_name" },
					},
					{
						id: "calculated_at",
						kind: "hidden",
						calculate: "now()",
						caseWrite: { caseType: "patient", property: "calculated_at" },
					},
					{
						id: "defaulted_at",
						kind: "hidden",
						default_value: "now()",
						caseWrite: { caseType: "patient", property: "defaulted_at" },
					},
					{
						id: "visible_at",
						kind: "datetime",
						default_value: "now()",
						caseWrite: { caseType: "patient", property: "visible_at" },
					},
					{ id: "plain_hidden", kind: "hidden", calculate: "now()" },
					{ id: "day", kind: "date", default_value: "today()" },
				],
				"registration",
				[
					{
						name: "patient",
						properties: names.map((name) => ({
							name,
							label: proseText(name),
							data_type: "datetime" as const,
						})),
					},
				],
				"patient",
			);
			const engine = new FormEngine(
				input,
				"patient",
				undefined,
				undefined,
				undefined,
				undefined,
				{ stagedAsync },
			);
			if (stagedAsync) {
				const { evaluateAsync } = fixedWorldEvaluator(
					engine,
					"datetime-values",
				);
				await engine.initializeAsync(evaluateAsync);
			}
			// A Date into a datetime bind is held as its instant, written as the
			// canonical text of that instant in the viewer's zone.
			const heldAt = instantDatetimeValue(
				Date.parse("2026-05-06T12:00:00.000Z"),
				Intl.DateTimeFormat().resolvedOptions().timeZone,
			);
			for (const name of names)
				expect(engine.getState(`/data/${name}`).value).toBe(heldAt);
			expect(engine.getState("/data/plain_hidden").value).toBe("2026-05-06");
			expect(engine.getState("/data/day").value).toBe("2026-05-06");
			const mutation = engine.computeSubmissionMutation({
				entryKey: ENTRY_KEY,
			});
			for (const name of names)
				expect(submittedAnswer(mutation, name)).toBe(heldAt);
		},
	);

	it("reads datetime answers and calculations as Core holds them", () => {
		const originalTimeZone = process.env.TZ;
		try {
			process.env.TZ = "America/New_York";
			vi.setSystemTime(new Date("2026-11-01T06:15:00.000Z"));
			const input = dTree(
				[
					{
						id: "case_name",
						kind: "hidden",
						calculate: "'Timestamp record'",
						caseWrite: { caseType: "patient", property: "case_name" },
					},
					{ id: "seen", kind: "datetime" },
					{
						id: "seen_clock",
						kind: "hidden",
						calculate: "format-date(coalesce(/data/seen, ''), '%H:%M%Z')",
					},
					{
						id: "stamped_at",
						kind: "hidden",
						calculate: "now()",
						caseWrite: { caseType: "patient", property: "stamped_at" },
					},
					{
						id: "stamped_hour",
						kind: "hidden",
						calculate: "format-date(/data/stamped_at, '%H')",
					},
					{
						id: "stamped_clock",
						kind: "hidden",
						calculate: "format-date(coalesce(/data/stamped_at, ''), '%H:%M%Z')",
					},
				],
				"registration",
				[
					{
						name: "patient",
						properties: [
							{
								name: "stamped_at",
								label: proseText("Stamped at"),
								data_type: "datetime" as const,
							},
						],
					},
				],
				"patient",
			);
			const engine = new FormEngine(input, "patient");
			// 01:15 EST is the later 01:15 of the repeated hour; its text names
			// its own offset, and the read keeps that occurrence.
			engine.setValue("/data/seen", "2026-11-01T01:15:00.000-05:00");
			expect(engine.getState("/data/seen_clock").value).toBe("01:15-05");
			// A calculated Date into a datetime bind is `DateTimeData` of the
			// instant: a node read rounds it (`toDate`), a direct one keeps it.
			expect(engine.getState("/data/stamped_at").value).toBe(
				"2026-11-01T01:15:00.000-05:00",
			);
			expect(engine.getState("/data/stamped_hour").value).toBe("00");
			expect(engine.getState("/data/stamped_clock").value).toBe("01:15-05");
		} finally {
			if (originalTimeZone === undefined) delete process.env.TZ;
			else process.env.TZ = originalTimeZone;
		}
	});

	it.each(["help", "choice", "validation"] as const)(
		"updates a reference used only in %s wording through the worker",
		async (slot) => {
			const wording = prose(
				{ kind: "text", text: "For " },
				{ kind: "field-ref", uuid: testUuid("form.name") },
			);
			const choiceUuid = testUuid("reference-choice");
			const target: DField =
				slot === "choice"
					? {
							id: "target",
							kind: "single_select",
							optionsSource: {
								kind: "inline",
								options: [
									{ uuid: choiceUuid, value: "yes", label: wording },
									{
										uuid: testUuid("reference-other"),
										value: "no",
										label: proseText("No"),
									},
								],
							},
						}
					: {
							id: "target",
							kind: "text",
							...(slot === "help"
								? { help: wording }
								: { validate: "false()", validate_msg: wording }),
						};
			const input = dTree([{ id: "name", kind: "text" }, target]);
			const engine = new FormEngine(
				input,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				{ stagedAsync: true },
			);
			const { evaluateAsync } = fixedWorldEvaluator(engine, `only-${slot}`);
			await engine.initializeAsync(evaluateAsync);
			await engine.setValueAsync("/data/target", "yes", evaluateAsync);
			for (const name of ["Asha", "Nia"]) {
				await engine.setValueAsync("/data/name", name, evaluateAsync);
				const state = engine.getState("/data/target");
				expect(
					slot === "help"
						? state.resolvedHelp
						: slot === "choice"
							? state.resolvedOptionLabels?.[choiceUuid]
							: state.errorMessage,
				).toBe(`For ${name}`);
			}
			const edited = structuredClone(input);
			const editedField = edited.fields[testUuid("form.target")];
			if (editedField.kind === "text") {
				if (slot === "help") editedField.help = proseText("Plain help");
				else editedField.validate_msg = proseText("Plain message");
			} else if (
				editedField.kind === "single_select" &&
				editedField.optionsSource.kind === "inline"
			) {
				editedField.optionsSource.options[0].label = proseText("Plain choice");
			}
			engine.rebuildDag(edited);
			await engine.settleAsync(evaluateAsync);
			const literal = engine.getState("/data/target");
			expect(literal.resolvedHelp).toBeUndefined();
			expect(literal.resolvedOptionLabels).toBeUndefined();
			if (slot === "validation")
				expect(literal.errorMessage).toBe("Plain message");
		},
	);

	it.each([
		[
			"Android with formatted help and radio choices",
			androidDevice(),
			false,
			false,
		],
		[
			"Android with help and choices shown as typed",
			androidDevice(),
			true,
			true,
		],
		["Web Apps", webAppsDevice(), true, false],
	] as const)(
		"reads the extended wording in %s",
		async (_label, device, seesLong, asTyped) => {
			const name = testUuid("form.name");
			const choice = testUuid("extended-choice");
			const extended = prose(
				{ kind: "text", text: "For " },
				{ kind: "field-ref", uuid: name },
			);
			const input = dTree([
				{ id: "name", kind: "text" },
				{
					id: "question",
					kind: "single_select",
					hint: proseText("Short hint"),
					extended_hint: extended,
					help: proseText("Short help"),
					...(asTyped && { plainHelp: true }),
					extended_help: extended,
					validate: "false()",
					validate_msg: proseText("Short message"),
					extended_validate_msg: extended,
					optionsSource: {
						kind: "inline",
						options: [
							{
								uuid: choice,
								value: "first",
								label: proseText("Short choice"),
								...(asTyped && { plainLabel: true }),
								extended_text: extended,
							},
							{
								uuid: testUuid("extended-neighbor"),
								value: "second",
								label: proseText("Other"),
							},
						],
					},
				},
			]);
			const engine = new FormEngine(
				input,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				{
					device,
					stagedAsync: true,
				},
			);
			const { evaluateAsync } = fixedWorldEvaluator(engine, device.platform);
			await engine.initializeAsync(evaluateAsync);
			await engine.setValueAsync("/data/question", "first", evaluateAsync);
			for (const value of ["Ana", "Nia"]) {
				await engine.setValueAsync("/data/name", value, evaluateAsync);
				const state = engine.getState("/data/question");
				expect(state.resolvedHint).toBe(`For ${value}`);
				expect(state.errorMessage).toBe(`For ${value}`);
				expect(state.resolvedHelp).toBe(seesLong ? `For ${value}` : undefined);
				expect(state.resolvedOptionLabels?.[choice]).toBe(
					seesLong ? `For ${value}` : undefined,
				);
			}
		},
	);

	/* An answer is one request. Android runs what the answer reaches, once.
	 * Formplayer loads the form session at the start of every request, and
	 * Core runs every triggerable before the answer's own cascade
	 * (`FormSession.java` → `FormDef.initialize(false, …)` →
	 * `initAllTriggerables`, then `FormDef.setValue` → `triggerTriggerables`),
	 * so on Web Apps each calculation runs in the opening pass and again in
	 * the cascade. */
	it.each([
		["Android", androidDevice(), 1],
		["Web Apps", webAppsDevice(), 2],
	] as const)(
		"runs an input's async downstream cascade in DAG order on %s",
		async (_platform, device, passes) => {
			const key = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
			const normalized = "sleep(0, replace(/data/source, '[^a-z]', ''))";
			const roundTrip = `decrypt-string(encrypt-string(/data/normalized, '${key}', 'AES'), '${key}', 'AES')`;
			const engine = new FormEngine(
				dTree([
					{ id: "source", kind: "text" },
					{ id: "normalized", kind: "hidden", calculate: normalized },
					{ id: "round_trip", kind: "hidden", calculate: roundTrip },
				]),
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				{ stagedAsync: true, device },
			);
			const calls: string[] = [];
			const runtime = ownedRuntime({
				workerFactory: createInProcessXPathWorkerFactory(
					async (request, tools) => {
						calls.push(request.source);
						return evaluateXPathWorkerRequest(request, tools);
					},
				),
			});
			let revision = 0;
			const evaluateAsync = (async (
				source: string,
				path: string,
				resultMode: "scalar" | "nodeset-values-or-scalar" = "scalar",
			) => {
				const result = await runtime.request({
					dayNumberEpoch: "device-zone",
					entryKey: ENTRY_KEY,
					revision,
					profile: "form",
					source,
					resultMode,
					instances: engine.workerInstances(path),
				});
				if (!result.ok) throw new Error(result.error.code);
				if (result.nodesetValues !== undefined) {
					return {
						kind: "nodeset-values" as const,
						values: result.nodesetValues,
					};
				}
				return deserializeXPathWorkerValue(result.value);
			}) as FormEngineAsyncEvaluator;

			await engine.initializeAsync(evaluateAsync);
			calls.length = 0;
			revision += 1;
			await engine.setValueAsync("/data/source", "a1b2c", evaluateAsync);

			expect(engine.getState("/data/normalized").value).toBe("abc");
			expect(engine.getState("/data/round_trip").value).toBe("abc");
			expect(calls).toEqual(
				Array.from({ length: passes }, () => [normalized, roundTrip]).flat(),
			);
			runtime.dispose();
		},
	);

	it("initializes with field states", () => {
		const input = dTree([
			{ id: "name", kind: "text", label: proseText("Name") },
			{ id: "age", kind: "int", label: proseText("Age") },
		]);
		const engine = new FormEngine(input);

		expect(engine.getState("/data/name").visible).toBe(true);
		expect(engine.getState("/data/name").value).toBe("");
		expect(engine.getState("/data/age").visible).toBe(true);
	});

	it("sets and gets values", () => {
		const input = dTree([
			{ id: "name", kind: "text", label: proseText("Name") },
		]);
		const engine = new FormEngine(input);

		engine.setValue("/data/name", "Alice");
		expect(engine.getState("/data/name").value).toBe("Alice");
	});

	describe("search answers", () => {
		const NAME_INPUT = testUuid("search-input-patient-name");
		const searchInput = simpleSearchInputDef(
			NAME_INPUT,
			"patient_name",
			"Name",
			"text",
			"case_name",
		);
		const searchForm = (fields: DField[]) =>
			dTree(fields, "registration", [patientFixtureType], "patient", {
				module: {
					caseListMenuItem: {},
					caseSearchConfig: { formsReadSearch: true },
					caseListRegistrationForm: {
						kind: "after-empty-search",
						formUuid: testUuid("test-form-uuid"),
					},
					caseListConfig: {
						...caseListConfig([]),
						searchInputs: [searchInput],
					},
				},
			});
		const seeded = () =>
			searchForm([
				{
					id: "name",
					kind: "text",
					label: proseText("Name"),
					default_value: "#search/patient_name",
				},
			]);

		it("seeds #search/<name> from the completed search's answers", () => {
			const engine = new FormEngine(
				seeded(),
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				{ searchAnswers: new Map([["patient_name", "Zzz"]]) },
			);
			expect(engine.getState("/data/name").value).toBe("Zzz");
		});

		it("a worker's child form reads each menu's answer to the same named prompt", () => {
			const doc = namedParentSearchDoc();
			const [child, parent] = doc.moduleOrder;
			const form = buildEngineInput(doc, doc.formOrder[child][0], null);
			if (form === undefined) throw new Error("Expected the child form");
			for (const [family, member] of [
				["North", "West"],
				["South", "East"],
			]) {
				const engine = new FormEngine(
					form,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					{
						searchAnswers: new Map([["first_name", member]]),
						searches: [
							{
								menu: parent,
								submission: family,
								answers: [["first_name", family]],
							},
						],
					},
				);
				expect(engine.getState("/data/question1").value).toBe(
					`${family}/${member}`,
				);
			}
		});

		it("reads blank when the form opened with no search context", () => {
			const engine = new FormEngine(seeded());
			expect(engine.getState("/data/name").value).toBe("");
		});

		it("counts #search/<name> as a node of the search-input instance", () => {
			const counted = () =>
				searchForm([
					{
						id: "answered",
						kind: "hidden",
						calculate: "count(#search/patient_name)",
					},
				]);
			const withAnswer = new FormEngine(
				counted(),
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				{ searchAnswers: new Map([["patient_name", "Zzz"]]) },
			);
			expect(withAnswer.getState("/data/answered").value).toBe("1");
			const blank = new FormEngine(
				counted(),
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				{ searchAnswers: new Map() },
			);
			expect(blank.getState("/data/answered").value).toBe("0");
		});
	});

	describe("relevant (visibility)", () => {
		it("cascades container relevance into descendant nodeset readers", () => {
			const engine = new FormEngine(
				dTree([
					{ id: "gate", kind: "text" },
					{
						id: "section",
						kind: "group",
						relevant: "/data/gate = 'yes'",
						children: [{ id: "note", kind: "text" }],
					},
					{
						id: "visible_notes",
						kind: "hidden",
						calculate: "count(/data/section/note)",
					},
				]),
			);

			expect(engine.getState("/data/section/note").visible).toBe(true);
			expect(engine.getState("/data/visible_notes").value).toBe("0");
			engine.setValue("/data/gate", "yes");
			expect(engine.getState("/data/visible_notes").value).toBe("1");
			engine.setValue("/data/gate", "no");
			expect(engine.getState("/data/visible_notes").value).toBe("0");
		});

		it("updates cached worker relevance inside one async cascade", async () => {
			const engine = new FormEngine(
				dTree([
					{ id: "gate", kind: "text" },
					{
						id: "section",
						kind: "group",
						relevant: "/data/gate = 'yes'",
						children: [{ id: "note", kind: "text" }],
					},
					{
						id: "visible_notes",
						kind: "hidden",
						calculate: "count(/data/section/note)",
					},
				]),
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				{ stagedAsync: true },
			);
			const runtime = ownedRuntime({
				workerFactory: createInProcessXPathWorkerFactory(),
			});
			let revision = 0;
			let world = engine.createWorkerWorld(`relevance-${revision}`);
			const evaluateAsync = (async (
				source: string,
				path: string,
				resultMode: "scalar" | "nodeset-values-or-scalar" = "scalar",
				stateOverrides?: Parameters<FormEngineAsyncEvaluator>[3],
			) => {
				const result = await runtime.request({
					dayNumberEpoch: "device-zone",
					entryKey: ENTRY_KEY,
					revision,
					profile: "form",
					source,
					resultMode,
					instances: engine.workerInstances(path, world, stateOverrides),
				});
				if (!result.ok) throw new Error(result.error.code);
				if (result.nodesetValues !== undefined) {
					return {
						kind: "nodeset-values" as const,
						values: result.nodesetValues,
					};
				}
				return deserializeXPathWorkerValue(result.value);
			}) as FormEngineAsyncEvaluator;

			await engine.initializeAsync(evaluateAsync);
			expect(engine.getState("/data/visible_notes").value).toBe("0");
			revision += 1;
			world = engine.createWorkerWorld(`relevance-${revision}`);
			await engine.setValueAsync("/data/gate", "yes", evaluateAsync);
			expect(engine.getState("/data/visible_notes").value).toBe("1");
			revision += 1;
			world = engine.createWorkerWorld(`relevance-${revision}`);
			await engine.setValueAsync("/data/gate", "no", evaluateAsync);
			expect(engine.getState("/data/visible_notes").value).toBe("0");
			runtime.dispose();
		});

		it("hides fields when relevant evaluates to false", () => {
			const input = dTree([
				{
					id: "has_children",
					kind: "single_select",
					label: proseText("Has children?"),
					optionsSource: inlineOptions("has-children", [
						["yes", "Yes"],
						["no", "No"],
					]),
				},
				{
					id: "num_children",
					kind: "int",
					label: proseText("How many?"),
					relevant: '/data/has_children = "yes"',
				},
			]);
			const engine = new FormEngine(input);

			// Initially visible (relevant evaluates with empty value → false for comparison)
			expect(engine.getState("/data/num_children").visible).toBe(false);

			engine.setValue("/data/has_children", "yes");
			expect(engine.getState("/data/num_children").visible).toBe(true);

			engine.setValue("/data/has_children", "no");
			expect(engine.getState("/data/num_children").visible).toBe(false);
		});
	});

	describe("calculate", () => {
		it("computes calculated values", () => {
			const input = dTree([
				{ id: "weight", kind: "decimal", label: proseText("Weight (kg)") },
				{ id: "height", kind: "decimal", label: proseText("Height (m)") },
				{
					id: "bmi",
					kind: "hidden",
					calculate: "/data/weight div (/data/height * /data/height)",
				},
			]);
			const engine = new FormEngine(input);

			engine.setValue("/data/weight", "70");
			engine.setValue("/data/height", "1.75");

			const bmi = parseFloat(engine.getState("/data/bmi").value);
			expect(bmi).toBeCloseTo(22.86, 1);
		});

		it("rejects raw authored #case references instead of treating them as an alias", () => {
			const input = () =>
				dTree(
					[{ id: "copied", kind: "hidden", calculate: "#case/age" }],
					"followup",
					[
						{
							name: "patient",
							properties: [
								{ name: "age", label: proseText("Age"), data_type: "int" },
							],
						},
					],
					"patient",
				);

			expect(
				() =>
					new FormEngine(
						input(),
						"patient",
						caseDataFor("patient", [["age", "30"]]),
					),
			).toThrow(
				"This formula has no selected record for #case to read. You can name the record type, as in #<record-type>/<property>. A record type called case is #record/case/<property>.",
			);
		});
	});

	describe("validation", () => {
		it("validates on value change", () => {
			const input = dTree([
				{
					id: "age",
					kind: "int",
					label: proseText("Age"),
					validate: ". > 0 and . < 150",
					validate_msg: proseText("Must be 1-149"),
				},
			]);
			const engine = new FormEngine(input);

			engine.setValue("/data/age", "25");
			expect(engine.getState("/data/age").valid).toBe(true);

			engine.setValue("/data/age", "-1");
			expect(engine.getState("/data/age").valid).toBe(false);
			expect(engine.getState("/data/age").errorMessage).toBe("Must be 1-149");
		});
	});

	describe.each([false, true])(
		"numeric answers (worker: %s)",
		(stagedAsync) => {
			it("checks full answers before authored rules and preserves text until correction", async () => {
				const engine = new FormEngine(
					dTree([
						{
							id: "count",
							kind: "int",
							validate: ". >= 0",
							validate_msg: proseText("Use zero or more."),
						},
						{ id: "quantity", kind: "decimal" },
					]),
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					{ stagedAsync },
				);
				const { evaluateAsync } = fixedWorldEvaluator(
					engine,
					"numeric-answers",
				);
				if (stagedAsync) await engine.initializeAsync(evaluateAsync);
				const set = async (path: string, value: string) => {
					if (stagedAsync)
						await engine.setValueAsync(path, value, evaluateAsync);
					else engine.setValue(path, value);
				};
				const validate = () =>
					stagedAsync
						? engine.validateAllAsync(evaluateAsync)
						: engine.validateAll();
				for (const raw of [
					"2.5",
					"2.0",
					"2e1",
					"2people",
					" ",
					"0x10",
					"2147483648",
				]) {
					await set("/data/count", raw);
					expect(await validate(), raw).toBe(false);
					expect(engine.getState("/data/count")).toMatchObject({
						value: raw,
						valid: false,
					});
					expect(engine.getState("/data/count").errorMessage).not.toBe(
						"Use zero or more.",
					);
				}
				await set("/data/count", "-1");
				expect(await validate()).toBe(false);
				expect(engine.getState("/data/count").errorMessage).toBe(
					"Use zero or more.",
				);
				await set("/data/count", "2147483647");
				for (const raw of ["2.5kg", "1e", "0x10", "Infinity", "1e309"]) {
					await set("/data/quantity", raw);
					expect(await validate(), raw).toBe(false);
					expect(engine.getState("/data/quantity").value).toBe(raw);
				}
				for (const raw of ["2.5", "-.5", "1e2", "-0", ""]) {
					await set("/data/quantity", raw);
					expect(await validate(), raw).toBe(true);
				}
				await set("/data/count", "");
				expect(await validate()).toBe(true);
			});
		},
	);

	it("keeps the sign of zero only for Decimal answers when recalculating in the worker", async () => {
		// The wildcard makes the worker receive the device tree's typed
		// values. A change from 0 to -0 must reach that same worker.
		const input = dTree(
			[
				{
					id: "amounts",
					kind: "group",
					children: [
						{ id: "whole", kind: "int" },
						{ id: "quantity", kind: "decimal" },
					],
				},
				{
					id: "by_whole",
					kind: "hidden",
					calculate: "count(/data/amounts/*) div /data/amounts/whole",
				},
				{
					id: "by_decimal",
					kind: "hidden",
					calculate: "count(/data/amounts/*) div /data/amounts/quantity",
				},
			],
			"survey",
		);
		const engine = new FormEngine(
			input,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			{ stagedAsync: true },
		);
		const { evaluateAsync } = fixedWorldEvaluator(engine, "signed-zero");
		await engine.initializeAsync(evaluateAsync);
		await engine.setValueAsync("/data/amounts/whole", "-0", evaluateAsync);
		expect(engine.getState("/data/by_whole").value).toBe("Infinity");
		await engine.setValueAsync("/data/amounts/quantity", "0", evaluateAsync);
		expect(engine.getState("/data/by_decimal").value).toBe("Infinity");
		await engine.setValueAsync("/data/amounts/quantity", "-0", evaluateAsync);
		expect(engine.getState("/data/by_decimal").value).toBe("-Infinity");
	});

	it("hands the case operations a numeric answer as the worker entered it, never truncated", () => {
		const engine = new FormEngine(
			dTree(
				[
					{
						id: "name",
						kind: "text",
						caseWrite: { caseType: "patient", property: "case_name" },
					},
					{
						id: "count",
						kind: "int",
						caseWrite: { caseType: "patient", property: "count" },
					},
					{
						id: "quantity",
						kind: "decimal",
						caseWrite: { caseType: "patient", property: "quantity" },
					},
				],
				"registration",
				[
					{
						name: "patient",
						properties: [
							{
								name: "case_name",
								label: proseText("Name"),
								data_type: "text",
							},
							{ name: "count", label: proseText("Count"), data_type: "int" },
							{
								name: "quantity",
								label: proseText("Quantity"),
								data_type: "decimal",
							},
						],
					},
				],
				"patient",
			),
			"patient",
		);
		engine.setValue("/data/name", "Ada");
		engine.setValue("/data/count", "2.5");
		engine.setValue("/data/quantity", "2.5kg");
		const malformed = engine.computeSubmissionMutation({ entryKey: ENTRY_KEY });
		expect(submittedAnswer(malformed, "count")).toBe("2.5");
		expect(submittedAnswer(malformed, "quantity")).toBe("2.5kg");
		engine.setValue("/data/count", "-2147483648");
		engine.setValue("/data/quantity", "2.5e1");
		expect(engine.validateAll()).toBe(true);
		const valid = engine.computeSubmissionMutation({ entryKey: ENTRY_KEY });
		expect(submittedAnswer(valid, "count")).toBe("-2147483648");
		expect(submittedAnswer(valid, "quantity")).toBe("2.5e1");
	});

	describe("temporal shape gate", () => {
		it("rejects a half-typed clock, naming what was entered", () => {
			const input = dTree([
				{ id: "wake", kind: "time", label: proseText("Wake time") },
			]);
			const engine = new FormEngine(input);

			engine.setValue("/data/wake", "2:3");
			expect(engine.getState("/data/wake").valid).toBe(false);
			expect(engine.getState("/data/wake").errorMessage).toBe(
				"“2:3” isn't a time yet. Enter a clock time like 2:30 PM.",
			);
		});

		it("accepts the shape the case store holds", () => {
			const input = dTree([
				{ id: "wake", kind: "time" },
				{ id: "seen", kind: "datetime" },
				{ id: "born", kind: "date" },
			]);
			const engine = new FormEngine(input);

			engine.setValue("/data/wake", "07:30:00.000Z");
			engine.setValue("/data/seen", "2026-05-06T12:34:56.000-04:00");
			engine.setValue("/data/born", "2026-01-15");

			expect(engine.getState("/data/wake").valid).toBe(true);
			expect(engine.getState("/data/seen").valid).toBe(true);
			expect(engine.getState("/data/born").valid).toBe(true);
		});

		it("leaves an empty answer to required", () => {
			// Empty is not ill-shaped. Whether it is allowed is a different
			// question with a different message and a different moment.
			const input = dTree([{ id: "wake", kind: "time", required: "true()" }]);
			const engine = new FormEngine(input);

			engine.touch("/data/wake");
			expect(engine.getState("/data/wake").valid).toBe(true);
			expect(engine.validateAll()).toBe(false);
			expect(engine.getState("/data/wake").errorMessage).toBe(
				"This field is required",
			);
		});

		it("surfaces on blur, like authored validation rather than required", () => {
			const input = dTree([{ id: "wake", kind: "time" }]);
			const engine = new FormEngine(input);

			engine.setValue("/data/wake", "2:3");
			engine.touch("/data/wake");
			expect(engine.getState("/data/wake").touched).toBe(true);
			expect(engine.getState("/data/wake").valid).toBe(false);
		});

		it("blocks submission", () => {
			const input = dTree([{ id: "wake", kind: "time" }]);
			const engine = new FormEngine(input);

			engine.setValue("/data/wake", "half past two");
			expect(engine.validateAll()).toBe(false);
		});

		it("answers ahead of an authored rule, which cannot judge a non-time", () => {
			// `. > '08:00:00.000Z'` over "2:3" is a string comparison whose
			// result says nothing about why the answer is unusable. The shape
			// error is the one a person can act on.
			const input = dTree([
				{
					id: "wake",
					kind: "time",
					validate: ". > '08:00:00.000Z'",
					validate_msg: proseText("Must be after 8am"),
				},
			]);
			const engine = new FormEngine(input);

			engine.setValue("/data/wake", "2:3");
			expect(engine.getState("/data/wake").errorMessage).toBe(
				"“2:3” isn't a time yet. Enter a clock time like 2:30 PM.",
			);

			engine.setValue("/data/wake", "07:30:00.000Z");
			expect(engine.getState("/data/wake").errorMessage).toBe(
				"Must be after 8am",
			);
		});

		it("says nothing about a kind that has no temporal shape", () => {
			const input = dTree([{ id: "notes", kind: "text" }]);
			const engine = new FormEngine(input);

			engine.setValue("/data/notes", "2:3");
			expect(engine.getState("/data/notes").valid).toBe(true);
		});

		it("accepts a stored answer that predates the millisecond rule", () => {
			// The pre-#376 writer stripped the fraction, so rows carry
			// `HH:MM:SSZ`. It is RFC 3339, the schema takes it, and the
			// storage boundary canonicalizes it on the way back out — asking
			// "already canonical?" here would refuse a submission over an
			// answer nobody typed and nobody can fix.
			const input = dTree([
				{ id: "wake", kind: "time" },
				{ id: "seen", kind: "datetime" },
			]);
			const engine = new FormEngine(input);

			engine.setValue("/data/wake", "08:45:00Z");
			engine.setValue("/data/seen", "2026-01-15T09:15:00-04:00");
			expect(engine.validateAll()).toBe(true);
		});

		it("holds a today() default in a datetime as the day's local midnight", () => {
			// `today()` yields a date with no clock; a datetime bind holds it as
			// `DateTimeData` of the local midnight (`Recalculate.wrapData`), and
			// the gate must not turn it into a submission blocker.
			const input = dTree([
				{ id: "seen", kind: "datetime", default_value: "today()" },
			]);
			const engine = new FormEngine(input);
			const now = new Date();

			expect(engine.getState("/data/seen").value).toBe(
				instantDatetimeValue(
					new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime(),
					Intl.DateTimeFormat().resolvedOptions().timeZone,
				),
			);
			expect(engine.validateAll()).toBe(true);
		});

		it("names the missing half instead of quoting the join", () => {
			// A datetime is two controls over one string, so the string can be
			// incomplete in two ways. Quoting the whole value would put the
			// join's own punctuation in front of someone who can see perfectly
			// well that their answer is just missing its date.
			const input = dTree([{ id: "seen", kind: "datetime" }]);
			const engine = new FormEngine(input);

			engine.setValue("/data/seen", "T09:15:00.000-04:00");
			expect(engine.getState("/data/seen").errorMessage).toBe(
				"Pick a date: this question needs both.",
			);

			engine.setValue("/data/seen", "2026-01-15T");
			expect(engine.getState("/data/seen").errorMessage).toBe(
				"Enter a clock time: this question needs both.",
			);

			// A clock that isn't a clock gets the same sentence it gets on a
			// standalone time question, quoting only the clock.
			engine.setValue("/data/seen", "2026-01-15T2:3");
			expect(engine.getState("/data/seen").errorMessage).toBe(
				"“2:3” isn't a time yet. Enter a clock time like 2:30 PM.",
			);
		});

		it("accepts a preloaded answer without the author touching it", () => {
			// Preload writes storage shapes straight into the instance, so a
			// followup that opens on an existing case must not present every
			// temporal answer as already wrong.
			const input = dTree(
				[
					{
						id: "wake",
						kind: "time",
						caseWrite: { caseType: "patient", property: "wake" },
					},
					{
						id: "seen",
						kind: "datetime",
						caseWrite: { caseType: "patient", property: "seen" },
					},
				],
				"followup",
				[patientFixtureType],
				"patient",
			);
			const engine = new FormEngine(
				input,
				"patient",
				caseDataFor("patient", [
					["wake", "07:30:00.000Z"],
					["seen", "2026-05-06T12:34:56.000-04:00"],
				]),
			);

			expect(engine.validateAll()).toBe(true);
		});
	});

	describe("required", () => {
		it("marks statically required fields", () => {
			const input = dTree([
				{
					id: "name",
					kind: "text",
					label: proseText("Name"),
					required: "true()",
				},
				{ id: "notes", kind: "text", label: proseText("Notes") },
			]);
			const engine = new FormEngine(input);

			expect(engine.getState("/data/name").required).toBe(true);
			expect(engine.getState("/data/notes").required).toBe(false);
		});

		it.each([false, true])(
			"refreshes own and calculated-answer metadata after values settle (worker: %s)",
			async (stagedAsync) => {
				const input = dTree(
					[
						{ id: "name", kind: "text", required: "string-length(.) > 2" },
						{ id: "answer", kind: "text", required: "#form/size > 2" },
						{
							id: "metadata_only",
							kind: "text",
							required: "#form/answer != ''",
							relevant: "today() = date('2026-05-06')",
						},
						{
							id: "size",
							kind: "hidden",
							calculate: "string-length(#form/answer)",
						},
						{ id: "next_size", kind: "hidden", calculate: "#form/size + 1" },
					],
					"survey",
				);
				const engine = new FormEngine(
					input,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					/* Android recalculates only what a change touches. */
					{ stagedAsync, device: androidDevice() },
				);
				const { evaluateAsync, runtime } = fixedWorldEvaluator(
					engine,
					"required-metadata",
				);
				try {
					if (stagedAsync) await engine.initializeAsync(evaluateAsync);
					const change = async (path: string, value: string) => {
						if (stagedAsync)
							await engine.setValueAsync(path, value, evaluateAsync);
						else engine.setValue(path, value);
					};
					expect(engine.getState("/data/name").required).toBe(false);
					expect(engine.getState("/data/answer").required).toBe(false);
					await change("/data/name", "Ada");
					expect(engine.getState("/data/name").required).toBe(true);
					await change("/data/name", "Al");
					expect(engine.getState("/data/name").required).toBe(false);
					expect(engine.getState("/data/metadata_only").visible).toBe(true);
					vi.setSystemTime(new Date("2026-05-08T12:00:00Z"));
					await change("/data/answer", "abc");
					expect(engine.getState("/data/size").value).toBe("3");
					expect(engine.getState("/data/next_size").value).toBe("4");
					expect(engine.getState("/data/answer").required).toBe(true);
					expect(engine.getState("/data/metadata_only").required).toBe(true);
					expect(engine.getState("/data/metadata_only").visible).toBe(true);
					await change("/data/answer", "a");
					expect(engine.getState("/data/size").value).toBe("1");
					expect(engine.getState("/data/next_size").value).toBe("2");
					expect(engine.getState("/data/answer").required).toBe(false);
				} finally {
					runtime.dispose();
				}
			},
		);
	});

	describe("followup form preloading", () => {
		it("pre-populates case data into the instance", () => {
			const input = dTree(
				[
					{
						id: "case_name",
						kind: "text",
						caseWrite: { caseType: "patient", property: "case_name" },
					},
					{
						id: "age",
						kind: "int",
						caseWrite: { caseType: "patient", property: "age" },
					},
				],
				"followup",
				[patientFixtureType],
				"patient",
			);

			const caseData = caseDataFor("patient", [
				["case_name", "Alice"],
				["age", "30"],
			]);
			const engine = new FormEngine(input, "patient", caseData);

			expect(engine.getState("/data/case_name").value).toBe("Alice");
			expect(engine.getState("/data/age").value).toBe("30");
		});

		it("opens exactly the fields whose starting value is a preload with the case's value", () => {
			// A preload is a starting value that reads the case
			// (`fieldPreload`), which the builder shows and the engine runs in
			// its place. Every destination class appears once, the loaded case
			// holds a value under every property any of them writes, and the
			// set of fields that opened with that value must equal the set whose
			// starting value is a preload: the own case's non-capture writers,
			// which a write to the form's own case is born with.
			const fields: DField[] = [
				{
					id: "phone",
					kind: "text",
					caseWrite: { caseType: "patient", property: "phone" },
				},
				{
					id: "name",
					kind: "text",
					caseWrite: { caseType: "patient", property: "case_name" },
				},
				{
					id: "visit_name",
					kind: "text",
					caseWrite: { caseType: "visit", property: "case_name" },
				},
				{
					id: "visit_notes",
					kind: "text",
					caseWrite: { caseType: "visit", property: "notes" },
				},
				{
					id: "photo",
					kind: "image",
					caseWrite: { caseType: "patient", property: "photo" },
				},
				{
					id: "region",
					kind: "text",
					caseWrite: { caseType: USERCASE_CASE_TYPE, property: "region" },
				},
				{ id: "scratch", kind: "text" },
			];
			const REGION = testUuid("worker-property-region");
			const input: FormEngineInput = dTree(
				fields,
				"followup",
				[
					{
						name: "patient",
						properties: [
							{ name: "phone", label: proseText("Phone") },
							{ name: "photo", label: proseText("Photo") },
						],
					},
					{
						name: "visit",
						parent_type: "patient",
						properties: [{ name: "notes", label: proseText("Notes") }],
					},
				],
				"patient",
				{
					userProperties: {
						[REGION]: { uuid: REGION, slug: "region", label: "Region" },
					},
				},
			);
			const SENTINEL = "from-the-case";
			const caseData = caseDataFor(
				"patient",
				["phone", "case_name", "notes", "photo", "region"].map(
					(property) => [property, SENTINEL] as [string, string],
				),
			);
			const engine = new FormEngine(input, "patient", caseData);

			const seeded = fields
				.filter(
					(field) => engine.getState(`/data/${field.id}`).value === SENTINEL,
				)
				.map((field) => field.id);
			const predicted = fields
				.filter(
					(field) =>
						fieldPreload(
							input.fields[testUuid(`form.${field.id}`) as string] as Field,
						) !== undefined,
				)
				.map((field) => field.id);
			expect(seeded).toEqual(["phone", "name"]);
			expect(predicted).toEqual(seeded);
		});

		it.each(["followup", "close"] as const)(
			"does not preload a representative case into an authored several-case %s form",
			(formType) => {
				const input: FormEngineInput = dTree(
					[
						{
							id: "case_name",
							kind: "text",
							caseWrite: {
								caseType: "patient",
								property: "case_name",
							},
							default_value: "'Shared starting value'",
						},
					],
					formType,
					[patientFixtureType],
					"patient",
					{
						module: {
							caseListConfig: {
								...caseListConfig([]),
								selection: { kind: "multiple", maximum: 2 },
							},
						},
					},
				);
				const engine = new FormEngine(
					input,
					"patient",
					caseDataFor("patient", [["case_name", "Alice"]]),
				);

				expect(engine.getState("/data/case_name").value).toBe(
					"Shared starting value",
				);

				engine.reset();
				expect(engine.getState("/data/case_name").value).toBe(
					"Shared starting value",
				);
			},
		);

		const locallyCastTime = new Intl.DateTimeFormat("en-GB", {
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
			fractionalSecondDigits: 3,
			hourCycle: "h23",
		}).format(new Date("1970-01-01T07:30:00.000Z"));
		it("casts a preloaded time and datetime into the worker’s zone", () => {
			const input = dTree(
				[
					{
						id: "case_name",
						kind: "text",
						caseWrite: { caseType: "patient", property: "case_name" },
					},
					{
						id: "wake_time",
						kind: "time",
						caseWrite: { caseType: "patient", property: "wake_time" },
					},
					{
						id: "last_seen",
						kind: "datetime",
						caseWrite: { caseType: "patient", property: "last_seen" },
					},
				],
				"followup",
				[patientFixtureType],
				"patient",
			);

			const caseData = caseDataFor("patient", [
				["case_name", "Alice"],
				["wake_time", "07:30:00.000Z"],
				["last_seen", "2026-05-06T12:34:56.000-04:00"],
			]);
			const engine = new FormEngine(input, "patient", caseData);

			expect(engine.getState("/data/wake_time").value).toBe(locallyCastTime);
			// A date and time is held as Core's cast holds it: the instant,
			// written in the viewer's zone.
			expect(engine.getState("/data/last_seen").value).toBe(
				instantDatetimeValue(
					Date.parse("2026-05-06T12:34:56.000-04:00"),
					Intl.DateTimeFormat().resolvedOptions().timeZone,
				),
			);
		});

		it("reads the original case spelling and casts a Time question from that value", () => {
			// The defect this pins: a field's preload and the expression
			// resolver are two separate readers of one property bag. If only
			// one of them adapts the stored spelling, a `default_value` of
			// `#patient/wake_time` writes a different string than the field
			// beside it holds, and any comparison between them is false
			// forever.
			const input = dTree(
				[
					{
						id: "case_name",
						kind: "text",
						caseWrite: { caseType: "patient", property: "case_name" },
					},
					{
						id: "wake_time",
						kind: "time",
						caseWrite: { caseType: "patient", property: "wake_time" },
					},
					{ id: "echoed", kind: "hidden", calculate: "#patient/wake_time" },
				],
				"followup",
				[patientFixtureType],
				"patient",
			);
			const engine = new FormEngine(
				input,
				"patient",
				caseDataFor("patient", [
					["case_name", "Alice"],
					["wake_time", "07:30:00.000Z"],
				]),
			);

			expect(engine.getState("/data/echoed").value).toBe("07:30:00.000Z");
			expect(engine.getState("/data/wake_time").value).toBe(locallyCastTime);
		});

		it("keeps the fractional digits of a migrated clock during a direct preload", () => {
			const clock = "07:30:01.001Z";
			const engine = new FormEngine(
				dTree(
					[
						{
							id: "wake_time",
							kind: "time",
							caseWrite: { caseType: "patient", property: "wake_time" },
						},
					],
					"followup",
					[patientFixtureType],
					"patient",
				),
				"patient",
				caseDataFor("patient", [
					["case_id", "clock-case"],
					["wake_time", clock.slice(0, -1)],
				]),
				null,
				null,
				{
					rows: [
						{
							case_id: "clock-case",
							app_id: "test",
							case_type: "patient",
							case_name: "Clock",
							owner_id: null,
							status: "open",
							opened_on: null,
							modified_on: null,
							closed_on: null,
							external_id: null,
							parent_case_id: null,
							properties: { wake_time: clock },
							legacy_time_tags: { wake_time: clock },
						},
					],
					indices: [],
				},
				{ sessionData: { case_id: "clock-case" } },
			);
			expect(engine.getState("/data/wake_time").value).toBe("07:30:01.001");
		});

		it.each([
			["07:30:00.000Z", locallyCastTime],
			["07:30:00.000", "07:30:00.000"],
		])("submits the clock the worker sees for %s", (stored, expected) => {
			const reader = new FormEngine(
				dTree(
					[
						{
							id: "case_name",
							kind: "text",
							caseWrite: { caseType: "patient", property: "case_name" },
						},
						{
							id: "wake_time",
							kind: "time",
							caseWrite: { caseType: "patient", property: "wake_time" },
						},
					],
					"followup",
					[patientFixtureType],
					"patient",
				),
				"patient",
				caseDataFor("patient", [
					["case_name", "Alice"],
					["wake_time", stored],
				]),
			);

			expect(reader.getState("/data/wake_time").value).toBe(expected);
			const resubmitted = reader.computeSubmissionMutation({
				caseIds: ["case-1"],
				entryKey: ENTRY_KEY,
			});
			expect(submittedAnswer(resubmitted, "wake_time")).toBe(expected);
		});
	});

	describe("default_value", () => {
		it("applies default values on init", () => {
			const input = dTree([
				{
					id: "visit_date",
					kind: "date",
					label: proseText("Visit Date"),
					default_value: "today()",
				},
			]);
			const engine = new FormEngine(input);

			expect(engine.getState("/data/visit_date").value).toMatch(
				/^\d{4}-\d{2}-\d{2}$/,
			);
		});

		it("runs a preload in its place among the starting values", () => {
			// The load-time values of `targeted-load-time-values`: a preload is
			// the question's starting value, a setvalue at its place in the
			// form. A later starting value that reads the question reads the
			// case's value; an earlier one ran before it and reads blank, as on
			// a device.
			const input = dTree(
				[
					{
						id: "before",
						kind: "text",
						default_value: "concat('was ', #form/weight)",
					},
					{
						id: "case_name",
						kind: "text",
						caseWrite: { caseType: "patient", property: "case_name" },
					},
					{
						id: "weight",
						kind: "text",
						caseWrite: { caseType: "patient", property: "nickname" },
					},
					{
						id: "after",
						kind: "text",
						default_value: "concat('was ', #form/weight)",
					},
				],
				"followup",
				[patientFixtureType],
				"patient",
			);
			const engine = new FormEngine(
				input,
				"patient",
				caseDataFor("patient", [
					["case_name", "Amina"],
					["nickname", "64"],
				]),
			);

			expect(
				fieldPreload(input.fields[testUuid("form.weight")] as Field),
			).toEqual({ caseType: "patient", property: "nickname" });
			expect(engine.getState("/data/weight").value).toBe("64");
			expect(engine.getState("/data/after").value).toBe("was 64");
			expect(engine.getState("/data/before").value).toBe("was ");
		});

		it("opens a writer with the starting value its author set, not the case's", () => {
			// A writer born with a starting value of its own is not given a
			// preload, so the form opens showing what the author wrote.
			const input = dTree(
				[
					{
						id: "case_name",
						kind: "text",
						caseWrite: { caseType: "patient", property: "case_name" },
					},
					{
						id: "nickname",
						kind: "text",
						caseWrite: { caseType: "patient", property: "nickname" },
						default_value: "'suggested'",
					},
				],
				"followup",
				[patientFixtureType],
				"patient",
			);
			const engine = new FormEngine(
				input,
				"patient",
				caseDataFor("patient", [
					["case_name", "Alice"],
					["nickname", "Ally"],
				]),
			);

			expect(engine.getState("/data/case_name").value).toBe("Alice");
			expect(engine.getState("/data/nickname").value).toBe("suggested");
		});

		it("runs the preload again on reset()", () => {
			const input = dTree(
				[
					{
						id: "case_name",
						kind: "text",
						caseWrite: { caseType: "patient", property: "case_name" },
					},
				],
				"followup",
				[patientFixtureType],
				"patient",
			);
			const engine = new FormEngine(
				input,
				"patient",
				caseDataFor("patient", [["case_name", "Alice"]]),
			);

			engine.setValue("/data/case_name", "user typed this");
			engine.reset();
			expect(engine.getState("/data/case_name").value).toBe("Alice");
		});
	});

	describe("per-case-type references (#<case_type>/<prop>)", () => {
		it("resolves the module case type's refs against the loaded case", () => {
			const input = dTree(
				[
					{
						id: "summary",
						kind: "label",
						label: prose(
							{ kind: "text", text: "Patient: " },
							{
								kind: "case-ref",
								caseType: "patient",
								property: "case_name",
							},
							{ kind: "text", text: " (" },
							{
								kind: "case-ref",
								caseType: "patient",
								property: "hiv_status",
							},
							{ kind: "text", text: ")" },
						),
					},
				],
				"followup",
				[patientFixtureType],
				"patient",
			);
			const caseData = caseDataFor("patient", [
				["case_name", "Mary Smith"],
				["hiv_status", "negative"],
			]);
			const engine = new FormEngine(input, "patient", caseData);

			expect(engine.getState("/data/summary").resolvedLabel).toBe(
				"Patient: Mary Smith (negative)",
			);
			engine.updateSchema(
				input,
				"patient",
				caseDataFor("patient", [
					["case_name", "Amina Diallo"],
					["hiv_status", "positive"],
				]),
			);
			expect(engine.getState("/data/summary").resolvedLabel).toBe(
				"Patient: Amina Diallo (positive)",
			);
		});

		it("copies loaded-case values onto child-case fields via case-ref defaults", () => {
			// The child-case copy pattern: a hidden field bound to a DIFFERENT
			// case type (a to-be-created child) whose default_value reads the
			// loaded case. The value must reach the child's create at submit.
			const input = dTree(
				[
					{
						id: "patient_name",
						kind: "hidden",
						caseWrite: {
							caseType: "medication_order",
							property: "patient_name",
						},
						default_value: "#patient/case_name",
					},
					{
						id: "case_name",
						kind: "text",
						label: proseText("Medication"),
						caseWrite: { caseType: "medication_order", property: "case_name" },
					},
				],
				"followup",
				[
					{
						name: "patient",
						properties: [
							{ name: "case_name", label: proseText("Patient name") },
						],
					},
					{
						name: "medication_order",
						parent_type: "patient",
						properties: [
							{ name: "case_name", label: proseText("Medication") },
							{ name: "patient_name", label: proseText("Patient name") },
						],
					},
				],
				"patient",
			);
			const caseData = caseDataFor("patient", [["case_name", "Mary Smith"]]);
			const engine = new FormEngine(input, "patient", caseData);

			expect(engine.getState("/data/patient_name").value).toBe("Mary Smith");

			engine.setValue("/data/case_name", "Rifampin");
			const mutation = engine.computeSubmissionMutation({
				caseIds: ["case-1"],
				entryKey: ENTRY_KEY,
			});
			// The child's create reads these answers when the server runs it.
			expect(submittedAnswer(mutation, "patient_name")).toBe("Mary Smith");
			expect(submittedAnswer(mutation, "case_name")).toBe("Rifampin");
		});

		it("drives relevance from a loaded-case property", () => {
			const input = dTree(
				[
					{
						id: "not_delivered_warning",
						kind: "label",
						label: proseText("Not yet delivered"),
						relevant: "#medication_order/order_status != 'delivered'",
					},
				],
				"followup",
				[
					{
						name: "medication_order",
						properties: [{ name: "order_status", label: proseText("Status") }],
					},
				],
				"medication_order",
			);
			const engine = new FormEngine(
				input,
				"medication_order",
				caseDataFor("medication_order", [["order_status", "delivered"]]),
			);

			expect(engine.getState("/data/not_delivered_warning").visible).toBe(
				false,
			);
		});

		it("resolves an ancestor case type's refs against its parent-chain row", () => {
			const input = dTree(
				[
					{
						id: "copy",
						kind: "hidden",
						default_value: "#household/head_name",
					},
					{
						id: "banner",
						kind: "label",
						label: prose(
							{ kind: "text", text: "Household: " },
							{
								kind: "case-ref",
								caseType: "household",
								property: "case_name",
							},
						),
					},
				],
				"followup",
				ancestorFixtureTypes,
				"patient",
			);
			const engine = new FormEngine(
				input,
				"patient",
				new Map([
					["patient", new Map([["case_name", "Mary Smith"]])],
					[
						"household",
						new Map([
							["case_name", "Smith household"],
							["head_name", "John Smith"],
						]),
					],
				]),
			);

			expect(engine.getState("/data/copy").value).toBe("John Smith");
			expect(engine.getState("/data/banner").resolvedLabel).toBe(
				"Household: Smith household",
			);
		});

		it("resolves refs at every depth of the ancestor chain", () => {
			const input = dTree(
				[
					{
						id: "context",
						kind: "label",
						label: prose(
							{
								kind: "case-ref",
								caseType: "patient",
								property: "case_name",
							},
							{ kind: "text", text: " / " },
							{
								kind: "case-ref",
								caseType: "household",
								property: "case_name",
							},
							{ kind: "text", text: " / " },
							{
								kind: "case-ref",
								caseType: "village",
								property: "case_name",
							},
						),
					},
				],
				"followup",
				ancestorFixtureTypes,
				"patient",
			);
			const engine = new FormEngine(
				input,
				"patient",
				new Map([
					["patient", new Map([["case_name", "Mary"]])],
					["household", new Map([["case_name", "Smiths"]])],
					["village", new Map([["case_name", "Riverside"]])],
				]),
			);

			expect(engine.getState("/data/context").resolvedLabel).toBe(
				"Mary / Smiths / Riverside",
			);
		});

		it("resolves an ancestor ref blank when its row isn't in the chain", () => {
			const input = dTree(
				[
					{
						id: "copy",
						kind: "hidden",
						default_value: "#household/head_name",
					},
				],
				"followup",
				ancestorFixtureTypes,
				"patient",
			);
			const engine = new FormEngine(
				input,
				"patient",
				caseDataFor("patient", [["case_name", "Mary Smith"]]),
			);

			expect(engine.getState("/data/copy").value).toBe("");
		});

		it("withholds preload when a retype re-pairs stale case data with a new module type", () => {
			const caseTypes: CaseType[] = [
				{
					name: "patient",
					properties: [{ name: "head_name", label: proseText("Head name") }],
				},
				{
					name: "household",
					properties: [{ name: "head_name", label: proseText("Head name") }],
				},
			];
			const patientInput = dTree(
				[
					{
						id: "head_name",
						kind: "text",
						caseWrite: { caseType: "patient", property: "head_name" },
					},
				],
				"followup",
				caseTypes,
				"patient",
			);
			const householdInput = dTree(
				[
					{
						id: "head_name",
						kind: "text",
						caseWrite: { caseType: "household", property: "head_name" },
					},
				],
				"followup",
				caseTypes,
				"household",
			);
			const caseData: CaseDataByType = new Map([
				["patient", new Map([["case_name", "Mary"]])],
				["household", new Map([["head_name", "John Smith"]])],
			]);
			// Bound to a patient case; household is ancestor reference data.
			const engine = new FormEngine(patientInput, "patient", caseData);
			expect(engine.getState("/data/head_name").value).toBe("");

			// A mid-preview module retype reaches the engine through
			// refreshCaseContext with the OLD data re-paired to the NEW
			// type. The household entry is the ANCESTOR's row, not the
			// bound case — seeding field values from it would submit the
			// parent's data onto the bound row, so preload is withheld
			// until the React layer rebuilds the engine with a fresh pair.
			engine.refreshCaseContext(householdInput, caseData, "household");
			expect(engine.getState("/data/head_name").value).toBe("");
		});

		it("reads an exact typed own-case reference, never an ancestor", () => {
			const input = dTree(
				[
					{
						id: "own",
						kind: "hidden",
						default_value: "#patient/case_name",
					},
				],
				"followup",
				[patientFixtureType],
				"patient",
			);
			const engine = new FormEngine(
				input,
				"patient",
				new Map([
					["patient", new Map([["case_name", "Mary"]])],
					["household", new Map([["case_name", "Smiths"]])],
				]),
			);

			expect(engine.getState("/data/own").value).toBe("Mary");
		});

		it("accepts a past date under the natural `. <= today()` validation", () => {
			// The instance stores the date field's value as its ISO string;
			// the comparison must date-coerce it (JavaRosa's toNumeric
			// fallback), not read it as NaN and fail every entry.
			const input = dTree([
				{
					id: "dob",
					kind: "date",
					label: proseText("Date of birth"),
					validate: ". <= today()",
					validate_msg: proseText("DOB cannot be in the future"),
				},
			]);
			const engine = new FormEngine(input);

			engine.setValue("/data/dob", "2000-05-01");
			engine.touch("/data/dob");
			expect(engine.getState("/data/dob").valid).toBe(true);

			engine.setValue("/data/dob", "2099-01-01");
			expect(engine.getState("/data/dob").valid).toBe(false);
		});

		it("preloads case data on close forms too", () => {
			const input = dTree(
				[
					{
						id: "case_name",
						kind: "text",
						label: proseText("Name"),
						caseWrite: { caseType: "patient", property: "case_name" },
					},
				],
				"close",
				[patientFixtureType],
				"patient",
			);
			const engine = new FormEngine(
				input,
				"patient",
				caseDataFor("patient", [["case_name", "Mary Smith"]]),
			);

			expect(engine.getState("/data/case_name").value).toBe("Mary Smith");
		});
	});

	describe("restoreValues", () => {
		it("restores only user-touched values, preserving new defaults", () => {
			// Simulate engine recreation: old engine had a default, user touched a different field
			const input = dTree([
				{
					id: "greeting",
					kind: "text",
					label: proseText("Greeting"),
					default_value: "'hello'",
				},
				{ id: "name", kind: "text", label: proseText("Name") },
			]);
			const engine = new FormEngine(input);
			expect(engine.getState("/data/greeting").value).toBe("hello");

			// User types in the name field (touched), doesn't touch greeting
			engine.setValue("/data/name", "Alice");
			engine.touch("/data/name");
			const snapshot = engine.getValueSnapshot();

			// Simulate engine recreation with updated default
			const updatedInput = dTree([
				{
					id: "greeting",
					kind: "text",
					label: proseText("Greeting"),
					default_value: "'goodbye'",
				},
				{ id: "name", kind: "text", label: proseText("Name") },
			]);
			const newEngine = new FormEngine(updatedInput);
			expect(newEngine.getState("/data/greeting").value).toBe("goodbye");

			// Restore snapshot — only touched values restored, new default kept
			newEngine.restoreValues(snapshot);
			expect(newEngine.getState("/data/name").value).toBe("Alice");
			expect(newEngine.getState("/data/greeting").value).toBe("goodbye");
		});

		it("does not overwrite new defaults with stale untouched values", () => {
			const input = dTree([
				{
					id: "status",
					kind: "text",
					label: proseText("Status"),
					default_value: "'active'",
				},
			]);
			const engine = new FormEngine(input);
			expect(engine.getState("/data/status").value).toBe("active");

			// Snapshot includes the default-computed value but field was never touched
			const snapshot = engine.getValueSnapshot();
			expect(snapshot.values.get("/data/status")).toBe("active");
			expect(snapshot.touched.has("/data/status")).toBe(false);

			// New engine with different default
			const updatedInput = dTree([
				{
					id: "status",
					kind: "text",
					label: proseText("Status"),
					default_value: "'archived'",
				},
			]);
			const newEngine = new FormEngine(updatedInput);
			newEngine.restoreValues(snapshot);

			// New default should win — stale 'active' should not overwrite 'archived'
			expect(newEngine.getState("/data/status").value).toBe("archived");
		});
	});

	describe("groups", () => {
		it("handles nested group fields", () => {
			const input = dTree([
				{
					id: "demographics",
					kind: "group",
					label: proseText("Demographics"),
					children: [
						{ id: "name", kind: "text", label: proseText("Name") },
						{ id: "age", kind: "int", label: proseText("Age") },
					],
				},
			]);
			const engine = new FormEngine(input);

			engine.setValue("/data/demographics/name", "Bob");
			expect(engine.getState("/data/demographics/name").value).toBe("Bob");
		});
	});

	describe("repeats", () => {
		// The engine must publish the live instance count on the repeat's own
		// `FieldState.repeatCount` — that's what makes the preview's Add/Remove
		// buttons reactive. A regression here puts us back to the silent-no-op
		// click that motivated this slot existing.
		it("seeds repeatCount=0 on the repeat's own state", () => {
			const input = dTree([
				{
					id: "members",
					kind: "repeat",
					label: proseText("Household members"),
					children: [{ id: "name", kind: "text", label: proseText("Name") }],
				},
			]);
			const engine = new FormEngine(input);

			expect(engine.getState("/data/members").repeatCount).toBe(0);
		});

		it("addRepeat bumps repeatCount and rewrites the FieldState reference", () => {
			const input = dTree([
				{
					id: "members",
					kind: "repeat",
					label: proseText("Household members"),
					children: [{ id: "name", kind: "text", label: proseText("Name") }],
				},
			]);
			const engine = new FormEngine(input);

			const before = engine.store.getState()["/data/members"];
			expect(before?.repeatCount).toBe(0);

			const newIndex = engine.addRepeat("/data/members");
			expect(newIndex).toBe(0);

			const after = engine.store.getState()["/data/members"];
			expect(after?.repeatCount).toBe(1);
			// New reference is the reactivity contract Zustand subscribers rely on.
			expect(after).not.toBe(before);
		});

		it("removeRepeat decrements repeatCount and rewrites the FieldState reference", () => {
			const input = dTree([
				{
					id: "members",
					kind: "repeat",
					label: proseText("Household members"),
					children: [{ id: "name", kind: "text", label: proseText("Name") }],
				},
			]);
			const engine = new FormEngine(input);
			engine.addRepeat("/data/members");

			engine.addRepeat("/data/members");
			engine.addRepeat("/data/members");
			expect(engine.getState("/data/members").repeatCount).toBe(3);

			const before = engine.store.getState()["/data/members"];
			engine.removeRepeat("/data/members", 1);
			const after = engine.store.getState()["/data/members"];

			expect(after?.repeatCount).toBe(2);
			expect(after).not.toBe(before);
		});

		// `removeRepeat` first writes DEFAULT_ENGINE_STATE for every path under
		// the deleted index, then renumbers higher indices down by writing the
		// shifted state into the same `updates` object. When index 0 is removed
		// from a [0,1] pair, both loops touch `[0]/...` paths — the renumber
		// loop's write must clobber the deletion loop's, otherwise the
		// surviving instance's value disappears. This test pins that ordering
		// invariant as a behavioral contract so a future cleanup can't quietly
		// reorder the loops without a regression.
		it("removeRepeat(0) renumbers higher instances down and preserves their values", () => {
			const input = dTree([
				{
					id: "members",
					kind: "repeat",
					label: proseText("Household members"),
					children: [{ id: "name", kind: "text", label: proseText("Name") }],
				},
			]);
			const engine = new FormEngine(input);
			engine.addRepeat("/data/members");

			engine.addRepeat("/data/members");
			engine.setValue("/data/members[0]/name", "Alice");
			engine.setValue("/data/members[1]/name", "Bob");

			engine.removeRepeat("/data/members", 0);

			expect(engine.getState("/data/members").repeatCount).toBe(1);
			// Bob's value moves down into the [0] slot — renumber loop won.
			expect(engine.getState("/data/members[0]/name").value).toBe("Bob");
			// The vacated [1]/name slot is unplugged to the frozen default.
			expect(engine.getState("/data/members[1]/name").value).toBe("");
		});

		it("keeps surviving repeat render identities when indices compact", () => {
			const input = dTree([
				{
					id: "members",
					kind: "repeat",
					children: [{ id: "name", kind: "text" }],
				},
			]);
			const engine = new FormEngine(input);
			engine.addRepeat("/data/members");
			engine.addRepeat("/data/members");
			engine.addRepeat("/data/members");
			const first = engine.getRepeatInstanceKey("/data/members", 0);
			const removed = engine.getRepeatInstanceKey("/data/members", 1);
			const third = engine.getRepeatInstanceKey("/data/members", 2);

			engine.removeRepeat("/data/members", 1);

			expect(engine.getRepeatInstanceKey("/data/members", 0)).toBe(first);
			expect(engine.getRepeatInstanceKey("/data/members", 1)).toBe(third);
			expect(engine.getRepeatInstanceKey("/data/members", 1)).not.toBe(removed);
		});

		it("remaps nested repeat identities with their surviving parent instance", () => {
			const input = dTree([
				{
					id: "households",
					kind: "repeat",
					children: [
						{
							id: "members",
							kind: "repeat",
							children: [{ id: "name", kind: "text" }],
						},
					],
				},
			]);
			const engine = new FormEngine(input);
			engine.addRepeat("/data/households");
			engine.addRepeat("/data/households");
			engine.addRepeat("/data/households[1]/members");
			engine.addRepeat("/data/households[1]/members");
			const survivingNestedKeys = [
				engine.getRepeatInstanceKey("/data/households[1]/members", 0),
				engine.getRepeatInstanceKey("/data/households[1]/members", 1),
			];

			engine.removeRepeat("/data/households", 0);

			expect([
				engine.getRepeatInstanceKey("/data/households[0]/members", 0),
				engine.getRepeatInstanceKey("/data/households[0]/members", 1),
			]).toEqual(survivingNestedKeys);
		});

		// `repeatCount` rides on the same `FieldState` object that visibility
		// and validation cascades rewrite — so any cascade that re-evaluates
		// the repeat's own path (e.g. its parent's `relevant` toggling) must
		// preserve the count. The engine accomplishes this by spreading
		// `...current` when it builds the new state; this test pins that
		// behaviour as a contract so a future cleanup can't quietly switch
		// to an explicit-keys reconstruction and silently lose the slot.
		it("preserves repeatCount through a relevance-driven cascade", () => {
			const input = dTree([
				{
					id: "show",
					kind: "single_select",
					label: proseText("Show?"),
					optionsSource: inlineOptions("repeat-visibility", [
						["yes", "Yes"],
						["no", "No"],
					]),
				},
				{
					id: "members",
					kind: "repeat",
					label: proseText("Members"),
					relevant: '/data/show = "yes"',
					children: [{ id: "name", kind: "text", label: proseText("Name") }],
				},
			]);
			const engine = new FormEngine(input);

			engine.setValue("/data/show", "yes");
			engine.addRepeat("/data/members");
			expect(engine.getState("/data/members").repeatCount).toBe(1);

			// Toggle the parent's relevance off and back on. Each transition
			// rewrites the repeat's `visible` flag, which forces a fresh
			// FieldState reference for the repeat's path.
			engine.setValue("/data/show", "no");
			engine.setValue("/data/show", "yes");

			expect(engine.getState("/data/members").repeatCount).toBe(1);
		});

		it("removeRepeat is a no-op when the group is already empty", () => {
			const input = dTree([
				{
					id: "members",
					kind: "repeat",
					label: proseText("Household members"),
					children: [{ id: "name", kind: "text", label: proseText("Name") }],
				},
			]);
			const engine = new FormEngine(input);

			const before = engine.store.getState()["/data/members"];
			engine.removeRepeat("/data/members", 0);
			const after = engine.store.getState()["/data/members"];

			expect(after?.repeatCount).toBe(0);
			// Same reference — no spurious re-render fired.
			expect(after).toBe(before);
		});
	});

	describe("touch (blur validation)", () => {
		it("marks field as touched — required validation deferred to submit", () => {
			const input = dTree([
				{
					id: "name",
					kind: "text",
					label: proseText("Name"),
					required: "true()",
				},
			]);
			const engine = new FormEngine(input);

			// Not touched yet — valid despite being empty
			expect(engine.getState("/data/name").touched).toBe(false);
			expect(engine.getState("/data/name").valid).toBe(true);

			// Touch marks as touched but does NOT run required validation (deferred to submit)
			engine.touch("/data/name");
			expect(engine.getState("/data/name").touched).toBe(true);
			expect(engine.getState("/data/name").valid).toBe(true);

			// Submit triggers required validation
			expect(engine.validateAll()).toBe(false);
			expect(engine.getState("/data/name").valid).toBe(false);
			expect(engine.getState("/data/name").errorMessage).toBe(
				"This field is required",
			);

			// Filling the value clears the error
			engine.setValue("/data/name", "Alice");
			expect(engine.validateAll()).toBe(true);
			expect(engine.getState("/data/name").valid).toBe(true);
		});

		it("runs validation on touch when field has a value", () => {
			const input = dTree([
				{
					id: "age",
					kind: "int",
					label: proseText("Age"),
					validate: ". > 0",
					validate_msg: proseText("Must be positive"),
				},
			]);
			const engine = new FormEngine(input);

			engine.setValue("/data/age", "-5");
			// setValue runs validation, so it's already invalid
			expect(engine.getState("/data/age").valid).toBe(false);

			// But touch also runs it
			engine.touch("/data/age");
			expect(engine.getState("/data/age").touched).toBe(true);
			expect(engine.getState("/data/age").valid).toBe(false);
			expect(engine.getState("/data/age").errorMessage).toBe(
				"Must be positive",
			);
		});
	});

	describe("validateAll (submit validation)", () => {
		it("marks all visible required empty fields as invalid", () => {
			const input = dTree([
				{
					id: "name",
					kind: "text",
					label: proseText("Name"),
					required: "true()",
				},
				{
					id: "email",
					kind: "text",
					label: proseText("Email"),
					required: "true()",
				},
				{ id: "notes", kind: "text", label: proseText("Notes") },
			]);
			const engine = new FormEngine(input);

			const valid = engine.validateAll();
			expect(valid).toBe(false);
			expect(engine.getState("/data/name").valid).toBe(false);
			expect(engine.getState("/data/name").touched).toBe(true);
			expect(engine.getState("/data/email").valid).toBe(false);
			expect(engine.getState("/data/notes").valid).toBe(true);
		});

		it("returns true when all required fields are filled", () => {
			const input = dTree([
				{
					id: "name",
					kind: "text",
					label: proseText("Name"),
					required: "true()",
				},
			]);
			const engine = new FormEngine(input);

			engine.setValue("/data/name", "Alice");
			expect(engine.validateAll()).toBe(true);
		});

		it("skips hidden (not visible) fields", () => {
			const input = dTree([
				{
					id: "toggle",
					kind: "single_select",
					label: proseText("Show?"),
					optionsSource: inlineOptions("required-visibility", [
						["yes", "Yes"],
						["no", "No"],
					]),
				},
				{
					id: "conditional",
					kind: "text",
					label: proseText("Details"),
					required: "true()",
					relevant: '/data/toggle = "yes"',
				},
			]);
			const engine = new FormEngine(input);

			// conditional is not visible (toggle is empty) so it should not cause validation failure
			engine.setValue("/data/toggle", "no");
			expect(engine.validateAll()).toBe(true);
		});

		it("skips required descendants of an irrelevant group", () => {
			const input = dTree([
				{ id: "gate", kind: "text", label: proseText("Gate") },
				{
					id: "section",
					kind: "group",
					label: proseText("Section"),
					relevant: "/data/gate = 'yes'",
					children: [
						{
							id: "photo",
							kind: "image",
							label: proseText("Photo"),
							required: "true()",
						},
					],
				},
			]);
			const engine = new FormEngine(input);
			engine.setValue("/data/gate", "no");

			expect(engine.getState("/data/section").visible).toBe(false);
			expect(engine.getState("/data/section/photo").visible).toBe(true);
			expect(engine.validateAll()).toBe(true);
			expect(engine.getState("/data/section/photo").touched).toBe(false);
		});

		it("skips required descendants of an irrelevant repeat", () => {
			const input = dTree([
				{ id: "gate", kind: "text", label: proseText("Gate") },
				{
					id: "visits",
					kind: "repeat",
					label: proseText("Visits"),
					relevant: "/data/gate = 'yes'",
					children: [
						{
							id: "photo",
							kind: "image",
							label: proseText("Photo"),
							required: "true()",
						},
					],
				},
			]);
			const engine = new FormEngine(input);
			engine.setValue("/data/gate", "no");

			expect(engine.validateAll()).toBe(true);
			expect(engine.getState("/data/visits[0]/photo").touched).toBe(false);
		});
	});

	describe("Zustand store reactivity", () => {
		it("updates store state on value change", () => {
			const input = dTree([
				{ id: "name", kind: "text", label: proseText("Name") },
			]);
			const engine = new FormEngine(input);

			let called = false;
			const unsubscribe = engine.store.subscribe(() => {
				called = true;
			});

			try {
				engine.setValue("/data/name", "Test");
				expect(called).toBe(true);
				expect(engine.store.getState()["/data/name"]?.value).toBe("Test");
			} finally {
				unsubscribe();
			}
		});

		it("allows unsubscribing from store", () => {
			const input = dTree([
				{ id: "name", kind: "text", label: proseText("Name") },
			]);
			const engine = new FormEngine(input);

			let callCount = 0;
			const unsub = engine.store.subscribe(() => {
				callCount++;
			});

			engine.setValue("/data/name", "A");
			expect(callCount).toBe(1);

			unsub();
			engine.setValue("/data/name", "B");
			expect(callCount).toBe(1);
		});

		it("only creates new state objects for changed paths", () => {
			const input = dTree([
				{ id: "age", kind: "text", label: proseText("Age") },
				{ id: "name", kind: "text", label: proseText("Name") },
			]);
			const engine = new FormEngine(input);

			/* Capture state references before the change */
			const nameBefore = engine.store.getState()["/data/name"];
			const ageBefore = engine.store.getState()["/data/age"];

			engine.setValue("/data/age", "25");

			/* The changed path gets a new object */
			const ageAfter = engine.store.getState()["/data/age"];
			expect(ageAfter).not.toBe(ageBefore);
			expect(ageAfter?.value).toBe("25");

			/* The unchanged path keeps the same reference — Zustand selectors
			 * using Object.is would correctly skip re-rendering this path. */
			const nameAfter = engine.store.getState()["/data/name"];
			expect(nameAfter).toBe(nameBefore);
		});
	});

	describe("hashtag refs in labels", () => {
		it("resolves hashtag refs in labels with #case refs", () => {
			const input = dTree(
				[
					{
						id: "case_name",
						kind: "text",
						label: proseText("Name"),
						caseWrite: { caseType: "patient", property: "case_name" },
					},
					{
						id: "greeting",
						kind: "label",
						label: prose(
							{ kind: "text", text: "Hello, " },
							{
								kind: "case-ref",
								caseType: "patient",
								property: "case_name",
							},
							{ kind: "text", text: "!" },
						),
					},
				],
				"followup",
				[patientFixtureType],
				"patient",
			);
			const caseData = caseDataFor("patient", [["case_name", "John Smith"]]);
			const engine = new FormEngine(input, "patient", caseData);

			expect(engine.getState("/data/greeting").resolvedLabel).toBe(
				"Hello, John Smith!",
			);
		});

		it("resolves hashtag refs referencing form fields", () => {
			const input = dTree([
				{ id: "name", kind: "text", label: proseText("Name") },
				{
					id: "summary",
					kind: "label",
					label: prose(
						{ kind: "text", text: "You entered: " },
						{ kind: "field-ref", uuid: testUuid("form.name") },
					),
				},
			]);
			const engine = new FormEngine(input);

			// Initially empty
			expect(engine.getState("/data/summary").resolvedLabel).toBe(
				"You entered: ",
			);

			// After setting a value, the label updates reactively
			engine.setValue("/data/name", "Alice");
			expect(engine.getState("/data/summary").resolvedLabel).toBe(
				"You entered: Alice",
			);
		});

		it.each([false, true])(
			"resolves a label's extended text, QR code and spoken text as the answer they read changes (worker: %s)",
			async (stagedAsync) => {
				const name = {
					kind: "field-ref",
					uuid: testUuid("form.name"),
				} as const;
				const input = dTree(
					[
						{ id: "name", kind: "text", label: proseText("Name") },
						{
							id: "card",
							kind: "label",
							label: proseText("Card"),
							extended_text: prose({ kind: "text", text: "Card for " }, name),
							qr_code: prose({ kind: "text", text: "ID-" }, name),
							spoken_text: prose({ kind: "text", text: "Say " }, name),
						},
					],
					"survey",
				);
				const engine = new FormEngine(
					input,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					{ stagedAsync, device: androidDevice() },
				);
				const { evaluateAsync, runtime } = fixedWorldEvaluator(
					engine,
					"label-texts",
				);
				try {
					if (stagedAsync) await engine.initializeAsync(evaluateAsync);
					expect(engine.getState("/data/card").resolvedLabelTexts).toEqual({
						extended_text: "Card for ",
						qr_code: "ID-",
						spoken_text: "Say ",
					});
					if (stagedAsync)
						await engine.setValueAsync("/data/name", "Ada", evaluateAsync);
					else engine.setValue("/data/name", "Ada");
					expect(engine.getState("/data/card").resolvedLabelTexts).toEqual({
						extended_text: "Card for Ada",
						qr_code: "ID-Ada",
						spoken_text: "Say Ada",
					});
				} finally {
					runtime.dispose();
				}
			},
		);

		it("resolves multi-segment hashtag refs to fields nested in groups", () => {
			// A re-anchored ref (`#form/demographics/name` after a move into a
			// group) must keep resolving in preview — label AND calculate.
			const input = dTree([
				{
					id: "demographics",
					kind: "group",
					label: proseText("Demographics"),
					children: [{ id: "name", kind: "text", label: proseText("Name") }],
				},
				{
					id: "summary",
					kind: "label",
					label: prose(
						{ kind: "text", text: "You entered: " },
						{
							kind: "field-ref",
							uuid: testUuid("form.demographics.name"),
						},
					),
				},
				{
					id: "echo",
					kind: "hidden",
					calculate: "#form/demographics/name",
				},
			]);
			const engine = new FormEngine(input);

			engine.setValue("/data/demographics/name", "Alice");
			expect(engine.getState("/data/summary").resolvedLabel).toBe(
				"You entered: Alice",
			);
			expect(engine.getState("/data/echo").value).toBe("Alice");
		});

		it("resolves multiple hashtag refs in one label", () => {
			const input = dTree([
				{ id: "first", kind: "text", label: proseText("First") },
				{ id: "last", kind: "text", label: proseText("Last") },
				{
					id: "display",
					kind: "label",
					label: prose(
						{ kind: "field-ref", uuid: testUuid("form.first") },
						{ kind: "text", text: " " },
						{ kind: "field-ref", uuid: testUuid("form.last") },
					),
				},
			]);
			const engine = new FormEngine(input);

			engine.setValue("/data/first", "Jane");
			engine.setValue("/data/last", "Doe");
			expect(engine.getState("/data/display").resolvedLabel).toBe("Jane Doe");
		});

		it("resolves hashtag refs in hints", () => {
			const input = dTree([
				{ id: "name", kind: "text", label: proseText("Name") },
				{
					id: "age",
					kind: "int",
					label: proseText("Age"),
					hint: prose(
						{ kind: "text", text: "Age for " },
						{ kind: "field-ref", uuid: testUuid("form.name") },
					),
				},
			]);
			const engine = new FormEngine(input);

			engine.setValue("/data/name", "Bob");
			expect(engine.getState("/data/age").resolvedHint).toBe("Age for Bob");
		});

		it("cascades through calculated fields into hashtag refs", () => {
			const input = dTree([
				{ id: "age", kind: "int", label: proseText("Age") },
				{
					id: "status",
					kind: "hidden",
					calculate: "if(/data/age > 18, 'Adult', 'Minor')",
				},
				{
					id: "info",
					kind: "label",
					label: prose(
						{ kind: "text", text: "Status: " },
						{ kind: "field-ref", uuid: testUuid("form.status") },
					),
				},
			]);
			const engine = new FormEngine(input);

			engine.setValue("/data/age", "25");
			expect(engine.getState("/data/info").resolvedLabel).toBe("Status: Adult");

			engine.setValue("/data/age", "10");
			expect(engine.getState("/data/info").resolvedLabel).toBe("Status: Minor");
		});

		it("does not set resolvedLabel when no hashtag refs present", () => {
			const input = dTree([
				{ id: "name", kind: "text", label: proseText("Plain label") },
			]);
			const engine = new FormEngine(input);

			expect(engine.getState("/data/name").resolvedLabel).toBeUndefined();
		});
	});

	describe("#user identity resolution", () => {
		const identity = previewAsMe({
			id: "worker-7",
			name: "Amina Diallo",
			email: "amina@example.org",
		});

		const workerInput = (fields: DField[]) =>
			dTree(fields, "survey", [], undefined, {
				userProperties: Object.fromEntries(
					["userid", "phone_number", "constructor"].map((slug) => {
						const uuid = testUuid(`worker-detail-${slug}`);
						return [uuid, { uuid, slug, label: slug }];
					}),
				),
			});

		it("resolves #user/* from the identity's usercase projection", () => {
			// `#user/<prop>` is the usercase, whose built-in keys are HQ's
			// `_get_user_case_fields` set — `hq_user_id`, not `userid`, and the
			// unprefixed name fields. The session block's `commcare_`-prefixed
			// keys live on the other projection and do not resolve here.
			const input = workerInput([
				{ id: "who", kind: "hidden", calculate: "#user/username" },
				{ id: "first", kind: "hidden", calculate: "#user/first_name" },
				{ id: "uid", kind: "hidden", calculate: "#user/hq_user_id" },
				{ id: "session_key", kind: "hidden", calculate: "#user/userid" },
				{
					id: "greeting",
					kind: "label",
					label: prose({ kind: "user-ref", property: "username" }),
				},
			]);
			const engine = new FormEngine(input, undefined, undefined, identity);

			expect(engine.getState("/data/who").value).toBe("amina@example.org");
			expect(engine.getState("/data/first").value).toBe("Amina");
			expect(engine.getState("/data/uid").value).toBe("worker-7");
			expect(engine.getState("/data/session_key").value).toBe("");
			expect(engine.getState("/data/greeting").resolvedLabel).toBe(
				"amina@example.org",
			);
		});

		it("reads an absent user-data key as blank, never a placeholder", () => {
			const input = workerInput([
				{ id: "phone", kind: "hidden", calculate: "#user/phone_number" },
			]);
			const engine = new FormEngine(input, undefined, undefined, identity);

			expect(engine.getState("/data/phone").value).toBe("");
		});

		it("reads every user slice as absent without an identity", () => {
			const input = workerInput([
				{ id: "who", kind: "hidden", calculate: "#user/username" },
			]);
			const engine = new FormEngine(input);

			expect(engine.getState("/data/who").value).toBe("");
		});

		it("reads a restored worker row before the identity fallback", () => {
			const input = workerInput([
				{ id: "who", kind: "hidden", calculate: "#user/username" },
				{ id: "first", kind: "hidden", calculate: "#user/first_name" },
				{
					id: "greeting",
					kind: "label",
					label: prose({ kind: "user-ref", property: "username" }),
				},
			]);
			const engine = new FormEngine(
				input,
				undefined,
				undefined,
				identity,
				undefined,
				{
					rows: [
						{
							case_id: "worker-record",
							app_id: "app-1",
							case_type: USERCASE_CASE_TYPE,
							owner_id: "worker-7",
							status: "open",
							opened_on: null,
							modified_on: null,
							closed_on: null,
							case_name: "Restored worker",
							external_id: null,
							parent_case_id: null,
							properties: {
								hq_user_id: "worker-7",
								username: "restored@example.org",
							},
						},
					],
					indices: [],
				},
			);
			expect(engine.getState("/data/who").value).toBe("restored@example.org");
			expect(engine.getState("/data/first").value).toBe("");
			expect(engine.getState("/data/greeting").resolvedLabel).toBe(
				"restored@example.org",
			);
		});

		it("does not resolve #user through an inherited prototype key", () => {
			if (identity === null) throw new Error("identity setup failed");
			const inheritedIdentity = {
				...identity,
				usercase: Object.create({ constructor: "poison" }) as Record<
					string,
					string
				>,
			};
			const input = workerInput([
				{ id: "who", kind: "hidden", calculate: "#user/constructor" },
			]);
			const engine = new FormEngine(
				input,
				undefined,
				undefined,
				inheritedIdentity,
			);

			expect(engine.getState("/data/who").value).toBe("");
		});
	});

	// computeSubmissionMutation walks the engine's template tree, fans
	// repeats out per instance, buckets fields by destination case type,
	// and emits a typed `SubmissionMutation` per form type. Each test
	// constructs a real engine, drives values through the public API,
	// and asserts the emitted mutation shape directly.
	describe("computeSubmissionMutation", () => {
		// The form names answers and never a case write: every case change is
		// one of the committed form's operations, own case first, which the
		// server evaluates against these answers (the submission envelope's
		// Postgres tests hold what each saves).
		const patientCaseType: CaseType = {
			name: "patient",
			properties: [
				{ name: "case_name", label: proseText("Name"), data_type: "text" },
				{ name: "age", label: proseText("Age"), data_type: "int" },
				{ name: "tags", label: proseText("Tags"), data_type: "multi_select" },
			],
		};
		const visitCaseType: CaseType = {
			name: "visit",
			parent_type: "patient",
			properties: [
				{ name: "case_name", label: proseText("Name"), data_type: "text" },
			],
		};
		const boundInput = (
			fields: DField[],
			formType: FormType = "registration",
		): FormEngineInput =>
			dTree(fields, formType, [patientCaseType, visitCaseType], "patient");
		const writers: DField[] = [
			{
				id: "case_name",
				kind: "text",
				caseWrite: { caseType: "patient", property: "case_name" },
			},
			{
				id: "age",
				kind: "int",
				caseWrite: { caseType: "patient", property: "age" },
			},
			{
				id: "tags",
				kind: "multi_select",
				optionsSource: inlineOptions("tags", [
					["a", "A"],
					["b", "B"],
				]),
				caseWrite: { caseType: "patient", property: "tags" },
			},
		];

		it("hands a registration's own case its answers and no case write", () => {
			const engine = new FormEngine(boundInput(writers), "patient");
			engine.setValue("/data/case_name", "Alice");
			engine.setValue("/data/age", "30");
			engine.setValue("/data/tags", "a b");
			const mutation = engine.computeSubmissionMutation({
				entryKey: ENTRY_KEY,
			});

			expect(Object.keys(mutation).sort()).toEqual([
				"attachmentRefs",
				"entryKey",
				"formUuid",
				"kind",
				"operationAnswers",
			]);
			expect(mutation.kind).toBe("registration");
			expect(submittedAnswer(mutation, "case_name")).toBe("Alice");
			expect(submittedAnswer(mutation, "age")).toBe("30");
			// A multiple choice reaches the case store as its tokens.
			expect(submittedAnswer(mutation, "tags")).toEqual(["a", "b"]);
		});

		it.each(["followup", "close"] as const)(
			"carries a %s form's selected cases beside its answers",
			(formType) => {
				const engine = new FormEngine(
					boundInput(writers, formType),
					"patient",
					caseDataFor("patient", [["case_name", "Alice"]]),
				);
				engine.setValue("/data/age", "31");
				const mutation = engine.computeSubmissionMutation({
					caseIds: ["case-1"],
					entryKey: ENTRY_KEY,
				});

				expect(mutation).toMatchObject({
					kind: formType,
					caseIds: ["case-1"],
				});
				expect(submittedAnswer(mutation, "case_name")).toBe("Alice");
				expect(submittedAnswer(mutation, "age")).toBe("31");
			},
		);

		it.each(["followup", "close"] as const)(
			"refuses a %s form submitted without the case it was opened for",
			(formType) => {
				const engine = new FormEngine(boundInput(writers, formType), "patient");
				expect(() =>
					engine.computeSubmissionMutation({ entryKey: ENTRY_KEY }),
				).toThrow(/requires at least one bound case/);
			},
		);

		it("hands each repeat row's child create the answers of its own row", () => {
			const engine = new FormEngine(
				boundInput([
					...writers,
					{
						id: "visits",
						kind: "repeat",
						children: [
							{
								id: "visit_name",
								kind: "text",
								caseWrite: { caseType: "visit", property: "case_name" },
							},
						],
					},
				]),
				"patient",
			);
			engine.setValue("/data/case_name", "Alice");
			engine.addRepeat("/data/visits");
			engine.setValue("/data/visits[0]/visit_name", "First");
			engine.addRepeat("/data/visits");
			engine.setValue("/data/visits[1]/visit_name", "Second");
			const mutation = engine.computeSubmissionMutation({
				entryKey: ENTRY_KEY,
			});

			const scope = mutation.operationAnswers?.repeats.find(
				(entry) => entry.repeat === testUuid("form.visits"),
			);
			expect(
				scope?.iterations.map(
					(iteration) =>
						iteration.find(
							(entry) => entry.fieldUuid === testUuid("form.visits.visit_name"),
						)?.value,
				),
			).toEqual(["First", "Second"]);
		});

		it("says a close form closes its case only when its close condition holds", () => {
			// What the form screen asks before writing to a case an entry point
			// opened on a phone that does not hold it.
			const outcome = testUuid("form.outcome");
			const engine = new FormEngine(
				dTree(
					[{ id: "outcome", kind: "text" }],
					"close",
					[patientCaseType],
					"patient",
					{
						form: {
							closeCondition: eq(
								{ kind: "field", uuid: outcome },
								literal("done"),
							),
						},
					},
				),
				"patient",
			);
			expect(engine.ownCloseHolds()).toBe(false);
			engine.setValue("/data/outcome", "done");
			expect(engine.ownCloseHolds()).toBe(true);
		});

		it("says a close form with no close condition always closes, and a follow-up never does", () => {
			const close = new FormEngine(
				boundInput([{ id: "note", kind: "text" }], "close"),
				"patient",
			);
			const followup = new FormEngine(
				boundInput([{ id: "note", kind: "text" }], "followup"),
				"patient",
			);
			expect(close.ownCloseHolds()).toBe(true);
			expect(followup.ownCloseHolds()).toBe(false);
		});

		describe("survey", () => {
			it("emits the survey marker without ordinary case destinations", () => {
				const input = boundInput([{ id: "name", kind: "text" }], "survey");
				const engine = new FormEngine(input);

				engine.setValue("/data/name", "Alice");
				const mutation = engine.computeSubmissionMutation({
					entryKey: ENTRY_KEY,
				});
				expect(mutation).toEqual({
					kind: "survey",
					formUuid: testUuid("test-form-uuid"),
					entryKey: ENTRY_KEY,
					attachmentRefs: [],
				});
			});

			it("emits the survey marker even when caseId is provided", () => {
				const input = boundInput([{ id: "name", kind: "text" }], "survey");
				const engine = new FormEngine(input);

				const mutation = engine.computeSubmissionMutation({
					caseIds: ["case-id-1"],
					entryKey: ENTRY_KEY,
				});
				expect(mutation).toEqual({
					kind: "survey",
					formUuid: testUuid("test-form-uuid"),
					entryKey: ENTRY_KEY,
					attachmentRefs: [],
				});
			});
		});
	});

	describe("repeat-count invariant", () => {
		it("materializes a count-bound repeat once during initialization", () => {
			const input = dTree([
				{
					id: "members",
					kind: "repeat",
					repeat_mode: "count_bound",
					repeat_count: "3",
					children: [{ id: "name", kind: "text" }],
				},
			]);
			const engine = new FormEngine(input);

			expect(engine.getRepeatCount("/data/members")).toBe(3);
			expect(engine.getState("/data/members").repeatCount).toBe(3);
			expect(engine.getState("/data/members[2]/name").path).toBe(
				"/data/members[2]/name",
			);
		});

		it.each([false, true])(
			"reads a preloaded count once its starting value has run (worker: %s)",
			async (stagedAsync) => {
				const input = dTree(
					[
						{
							id: "desired_count",
							kind: "int",
							caseWrite: { caseType: "patient", property: "desired_count" },
						},
						{
							id: "members",
							kind: "repeat",
							repeat_mode: "count_bound",
							repeat_count: "#form/desired_count",
							children: [],
						},
					],
					"followup",
					[
						{
							name: "patient",
							properties: [
								{
									name: "desired_count",
									label: proseText("Desired count"),
									data_type: "int",
								},
							],
						},
					],
					"patient",
				);
				const engine = new FormEngine(
					input,
					"patient",
					caseDataFor("patient", [["desired_count", "3"]]),
					undefined,
					undefined,
					undefined,
					{ stagedAsync },
				);
				const { evaluateAsync, runtime } = fixedWorldEvaluator(
					engine,
					"live-preload",
				);
				try {
					if (stagedAsync) await engine.initializeAsync(evaluateAsync);
					expect(engine.getRepeatCount("/data/members")).toBe(3);
				} finally {
					runtime.dispose();
				}
			},
		);

		it.each(
			[false, true].flatMap((stagedAsync) =>
				[false, true, "hidden"].map((calculated) => ({
					stagedAsync,
					calculated,
				})),
			),
		)(
			"grows per-parent counts and retains answers after decreases (worker: $stagedAsync, calculated: $calculated)",
			async ({ stagedAsync, calculated }) => {
				const input = dTree([
					{ id: "n", kind: "int" },
					{
						id: "parents",
						kind: "repeat",
						repeat_mode: "count_bound",
						repeat_count: "#form/n",
						children: [
							{ id: "size", kind: "int" },
							{
								id: "derived",
								kind: "hidden",
								calculate: "#form/parents/size + 0.7",
							},
							{
								id: "rows",
								kind: "repeat",
								repeat_mode: "count_bound",
								repeat_count:
									calculated === "hidden"
										? "#form/parents/derived"
										: calculated
											? "#form/parents/size + 0.7"
											: "#form/parents/size",
								children: [{ id: "answer", kind: "text" }],
							},
						],
					},
				]);
				const engine = new FormEngine(
					input,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					{ stagedAsync },
				);
				const { evaluateAsync, runtime } = fixedWorldEvaluator(
					engine,
					"live-nested",
				);
				const answer = async (path: string, value: string) => {
					if (stagedAsync)
						await engine.setValueAsync(path, value, evaluateAsync);
					else engine.setValue(path, value);
				};
				try {
					if (stagedAsync) await engine.initializeAsync(evaluateAsync);
					expect(engine.getRepeatCount("/data/parents")).toBe(0);
					await answer("/data/n", "2");
					await answer("/data/parents[0]/size", "2");
					await answer("/data/parents[1]/size", "3");
					expect(engine.getRepeatCount("/data/parents[0]/rows")).toBe(2);
					expect(engine.getRepeatCount("/data/parents[1]/rows")).toBe(3);
					await answer("/data/parents[0]/rows[1]/answer", "Keep this");
					await answer("/data/parents[0]/size", "4");
					await answer("/data/parents[0]/size", "1");
					await answer("/data/n", "-");
					await answer("/data/n", "");
					expect(engine.getRepeatCount("/data/parents")).toBe(2);
					expect(engine.getRepeatCount("/data/parents[0]/rows")).toBe(4);
					expect(engine.getState("/data/parents[0]/rows[1]/answer").value).toBe(
						"Keep this",
					);
					expect(engine.getState("/data/parents[0]/rows").repeatCount).toBe(4);
				} finally {
					runtime.dispose();
				}
			},
		);

		it.each([
			["2.7", 2],
			["true()", 1],
			["false()", 0],
			["'2'", 2],
			["''", 0],
			["number('')", 0],
			["'2.7'", null],
		] as const)(
			"preserves hidden count result types for %s",
			async (source, expected) => {
				const input = dTree([
					{ id: "derived", kind: "hidden", calculate: source },
					{ id: "copy", kind: "hidden", calculate: "#form/derived" },
					{
						id: "members",
						kind: "repeat",
						repeat_mode: "count_bound",
						repeat_count: "#form/copy",
						children: [],
					},
				]);
				if (expected === null)
					expect(() => new FormEngine(input)).toThrow(/exact base-10 integer/);
				else
					expect(new FormEngine(input).getRepeatCount("/data/members")).toBe(
						expected,
					);
				const engine = new FormEngine(
					input,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					{ stagedAsync: true },
				);
				const { evaluateAsync, runtime } = fixedWorldEvaluator(
					engine,
					"hidden-types",
				);
				try {
					if (expected === null)
						await expect(engine.initializeAsync(evaluateAsync)).rejects.toThrow(
							/exact base-10 integer/,
						);
					else {
						await engine.initializeAsync(evaluateAsync);
						expect(engine.getRepeatCount("/data/members")).toBe(expected);
					}
				} finally {
					runtime.dispose();
				}
			},
		);

		it.each([
			{ stagedAsync: false, read: "../nova_count_visits" },
			{ stagedAsync: true, read: "/data/nova_count_visits" },
		])(
			"holds the calculated count separately from existing rows ($read)",
			async ({ stagedAsync, read }) => {
				const input = dTree([
					{ id: "wanted", kind: "int", default_value: "1" },
					{
						id: "visits",
						kind: "repeat",
						repeat_mode: "count_bound",
						repeat_count: "#form/wanted",
						children: [{ id: "note", kind: "text" }],
					},
					{
						id: "held_count",
						kind: "hidden",
						calculate: read,
					},
				]);
				const engine = new FormEngine(
					input,
					undefined,
					undefined,
					undefined,
					null,
					undefined,
					{ stagedAsync },
				);
				const { evaluateAsync } = fixedWorldEvaluator(
					engine,
					"generated-repeat-count",
				);
				if (stagedAsync) await engine.initializeAsync(evaluateAsync);
				const setWanted = async (value: string) => {
					if (stagedAsync)
						await engine.setValueAsync("/data/wanted", value, evaluateAsync);
					else engine.setValue("/data/wanted", value);
				};
				expect(engine.getState("/data/held_count").value).toBe("1");
				expect(engine.getRepeatCount("/data/visits")).toBe(1);
				await setWanted("3");
				expect(engine.getState("/data/held_count").value).toBe("3");
				expect(engine.getRepeatCount("/data/visits")).toBe(3);
				await setWanted("-2");
				expect(engine.getState("/data/held_count").value).toBe("-2");
				expect(engine.getRepeatCount("/data/visits")).toBe(3);
			},
		);

		it("updates the worker when a hidden type changes without changing its text", async () => {
			const input = dTree([
				{ id: "n", kind: "int", default_value: "1" },
				{
					id: "derived",
					kind: "hidden",
					calculate: "if(#form/n = 1, true(), 'true')",
				},
				{
					id: "members",
					kind: "repeat",
					repeat_mode: "count_bound",
					repeat_count: "#form/derived",
					children: [],
				},
			]);
			const engine = new FormEngine(
				input,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				{ stagedAsync: true },
			);
			const { evaluateAsync, runtime } = fixedWorldEvaluator(
				engine,
				"hidden-type-change",
			);
			try {
				await engine.initializeAsync(evaluateAsync);
				expect(engine.getRepeatCount("/data/members")).toBe(1);
				await expect(
					engine.setValueAsync("/data/n", "2", evaluateAsync),
				).rejects.toThrow(/exact base-10 integer/);
			} finally {
				runtime.dispose();
			}
		});

		it("retains xsd:int coercion for a hoisted non-path repeat count", async () => {
			const input = dTree([
				{
					id: "members",
					kind: "repeat",
					repeat_mode: "count_bound",
					repeat_count: "2.5",
					children: [],
				},
			]);
			const syncEngine = new FormEngine(input);
			expect(syncEngine.getRepeatCount("/data/members")).toBe(2);

			const asyncEngine = new FormEngine(
				input,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				{ stagedAsync: true },
			);
			const { evaluateAsync, runtime } = fixedWorldEvaluator(
				asyncEngine,
				"hoisted-repeat-count-cast",
			);

			try {
				await asyncEngine.initializeAsync(evaluateAsync);
				expect(asyncEngine.getRepeatCount("/data/members")).toBe(2);
			} finally {
				runtime.dispose();
			}
		});

		it.each([
			["number('')", 0],
			["true()", 1],
			["false()", 0],
			["'٣'", 3],
		] as const)(
			"matches calculated xsd:int coercion for hoisted %s",
			async (source, expected) => {
				const input = dTree([
					{
						id: "members",
						kind: "repeat",
						repeat_mode: "count_bound",
						repeat_count: source,
						children: [],
					},
				]);
				const syncEngine = new FormEngine(input);
				expect(syncEngine.getRepeatCount("/data/members")).toBe(expected);

				const asyncEngine = new FormEngine(
					input,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					{ stagedAsync: true },
				);
				const { evaluateAsync, runtime } = fixedWorldEvaluator(
					asyncEngine,
					`hoisted-repeat-count-${expected}`,
				);
				try {
					await asyncEngine.initializeAsync(evaluateAsync);
					expect(asyncEngine.getRepeatCount("/data/members")).toBe(expected);
				} finally {
					runtime.dispose();
				}
			},
		);

		it("reads a direct integer single select by the lexical rule", () => {
			const engine = new FormEngine(
				dTree([
					{
						id: "pick",
						kind: "single_select",
						label: proseText("How many"),
						optionsSource: inlineOptions("count-pick", [
							["+2", "Two"],
							["007", "Seven"],
						]),
					},
					{
						id: "members",
						kind: "repeat",
						repeat_mode: "count_bound",
						repeat_count: "#form/pick",
						children: [{ id: "note", kind: "text" }],
					},
				]),
			);
			expect(engine.getRepeatCount("/data/members")).toBe(0);
			engine.setValue("/data/pick", "+2");
			expect(engine.getRepeatCount("/data/members")).toBe(2);
			engine.setValue("/data/pick", "007");
			expect(engine.getRepeatCount("/data/members")).toBe(7);
		});

		it("reads a direct Hidden Value calculated as a whole number by the lexical rule", () => {
			// Named directly, the node's text is cast as `IntegerData.cast`
			// casts it, which refuses a number outside Java's int. Through the
			// `xsd:int` carrier, Java's narrowing would clamp it to no rows.
			const input = dTree([
				{ id: "n", kind: "hidden", calculate: "-2147483647 - 2" },
				{
					id: "members",
					kind: "repeat",
					repeat_mode: "count_bound",
					repeat_count: "#form/n",
					children: [{ id: "note", kind: "text" }],
				},
			]);
			expect(() => new FormEngine(input)).toThrow(/A direct repeat count/);
			const counted = new FormEngine(
				dTree([
					{ id: "n", kind: "hidden", calculate: "1 + 2" },
					{
						id: "members",
						kind: "repeat",
						repeat_mode: "count_bound",
						repeat_count: "#form/n",
						children: [{ id: "note", kind: "text" }],
					},
				]),
			);
			expect(counted.getRepeatCount("/data/members")).toBe(3);
		});

		it("rejects a non-integer string stored through a hoisted xsd:int node", async () => {
			const input = dTree([
				{
					id: "members",
					kind: "repeat",
					repeat_mode: "count_bound",
					repeat_count: "'2.5'",
					children: [],
				},
			]);
			expect(() => new FormEngine(input)).toThrow(/exact base-10 integer/);

			const asyncEngine = new FormEngine(
				input,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				{ stagedAsync: true },
			);
			const { evaluateAsync, runtime } = fixedWorldEvaluator(
				asyncEngine,
				"hoisted-repeat-count-string-rejection",
			);
			try {
				await expect(
					asyncEngine.initializeAsync(evaluateAsync),
				).rejects.toThrow(/exact base-10 integer/);
			} finally {
				runtime.dispose();
			}
		});

		it.each(["earlier", "later", "standalone", "triggered"] as const)(
			"follows a query that reads an answer, with %s initialization",
			async (ordering) => {
				const zone: DField = {
					id: "zone",
					kind:
						ordering === "standalone" || ordering === "triggered"
							? "hidden"
							: "text",
					...(ordering === "standalone"
						? { calculate: "'north'" }
						: ordering === "triggered"
							? { calculate: "#form/seed" }
							: { default_value: "'north'" }),
				};
				const rows: DField = {
					id: "assets",
					kind: "repeat",
					repeat_mode: "query_bound",
					data_source: {
						ids_query: "if(#form/zone = 'north', 'pump tap', '')",
					},
					children: [
						{ id: "row_id", kind: "hidden", calculate: "current()/../@id" },
					],
				};
				const input = dTree(
					ordering === "later"
						? [rows, zone]
						: ordering === "triggered"
							? [
									{ id: "seed", kind: "text", default_value: "'north'" },
									zone,
									rows,
								]
							: [zone, rows],
				);
				// The query reads an answer, so the repeat takes the count
				// placement and its rows follow the query whatever order the
				// form initializes in.
				const count = 2;
				for (const stagedAsync of [false, true]) {
					const engine = new FormEngine(
						input,
						undefined,
						undefined,
						undefined,
						undefined,
						undefined,
						{ stagedAsync },
					);
					const { evaluateAsync, runtime } = fixedWorldEvaluator(
						engine,
						`query-actions-${ordering}-${stagedAsync}`,
					);
					try {
						if (stagedAsync) await engine.initializeAsync(evaluateAsync);
						expect(engine.getRepeatCount("/data/assets")).toBe(count);
						expect(engine.getState("/data/zone").value).toBe("north");
						if (count > 0)
							expect(engine.getState("/data/assets[1]/row_id").value).toBe(
								"tap",
							);
						if (ordering === "earlier" && !stagedAsync) {
							engine.setValue("/data/zone", "south");
							expect(engine.getRepeatCount("/data/assets")).toBe(2);
							engine.reset();
							expect(engine.getState("/data/zone").value).toBe("north");
							expect(engine.getRepeatCount("/data/assets")).toBe(2);
							engine.updateSchema(input);
							expect(engine.getState("/data/assets[1]/row_id").value).toBe(
								"tap",
							);
						}
					} finally {
						runtime.dispose();
					}
				}
			},
		);

		it.each([false, true])(
			"applies relevance cascades before initial and inserted snapshots (worker: %s)",
			async (stagedAsync) => {
				const input = dTree([
					{ id: "enabled", kind: "text", default_value: "'no'" },
					{
						id: "visits",
						kind: "repeat",
						children: [
							{
								id: "details",
								kind: "group",
								relevant: "#form/visits/gate = 'yes'",
								children: [
									{ id: "zone", kind: "text", default_value: "'north'" },
								],
							},
							{
								id: "derived",
								kind: "hidden",
								calculate: "string(#form/visits/details/zone)",
							},
							{
								id: "gate",
								kind: "hidden",
								default_value: "#form/enabled",
							},
							{
								id: "assets",
								kind: "repeat",
								repeat_mode: "query_bound",
								data_source: {
									ids_query:
										"if(#form/visits/derived = 'north', 'pump tap', '')",
								},
								children: [{ id: "note", kind: "text" }],
							},
						],
					},
				]);
				const engine = new FormEngine(
					input,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					{ stagedAsync },
				);
				const { evaluateAsync, runtime } = fixedWorldEvaluator(
					engine,
					`initialization-relevance-${stagedAsync}`,
				);
				try {
					if (stagedAsync) {
						await engine.initializeAsync(evaluateAsync);
						await engine.addRepeatAsync("/data/visits", evaluateAsync);
					} else engine.addRepeat("/data/visits");
					expect(engine.getRepeatCount("/data/visits[0]/assets")).toBe(0);
					if (stagedAsync) {
						await engine.setValueAsync("/data/enabled", "yes", evaluateAsync);
						await engine.addRepeatAsync("/data/visits", evaluateAsync);
					} else {
						engine.setValue("/data/enabled", "yes");
						engine.addRepeat("/data/visits");
					}
					expect(engine.getRepeatCount("/data/visits[0]/assets")).toBe(0);
					expect(engine.getRepeatCount("/data/visits[1]/assets")).toBe(2);
					expect(engine.getState("/data/visits[0]/derived").value).toBe("");
					expect(engine.getState("/data/visits[1]/derived").value).toBe(
						"north",
					);
				} finally {
					runtime.dispose();
				}
			},
		);

		it.each([false, true])(
			"initializes only the new outer row and its bound descendants (worker: %s)",
			async (stagedAsync) => {
				const input = dTree([
					{ id: "zone", kind: "text", default_value: "'north'" },
					{
						id: "visits",
						kind: "repeat",
						children: [
							{ id: "zone", kind: "text", default_value: "#form/zone" },
							{
								id: "assets",
								kind: "repeat",
								repeat_mode: "query_bound",
								data_source: {
									ids_query:
										"if(#form/visits/zone = 'north', 'pump tap', 'tank')",
								},
								children: [
									{
										id: "row_id",
										kind: "hidden",
										calculate: "current()/../@id",
									},
									{ id: "note", kind: "text" },
								],
							},
						],
					},
				]);
				const engine = new FormEngine(
					input,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					{ stagedAsync },
				);
				const { evaluateAsync, runtime } = fixedWorldEvaluator(
					engine,
					`insert-bound-${stagedAsync}`,
				);
				try {
					if (stagedAsync) {
						await engine.initializeAsync(evaluateAsync);
						await engine.addRepeatAsync("/data/visits", evaluateAsync);
					} else engine.addRepeat("/data/visits");
					expect(engine.getRepeatCount("/data/visits[0]/assets")).toBe(2);
					if (stagedAsync) {
						await engine.setValueAsync(
							"/data/visits[0]/assets[1]/note",
							"Retain this answer",
							evaluateAsync,
						);
						await engine.setValueAsync("/data/zone", "south", evaluateAsync);
						await engine.addRepeatAsync("/data/visits", evaluateAsync);
					} else {
						engine.setValue(
							"/data/visits[0]/assets[1]/note",
							"Retain this answer",
						);
						engine.setValue("/data/zone", "south");
						engine.addRepeat("/data/visits");
					}
					expect(engine.getRepeatCount("/data/visits[0]/assets")).toBe(2);
					expect(
						engine.getState("/data/visits[0]/assets[1]/row_id").value,
					).toBe("tap");
					expect(engine.getState("/data/visits[0]/assets[1]/note").value).toBe(
						"Retain this answer",
					);
					expect(engine.getRepeatCount("/data/visits[1]/assets")).toBe(1);
					expect(
						engine.getState("/data/visits[1]/assets[0]/row_id").value,
					).toBe("tank");
				} finally {
					runtime.dispose();
				}
			},
		);

		it.each(
			[false, true].flatMap((stagedAsync) =>
				[false, true].map((raw) => ({ stagedAsync, raw })),
			),
		)(
			"initializes nested snapshots with their outer identity (worker: $stagedAsync, raw: $raw)",
			async ({ stagedAsync, raw }) => {
				const input = dTree([
					{
						id: "assets",
						kind: "repeat",
						repeat_mode: "query_bound",
						data_source: { ids_query: "'pump tap'" },
						children: [
							{
								id: "row_id",
								kind: "hidden",
								calculate: "current()/../@id",
							},
							{
								id: "tasks",
								kind: "repeat",
								repeat_mode: "query_bound",
								data_source: {
									ids_query: raw
										? "if(current()/../../@id = 'pump', concat(current()/../../@id, '_task'), '')"
										: "if(#form/assets/row_id = 'pump', concat(#form/assets/row_id, '_task'), '')",
								},
								children: [
									{
										id: "task_id",
										kind: "hidden",
										calculate: "current()/../@id",
									},
								],
							},
							{
								id: "details",
								kind: "group",
								children: [
									{
										id: "checks",
										kind: "repeat",
										repeat_mode: "count_bound",
										repeat_count: raw
											? "if(current()/../../@id = 'pump', 2, 0)"
											: "if(#form/assets/row_id = 'pump', 2, 0)",
										children: [{ id: "note", kind: "text" }],
									},
								],
							},
						],
					},
				]);
				const engine = new FormEngine(
					input,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					{ stagedAsync },
				);
				const { evaluateAsync, runtime } = fixedWorldEvaluator(
					engine,
					`nested-identity-${stagedAsync}`,
				);
				try {
					if (stagedAsync) await engine.initializeAsync(evaluateAsync);
					expect(
						engine.getState("/data/assets[0]/tasks[0]/task_id").value,
					).toBe("pump_task");
					expect(engine.getRepeatCount("/data/assets[1]/tasks")).toBe(0);
					expect(engine.getRepeatCount("/data/assets[0]/details/checks")).toBe(
						2,
					);
					expect(engine.getRepeatCount("/data/assets[1]/details/checks")).toBe(
						0,
					);
					expect(engine.getState("/data/assets[1]/row_id").value).toBe("tap");
				} finally {
					runtime.dispose();
				}
			},
		);

		it("uses DataUtil space splitting for scalar query-bound repeat ids", async () => {
			const input = dTree([
				{
					id: "leading",
					kind: "repeat",
					repeat_mode: "query_bound",
					data_source: { ids_query: "' alpha'" },
					children: [],
				},
				{
					id: "tabbed",
					kind: "repeat",
					repeat_mode: "query_bound",
					data_source: { ids_query: "'alpha\tbeta'" },
					children: [],
				},
			]);
			const syncEngine = new FormEngine(input);
			expect(syncEngine.getRepeatCount("/data/leading")).toBe(2);
			expect(syncEngine.getRepeatCount("/data/tabbed")).toBe(1);

			const asyncEngine = new FormEngine(
				input,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				{ stagedAsync: true },
			);
			const runtime = ownedRuntime({
				workerFactory: createInProcessXPathWorkerFactory(),
			});
			const world = asyncEngine.createWorkerWorld("scalar-query-bound-ids");
			const evaluateAsync = (async (
				source: string,
				path: string,
				resultMode: "scalar" | "nodeset-values-or-scalar" = "scalar",
				stateOverrides?: Parameters<FormEngineAsyncEvaluator>[3],
			) => {
				const result = await runtime.request({
					dayNumberEpoch: "device-zone",
					entryKey: ENTRY_KEY,
					revision: 0,
					profile: "form",
					source,
					resultMode,
					instances: asyncEngine.workerInstances(path, world, stateOverrides),
				});
				if (!result.ok) throw new Error(result.error.code);
				if (result.nodesetValues !== undefined) {
					return {
						kind: "nodeset-values" as const,
						values: result.nodesetValues,
					};
				}
				return deserializeXPathWorkerValue(result.value);
			}) as FormEngineAsyncEvaluator;

			await asyncEngine.initializeAsync(evaluateAsync);
			expect(asyncEngine.getRepeatCount("/data/leading")).toBe(2);
			expect(asyncEngine.getRepeatCount("/data/tabbed")).toBe(1);
			runtime.dispose();
		});

		it("reinitializes the worker world when a bound repeat materializes zero rows", async () => {
			const engine = new FormEngine(
				dTree([
					{
						id: "members",
						kind: "repeat",
						repeat_mode: "count_bound",
						repeat_count: "0",
						children: [{ id: "name", kind: "text" }],
					},
					{
						id: "observed_count",
						kind: "text",
						default_value: "count(/data/members)",
					},
				]),
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				{ stagedAsync: true },
			);
			const runtime = ownedRuntime({
				workerFactory: createInProcessXPathWorkerFactory(),
			});
			const world = engine.createWorkerWorld("zero-bound-repeat");
			const evaluateAsync = (async (
				source: string,
				path: string,
				resultMode: "scalar" | "nodeset-values-or-scalar" = "scalar",
				stateOverrides?: Parameters<FormEngineAsyncEvaluator>[3],
			) => {
				const result = await runtime.request({
					dayNumberEpoch: "device-zone",
					entryKey: ENTRY_KEY,
					revision: 0,
					profile: "form",
					source,
					resultMode,
					instances: engine.workerInstances(path, world, stateOverrides),
				});
				if (!result.ok) throw new Error(result.error.code);
				if (result.nodesetValues !== undefined) {
					return {
						kind: "nodeset-values" as const,
						values: result.nodesetValues,
					};
				}
				return deserializeXPathWorkerValue(result.value);
			}) as FormEngineAsyncEvaluator;

			await engine.initializeAsync(evaluateAsync);

			expect(engine.getRepeatCount("/data/members")).toBe(0);
			expect(engine.getState("/data/observed_count").value).toBe("0");
			runtime.dispose();
		});

		it("materializes a query-bound repeat from the device-scoped casedb nodeset", () => {
			const input = dTree(
				[
					{
						id: "patients",
						kind: "repeat",
						repeat_mode: "query_bound",
						data_source: {
							ids_query:
								"instance('casedb')/casedb/case[@case_type='patient']/@case_id",
						},
						children: [
							{ id: "note", kind: "text" },
							{
								id: "selected_id",
								kind: "hidden",
								calculate: "current()/../@id",
							},
							{
								id: "selected_index",
								kind: "hidden",
								calculate: "current()/../@index",
							},
						],
					},
				],
				"registration",
				[patientFixtureType],
			);
			const caseRow = (caseId: string) => ({
				case_id: caseId,
				app_id: "app-1",
				case_type: "patient",
				owner_id: "worker-1",
				status: "open",
				opened_on: null,
				modified_on: null,
				closed_on: null,
				case_name: caseId,
				external_id: null,
				parent_case_id: null,
				properties: {},
			});
			const engine = new FormEngine(input, undefined, undefined, null, null, {
				rows: [caseRow("patient-1"), caseRow("patient-2")],
				indices: [],
			});

			expect(engine.getRepeatCount("/data/patients")).toBe(2);
			expect(engine.getState("/data/patients").repeatCount).toBe(2);
			expect(engine.getState("/data/patients[1]/note").path).toBe(
				"/data/patients[1]/note",
			);
			expect(engine.getState("/data/patients[0]/selected_id").value).toBe(
				"patient-1",
			);
			expect(engine.getState("/data/patients[1]/selected_id").value).toBe(
				"patient-2",
			);
			expect(engine.getState("/data/patients[0]/selected_index").value).toBe(
				"0",
			);
			expect(engine.getState("/data/patients[1]/selected_index").value).toBe(
				"1",
			);
		});

		it("preserves query-bound ids through the async worker boundary", async () => {
			const input = dTree(
				[
					{
						id: "patients",
						kind: "repeat",
						repeat_mode: "query_bound",
						data_source: {
							ids_query:
								"instance('casedb')/casedb/case[@case_type='patient']/@case_id",
						},
						children: [
							{
								id: "selected_id",
								kind: "hidden",
								calculate: "current()/../@id",
							},
						],
					},
				],
				"registration",
				[patientFixtureType],
			);
			const engine = new FormEngine(
				input,
				undefined,
				undefined,
				null,
				null,
				{
					rows: [
						{
							case_id: "patient-1",
							app_id: "app-1",
							case_type: "patient",
							owner_id: "worker-1",
							status: "open",
							opened_on: null,
							modified_on: null,
							closed_on: null,
							case_name: "Patient",
							external_id: null,
							parent_case_id: null,
							properties: {},
						},
					],
					indices: [],
				},
				{ stagedAsync: true },
			);
			const runtime = ownedRuntime({
				workerFactory: createInProcessXPathWorkerFactory(),
			});
			const world = engine.createWorkerWorld("query-bound-ids");
			const evaluateAsync = (async (
				source: string,
				path: string,
				resultMode: "scalar" | "nodeset-values-or-scalar" = "scalar",
				stateOverrides?: Parameters<FormEngineAsyncEvaluator>[3],
			) => {
				const result = await runtime.request({
					dayNumberEpoch: "device-zone",
					entryKey: ENTRY_KEY,
					revision: 0,
					profile: "form",
					source,
					resultMode,
					instances: engine.workerInstances(path, world, stateOverrides),
				});
				if (!result.ok) throw new Error(result.error.code);
				if (result.nodesetValues !== undefined) {
					return {
						kind: "nodeset-values" as const,
						values: result.nodesetValues,
					};
				}
				return deserializeXPathWorkerValue(result.value);
			}) as FormEngineAsyncEvaluator;

			await engine.initializeAsync(evaluateAsync);

			expect(engine.getState("/data/patients[0]/selected_id").value).toBe(
				"patient-1",
			);
			runtime.dispose();
		});

		it("keeps the public count and rendered state at each exact lifecycle count", () => {
			const engine = new FormEngine(
				dTree([
					{
						id: "members",
						kind: "repeat",
						children: [{ id: "name", kind: "text" }],
					},
				]),
			);
			const counts = () => [
				engine.getState("/data/members").repeatCount,
				engine.getRepeatCount("/data/members"),
			];
			expect(counts()).toEqual([0, 0]);
			engine.addRepeat("/data/members");
			engine.addRepeat("/data/members");
			engine.addRepeat("/data/members");
			expect(counts()).toEqual([3, 3]);
			engine.setValue("/data/members[1]/name", "Bob");
			expect(counts()).toEqual([3, 3]);
			engine.removeRepeat("/data/members", 0);
			expect(counts()).toEqual([2, 2]);
			expect(engine.getState("/data/members[0]/name").value).toBe("Bob");
			engine.reset();
			expect(counts()).toEqual([0, 0]);
			expect(engine.getState("/data/members[0]/name").value).toBe("");
		});
	});

	describe("repeat-instance references", () => {
		// The prod-incident shape: a hidden case_name inside a repeat
		// calculates from a typed sibling, and both fields author a child
		// case. The typed value must reach the child case's name.
		const ordersFixture = (): FormEngineInput =>
			dTree(
				[
					{
						id: "patient_name",
						kind: "hidden",
						default_value: "'Patient'",
						caseWrite: { caseType: "patient", property: "case_name" },
					},
					{
						id: "orders",
						kind: "repeat",
						label: proseText("Orders"),
						children: [
							{
								id: "medication_name",
								kind: "text",
								label: proseText("Medication"),
								caseWrite: {
									caseType: "medication_order",
									property: "medication_name",
								},
							},
							{
								id: "case_name",
								kind: "hidden",
								calculate:
									"coalesce(#form/orders/medication_name, 'Medication order')",
								caseWrite: {
									caseType: "medication_order",
									property: "case_name",
								},
							},
						],
					},
				],
				"registration",
				[
					{
						name: "patient",
						properties: [
							{ name: "case_name", label: proseText("Patient name") },
						],
					},
					{
						name: "medication_order",
						parent_type: "patient",
						properties: [
							{ name: "case_name", label: proseText("Medication") },
							{ name: "medication_name", label: proseText("Medication") },
						],
					},
				],
				"patient",
			);

		it("a calculate inside a repeat reads its typed sibling", () => {
			const engine = new FormEngine(ordersFixture(), "patient");
			engine.addRepeat("/data/orders");

			// Fallback arm computes at init…
			expect(engine.getState("/data/orders[0]/case_name").value).toBe(
				"Medication order",
			);

			// …and the typed value re-fires the calc in the same instance.
			engine.setValue("/data/orders[0]/medication_name", "Hydrangea");
			expect(engine.getState("/data/orders[0]/case_name").value).toBe(
				"Hydrangea",
			);
		});

		it("the typed value reaches the child create's name at submit", () => {
			const engine = new FormEngine(ordersFixture(), "patient");
			engine.addRepeat("/data/orders");
			engine.setValue("/data/orders[0]/medication_name", "Hydrangea");

			const mutation = engine.computeSubmissionMutation({
				entryKey: ENTRY_KEY,
			});
			expect(rowAnswers(mutation, "orders", "case_name")).toEqual([
				"Hydrangea",
			]);
		});

		it("each instance's calc evaluates against its own values", () => {
			const engine = new FormEngine(ordersFixture(), "patient");
			engine.addRepeat("/data/orders");
			engine.setValue("/data/orders[0]/medication_name", "Hydrangea");
			engine.addRepeat("/data/orders");
			engine.setValue("/data/orders[1]/medication_name", "Aspirin");

			expect(engine.getState("/data/orders[0]/case_name").value).toBe(
				"Hydrangea",
			);
			expect(engine.getState("/data/orders[1]/case_name").value).toBe(
				"Aspirin",
			);

			const mutation = engine.computeSubmissionMutation({
				entryKey: ENTRY_KEY,
			});
			expect(rowAnswers(mutation, "orders", "case_name")).toEqual([
				"Hydrangea",
				"Aspirin",
			]);
		});

		it("a new instance's calc evaluates immediately on addRepeat", () => {
			const engine = new FormEngine(ordersFixture(), "patient");
			engine.addRepeat("/data/orders");
			engine.addRepeat("/data/orders");

			expect(engine.getState("/data/orders[1]/case_name").value).toBe(
				"Medication order",
			);
		});

		it("relevance inside a repeat toggles per instance", () => {
			const input = dTree([
				{
					id: "orders",
					kind: "repeat",
					children: [
						{ id: "flag", kind: "text", label: proseText("Flag") },
						{
							id: "details",
							kind: "text",
							label: proseText("Details"),
							relevant: "#form/orders/flag = 'yes'",
						},
					],
				},
			]);
			const engine = new FormEngine(input);
			engine.addRepeat("/data/orders");
			engine.addRepeat("/data/orders");

			engine.setValue("/data/orders[1]/flag", "yes");
			expect(engine.getState("/data/orders[0]/details").visible).toBe(false);
			expect(engine.getState("/data/orders[1]/details").visible).toBe(true);
		});

		it("validation inside a repeat judges per instance", () => {
			const input = dTree([
				{
					id: "orders",
					kind: "repeat",
					children: [
						{
							id: "qty",
							kind: "text",
							label: proseText("Qty"),
							validate: ". != 'bad'",
							validate_msg: proseText("No bad values"),
						},
					],
				},
			]);
			const engine = new FormEngine(input);
			engine.addRepeat("/data/orders");
			engine.addRepeat("/data/orders");

			engine.setValue("/data/orders[0]/qty", "good");
			engine.setValue("/data/orders[1]/qty", "bad");
			expect(engine.getState("/data/orders[0]/qty").valid).toBe(true);
			expect(engine.getState("/data/orders[1]/qty").valid).toBe(false);
		});

		it("bare-hashtag labels resolve per instance", () => {
			const input = dTree([
				{
					id: "orders",
					kind: "repeat",
					children: [
						{
							id: "medication_name",
							kind: "text",
							label: proseText("Medication"),
						},
						{
							id: "confirm",
							kind: "text",
							label: prose(
								{ kind: "text", text: "Confirm " },
								{
									kind: "field-ref",
									uuid: testUuid("form.orders.medication_name"),
								},
							),
						},
					],
				},
			]);
			const engine = new FormEngine(input);
			engine.addRepeat("/data/orders");
			engine.addRepeat("/data/orders");
			engine.setValue("/data/orders[0]/medication_name", "Hydrangea");
			engine.setValue("/data/orders[1]/medication_name", "Aspirin");

			expect(engine.getState("/data/orders[0]/confirm").resolvedLabel).toBe(
				"Confirm Hydrangea",
			);
			expect(engine.getState("/data/orders[1]/confirm").resolvedLabel).toBe(
				"Confirm Aspirin",
			);
		});

		it("a reference to a field outside the repeat fans out to every instance", () => {
			const input = dTree([
				{ id: "prefix", kind: "text", label: proseText("Prefix") },
				{
					id: "orders",
					kind: "repeat",
					children: [
						{
							id: "tag",
							kind: "hidden",
							calculate: "concat(#form/prefix, '-', position())",
						},
					],
				},
			]);
			const engine = new FormEngine(input);
			engine.addRepeat("/data/orders");
			engine.addRepeat("/data/orders");

			engine.setValue("/data/prefix", "RX");
			expect(engine.getState("/data/orders[0]/tag").value).toBe("RX-0");
			expect(engine.getState("/data/orders[1]/tag").value).toBe("RX-0");
		});

		it("position() on calculated repeat children stays at final-node zero", () => {
			const input = dTree([
				{
					id: "orders",
					kind: "repeat",
					children: [{ id: "idx", kind: "hidden", calculate: "position()" }],
				},
			]);
			const engine = new FormEngine(input);
			engine.addRepeat("/data/orders");
			engine.addRepeat("/data/orders");
			engine.addRepeat("/data/orders");
			expect(engine.getState("/data/orders[2]/idx").value).toBe("0");

			engine.removeRepeat("/data/orders", 0);
			expect(engine.getState("/data/orders[0]/idx").value).toBe("0");
			expect(engine.getState("/data/orders[1]/idx").value).toBe("0");
		});

		it("default_value applies to a new instance against its own context", () => {
			const input = dTree([
				{
					id: "orders",
					kind: "repeat",
					children: [
						{
							id: "stamp",
							kind: "text",
							label: proseText("Stamp"),
							default_value: "concat('entry-', position())",
						},
					],
				},
			]);
			const engine = new FormEngine(input);
			engine.addRepeat("/data/orders");
			expect(engine.getState("/data/orders[0]/stamp").value).toBe("entry-0");

			engine.addRepeat("/data/orders");
			expect(engine.getState("/data/orders[1]/stamp").value).toBe("entry-0");
		});

		it("group visibility inside a repeat is per-instance", () => {
			const input = dTree([
				{
					id: "orders",
					kind: "repeat",
					children: [
						{ id: "flag", kind: "text", label: proseText("Flag") },
						{
							id: "extras",
							kind: "group",
							label: proseText("Extras"),
							relevant: "#form/orders/flag = 'yes'",
							children: [
								{ id: "note", kind: "text", label: proseText("Note") },
							],
						},
					],
				},
			]);
			const engine = new FormEngine(input);
			engine.addRepeat("/data/orders");
			engine.addRepeat("/data/orders");
			engine.setValue("/data/orders[1]/flag", "yes");

			expect(engine.getState("/data/orders[0]/extras").visible).toBe(false);
			expect(engine.getState("/data/orders[1]/extras").visible).toBe(true);
		});

		it("a repeat with no leaf descendants still lives — expressions evaluate and Add works", () => {
			// Instance counts are tracked explicitly, never derived from which
			// value keys exist — a repeat whose children are all structural
			// (a common mid-authoring state) must not report zero instances.
			const input = dTree([
				{ id: "show", kind: "text", label: proseText("Show?") },
				{
					id: "section",
					kind: "repeat",
					children: [
						{
							id: "grp",
							kind: "group",
							label: proseText("Extras"),
							relevant: "#form/show = 'yes'",
							children: [],
						},
					],
				},
			]);
			const engine = new FormEngine(input);
			engine.addRepeat("/data/section");

			expect(engine.getRepeatCount("/data/section")).toBe(1);
			expect(engine.getState("/data/section").repeatCount).toBe(1);
			expect(engine.getState("/data/section[0]/grp").visible).toBe(false);

			engine.setValue("/data/show", "yes");
			expect(engine.getState("/data/section[0]/grp").visible).toBe(true);

			expect(engine.addRepeat("/data/section")).toBe(1);
			expect(engine.getRepeatCount("/data/section")).toBe(2);
			expect(engine.getState("/data/section[1]/grp").visible).toBe(true);
		});

		it("a new outer instance seeds the authored template shape, not [0]'s live shape", () => {
			const input = dTree([
				{
					id: "households",
					kind: "repeat",
					children: [
						{
							id: "members",
							kind: "repeat",
							children: [
								{ id: "first", kind: "text", label: proseText("First") },
							],
						},
					],
				},
			]);
			const engine = new FormEngine(input);
			engine.addRepeat("/data/households");
			engine.addRepeat("/data/households[0]/members");
			engine.addRepeat("/data/households[0]/members");
			expect(engine.getRepeatCount("/data/households[0]/members")).toBe(2);

			engine.addRepeat("/data/households");
			expect(engine.getRepeatCount("/data/households[1]/members")).toBe(0);
			expect(engine.getState("/data/households[1]/members").repeatCount).toBe(
				0,
			);
			// The grown instance keeps its own shape.
			expect(engine.getRepeatCount("/data/households[0]/members")).toBe(2);
		});

		it("position() on repeat children uses the final node multiplicity", () => {
			const input = dTree([
				{
					id: "orders",
					kind: "repeat",
					children: [
						{
							id: "final_note",
							kind: "text",
							label: proseText("Note"),
							relevant: "position() = 0",
						},
					],
				},
			]);
			const engine = new FormEngine(input);
			engine.addRepeat("/data/orders");
			expect(engine.getState("/data/orders[0]/final_note").visible).toBe(true);

			engine.addRepeat("/data/orders");
			expect(engine.getState("/data/orders[1]/final_note").visible).toBe(true);
			engine.addRepeat("/data/orders");
			expect(engine.getState("/data/orders[2]/final_note").visible).toBe(true);

			engine.removeRepeat("/data/orders", 0);
			expect(engine.getState("/data/orders[0]/final_note").visible).toBe(true);
			expect(engine.getState("/data/orders[1]/final_note").visible).toBe(true);
		});

		it("reevaluateDefault leaves a touched field's answer in the submission", () => {
			const input = dTree(
				[
					{
						id: "case_name",
						kind: "hidden",
						default_value: "'Patient'",
						caseWrite: { caseType: "patient", property: "case_name" },
					},
					{
						id: "note",
						kind: "text",
						label: proseText("Note"),
						default_value: "'draft'",
						caseWrite: { caseType: "patient", property: "note" },
					},
				],
				"registration",
				[
					{
						name: "patient",
						properties: [
							{ name: "case_name", label: proseText("Name") },
							{ name: "note", label: proseText("Note") },
						],
					},
				],
				"patient",
			);
			const engine = new FormEngine(input, "patient");
			engine.setValue("/data/note", "Alice's note");
			engine.touch("/data/note");

			const field = Object.values(input.fields).find((f) => f.id === "note");
			if (!field) throw new Error("fixture field missing");
			engine.reevaluateDefault("/data/note", field);

			expect(engine.getState("/data/note").value).toBe("Alice's note");
			const mutation = engine.computeSubmissionMutation({
				entryKey: ENTRY_KEY,
			});
			expect(submittedAnswer(mutation, "note")).toBe("Alice's note");
		});

		it("renaming a referenced repeat answer refreshes the worker structure without losing values", async () => {
			const input = dTree([
				{
					id: "orders",
					kind: "repeat",
					children: [
						{
							id: "name",
							kind: "text",
							hint: prose({
								kind: "field-ref",
								uuid: testUuid("form.orders.name"),
							}),
						},
					],
				},
			]);
			const engine = new FormEngine(input);
			engine.addRepeat("/data/orders");
			engine.addRepeat("/data/orders");
			const { evaluateAsync } = fixedWorldEvaluator(engine, "rename-prose");
			await engine.setValueAsync(
				"/data/orders[0]/name",
				"Hydrangea",
				evaluateAsync,
			);
			await engine.setValueAsync(
				"/data/orders[1]/name",
				"Aspirin",
				evaluateAsync,
			);
			expect(engine.getState("/data/orders[0]/name").resolvedHint).toBe(
				"Hydrangea",
			);
			expect(engine.getState("/data/orders[1]/name").resolvedHint).toBe(
				"Aspirin",
			);
			const fieldUuid = testUuid("form.orders.name");
			const renamed: FormEngineInput = {
				...input,
				fields: {
					...input.fields,
					[fieldUuid]: { ...input.fields[fieldUuid], id: "medication" },
				},
			};
			engine.renamePaths([
				{
					oldPath: "/data/orders[0]/name",
					newPath: "/data/orders[0]/medication",
				},
			]);
			engine.rebuildDag(renamed);
			await engine.settleAsync(evaluateAsync);
			expect(engine.getRepeatCount("/data/orders")).toBe(2);
			expect(engine.getState("/data/orders[0]/medication")).toMatchObject({
				value: "Hydrangea",
				resolvedHint: "Hydrangea",
			});
			expect(engine.getState("/data/orders[1]/medication")).toMatchObject({
				value: "Aspirin",
				resolvedHint: "Aspirin",
			});
		});

		it("renamePaths moves every live instance's value and state", () => {
			const input = dTree([
				{
					id: "orders",
					kind: "repeat",
					children: [{ id: "name", kind: "text", label: proseText("Name") }],
				},
			]);
			const engine = new FormEngine(input);
			engine.addRepeat("/data/orders");
			engine.addRepeat("/data/orders");
			engine.setValue("/data/orders[0]/name", "Hydrangea");
			engine.setValue("/data/orders[1]/name", "Aspirin");

			engine.renamePaths([
				{ oldPath: "/data/orders[0]/name", newPath: "/data/orders[0]/med" },
			]);

			expect(engine.getState("/data/orders[0]/med").value).toBe("Hydrangea");
			expect(engine.getState("/data/orders[1]/med").value).toBe("Aspirin");
			expect(engine.getState("/data/orders[0]/name").path).toBe("");
			expect(engine.getState("/data/orders[1]/name").path).toBe("");
		});

		it("renamePaths carries a renamed repeat container's count and children", () => {
			const input = dTree([
				{
					id: "orders",
					kind: "repeat",
					children: [{ id: "name", kind: "text", label: proseText("Name") }],
				},
			]);
			const engine = new FormEngine(input);
			engine.addRepeat("/data/orders");
			engine.addRepeat("/data/orders");
			engine.setValue("/data/orders[1]/name", "Aspirin");

			engine.renamePaths([
				{ oldPath: "/data/orders", newPath: "/data/meds" },
				{ oldPath: "/data/orders[0]/name", newPath: "/data/meds[0]/name" },
			]);

			expect(engine.getRepeatCount("/data/meds")).toBe(2);
			expect(engine.getRepeatCount("/data/orders")).toBe(0);
			expect(engine.getState("/data/meds[1]/name").value).toBe("Aspirin");
		});

		it("renamePaths drops instances a repeat→group collapse leaves homeless", () => {
			const input = dTree([
				{
					id: "c",
					kind: "repeat",
					children: [{ id: "x", kind: "text", label: proseText("X") }],
				},
			]);
			const engine = new FormEngine(input);
			engine.addRepeat("/data/c");
			engine.addRepeat("/data/c");
			engine.setValue("/data/c[0]/x", "keep");
			engine.setValue("/data/c[1]/x", "gone");

			engine.renamePaths([{ oldPath: "/data/c[0]/x", newPath: "/data/c/x" }]);

			expect(engine.getState("/data/c/x").value).toBe("keep");
			expect(engine.getState("/data/c[1]/x").path).toBe("");
		});

		it("a rename deletes the old key — index-free reads can't resurrect it", () => {
			const input = dTree([
				{
					id: "c",
					kind: "group",
					children: [{ id: "x", kind: "text", label: proseText("X") }],
				},
				{ id: "copy", kind: "hidden", calculate: "#form/c/x" },
			]);
			const engine = new FormEngine(input);
			engine.setValue("/data/c/x", "5");
			expect(engine.getState("/data/copy").value).toBe("5");

			// The group→repeat conversion move: /data/c/x → /data/c[0]/x.
			engine.renamePaths([{ oldPath: "/data/c/x", newPath: "/data/c[0]/x" }]);
			engine.evaluatePathsInto(["/data/copy"]);

			// The outside reference reads blank (documented: no nodeset
			// semantics into a repeat) — never the frozen pre-move value.
			expect(engine.getState("/data/copy").value).toBe("");
		});

		it("nested repeats bind to the innermost shared instance", () => {
			const input = dTree([
				{
					id: "households",
					kind: "repeat",
					children: [
						{ id: "surname", kind: "text", label: proseText("Surname") },
						{
							id: "members",
							kind: "repeat",
							children: [
								{ id: "first", kind: "text", label: proseText("First name") },
								{
									id: "full",
									kind: "hidden",
									calculate:
										"concat(#form/households/members/first, ' ', #form/households/surname)",
								},
							],
						},
					],
				},
			]);
			const engine = new FormEngine(input);
			engine.addRepeat("/data/households");
			engine.addRepeat("/data/households");

			engine.addRepeat("/data/households[0]/members");
			engine.addRepeat("/data/households[1]/members");
			engine.setValue("/data/households[0]/surname", "Smith");
			engine.setValue("/data/households[1]/surname", "Jones");
			engine.setValue("/data/households[0]/members[0]/first", "Mary");
			engine.setValue("/data/households[1]/members[0]/first", "Ada");

			expect(engine.getState("/data/households[0]/members[0]/full").value).toBe(
				"Mary Smith",
			);
			expect(engine.getState("/data/households[1]/members[0]/full").value).toBe(
				"Ada Jones",
			);
		});
	});

	// A form saving to the worker's own record, mounted the way the running
	// preview mounts one. The engine's case-write surface is assembled from
	// the input rather than handed the whole document, and it once left the
	// worker-property catalog out — so admission saw a declared destination as
	// undeclared and every such form failed to open at all. The catalog is
	// optional on `BlueprintDoc`, so dropping it again type-checks; these two
	// are what notice.
	describe("the worker's own record", () => {
		const PROPERTY = testUuid("worker-property-visits-done");
		const usercaseInput = (): FormEngineInput =>
			dTree(
				[
					{
						id: "visits",
						kind: "text",
						label: proseText("Visits done"),
						caseWrite: {
							caseType: USERCASE_CASE_TYPE,
							property: "visits_done",
						},
					},
				],
				"survey",
				[],
				undefined,
				{
					userProperties: {
						[PROPERTY]: {
							uuid: PROPERTY,
							slug: "visits_done",
							label: "Visits done",
						},
					},
				},
			);

		it("opens a form whose field saves to a declared worker detail", () => {
			expect(() => new FormEngine(usercaseInput())).not.toThrow();
		});

		it("hands the worker-record update the answer it saves", () => {
			const engine = new FormEngine(usercaseInput());
			engine.setValue("/data/visits", "7");
			const mutation = engine.computeSubmissionMutation({
				entryKey: ENTRY_KEY,
			});
			expect(submittedAnswer(mutation, "visits")).toBe("7");
		});
	});
});

describe("sections on submission", () => {
	it("hands the case operations the answers a section's questions hold", () => {
		const sectionedCaseTypes: CaseType[] = [
			{
				name: "patient",
				properties: [
					{ name: "case_name", label: proseText("Name"), data_type: "text" },
					{ name: "notes", label: proseText("Notes"), data_type: "text" },
				],
			},
		];
		const engine = new FormEngine(
			dTree(
				[
					{
						id: "about",
						kind: "section",
						label: proseText("About"),
						children: [
							{
								id: "case_name",
								kind: "text",
								label: proseText("Name"),
								caseWrite: { caseType: "patient", property: "case_name" },
							},
							{
								id: "notes",
								kind: "text",
								label: proseText("Notes"),
								caseWrite: { caseType: "patient", property: "notes" },
							},
						],
					},
				],
				"registration",
				sectionedCaseTypes,
				"patient",
			),
			"patient",
		);
		engine.setValue("/data/about/case_name", "Ada");
		engine.setValue("/data/about/notes", "first visit");
		const mutation = engine.computeSubmissionMutation({
			entryKey: ENTRY_KEY,
		});
		expect(submittedAnswer(mutation, "about.case_name")).toBe("Ada");
		expect(submittedAnswer(mutation, "about.notes")).toBe("first visit");
	});
});

describe("section entry initializes later rows", () => {
	it.each([false, true])(
		"rereads a pending count when a hidden repeat becomes visible (worker: %s)",
		async (stagedAsync) => {
			const engine = new FormEngine(
				dTree([
					{
						id: "first",
						kind: "section",
						children: [{ id: "n", kind: "int", default_value: "5" }],
					},
					{
						id: "second",
						kind: "section",
						children: [
							{ id: "show", kind: "int", default_value: "0" },
							{
								id: "rows",
								kind: "repeat",
								repeat_mode: "count_bound",
								repeat_count: "#form/first/n",
								relevant: "#form/second/show = 1",
								children: [{ id: "answer", kind: "text" }],
							},
						],
					},
				]),
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				{ stagedAsync },
			);
			const worker = fixedWorldEvaluator(engine, `hidden-count-${stagedAsync}`);
			try {
				if (stagedAsync) await engine.initializeAsync(worker.evaluateAsync);
				const second = engine.sectionScreens()[1];
				if (!second) throw new Error("Missing second page");
				if (stagedAsync) {
					await engine.setValueAsync(
						"/data/first/n",
						"2",
						worker.evaluateAsync,
					);
					await engine.enterSectionAsync(second.uuid, worker.evaluateAsync);
					await engine.setValueAsync(
						"/data/second/show",
						"1",
						worker.evaluateAsync,
					);
					await engine.enterSectionAsync(second.uuid, worker.evaluateAsync);
				} else {
					engine.setValue("/data/first/n", "2");
					engine.enterSection(second.uuid);
					engine.setValue("/data/second/show", "1");
					engine.enterSection(second.uuid);
				}
				expect(engine.getRepeatCount("/data/second/rows")).toBe(2);
				expect(engine.hasPendingSectionInitialization()).toBe(false);
			} finally {
				worker.runtime.dispose();
			}
		},
	);

	it.each([false, true])(
		"inserts nested rows on page entry and follows the query on return (worker: %s)",
		async (stagedAsync) => {
			const input = dTree([
				{
					id: "first",
					kind: "section",
					children: [{ id: "zone", kind: "text", default_value: "'north'" }],
				},
				{
					id: "second",
					kind: "section",
					children: [
						{
							id: "rounds",
							kind: "repeat",
							repeat_mode: "count_bound",
							repeat_count: "1",
							children: [
								{
									id: "assets",
									kind: "repeat",
									repeat_mode: "query_bound",
									data_source: {
										ids_query:
											"if(#form/first/zone = 'north', 'pump tap', 'tank')",
									},
									children: [
										{
											id: "note",
											kind: "text",
											default_value: "current()/../@id",
										},
									],
								},
							],
						},
					],
				},
			]);
			let engine = new FormEngine(
				input,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				/* Android recalculates only what a change touches. */
				{ stagedAsync, device: androidDevice() },
			);
			let worker = fixedWorldEvaluator(engine, `page-entry-${stagedAsync}`);
			try {
				if (stagedAsync) await engine.initializeAsync(worker.evaluateAsync);
				const first = engine.sectionScreens()[0];
				const second = engine.sectionScreens()[1];
				if (!first || !second) throw new Error("Missing pages");
				expect(engine.currentSectionUuid()).toBe(first.uuid);
				expect(engine.getRepeatCount("/data/second/rounds")).toBe(0);
				expect(second.hasVisibleQuestions).toBe(false);
				expect(second.needsEntry).toBe(true);
				if (stagedAsync) {
					await engine.setValueAsync(
						"/data/first/zone",
						"south",
						worker.evaluateAsync,
					);
					const checkpoint = engine.entryCheckpoint();
					worker.runtime.dispose();
					engine = new FormEngine(
						input,
						undefined,
						undefined,
						undefined,
						undefined,
						undefined,
						{ stagedAsync: true, device: androidDevice() },
					);
					engine.restoreEntryCheckpoint(checkpoint);
					worker = fixedWorldEvaluator(engine, "page-entry-restored");
					await engine.enterSectionAsync(second.uuid, worker.evaluateAsync);
				} else {
					engine.setValue("/data/first/zone", "south");
					engine.enterSection(second.uuid);
				}
				expect(engine.getRepeatCount("/data/second/rounds[0]/assets")).toBe(1);
				expect(
					engine.getState("/data/second/rounds[0]/assets[0]/note").value,
				).toBe("tank");
				if (stagedAsync) {
					await engine.setValueAsync(
						"/data/second/rounds[0]/assets[0]/note",
						"retained",
						worker.evaluateAsync,
					);
					await engine.enterSectionAsync(first.uuid, worker.evaluateAsync);
					await engine.setValueAsync(
						"/data/first/zone",
						"north",
						worker.evaluateAsync,
					);
					await engine.enterSectionAsync(second.uuid, worker.evaluateAsync);
				} else {
					engine.setValue("/data/second/rounds[0]/assets[0]/note", "retained");
					engine.enterSection(first.uuid);
					engine.setValue("/data/first/zone", "north");
					engine.enterSection(second.uuid);
				}
				// A nested query repeat takes the count placement: the row the
				// worker answered keeps its answer and the query's second
				// record adds a row whose starting value reads its own id.
				expect(engine.getRepeatCount("/data/second/rounds[0]/assets")).toBe(2);
				expect(
					engine.getState("/data/second/rounds[0]/assets[0]/note").value,
				).toBe("retained");
				expect(
					engine.getState("/data/second/rounds[0]/assets[1]/note").value,
				).toBe("tap");
			} finally {
				worker.runtime.dispose();
			}
		},
	);
});

it("inserts newly relevant rows on the current page and resolves a later page with no prompts", () => {
	const engine = new FormEngine(
		dTree([
			{
				id: "first",
				kind: "section",
				children: [
					{ id: "gate", kind: "text", default_value: "'no'" },
					{
						id: "rows",
						kind: "repeat",
						repeat_mode: "count_bound",
						repeat_count: "1",
						relevant: "#form/first/gate = 'yes'",
						children: [
							{
								id: "saved_gate",
								kind: "text",
								default_value: "#form/first/gate",
							},
						],
					},
				],
			},
			{
				id: "empty",
				kind: "section",
				children: [
					{
						id: "rows",
						kind: "repeat",
						repeat_mode: "count_bound",
						repeat_count: "1",
						children: [{ id: "note", kind: "text", relevant: "false()" }],
					},
				],
			},
			{
				id: "last",
				kind: "section",
				children: [{ id: "finish", kind: "text" }],
			},
		]),
	);
	expect(engine.getRepeatCount("/data/first/rows")).toBe(0);
	engine.setValue("/data/first/gate", "yes");
	expect(engine.getState("/data/first/rows[0]/saved_gate").value).toBe("yes");
	engine.setValue("/data/first/rows[0]/saved_gate", "retained");
	engine.setValue("/data/first/gate", "no");
	engine.setValue("/data/first/gate", "yes");
	expect(engine.getState("/data/first/rows[0]/saved_gate").value).toBe(
		"retained",
	);
	const pages = engine.sectionScreens();
	engine.enterSection(pages[1].uuid);
	expect(engine.currentSectionUuid()).toBe(pages[2].uuid);
	expect(engine.getRepeatCount("/data/empty/rows")).toBe(1);
	expect(engine.sectionScreens()[1]).toMatchObject({
		hasVisibleQuestions: false,
		needsEntry: false,
	});
});

it.each([false, true])(
	"grows dependent counts after removing a user row (worker: %s)",
	async (stagedAsync) => {
		const engine = new FormEngine(
			dTree([
				{ id: "n", kind: "int", default_value: "0" },
				{
					id: "a",
					kind: "repeat",
					repeat_mode: "user_controlled",
					children: [{ id: "answer", kind: "text" }],
				},
				{
					id: "b",
					kind: "repeat",
					repeat_mode: "count_bound",
					repeat_count: "if(count(#form/a) = 2, 0, number(#form/n))",
					children: [{ id: "answer", kind: "text" }],
				},
			]),
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			{ stagedAsync },
		);
		const worker = fixedWorldEvaluator(
			engine,
			`remove-live-count-${stagedAsync}`,
		);
		try {
			if (stagedAsync) {
				await engine.initializeAsync(worker.evaluateAsync);
				await engine.addRepeatAsync("/data/a", worker.evaluateAsync);
				await engine.addRepeatAsync("/data/a", worker.evaluateAsync);
				await engine.setValueAsync("/data/n", "3", worker.evaluateAsync);
			} else {
				engine.addRepeat("/data/a");
				engine.addRepeat("/data/a");
				engine.setValue("/data/n", "3");
			}
			expect(engine.getRepeatCount("/data/b")).toBe(0);
			if (stagedAsync)
				await engine.removeRepeatAsync("/data/a", 1, worker.evaluateAsync);
			else engine.removeRepeat("/data/a", 1);
			expect(engine.getRepeatCount("/data/b")).toBe(3);
		} finally {
			worker.runtime.dispose();
		}
	},
);

describe("the form's data node name", () => {
	const FORM = testUuid("wire-name-form");
	/** A form named "Register" in English, the source, and "Registrar" in Spanish, the app's default. */
	function bilingual() {
		const built = buildDoc({
			modules: [
				{
					name: "People",
					forms: [
						{
							uuid: FORM,
							name: "Register",
							type: "survey",
							fields: [f({ kind: "text", id: "answer" })],
						},
					],
				},
			],
		});
		const unitId = makeTranslationUnitId("form", FORM, "name");
		const unit = translationUnitsById(built).get(unitId);
		if (unit === undefined) throw new Error("The form name has no unit.");
		return editDoc(built, (doc) => {
			doc.localization = {
				sourceLanguage: "en",
				defaultLanguage: "es",
				languageOrder: ["es", "en"],
				wireCodes: { es: "es", en: "en" },
				translations: {
					es: {
						[unitId]: {
							value: "Registrar",
							sourceFingerprint: unit.sourceFingerprint,
							origin: "human",
							review: "reviewed",
							translatedFrom: "en",
						},
					},
				},
			};
		});
	}

	it.each([null, "en", "es"] as const)(
		"reads the default language's name the XForm carries, in Preview language %s",
		(language) => {
			const doc = bilingual();
			const input = buildEngineInput(doc, FORM, language);
			if (input === undefined) throw new Error("The form has no input.");
			const engine = new FormEngine(input);
			expect(formWireName(doc, FORM)).toBe("Registrar");
			const data = engine
				.workerInstances("/data/answer")
				.main?.root.children.find((node) => node.name === "data");
			expect(
				data?.attributes.find((attribute) => attribute.name === "name")?.value,
			).toBe("Registrar");
		},
	);
});

describe("the case name and external id guard", () => {
	const FORM = testUuid("guarded-register");
	function register(nameField: Record<string, unknown> = {}) {
		const doc = buildDoc({
			caseTypes: [
				{
					name: "patient",
					properties: [{ name: "case_name", label: "Name", data_type: "text" }],
				},
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					forms: [
						{
							uuid: FORM,
							name: "Register",
							type: "registration",
							fields: [
								f({
									kind: "text",
									id: "full_name",
									caseWrite: { caseType: "patient", property: "case_name" },
									...nameField,
								}),
								f({
									kind: "text",
									id: "code",
									caseWrite: { caseType: "patient", property: "external_id" },
								}),
								f({ kind: "text", id: "notes" }),
							],
						},
					],
				},
			],
		});
		const input = buildEngineInput(doc, FORM, null);
		if (input === undefined) throw new Error("The form has no input.");
		return new FormEngine(input, "patient");
	}

	it("requires the name the form uses to create the case", () => {
		const engine = register({ required: "#form/code = 'needs a name'" });
		expect(engine.getState("/data/full_name").required).toBe(true);
		expect(engine.validateAll()).toBe(false);
		expect(engine.getState("/data/full_name").valid).toBe(false);
		engine.setValue("/data/full_name", "New patient");
		expect(engine.validateAll()).toBe(true);
	});

	it("revalidates an entered answer when a case destination edit moves the guard", async () => {
		const doc = buildDoc({
			caseTypes: [
				{
					name: "patient",
					properties: [
						{ name: "case_name", label: "Name", data_type: "text" },
						{ name: "note", label: "Note", data_type: "text" },
					],
				},
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					forms: [
						{
							uuid: FORM,
							name: "Register",
							type: "registration",
							fields: [
								f({
									kind: "text",
									id: "full_name",
									caseWrite: { caseType: "patient", property: "case_name" },
								}),
								f({
									kind: "text",
									id: "code",
									caseWrite: { caseType: "patient", property: "external_id" },
								}),
								f({
									kind: "text",
									id: "notes",
									caseWrite: { caseType: "patient", property: "note" },
								}),
							],
						},
					],
				},
			],
		});
		const input = buildEngineInput(doc, FORM, null);
		if (input === undefined) throw new Error("The form has no input.");
		const engine = new FormEngine(input, "patient");
		engine.setValue("/data/code", "x".repeat(256));
		engine.setValue("/data/notes", "n".repeat(300));
		engine.touch("/data/notes");
		expect(engine.getState("/data/code").valid).toBe(false);
		expect(engine.getState("/data/notes").valid).toBe(true);

		const uuidOf = (id: string) => {
			const field = Object.values(doc.fields).find((each) => each.id === id);
			if (field === undefined) throw new Error(`No field ${id}.`);
			return field.uuid;
		};
		// The own case's writes trade questions: `notes` now saves the
		// external id, and `code` the note.
		const read = (id: string) =>
			({ kind: "term", term: { kind: "field", uuid: uuidOf(id) } }) as const;
		const form = doc.forms[FORM];
		const swapped = editDoc(doc, (draft) => {
			draft.forms[FORM] = {
				...form,
				caseOperations: form.caseOperations?.map((operation) =>
					operation.action !== "own"
						? operation
						: {
								...operation,
								name: read("notes"),
								writes: operation.writes?.map((write) =>
									write.property === "external_id"
										? { ...write, value: read("notes") }
										: write.property === "note"
											? { ...write, value: read("code") }
											: write,
								),
							},
				),
			};
		});
		const next = buildEngineInput(swapped, FORM, null);
		if (next === undefined) throw new Error("The form has no input.");
		engine.refreshCaseWriteDoc(next);
		expect(engine.getState("/data/full_name").required).toBe(false);
		expect(engine.getState("/data/notes").required).toBe(true);
		expect(engine.getState("/data/code")).toMatchObject({
			valid: true,
			errorMessage: undefined,
		});
		expect(engine.getState("/data/notes")).toMatchObject({
			valid: false,
			errorMessage: "Invalid value",
		});

		const fullName = uuidOf("full_name");
		const fields = {
			...doc.fields,
			[fullName]: {
				...doc.fields[fullName],
				required: { kind: "match-all" },
			},
		} as typeof doc.fields;
		engine.refreshCaseWriteDoc(input);
		const requiredInput = buildEngineInput(
			editDoc(doc, (draft) => {
				draft.fields = fields;
			}),
			FORM,
			null,
		);
		if (requiredInput === undefined) throw new Error("The form has no input.");
		engine.updateSchema(requiredInput);
		const movedInput = buildEngineInput(
			editDoc(swapped, (draft) => {
				draft.fields = fields;
			}),
			FORM,
			null,
		);
		if (movedInput === undefined) throw new Error("The form has no input.");
		engine.refreshCaseWriteDoc(movedInput);
		expect(engine.getState("/data/full_name").required).toBe(true);

		const staged = new FormEngine(
			input,
			"patient",
			undefined,
			undefined,
			undefined,
			undefined,
			{
				stagedAsync: true,
			},
		);
		const { evaluateAsync } = fixedWorldEvaluator(
			staged,
			"case-name-requiredness",
		);
		await staged.initializeAsync(evaluateAsync);
		expect(await staged.validateAllAsync(evaluateAsync)).toBe(false);
		expect(staged.getState("/data/full_name")).toMatchObject({
			required: true,
			valid: false,
		});
		staged.refreshCaseWriteDoc(next);
		expect(staged.getState("/data/full_name")).toMatchObject({
			required: false,
			valid: true,
			errorMessage: undefined,
		});
		const reopened = new FormEngine(
			input,
			"patient",
			undefined,
			undefined,
			undefined,
			undefined,
			{
				restoredEntry: {
					checkpoint: staged.entryCheckpoint(),
					preserveAllValues: true,
				},
			},
		);
		expect(reopened.getState("/data/full_name").required).toBe(true);
		expect(reopened.validateAll()).toBe(false);
		expect(reopened.getState("/data/full_name").valid).toBe(false);
	});

	it("refuses a whitespace-only and an over-long name at the question, with the runtime's text", () => {
		const engine = register();
		for (const value of [" \t ", "a".repeat(256)]) {
			engine.setValue("/data/full_name", value);
			expect(engine.getState("/data/full_name")).toMatchObject({
				valid: false,
				errorMessage: "Invalid value",
			});
		}
		engine.setValue("/data/full_name", "a".repeat(255));
		expect(engine.getState("/data/full_name").valid).toBe(true);
	});

	it("shows the author's message for either failure, and checks the author's rule too", () => {
		const engine = register({
			validate: "string-length(.) > 1",
			validate_msg: "Use the person's full name.",
		});
		engine.setValue("/data/full_name", "   ");
		expect(engine.getState("/data/full_name")).toMatchObject({
			valid: false,
			errorMessage: "Use the person's full name.",
		});
		engine.setValue("/data/full_name", "a".repeat(256));
		expect(engine.getState("/data/full_name").valid).toBe(false);
		engine.setValue("/data/full_name", "A");
		expect(engine.getState("/data/full_name").valid).toBe(false);
		engine.setValue("/data/full_name", "Alice");
		expect(engine.getState("/data/full_name").valid).toBe(true);
	});

	it("allows a blank external id and refuses an over-long one", () => {
		const engine = register();
		engine.setValue("/data/code", "   ");
		expect(engine.getState("/data/code").valid).toBe(true);
		engine.setValue("/data/code", "x".repeat(256));
		expect(engine.getState("/data/code").valid).toBe(false);
	});

	it("leaves a question no case write reads unguarded", () => {
		const engine = register();
		engine.setValue("/data/notes", "n".repeat(300));
		expect(engine.getState("/data/notes").valid).toBe(true);
	});

	it("accepts a padded name and submits it as answered", () => {
		const engine = register();
		engine.setValue("/data/full_name", "  Alice  ");
		expect(engine.getState("/data/full_name").valid).toBe(true);
		// The case store trims the name as Core does
		// (`prepareCaseScalarTextValue`); the form hands it the answer.
		const mutation = engine.computeSubmissionMutation({ entryKey: ENTRY_KEY });
		expect(
			mutation.operationAnswers?.root.map((entry) => entry.value),
		).toContain("  Alice  ");
	});
});

describe("FormEngine setvalue casts", () => {
	const ageType: CaseType = {
		name: "patient",
		properties: [
			{ name: "case_name", label: proseText("Name"), data_type: "text" },
			{ name: "age", label: proseText("Age"), data_type: "int" },
		],
	};
	const ageForm = () =>
		dTree(
			[
				{
					id: "age",
					kind: "int",
					label: proseText("Age"),
					caseWrite: { caseType: "patient", property: "age" },
				},
			],
			"followup",
			[ageType],
			"patient",
		);
	const fieldOf = (input: FormEngineInput, id: string): Field => {
		const field = Object.values(input.fields).find(
			(candidate) => candidate.id === id,
		);
		if (field === undefined) throw new Error(`Fixture has no ${id}.`);
		return field;
	};
	const refusalOf = (run: () => unknown): SetvalueRefusalDetails => {
		try {
			run();
		} catch (error) {
			if (error instanceof SetvalueRefusal) return error.details;
			throw error;
		}
		throw new Error("CommCare would refuse this setvalue.");
	};

	it("refuses to open a form whose selected record's saved value fails its cast", () => {
		const input = ageForm();
		const details = refusalOf(
			() =>
				new FormEngine(
					input,
					"patient",
					caseDataFor("patient", [["age", "12.5"]]),
				),
		);
		// The preload is the question's starting value, so its refusal names
		// the case property it read.
		expect(details).toEqual({
			cause: "preload",
			fieldUuid: fieldOf(input, "age").uuid,
			path: "/data/age",
			value: "12.5",
			answerType: "int",
			caseType: "patient",
			property: "age",
		});
	});

	it("refuses the same preload through the worker", async () => {
		const engine = new FormEngine(
			ageForm(),
			"patient",
			caseDataFor("patient", [["age", "twelve"]]),
			undefined,
			undefined,
			undefined,
			{ stagedAsync: true },
		);
		const { evaluateAsync, runtime } = fixedWorldEvaluator(engine, "preload");
		try {
			await expect(engine.initializeAsync(evaluateAsync)).rejects.toThrow(
				SetvalueRefusal,
			);
		} finally {
			runtime.dispose();
		}
	});

	it("never casts a blank preload", () => {
		const engine = new FormEngine(
			ageForm(),
			"patient",
			caseDataFor("patient", [["age", ""]]),
		);
		expect(engine.getState("/data/age").value).toBe("");
	});

	it("refuses to open a form whose starting value fails its cast", () => {
		const input = dTree(
			[{ id: "count", kind: "int", default_value: "concat('a', 'b')" }],
			"survey",
		);
		expect(refusalOf(() => new FormEngine(input))).toEqual({
			cause: "starting-value",
			fieldUuid: fieldOf(input, "count").uuid,
			path: "/data/count",
			value: "ab",
			answerType: "int",
		});
	});

	it("holds starting values as Core's wrapData shapes them", () => {
		const engine = new FormEngine(
			dTree(
				[
					{ id: "ratio", kind: "decimal", default_value: "number('x')" },
					{ id: "flag", kind: "hidden", default_value: "true()" },
					{ id: "whole", kind: "int", default_value: "7 div 2" },
				],
				"survey",
			),
		);
		expect(engine.getState("/data/ratio").value).toBe("");
		expect(engine.getState("/data/flag").value).toBe("1");
		expect(engine.getState("/data/whole").value).toBe("3");
	});

	it("leaves out a counted row CommCare refuses to insert, and the form still opens", () => {
		const input = dTree(
			[
				{
					id: "members",
					kind: "repeat",
					label: proseText("Member"),
					repeat_mode: "count_bound",
					repeat_count: "2",
					children: [
						{ id: "age", kind: "int", default_value: "concat('a', 'b')" },
					],
				},
			],
			"survey",
		);
		const engine = new FormEngine(input);
		expect(engine.getRepeatCount("/data/members")).toBe(0);
		expect(engine.getState("/data/members").insertRefusal).toMatchObject({
			cause: "repeat-insert",
			repeatUuid: fieldOf(input, "members").uuid,
			path: "/data/members[0]/age",
			value: "ab",
		});
	});

	it("does not apply a refused insert and applies the next one that casts", () => {
		const input = dTree(
			[
				{ id: "seed", kind: "text" },
				{
					id: "visits",
					kind: "repeat",
					repeat_mode: "user_controlled",
					children: [{ id: "n", kind: "int", default_value: "#form/seed" }],
				},
			],
			"survey",
		);
		const engine = new FormEngine(input);
		engine.setValue("/data/seed", "many");
		const before = engine.entryCheckpoint();

		expect(engine.addRepeat("/data/visits")).toBeUndefined();

		const after = engine.entryCheckpoint();
		expect(after.instance).toEqual(before.instance);
		expect(after.repeatKeys).toEqual(before.repeatKeys);
		expect(after.pendingSectionRepeats).toEqual(before.pendingSectionRepeats);
		const { insertRefusal, ...repeatState } = after.state["/data/visits"] ?? {};
		expect({ ...after.state, "/data/visits": repeatState }).toEqual(
			before.state,
		);
		expect(insertRefusal).toMatchObject({
			cause: "repeat-insert",
			path: "/data/visits[0]/n",
			value: "many",
		});

		engine.setValue("/data/seed", "4");
		expect(engine.addRepeat("/data/visits")).toBe(0);
		expect(engine.getState("/data/visits[0]/n").value).toBe("4");
		expect(engine.getState("/data/visits").insertRefusal).toBeUndefined();
	});

	describe("a refused insert after the document changes", () => {
		const visitsForm = (default_value: string) =>
			dTree(
				[
					{
						id: "visits",
						kind: "repeat",
						repeat_mode: "user_controlled",
						children: [{ id: "n", kind: "int", default_value }],
					},
				],
				"survey",
			);
		const refusedEngine = () => {
			const engine = new FormEngine(visitsForm("concat('a', 'b')"));
			expect(engine.addRepeat("/data/visits")).toBeUndefined();
			expect(engine.getState("/data/visits").insertRefusal).toMatchObject({
				value: "ab",
			});
			return engine;
		};

		it("clears when an edited starting value now casts", () => {
			const engine = refusedEngine();
			const fixed = visitsForm("4");
			engine.rebuildDag(fixed);
			engine.reevaluateDefault("/data/visits/n", fieldOf(fixed, "n"));
			expect(engine.getState("/data/visits").insertRefusal).toBeUndefined();
			expect(engine.getRepeatCount("/data/visits")).toBe(0);
			expect(engine.addRepeat("/data/visits")).toBe(0);
		});

		it("names the new value when an edited starting value is still refused", () => {
			const engine = refusedEngine();
			const still = visitsForm("concat('c', 'd')");
			engine.rebuildDag(still);
			engine.reevaluateDefault("/data/visits/n", fieldOf(still, "n"));
			expect(engine.getState("/data/visits").insertRefusal).toMatchObject({
				value: "cd",
			});
			expect(engine.getRepeatCount("/data/visits")).toBe(0);
		});

		it("clears on a rebuild under a document whose insert now casts", () => {
			const checkpoint = refusedEngine().entryCheckpoint();
			const rebuilt = new FormEngine(
				visitsForm("4"),
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				{ restoredEntry: { checkpoint, preserveAllValues: true } },
			);
			expect(rebuilt.getState("/data/visits").insertRefusal).toBeUndefined();
			expect(rebuilt.getRepeatCount("/data/visits")).toBe(0);
		});

		it("keeps the refusal on a rebuild whose insert is still refused", () => {
			const checkpoint = refusedEngine().entryCheckpoint();
			const rebuilt = new FormEngine(
				visitsForm("concat('a', 'b')"),
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				{ restoredEntry: { checkpoint, preserveAllValues: true } },
			);
			expect(rebuilt.getState("/data/visits").insertRefusal).toMatchObject({
				value: "ab",
			});
			expect(rebuilt.getRepeatCount("/data/visits")).toBe(0);
		});

		it("clears on a worker rebuild whose insert now casts", async () => {
			const checkpoint = refusedEngine().entryCheckpoint();
			const rebuilt = new FormEngine(
				visitsForm("4"),
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				{
					stagedAsync: true,
					restoredEntry: { checkpoint, preserveAllValues: true },
				},
			);
			const { evaluateAsync, runtime } = fixedWorldEvaluator(
				rebuilt,
				"refusal-rebuild",
			);
			try {
				await rebuilt.initializeAsync(evaluateAsync);
				expect(rebuilt.getState("/data/visits").insertRefusal).toBeUndefined();
				expect(rebuilt.getRepeatCount("/data/visits")).toBe(0);
			} finally {
				runtime.dispose();
			}
		});
	});

	it("refuses an edited starting value and takes the next one that casts", () => {
		const withDefault = (default_value: string) =>
			dTree([{ id: "count", kind: "int", default_value }], "survey");
		const engine = new FormEngine(withDefault("5"));
		expect(engine.getState("/data/count").value).toBe("5");

		const refused = withDefault("concat('x', '')");
		engine.rebuildDag(refused);
		expect(
			refusalOf(() =>
				engine.reevaluateDefault("/data/count", fieldOf(refused, "count")),
			),
		).toMatchObject({ cause: "starting-value", value: "x" });

		const fixed = withDefault("7");
		engine.rebuildDag(fixed);
		engine.reevaluateDefault("/data/count", fieldOf(fixed, "count"));
		expect(engine.getState("/data/count").value).toBe("7");
	});
});

describe("FormEngine session data", () => {
	const patient: CaseType = {
		name: "patient",
		properties: [{ name: "village", label: proseText("Village") }],
	};

	it("reads a selected case's session datum from the entry's session map", () => {
		// Form logic reading `session/data` once made printing throw while the
		// engine built its trigger graph: Preview had no datum ids to print.
		const engine = new FormEngine(
			dTree(
				[
					{
						id: "chosen",
						kind: "hidden",
						calculate: "instance('commcaresession')/session/data/case_id",
					},
				],
				"followup",
				[patient],
				"patient",
			),
			"patient",
			undefined,
			undefined,
			undefined,
			undefined,
			{ sessionData: { case_id: "p-1" } },
		);
		expect(engine.getState("/data/chosen").value).toBe("p-1");
	});

	it("reads a registration's allocated id, its own case_id, from the session", () => {
		const input = dTree(
			[
				{
					id: "name",
					kind: "text",
					caseWrite: { caseType: "patient", property: "case_name" },
				},
				{
					id: "allocated",
					kind: "hidden",
					calculate: "#patient/case_id",
				},
			],
			"registration",
			[patient],
			"patient",
		);
		const engine = new FormEngine(
			input,
			"patient",
			undefined,
			undefined,
			undefined,
			{ rows: [], indices: [] },
			{ sessionData: { case_id_new_patient_0: "minted-id" } },
		);
		expect(engine.getState("/data/allocated").value).toBe("minted-id");
	});

	it("reads a follow-up's case property through casedb keyed on its datum", () => {
		const engine = new FormEngine(
			dTree(
				[{ id: "where", kind: "hidden", calculate: "#patient/village" }],
				"followup",
				[patient],
				"patient",
			),
			"patient",
			undefined,
			undefined,
			undefined,
			{
				rows: [
					{
						case_id: "p-1",
						app_id: "app",
						case_type: "patient",
						owner_id: "u1",
						status: "open",
						case_name: "Ada",
						external_id: null,
						opened_on: null,
						closed_on: null,
						modified_on: null,
						parent_case_id: null,
						properties: { village: "North" },
					} as never,
				],
				indices: [],
			},
			{ sessionData: { case_id: "p-1" } },
		);
		expect(engine.getState("/data/where").value).toBe("North");
	});

	it.each([false, true])(
		"counts the selected case's flag after the question reads it (worker: %s)",
		async (stagedAsync) => {
			const cases = "instance('casedb')/casedb/case";
			const selected = "instance('commcaresession')/session/data/case_id";
			const flag = `${cases}[@case_id = ${selected}][@status = 'open']/flag`;
			const input = dTree(
				[
					{ id: "visit_note", kind: "text" },
					{
						id: "reason",
						kind: "text",
						relevant: `count(${cases}[${selected} = (@case_id)][flag = 'yes']) > 0`,
					},
					{ id: "flags", kind: "hidden", calculate: `count(${flag})` },
					{ id: "answer", kind: "hidden", calculate: flag },
					{
						id: "all_flags",
						kind: "hidden",
						calculate: `count(${cases}[@case_type = 'patient']/flag)`,
					},
				],
				"followup",
				[
					{
						name: "patient",
						properties: [{ name: "flag", label: proseText("Flag") }],
					},
				],
				"patient",
			);
			const patientRow = (id: string, value?: string): CaseRow => ({
				case_id: id,
				app_id: "app-1",
				case_type: "patient",
				owner_id: "worker-1",
				status: "open",
				opened_on: null,
				modified_on: null,
				closed_on: null,
				case_name: id,
				external_id: null,
				parent_case_id: null,
				properties: value === undefined ? {} : { flag: value },
			});
			const rows = [
				patientRow("flagged", "yes"),
				patientRow("unflagged", "no"),
				patientRow("missing"),
				patientRow("untouched"),
			];
			for (const [caseId, value, shown, count, total] of [
				["missing", "", false, "1", "3"],
				["flagged", "yes", true, "1", "2"],
				["unflagged", "no", false, "1", "2"],
				["not-restored", "", false, "0", "2"],
			] as const) {
				const engine = new FormEngine(
					input,
					"patient",
					undefined,
					null,
					null,
					{ rows, indices: [] },
					{ stagedAsync, sessionData: { case_id: caseId } },
				);
				const note = "/data/visit_note";
				if (stagedAsync) {
					const { evaluateAsync } = fixedWorldEvaluator(engine, caseId);
					await engine.initializeAsync(evaluateAsync);
					await engine.setValueAsync(note, "Visited", evaluateAsync);
				} else engine.setValue(note, "Visited");
				expect(engine.getState("/data/reason").visible, caseId).toBe(shown);
				expect(engine.getState("/data/flags").value, caseId).toBe(count);
				expect(engine.getState("/data/answer").value, caseId).toBe(value);
				expect(engine.getState("/data/all_flags").value, caseId).toBe(total);
			}
		},
	);
});

describe("form logic's Preview print", () => {
	const CALC = testUuid("form.total");
	const calculateSlot = {
		entity: "field" as const,
		uuid: CALC,
		slot: "calculate" as const,
	};
	function printFixture(calculate: string) {
		return dTree([
			{ id: "count", kind: "int" },
			{
				id: "visit",
				kind: "group",
				children: [{ id: "fee", kind: "int" }],
			},
			{
				id: "items",
				kind: "repeat",
				children: [{ id: "qty", kind: "int" }],
			},
			{ id: "total", kind: "hidden", calculate },
		]);
	}

	it("decides requiredness by the stored tree", () => {
		const input = dTree([
			{ id: "always", kind: "text", required: "true()" },
			{ id: "never", kind: "text", required: "false()" },
		]);
		const stored = (id: string) => {
			const field = input.doc.fields[testUuid(`form.${id}`)];
			return field !== undefined && "required" in field
				? field.required
				: undefined;
		};
		expect(stored("always")).toEqual({ kind: "match-all" });
		expect(stored("never")).toEqual({ kind: "match-none" });
		const engine = new FormEngine(input);
		expect(engine.getState("/data/always").required).toBe(true);
		expect(engine.getState("/data/never").required).toBe(false);
	});

	it("prints the text the XForm writes for the same tree", () => {
		const input = printFixture(
			"#form/count + #form/visit/fee + count(#form/items) + sum(#form/items/qty)",
		);
		const field = input.doc.fields[CALC];
		if (field?.kind !== "hidden" || field.calculate === undefined)
			throw new Error("The fixture lost its sum.");
		const expression = field.calculate;
		const wire = serializeWire(
			formExpressionEmission(input.doc, input.formUuid, undefined, {}).lower(
				expression,
				calculateSlot,
			),
			{ target: "xform", constraint: false },
		).text;
		expect(
			formExpressionRuntime(input.doc, input.formUuid, undefined, {}).source(
				calculateSlot,
			),
		).toBe(wire);
		expect(wire).toBe(
			"/data/count + /data/visit/fee + count(/data/items) + sum(/data/items/qty)",
		);
	});

	it("prints each slot once per runtime, and a new runtime prints the current tree", () => {
		const input = printFixture("#form/count + 1");
		const doc = input.doc;
		const runtime = formExpressionRuntime(doc, input.formUuid, undefined, {});
		expect(runtime.source(calculateSlot)).toBe("/data/count + 1");
		const replacement = printFixture("#form/count + 2").doc.fields[CALC];
		if (replacement?.kind !== "hidden") throw new Error("Expected a hidden.");
		const next = editDoc(doc, (draft) => {
			draft.fields[CALC] = replacement;
		});
		expect(runtime.source(calculateSlot)).toBe("/data/count + 1");
		expect(
			formExpressionRuntime(next, input.formUuid, undefined, {}).source(
				calculateSlot,
			),
		).toBe("/data/count + 2");
	});

	it("reprints after updateSchema", () => {
		const engine = new FormEngine(printFixture("#form/count + 1"));
		engine.setValue("/data/count", "4");
		expect(engine.getState("/data/total").value).toBe("5");
		engine.updateSchema(printFixture("#form/count + 2"));
		expect(engine.getState("/data/total").value).toBe("6");
	});
});
