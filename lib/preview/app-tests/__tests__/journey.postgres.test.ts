import { readFileSync } from "node:fs";
import { modelMessageSchema } from "ai";
import { produce } from "immer";
import { sql } from "kysely";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildJobNoteBlueprint,
	buildPreviousTaskBlueprint,
	PREVIOUS_TASK_SEED,
} from "@/e2e/lib/previousTaskSeed";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import { makeAuthoringHarness } from "@/lib/agent/__tests__/authoringHarness";
import { makeDurableAuthoringHarness } from "@/lib/agent/__tests__/durableAuthoringHarness";
import { namedFormFixture } from "@/lib/agent/__tests__/namedFormFixture";
import { authoringFingerprint } from "@/lib/agent/authoring/fingerprints";
import { runSharedToolCall } from "@/lib/agent/authoring/sharedToolCall";
import { authoringToolSchema } from "@/lib/agent/authoring/toolSchema";
import { SHARED_TOOL_REGISTRY } from "@/lib/agent/sharedToolRegistry";
import { CanonicalMutationWorkspace } from "@/lib/agent/workspace/canonicalWorkspace";
import { appTestNamespace } from "@/lib/case-store/appTestNamespace";
import {
	actionRoleIds,
	caseListActionRolesFixture,
} from "@/lib/commcare/__tests__/caseListActionRolesFixture";
import {
	admitNoMatchesDoc,
	FOLLOWUP_FORM,
	HOST_MODULE,
	NAME_INPUT,
	noMatchesDoc,
	noMatchesWireFixture,
	REGISTER_FORM,
} from "@/lib/commcare/__tests__/noMatchesWireFixture";
import {
	linkedExamples,
	readLinkedExample,
} from "@/lib/commcare/reader/caseManagement/__tests__/linkedRecordExamples";
import { setupAppStateTestDb } from "@/lib/db/__tests__/appStateTestDb";
import { readAppTestSteps } from "@/lib/db/appTests";
import { setPreviewSearchSettings } from "@/lib/deployment/previewSearchSettings";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import {
	advancedSearchInputDef,
	type BlueprintDoc,
	type CalculatedSort,
	calculatedColumn,
	collectTranslationUnits,
	columnSort,
	hiddenSearchInputDef,
	makeTranslationUnitId,
	mapLayerColumn,
	mapLocationColumn,
	NAMED_TILE_SLOTS,
	NEW_APP_SETTINGS,
	namedTileSlotsSchema,
	PLATFORMS,
	plainColumn,
	simpleSearchInputDef,
	tileCell,
} from "@/lib/domain";
import {
	concat,
	count,
	dateCoerce,
	dateLiteral,
	eq,
	formField,
	gt,
	ifExpr,
	input,
	isIn,
	literal,
	matchAll,
	prop,
	sessionUser,
	term,
	today,
} from "@/lib/domain/expression";
import { generatedWordingId } from "@/lib/domain/generatedWording";
import { proseText } from "@/lib/domain/prose";
import { type LaneReadInput, readForLane } from "@/proof/reader/laneReading";
import { createEvaluationApp } from "../../engine/__tests__/evaluationFixture";
import { sectionEntryDoc } from "../../engine/__tests__/fixtures/sectionEntry";
import * as evaluation from "../../engine/evaluateForm";
import { formNeedsOpeningEvidence } from "../../engine/formOpeningSnapshot";
import { evaluateSearchSnapshot } from "../../engine/searchEvaluation";
import { continueAppTest, startAppTest } from "../service";
import type { AppTestAction } from "../types";
import { allocatedChildDoc, nestedChildId } from "./allocatedChild";

/* Every journey here evaluates the app several times, and each evaluation
 * starts its own worker thread (about a third of a second on a CI runner), so
 * a journey of a dozen steps sits at the five second default before it has
 * done anything slow. This is the budget for the file; a longer journey still
 * names its own. */
vi.setConfig({ testTimeout: 15_000 });

const h = setupAppStateTestDb("app_test_journey_", { authSchema: "migrated" });
const scope = {
	appId: "equipment-app",
	projectId: "equipment-project",
	actorUserId: "author",
};

const stepSchema = z.object({
	testId: z.string(),
	step: z.number(),
	observation: z.record(z.string(), z.unknown()),
});

it("compares Save only if changed against the record this App Test form opened with", async () => {
	let doc = buildDoc({
		caseTypes: [
			{ name: "person", properties: [{ name: "code", label: "Code" }] },
		],
		modules: [
			{
				name: "People",
				caseType: "person",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						name: "Review code",
						type: "followup",
						fields: [
							f({
								kind: "text",
								id: "code",
								caseWrite: { caseType: "person", property: "code" },
							}),
						],
					},
				],
			},
		],
	});
	const moduleUuid = doc.moduleOrder[0];
	const [formUuid] = doc.formOrder[moduleUuid];
	doc = editDoc(doc, (doc) => {
		doc.forms[formUuid].caseOperations = doc.forms[
			formUuid
		].caseOperations?.map((operation) => ({
			...operation,
			writes: operation.writes?.map((write) => ({
				...write,
				onlyIfChanged: true,
			})),
		}));
	});
	const verdict = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
	if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
	await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
	await h.seedAppWithBlueprint(verdict.nextDoc, {
		id: scope.appId,
		owner: scope.actorUserId,
		projectId: scope.projectId,
	});
	let current = await startAppTest(scope, {
		requestId: "start-held-change-only",
		expectedBlueprintSeq: 0,
		input: {
			purpose:
				"Preserve a changed record when there is no change from the open form",
			scenario: {
				records: [
					{
						id: "person-1",
						caseType: "person",
						name: "Person",
						properties: { code: "007" },
					},
				],
			},
		},
	});
	const step = async (action: AppTestAction) => {
		current = await continueAppTest(scope, {
			testId: current.testId,
			requestId: `step-${current.step}`,
			expectedStep: current.step,
			action,
		});
		expect(current.observation.error).toBeUndefined();
		return current.observation;
	};
	await step({ kind: "sync" });
	await step({ kind: "menu", moduleUuid });
	if (current.observation.screen === "menu")
		await step({ kind: "form", formUuid });
	if (current.observation.screen === "browse")
		await step({ kind: "select", caseIds: ["person-1"] });
	if (current.observation.screen === "details")
		await step({ kind: "continue" });
	if (current.observation.screen === "menu")
		await step({ kind: "form", formUuid });
	expect(current.observation.screen).toBe("form");
	await step({ kind: "answer", answers: [{ path: "code", value: "007" }] });

	const records = sql.id(appTestNamespace(current.testId), "cases");
	// An independent write landed while the form stayed open. Its isolated
	// Postgres row changes; the retained form's opening does not.
	await sql`UPDATE ${records} SET properties = '{"code":"blue"}'::jsonb WHERE case_id = 'person-1'`.execute(
		h.db(),
	);
	expect(await step({ kind: "submit" })).toMatchObject({ savedInTest: true });
	const held = await sql<{ properties: unknown }>`
		SELECT properties FROM ${records} WHERE case_id = 'person-1'
	`.execute(h.db());
	expect(held.rows).toEqual([{ properties: { code: "blue" } }]);
	await step({ kind: "finish" });
});

it.each([
	["target", "number"],
	["link", "number"],
	["direct", "number"],
	["target", "string"],
	["link", "string"],
] as const)(
	"resolves a generated numeric case ID in an App Test follow-up (%s, %s)",
	async (mode, valueType) => {
		const formUuid = testUuid("visit");
		const selection = testUuid("selection");
		const total = testUuid("save-total");
		const generated = term({
			kind: "form-node",
			node: {
				kind: "form-case-effect",
				operation: total,
				facet: { role: "property", name: "total" },
			},
			spelling: "absolute",
		});
		const asText = valueType === "string";
		const target = {
			kind: "expression" as const,
			expr: asText
				? { kind: "call" as const, fn: "string" as const, args: [generated] }
				: generated,
		};
		const direct = mode === "direct";
		const doc = buildDoc(
			{
				caseTypes: [
					{ name: "patient", properties: [{ name: "total", label: "Total" }] },
				],
				modules: [
					{
						name: "Patients",
						caseType: "patient",
						caseListConfig: caseListConfig([
							{ field: "case_name", header: "Name" },
						]),
						forms: [
							{
								uuid: formUuid,
								name: "Visit",
								type: "followup",
								fields: [f({ uuid: selection, kind: "text", id: "selection" })],
							},
						],
					},
				],
			},
			(draft) => {
				const form = draft.forms[formUuid];
				form.caseOperations = [
					{
						uuid: total,
						id: "save_total",
						action: "update",
						caseType: "patient",
						target: { kind: "session" },
						placement: {
							kind: "save-to-case",
							path: ["nova_operations", "save_total"],
						},
						writes: [
							{
								property: "total",
								value: {
									kind: "call",
									fn: "number",
									args: [term(formField(selection))],
								},
							},
						],
					},
				];
				// Each lookup must request opening records on its own.
				if (mode !== "link")
					form.caseOperations.push({
						uuid: testUuid("rename-parent"),
						id: "rename_parent",
						action: "update",
						caseType: "patient",
						target,
						placement: {
							kind: "save-to-case",
							path: ["nova_operations", "rename_parent"],
							...(direct && { keepTargetId: true as const }),
						},
						rename: term(literal("Visited")),
					});
				if (mode !== "target")
					form.caseOperations.push({
						uuid: testUuid("link-parent"),
						id: "link_parent",
						action: "update",
						caseType: "patient",
						target: { kind: "session" },
						links: [
							{
								identifier: "parent",
								relationship: "child",
								targetType: "patient",
								target,
								...(direct && { keepTargetId: true as const }),
							},
						],
					});
			},
		);
		const verdict = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
		if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
		await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
		await h.seedAppWithBlueprint(verdict.nextDoc, {
			id: scope.appId,
			owner: scope.actorUserId,
			projectId: scope.projectId,
		});
		const { testId, step } = await startAppTest(scope, {
			requestId: "start",
			expectedBlueprintSeq: 0,
			input: {
				purpose: "Use a calculated number to identify another patient",
				scenario: {
					records: [
						{ id: "selected", caseType: "patient", name: "Selected" },
						{ id: "0317", caseType: "patient", name: "Other" },
						...(direct
							? [{ id: "317", caseType: "patient", name: "Exact" }]
							: []),
					],
				},
			},
		});
		const opened = await continueAppTest(scope, {
			testId,
			expectedStep: step,
			requestId: "open",
			actions: [
				{ action: { kind: "menu", moduleUuid: doc.moduleOrder[0] } },
				{ action: { kind: "select", caseIds: ["selected"] } },
				{ action: { kind: "continue" } },
				{ action: { kind: "form", formUuid } },
				{
					action: {
						kind: "answer",
						answers: [{ path: "selection", value: "317" }],
					},
				},
			],
		});
		expect(opened.observation).toMatchObject({ screen: "form" });
		const namespace = appTestNamespace(testId);
		const cases = sql.id(namespace, "cases");
		// In a fresh restore the later arrival would match the text "317"
		// and make a numeric lookup ambiguous. Only the direct ID has both
		// records at entry and must use the exact spelling.
		if (!direct)
			await sql`INSERT INTO ${cases}(app_id, project_id, case_id, case_type, case_name, status, opened_on, modified_on, owner_id, properties)
				VALUES (${scope.appId}, ${scope.projectId}, '317', 'patient', 'Late', 'open', now(), now(), ${scope.actorUserId}, '{}')`.execute(
				h.db(),
			);
		const patients = sql`SELECT * FROM ${cases} WHERE case_type = 'patient' ORDER BY case_id`;
		const before = asText ? (await patients.execute(h.db())).rows : undefined;
		const saved = await continueAppTest(scope, {
			testId,
			expectedStep: opened.step,
			requestId: "submit",
			action: { kind: "submit" },
		});
		if (asText) {
			expect(saved.observation).toMatchObject({
				completed: false,
				error: expect.stringContaining("not-found-or-out-of-scope"),
			});
			expect(saved.observation.error).toContain(
				testUuid(mode === "target" ? "rename-parent" : "link-parent"),
			);
			expect((await patients.execute(h.db())).rows).toEqual(before);
		} else expect(saved.observation).toMatchObject({ savedInTest: true });
		const result = await sql`
			SELECT properties->>'total' AS total,
				(SELECT case_id FROM ${cases} WHERE case_name = 'Visited') AS renamed,
				(SELECT ancestor_id FROM ${sql.id(namespace, "case_indices")}
				 WHERE case_id = 'selected' AND identifier = 'parent') AS linked
			FROM ${cases} WHERE case_id = 'selected'
		`.execute(h.db());
		const expectedId = asText ? null : direct ? "317" : "0317";
		expect(result.rows).toEqual([
			{
				total: asText ? null : "317",
				renamed: mode === "link" ? null : expectedId,
				linked: mode === "target" ? null : expectedId,
			},
		]);
		await continueAppTest(scope, {
			testId,
			expectedStep: saved.step,
			requestId: "finish",
			action: { kind: "finish" },
		});
	},
);

it.each([false, true])(
	"reads the exact App Test case ID at its ready position (positioned: %s)",
	{
		timeout: 15_000,
	},
	async (positioned) => {
		const key = testUuid("app-test-root-exact-id");
		const operation = testUuid("app-test-exact-create");
		let doc = buildDoc({
			caseTypes: [{ name: "person", properties: [] }],
			modules: [
				{
					name: "Tasks",
					forms: [
						{
							name: "Create person",
							type: "survey",
							fields: [
								f({
									uuid: key,
									kind: "text",
									id: "key",
									default_value: term(literal("opened-id")),
								}),
								...(positioned
									? [
											f({
												kind: "case_change",
												id: "exact_create",
												operationUuid: operation,
											}),
										]
									: []),
							],
						},
					],
				},
			],
		});
		const moduleUuid = doc.moduleOrder[0];
		const formUuid = doc.formOrder[moduleUuid][0];
		doc = editDoc(doc, (doc) => {
			doc.forms[formUuid].caseOperations = [
				{
					uuid: operation,
					id: "exact_create",
					action: "create",
					caseType: "person",
					target: { kind: "new", expr: term(formField(key)) },
					name: term(literal("Saved person")),
				},
			];
		});
		const verdict = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
		if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
		await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
		await h.seedAppWithBlueprint(doc, {
			id: scope.appId,
			owner: scope.actorUserId,
			projectId: scope.projectId,
		});
		let current = await startAppTest(scope, {
			requestId: "start",
			expectedBlueprintSeq: 0,
			input: { purpose: "Preserve the ID assigned at opening" },
		});
		const step = async (action: AppTestAction) => {
			current = await continueAppTest(scope, {
				testId: current.testId,
				requestId: `step-${current.step}`,
				expectedStep: current.step,
				action,
			});
			return current.observation;
		};
		await step({ kind: "menu", moduleUuid });
		await step({ kind: "form", formUuid });
		await step({
			kind: "answer",
			answers: [{ path: "key", value: "later-id" }],
		});
		const submitted = await step({ kind: "submit" });
		if (positioned) expect(submitted).toMatchObject({ savedInTest: true });
		else
			expect(submitted).toMatchObject({
				completed: false,
				error: expect.stringContaining("not-found-or-out-of-scope"),
			});
		const records = await sql<{ case_id: string }>`
		SELECT case_id FROM ${sql.id(appTestNamespace(current.testId), "cases")}
		WHERE case_type = 'person'
	`.execute(h.db());
		expect(records.rows).toEqual(positioned ? [{ case_id: "opened-id" }] : []);
		await step({ kind: "finish" });
	},
);

it("a saved lookup sees an empty opening even when a matching parent arrives before submission", async () => {
	const key = testUuid("candidate-parent");
	let doc = buildDoc({
		caseTypes: [
			{ name: "person", properties: [] },
			{ name: "visit", properties: [] },
		],
		modules: [
			{
				name: "Tasks",
				forms: [
					{
						name: "Log visit",
						type: "survey",
						fields: [f({ uuid: key, kind: "text", id: "candidate" })],
					},
				],
			},
		],
	});
	const moduleUuid = doc.moduleOrder[0];
	const formUuid = doc.formOrder[moduleUuid][0];
	doc = editDoc(doc, (doc) => {
		doc.forms[formUuid].caseOperations = [
			{
				uuid: testUuid("log-visit"),
				id: "log_visit",
				action: "create",
				caseType: "visit",
				target: { kind: "new" },
				name: term(literal("Recorded visit")),
				placement: {
					kind: "save-to-case",
					path: ["nova_operations", "log_visit"],
				},
				links: [
					{
						identifier: "parent",
						relationship: "child",
						targetType: "person",
						target: { kind: "expression", expr: term(formField(key)) },
						nativeIndex: "lookup",
					},
				],
			},
		];
	});
	const verdict = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
	if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
	expect(formNeedsOpeningEvidence(doc, formUuid)).toBe(true);
	await h.seedProjectMember(scope.actorUserId, scope.projectId, "editor");
	await h.seedAppWithBlueprint(verdict.nextDoc, {
		id: scope.appId,
		owner: scope.actorUserId,
		projectId: scope.projectId,
	});
	const searchTarget = { kind: "local" } as const;
	const settings = await setPreviewSearchSettings(
		scope,
		scope.actorUserId,
		searchTarget,
		"0",
		{ workerRecords: false },
	);
	expect(settings.kind).toBe("saved");
	await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
	let current = await startAppTest(scope, {
		requestId: "start",
		expectedBlueprintSeq: 0,
		input: {
			purpose: "Keep a missing parent missing until the next entry",
			searchTarget,
		},
	});
	const step = async (action: AppTestAction) => {
		current = await continueAppTest(scope, {
			testId: current.testId,
			requestId: `step-${current.step}`,
			expectedStep: current.step,
			action,
		});
		expect(current.observation.error).toBeUndefined();
		return current.observation;
	};
	await step({ kind: "menu", moduleUuid });
	await step({ kind: "form", formUuid });
	const namespace = appTestNamespace(current.testId);
	const cases = sql.id(namespace, "cases");
	const opening = await sql`SELECT case_id FROM ${cases}`.execute(h.db());
	expect(opening.rows).toEqual([]);
	await step({
		kind: "answer",
		answers: [{ path: "candidate", value: "late" }],
	});
	const edges = sql.id(namespace, "case_indices");
	await sql`INSERT INTO ${cases}(app_id, project_id, case_id, case_type, case_name, status, opened_on, modified_on, owner_id, properties)
		VALUES (${scope.appId}, ${scope.projectId}, 'late', 'person', 'Late arrival', 'open', now(), now(), ${scope.actorUserId}, '{}')`.execute(
		h.db(),
	);
	expect(await step({ kind: "submit" })).toMatchObject({ savedInTest: true });
	const saved = await sql<{ case_name: string; ancestor_id: string | null }>`
		SELECT c.case_name, i.ancestor_id FROM ${cases} c
		LEFT JOIN ${edges} i ON i.case_id = c.case_id
		WHERE c.case_type = 'visit'
	`.execute(h.db());
	expect(saved.rows).toEqual([
		{ case_name: "Recorded visit", ancestor_id: null },
	]);
	await step({ kind: "finish" });
});

it("keeps written case identities in App Test lists and Details until sync", {
	timeout: 20_000,
}, async () => {
	const local = "2013-03-09T06:30:09.007+03";
	const utc = "2013-03-09T03:30:09.007Z";
	const received = "2013-03-09T03:30:09.007000Z";
	let doc = buildDoc({
		appId: scope.appId,
		appName: "Case identity journey",
		caseTypes: [{ name: "person", properties: [] }],
		modules: [
			{
				name: "Visits",
				forms: [
					{
						name: "Record visit",
						type: "survey",
						fields: [f({ kind: "text", id: "note" })],
					},
				],
			},
			{
				name: "People",
				caseType: "person",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						name: "Follow up",
						type: "followup",
						fields: [
							f({
								kind: "text",
								id: "note",
								caseWrite: { caseType: "person", property: "followed_note" },
							}),
						],
					},
				],
			},
		],
	});
	const [visits, people] = doc.moduleOrder;
	const [form] = doc.formOrder[visits];
	const [followup] = doc.formOrder[people];
	doc = editDoc(doc, (doc) => {
		doc.forms[form].caseOperations = [
			{
				uuid: testUuid("clock-id-from-local"),
				id: "local_clock",
				action: "create",
				caseType: "person",
				target: { kind: "new", expr: term(literal(local)) },
				name: term(literal("Local clock")),
			},
			{
				uuid: testUuid("clock-id-from-utc"),
				id: "utc_clock",
				action: "create",
				caseType: "person",
				target: { kind: "new", expr: term(literal(utc)) },
				name: term(literal("UTC clock")),
			},
		];
	});
	const admission = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
	if (!admission.ok) throw new Error(JSON.stringify(admission.findings));
	await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
	await h.seedAppWithBlueprint(doc, {
		id: scope.appId,
		owner: scope.actorUserId,
		projectId: scope.projectId,
	});
	let current = await startAppTest(scope, {
		requestId: "clock-id-start",
		expectedBlueprintSeq: 0,
		input: { purpose: "See written case IDs until the worker syncs" },
	});
	const step = async (action: AppTestAction) => {
		current = await continueAppTest(scope, {
			testId: current.testId,
			expectedStep: current.step,
			requestId: `clock-id-${current.step}`,
			action,
		});
		expect(current.observation.error).toBeUndefined();
		return current.observation;
	};
	await step({ kind: "menu", moduleUuid: visits });
	await step({ kind: "form", formUuid: form });
	await step({
		kind: "answer",
		answers: [{ path: "note", value: "Two clocks" }],
	});
	expect(await step({ kind: "submit" })).toMatchObject({ savedInTest: true });
	await step({ kind: "home" });
	const list = await step({ kind: "menu", moduleUuid: people });
	expect(list).toMatchObject({
		results: {
			kind: "rows",
			rows: [
				{ case_id: local, case_name: "Local clock" },
				{ case_id: utc, case_name: "UTC clock" },
			],
		},
	});
	expect(await step({ kind: "select", caseIds: [local] })).toMatchObject({
		screen: "details",
		record: { case_id: local, case_name: "Local clock" },
		canContinue: true,
	});
	await step({ kind: "continue" });
	await step({ kind: "form", formUuid: followup });
	await step({
		kind: "answer",
		answers: [{ path: "note", value: "Local follow-up" }],
	});
	expect(await step({ kind: "submit" })).toMatchObject({
		savedInTest: true,
		effects: {
			caseDatabasePatch: {
				rows: expect.arrayContaining([
					expect.objectContaining({
						case_id: local,
						properties: { followed_note: "Local follow-up" },
					}),
				]),
			},
		},
	});
	const server = await sql`
		SELECT case_id, properties->>'followed_note' AS note
		FROM ${sql.id(appTestNamespace(current.testId), "cases")}
		WHERE case_id = ${received}
	`.execute(h.db());
	expect(server.rows).toEqual([{ case_id: received, note: "Local follow-up" }]);
	await step({ kind: "home" });
	await step({ kind: "sync" });
	expect(await step({ kind: "menu", moduleUuid: people })).toMatchObject({
		results: {
			kind: "rows",
			rows: [{ case_id: received, case_name: "UTC clock" }],
		},
	});
	const live =
		await sql`SELECT case_id FROM cases WHERE app_id = ${scope.appId}`.execute(
			h.db(),
		);
	expect(live.rows).toEqual([]);
	await step({ kind: "finish" });
});

it.each([
	...linkedExamples.map((example) => ({ example, aliases: false })),
	{ example: linkedExamples[0], aliases: true },
])(
	"saves an imported follow-up in App Test: $example.0 (aliased connections: $aliases)",
	{ timeout: 25_000 },
	async ({
		example: [id, menu, formIndex, identifier, property, path, answer],
		aliases,
	}) => {
		const imported = await readLinkedExample(id, scope.appId);
		const advanced = id.startsWith("hq-advanced/");
		const moduleUuid = imported.moduleOrder[menu];
		const formUuid = imported.formOrder[moduleUuid][formIndex];
		const doc = aliases
			? produce(imported, (draft) => {
					const field = Object.values(draft.fields).find(
						(f) => f.id === "members" && draft.fieldParent[f.uuid] === formUuid,
					);
					const op = draft.forms[formUuid].caseOperations?.find((op) =>
						op.writes?.some((w) => w.fromLinkedRecord),
					);
					const parent = op?.writes?.find((w) => w.fromLinkedRecord);
					if (field?.kind !== "int" || !op?.writes || !parent)
						throw new Error("Missing the imported linked answer");
					const blank = testUuid("blank-members-answer");
					draft.fields[blank] = { ...field, id: "blank_members", uuid: blank };
					delete draft.fields[blank].default_value;
					draft.fieldOrder[formUuid].push(blank);
					draft.fieldParent[blank] = formUuid;
					// Reverse authoring order: HQ processes parent first and user second.
					op.writes.unshift({ ...parent, via: [{ identifier: "user" }] });
					parent.value = term(formField(blank));
				})
			: imported;
		const admission = mutationCommitVerdict(
			doc,
			[],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!admission.ok) throw new Error(JSON.stringify(admission.findings));
		await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
		await h.seedAppWithBlueprint(doc, {
			id: scope.appId,
			owner: scope.actorUserId,
			projectId: scope.projectId,
		});
		let current = await startAppTest(scope, {
			requestId: "start",
			expectedBlueprintSeq: 0,
			input: {
				purpose: "Save to the district linked to the household",
				scenario: {
					records: [
						{ id: "home", caseType: "household" },
						{ id: "member", caseType: "member" },
					],
				},
			},
		});
		const namespace = appTestNamespace(current.testId);
		const cases = sql.id(namespace, "cases");
		const edges = sql.id(namespace, "case_indices");
		// This connection and its target come from case data outside the imported app.
		await sql`INSERT INTO ${cases}(app_id, project_id, case_id, case_type, case_name, status, opened_on, modified_on, owner_id, properties)
		VALUES (${scope.appId}, ${scope.projectId}, 'district-one', 'district', 'District', 'open', now(), now(), ${scope.actorUserId}, '{}')`.execute(
			h.db(),
		);
		const route = identifier.split("/");
		let sourceId = !advanced && menu === 1 ? "member" : "home";
		await sql`INSERT INTO ${edges}(case_id, ancestor_id, target_case_type, identifier, relationship, depth)
			VALUES ('member', 'home', 'household', 'parent', 'child', 1)`.execute(
			h.db(),
		);
		for (const [position, hop] of route.entries()) {
			const final = position === route.length - 1;
			const targetId = final ? "district-one" : `waypoint-${position}`;
			const targetType = final ? "district" : "waypoint";
			if (!final)
				await sql`INSERT INTO ${cases}(app_id, project_id, case_id, case_type, case_name, status, opened_on, modified_on, owner_id, properties)
				VALUES (${scope.appId}, ${scope.projectId}, ${targetId}, ${targetType}, 'Waypoint', 'open', now(), now(), ${scope.actorUserId}, '{}')`.execute(
					h.db(),
				);
			await sql`INSERT INTO ${edges}(case_id, ancestor_id, target_case_type, identifier, relationship, depth)
				VALUES (${sourceId}, ${targetId}, ${targetType}, ${hop}, 'child', 1)`.execute(
				h.db(),
			);
			sourceId = targetId;
		}

		if (aliases)
			await sql`INSERT INTO ${edges}(case_id, ancestor_id, target_case_type, identifier, relationship, depth)
		VALUES ('home', 'district-one', 'district', 'user', 'child', 1)`.execute(
				h.db(),
			);
		const step = async (action: AppTestAction) => {
			current = await continueAppTest(scope, {
				testId: current.testId,
				expectedStep: current.step,
				requestId: `step-${current.step}`,
				action,
			});
			expect(current.observation.error).toBeUndefined();
			return current.observation;
		};
		await step({ kind: "sync" });
		if (current.observation.screen === "device-home")
			await step({ kind: "continue" });
		await step({ kind: "menu", moduleUuid });
		// Advanced forms ask for their first load and then the member.
		for (let n = 0; n < 7 && current.observation.screen !== "form"; n++) {
			if (
				current.observation.screen === "menu" ||
				current.observation.screen === "home"
			)
				await step({ kind: "form", formUuid });
			else if (current.observation.screen === "details")
				await step({ kind: "continue" });
			else if (current.observation.screen === "browse") {
				const results = z
					.object({ rows: z.array(z.object({ case_id: z.string() })) })
					.parse(current.observation.results);
				expect(results.rows).toHaveLength(1);
				await step({ kind: "select", caseIds: [results.rows[0].case_id] });
			} else throw new Error(JSON.stringify(current.observation));
		}
		expect(current.observation.screen).toBe("form");
		await step({
			kind: "answer",
			answers: [{ path: path.slice("/data/".length), value: String(answer) }],
		});
		for (
			let page = 0;
			page < doc.fieldOrder[formUuid].length && !current.observation.canSubmit;
			page++
		)
			await step({ kind: "pageNext" });
		expect(await step({ kind: "submit" })).toMatchObject({ savedInTest: true });
		expect(
			(
				await sql<{
					properties: unknown;
				}>`SELECT properties FROM ${cases} WHERE case_id = 'district-one'`.execute(
					h.db(),
				)
			).rows,
		).toEqual([{ properties: { [property]: answer } }]);
		await step({ kind: "finish" });
	},
);

it.each(["guarded", "repeated"] as const)(
	"submits a %s worker record update through an isolated App Test journey",
	// Each outcome completes a separately persisted journey, including its
	// real PostgreSQL opening, submission, and cleanup.
	{ timeout: 15_000 },
	async (scopeKind) => {
		const repeated = scopeKind === "repeated";
		const members = testUuid("app-test-worker-members");
		const member = testUuid("app-test-worker-member");
		const decision = testUuid("app-test-worker-decision");
		const detail = testUuid("app-test-worker-detail");
		let doc = buildDoc({
			modules: [
				{
					name: "Tasks",
					forms: [
						{
							name: "Record a note",
							type: "survey",
							fields: repeated
								? [
										f({ kind: "int", uuid: decision, id: "decision" }),
										f({
											kind: "repeat",
											uuid: members,
											id: "members",
											repeat_mode: "count_bound",
											repeat_count: term(formField(decision)),
											children: [
												f({ kind: "text", uuid: member, id: "member" }),
											],
										}),
									]
								: [f({ kind: "text", uuid: decision, id: "decision" })],
						},
					],
				},
			],
		});
		const moduleUuid = doc.moduleOrder[0];
		const formUuid = doc.formOrder[moduleUuid][0];
		doc = editDoc(doc, (doc) => {
			doc.userProperties = {
				[detail]: { uuid: detail, slug: "visit_note", label: "Visit note" },
			};
			doc.userPropertyOrder = [detail];
			doc.forms[formUuid].caseOperations = [
				{
					uuid: testUuid("app-test-conditional-worker-write"),
					id: "save_worker_note",
					action: "update",
					caseType: "commcare-user",
					target: { kind: "worker-record" },
					...(repeated
						? { forEach: { repeat: members } }
						: {
								condition: eq(term(formField(decision)), literal("save")),
							}),
					writes: [
						{
							property: "visit_note",
							value: term(repeated ? formField(member) : literal("visited")),
						},
					],
				},
			];
		});
		const verdict = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
		if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
		await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
		await h.seedAppWithBlueprint(doc, {
			id: scope.appId,
			owner: scope.actorUserId,
			projectId: scope.projectId,
		});
		for (const saves of [false, true]) {
			const answer = repeated ? (saves ? "2" : "0") : saves ? "save" : "keep";
			let current = await startAppTest(scope, {
				requestId: `${scopeKind}-worker-${answer}`,
				expectedBlueprintSeq: 0,
				input: { purpose: "Record the note when the answer calls for it" },
			});
			const step = async (action: AppTestAction) => {
				current = await continueAppTest(scope, {
					testId: current.testId,
					requestId: `step-${current.step}`,
					expectedStep: current.step,
					action,
				});
				return current.observation;
			};
			const rows = () =>
				sql<{ case_id: string; value: string | null }>`
			SELECT case_id, properties->>'visit_note' AS value
			FROM ${sql.id(appTestNamespace(current.testId), "cases")}
			WHERE case_type = 'commcare-user' AND properties->>'hq_user_id' = ${scope.actorUserId}
		`.execute(h.db());
			await step({ kind: "menu", moduleUuid });
			await step({ kind: "form", formUuid });
			const before = (await rows()).rows;
			expect(before).toEqual([{ case_id: expect.any(String), value: "" }]);
			await step({
				kind: "answer",
				answers: [{ path: "decision", value: answer }],
			});
			if (repeated && saves) {
				await step({
					kind: "answer",
					answers: [
						{ path: "members[0]/member", value: "first" },
						{ path: "members[1]/member", value: "last" },
					],
				});
			}
			expect(await step({ kind: "submit" })).toMatchObject({
				savedInTest: true,
			});
			expect((await rows()).rows).toEqual([
				{
					case_id: before[0].case_id,
					value: saves ? (repeated ? "last" : "visited") : before[0].value,
				},
			]);
			await step({ kind: "finish" });
		}
	},
);

it.each([
	["keep", "initial-owner"],
	["transfer", "later-owner"],
])(
	"submits a fresh case with its guarded owner outcome (%s)",
	async (answer, owner) => {
		const decision = testUuid("app-test-later-owner-decision");
		let doc = buildDoc({
			caseTypes: [
				{
					name: "visit",
					properties: [{ name: "result", label: "Result", data_type: "text" }],
				},
			],
			modules: [
				{
					name: "Visits",
					forms: [
						{
							name: "Record a visit",
							type: "survey",
							fields: [f({ kind: "text", uuid: decision, id: "decision" })],
						},
					],
				},
			],
		});
		const moduleUuid = doc.moduleOrder[0];
		const formUuid = doc.formOrder[moduleUuid][0];
		doc = editDoc(doc, (doc) => {
			doc.forms[formUuid].caseOperations = [
				{
					uuid: testUuid("app-test-guarded-fresh-owner"),
					id: "record_visit",
					action: "create",
					caseType: "visit",
					target: { kind: "new" },
					name: term(literal("Visit")),
					owner: term(literal("initial-owner")),
					ownerAfterCreate: {
						value: term(literal("later-owner")),
						condition: eq(term(formField(decision)), literal("transfer")),
					},
					writes: [{ property: "result", value: term(formField(decision)) }],
				},
			];
		});
		const verdict = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
		if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
		await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
		await h.seedAppWithBlueprint(doc, {
			id: scope.appId,
			owner: scope.actorUserId,
			projectId: scope.projectId,
		});

		let current = await startAppTest(scope, {
			requestId: `later-owner-${answer}`,
			expectedBlueprintSeq: 0,
			input: { purpose: "Check the new visit's owner and saved result" },
		});
		const step = async (action: AppTestAction) => {
			current = await continueAppTest(scope, {
				testId: current.testId,
				requestId: `step-${current.step}`,
				expectedStep: current.step,
				action,
			});
			return current.observation;
		};
		const rows = () =>
			sql<{ case_id: string; owner_id: string; sibling: string }>`
		SELECT case_id, owner_id, properties->>'result' AS sibling
		FROM ${sql.id(appTestNamespace(current.testId), "cases")}
		WHERE case_type = 'visit'
	`.execute(h.db());
		await step({ kind: "menu", moduleUuid });
		await step({ kind: "form", formUuid });
		expect((await rows()).rows).toEqual([]);
		await step({
			kind: "answer",
			answers: [{ path: "decision", value: answer }],
		});
		expect(await step({ kind: "submit" })).toMatchObject({ savedInTest: true });
		expect((await rows()).rows).toEqual([
			{ case_id: expect.any(String), owner_id: owner, sibling: answer },
		]);
		await step({ kind: "finish" });
	},
);

it("shows shared worker wording for a menu, form, record choice submit button and confirmation in each language", {
	timeout: 15_000,
}, async () => {
	let initial = buildDoc({
		modules: [
			{
				name: "Patients",
				caseType: "patient",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						name: "Visit",
						type: "followup",
						fields: [f({ kind: "text", id: "notes", label: "Notes" })],
					},
					{
						name: "Survey",
						type: "survey",
						fields: [f({ kind: "text", id: "notes", label: "Notes" })],
					},
				],
			},
		],
		caseTypes: [{ name: "patient", properties: [] }],
	});
	const menu = initial.moduleOrder[0],
		form = initial.formOrder[menu][0];
	initial = editDoc(initial, (initial) => {
		initial.forms[form].submissionConfirmation = { text: "**Visit saved.**" };
	});
	const receipts = ["**Visit saved.**", "Visite enregistrée."] as const;
	const receiptId = makeTranslationUnitId(
		"form",
		form,
		"submission-confirmation",
	);
	const labels = [
		[generatedWordingId(menu, "menuTitle"), "Worker visits", "Visites"],
		[generatedWordingId(form, "formTitle"), "Record visit", "Noter la visite"],
		[
			generatedWordingId(menu, "selectCase"),
			"Use this patient",
			"Choisir ce patient",
		],
		[
			generatedWordingId(form, "submitButton"),
			"Finish visit",
			"Terminer la visite",
		],
	] as const;
	/* A source-language override changes the source a translation is made
	 * from, so French is recorded against the English wording it translates. */
	const translate = (
		from: import("@/lib/domain").BlueprintDoc,
		language: "eng" | "fra",
		head: readonly import("@/lib/doc/types").Mutation[] = [],
	) => {
		const units = new Map(
			collectTranslationUnits(from).map((unit) => [unit.id, unit]),
		);
		const receipt = units.get(receiptId);
		if (!receipt) throw new Error("Missing submission confirmation");
		const verdict = mutationCommitVerdict(
			from,
			[
				...head,
				...(language === "fra"
					? [
							{
								kind: "setTranslation" as const,
								language,
								unitId: receiptId,
								entry: {
									value: receipts[1],
									sourceFingerprint: receipt.sourceFingerprint,
									origin: "human" as const,
									review: "reviewed" as const,
									translatedFrom: "eng",
								},
							},
						]
					: []),
				...labels.map(([id, english, french]) => {
					const unit = units.get(id);
					if (!unit) throw Error(`Missing wording for ${id}`);
					return {
						kind: "setTranslation" as const,
						language,
						unitId: id,
						entry: {
							value: language === "fra" ? french : english,
							sourceFingerprint: unit.sourceFingerprint,
							origin: "human" as const,
							review: "reviewed" as const,
							translatedFrom: "eng",
						},
					};
				}),
			],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!verdict.ok) throw Error(JSON.stringify(verdict.findings));
		return verdict.nextDoc;
	};
	const doc = translate(
		translate(initial, "eng", [
			{ kind: "addLanguage", language: { language: "fra" }, wireCode: "fra" },
		]),
		"fra",
	);
	await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
	await h.seedAppWithBlueprint(doc, {
		id: scope.appId,
		owner: scope.actorUserId,
		projectId: scope.projectId,
	});
	const call = sharedJourneyCalls(doc);
	let current = stepSchema.parse(
		await call("startAppTest", {
			purpose: "Check worker-facing labels",
			platform: "web-apps",
			scenario: { records: [{ id: "one", caseType: "patient", name: "Maya" }] },
		}),
	);
	const step = async (action: AppTestAction) => {
		current = stepSchema.parse(
			await call("continueAppTest", {
				testId: current.testId,
				expectedStep: current.step,
				action,
			}),
		);
		expect(current.observation.error).toBeUndefined();
		return current.observation;
	};
	for (const [language, index] of [
		["eng", 1],
		["fra", 2],
	] as const) {
		expect(
			await step({ kind: "language", language: { language } }),
		).toMatchObject({
			screen: "home",
			menus: expect.arrayContaining([
				expect.objectContaining({ uuid: menu, name: labels[0][index] }),
			]),
		});
		expect(await step({ kind: "menu", moduleUuid: menu })).toMatchObject({
			name: labels[0][index],
			forms: expect.arrayContaining([
				expect.objectContaining({ uuid: form, name: labels[1][index] }),
			]),
		});
		expect(await step({ kind: "form", formUuid: form })).toMatchObject({
			screen: "browse",
		});
		// The record choice's own wording labels only Web Apps' several-case
		// Continue (`multi_select_continue_button.html`); a single case's
		// details keep the platform's own Continue.
		const details = await step({ kind: "select", caseIds: ["one"] });
		expect(details).toMatchObject({ screen: "details" });
		expect(details).not.toMatchObject({
			controls: { continue: labels[2][index] },
		});
		expect(await step({ kind: "continue" })).toMatchObject({
			screen: "form",
			controls: { submit: labels[3][index] },
		});
		expect(await step({ kind: "submit" })).toMatchObject({
			savedInTest: true,
			submissionConfirmation: receipts[index - 1],
		});
		await step({ kind: "home" });
	}
	await step({ kind: "finish" });
});

it("commits a registration and finishes in one batch with replayable evidence and no retained test records", async () => {
	const doc = await createEvaluationApp(
		[
			{
				name: "Clients",
				caseType: "client",
				forms: [{ name: "Register", type: "registration" }],
			},
		],
		[
			{
				toolName: "addFields",
				input: {
					moduleUuid: "Clients",
					formUuid: "Register",
					fields: [{ id: "name", kind: "text", label: "Name", required: true }],
				},
			},
			{
				toolName: "updateForm",
				input: {
					moduleUuid: "Clients",
					formUuid: "Register",
					recordName: "#form/name",
				},
			},
			{
				toolName: "removeField",
				input: {
					moduleUuid: "Clients",
					formUuid: "Register",
					fieldUuid: "fixture_placeholder",
				},
			},
		],
	);
	await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
	await h.seedAppWithBlueprint(doc, {
		id: scope.appId,
		owner: scope.actorUserId,
		projectId: scope.projectId,
	});
	const call = sharedJourneyCalls(doc);
	const started = stepSchema.parse(
		await call("startAppTest", { purpose: "Register and finish atomically" }),
	);
	await call("continueAppTest", {
		testId: started.testId,
		expectedStep: 0,
		actions: [
			{ action: { kind: "menu", moduleUuid: "Clients" } },
			{ action: { kind: "form", formUuid: "Register" } },
		],
	});
	const input = {
		testId: started.testId,
		expectedStep: 2,
		actions: [
			{
				action: { kind: "answer", answers: [{ path: "name", value: "Maya" }] },
			},
			{ action: { kind: "submit" }, expect: { submitted: true } },
			{ action: { kind: "finish" } },
		],
	};
	const beforeCases = (
		await sql`SELECT * FROM ${sql.id(appTestNamespace(started.testId), "cases")}`.execute(
			h.db(),
		)
	).rows;
	// Fail after the namespace has been dropped but before its response receipt
	// persists: the entire answer/submit/finish call must still roll back.
	await sql`CREATE FUNCTION reject_disposal_receipt() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'receipt persistence failed'; END $$`.execute(
		h.db(),
	);
	await sql`CREATE TRIGGER reject_disposal_receipt BEFORE INSERT ON app_test_requests
  FOR EACH ROW WHEN (NEW.request_id = 'register-and-finish') EXECUTE FUNCTION reject_disposal_receipt()`.execute(
		h.db(),
	);
	await expect(
		call("continueAppTest", input, "register-and-finish"),
	).rejects.toThrow("receipt persistence failed");
	const rolledBack = await readAppTestSteps({
		...scope,
		testId: started.testId,
	});
	expect(rolledBack).toMatchObject({ step: 2, disposed_at: null });
	expect(rolledBack.steps.map((step) => step.step)).toEqual([0, 1, 2]);
	expect(
		(
			await sql`SELECT * FROM ${sql.id(appTestNamespace(started.testId), "cases")}`.execute(
				h.db(),
			)
		).rows,
	).toEqual(beforeCases);
	expect(
		(
			await sql`SELECT 1 FROM ${sql.id(appTestNamespace(started.testId), "form_submission_intents")}`.execute(
				h.db(),
			)
		).rows,
	).toEqual([]);
	expect(
		await h
			.db()
			.selectFrom("app_test_requests")
			.select("request_id")
			.where("test_id", "=", started.testId)
			.where("request_id", "=", "register-and-finish")
			.execute(),
	).toEqual([]);
	await sql`DROP TRIGGER reject_disposal_receipt ON app_test_requests`.execute(
		h.db(),
	);
	const response = await call("continueAppTest", input, "register-and-finish");
	expect(response).toMatchObject({
		step: 5,
		observation: { ended: true },
		results: [
			{ step: 3 },
			{
				step: 4,
				observation: {
					savedInTest: true,
					evidence: { caseTransaction: "committed" },
				},
			},
			{ step: 5, observation: { ended: true } },
		],
	});
	expect(await call("continueAppTest", input, "register-and-finish")).toEqual(
		response,
	);
	const history = await readAppTestSteps({ ...scope, testId: started.testId });
	expect(history.disposed_at).not.toBeNull();
	expect(history.steps.map((step) => step.step)).toEqual([0, 1, 2, 3, 4, 5]);
	expect(history.steps[4].observation).toMatchObject({ savedInTest: true });
	expect(
		(
			await sql`SELECT 1 FROM pg_namespace WHERE nspname = ${appTestNamespace(started.testId)}`.execute(
				h.db(),
			)
		).rows,
	).toEqual([]);
	expect(
		(
			await sql`SELECT 1 FROM public.cases WHERE app_id = ${scope.appId}`.execute(
				h.db(),
			)
		).rows,
	).toEqual([]);
});

function sharedJourneyCalls(doc: import("@/lib/domain").BlueprintDoc) {
	const author = makeAuthoringHarness(
		{
			appId: scope.appId,
			projectId: scope.projectId,
			userId: scope.actorUserId,
		},
		doc,
	);
	const workspace = new CanonicalMutationWorkspace({
		host: author.host,
		initialDoc: doc,
		baseSeq: 0,
	});
	return async (name: string, input: unknown, requestId?: string) => {
		const entry = SHARED_TOOL_REGISTRY.find((entry) => entry.saName === name);
		if (!entry) throw new Error("Missing shared tool");
		return workspace.invoke({
			toolName: name,
			requestId,
			execute: async (ctx) => {
				const result = await runSharedToolCall(
					entry,
					authoringToolSchema(name, entry.tool.inputSchema).authored.parse(
						input,
					),
					ctx,
				);
				if (result.kind !== "read")
					throw new Error("Expected a journey observation");
				return result.data;
			},
		});
	};
}

it.each(["basic", "home", "new-case"] as const)(
	"admits registration only after an empty search and continues from the submitted case (%s)",
	// Seven persisted steps, each its own locked transaction and evaluation,
	// and each one part of the contract (the refused Register before the
	// search, the search, the prefilled form, the answer the return shows,
	// the submit), so give it the budget of the file's other journeys.
	{ timeout: 15_000 },
	async (destination) => {
		const doc = noMatchesWireFixture(destination);
		await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
		await h.seedAppWithBlueprint(doc, {
			id: scope.appId,
			owner: scope.actorUserId,
			projectId: scope.projectId,
		});
		let current = await startAppTest(scope, {
			requestId: "start",
			expectedBlueprintSeq: 0,
			input: { purpose: "Search before registering" },
		});
		let request = 0;
		const step = async (action: AppTestAction) => {
			current = await continueAppTest(scope, {
				testId: current.testId,
				requestId: `step-${++request}`,
				expectedStep: current.step,
				action,
			});
			return current.observation;
		};
		expect(await step({ kind: "menu", moduleUuid: HOST_MODULE })).toMatchObject(
			{ screen: "search" },
		);
		expect(await step({ kind: "form", formUuid: REGISTER_FORM })).toMatchObject(
			{ completed: false },
		);
		expect(
			await step({
				kind: "search",
				answers: [{ name: "patient_name", value: "Maya" }],
			}),
		).toMatchObject({
			results: { kind: "empty" },
			registration: { uuid: REGISTER_FORM },
		});
		expect(await step({ kind: "form", formUuid: REGISTER_FORM })).toMatchObject(
			{
				questions: expect.arrayContaining([
					expect.objectContaining({ value: "Maya" }),
				]),
			},
		);
		await step({
			kind: "answer",
			answers: [{ path: "case_name", value: "Corrected name" }],
		});
		const saved = await step({ kind: "submit" });
		expect(saved.savedInTest).toBe(true);
		if (destination === "home") {
			expect(saved.screen).toBe("home");
		} else if (destination === "new-case") {
			const selection = [
				expect.objectContaining({ caseName: "Corrected name" }),
			];
			expect(saved).toMatchObject({ screen: "menu", selected: selection });
			expect(
				await step({ kind: "form", formUuid: FOLLOWUP_FORM }),
			).toMatchObject({
				screen: "form",
			});
			expect(await step({ kind: "back" })).toMatchObject({
				screen: "menu",
				selected: selection,
			});
			expect(await step({ kind: "back" })).toMatchObject({
				screen: "results",
				results: {
					rows: [expect.objectContaining({ case_name: "Corrected name" })],
				},
			});
		} else {
			// The frame ends on the search keyed to the new case, which Web Apps
			// shows with no row and no Register (`proof/webapps/test_empty_search_registration.py`).
			expect(saved).toMatchObject({
				screen: "results",
				results: { kind: "empty" },
			});
			expect(saved.registration).toBeUndefined();
		}
	},
);

it("keeps the last Search checks when clearing a field restores the opening draft", async () => {
	const phone = testUuid("search-phone");
	const total = count(term(input(phone)));
	const config = caseListConfig([{ field: "case_name", header: "Name" }]);
	config.searchInputs = [
		simpleSearchInputDef(phone, "phone", "Phone", "text", "phone", {
			default: term(literal("")),
		}),
		simpleSearchInputDef(NAME_INPUT, "case_name", "Name", "text", "case_name", {
			required: { when: gt(total, literal(0)), message: "Please add a name." },
		}),
		simpleSearchInputDef(
			testUuid("search-code"),
			"code",
			"Code",
			"text",
			"code",
			{
				required: {
					when: eq(total, literal(0)),
					message: "Please add a code.",
				},
			},
		),
	];
	const doc = buildDoc({
		appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "web-apps" },
		caseTypes: [
			{
				name: "person",
				properties: [
					{ name: "phone", label: "Phone" },
					{ name: "code", label: "Code" },
				],
			},
		],
		modules: [
			{
				name: "People",
				caseType: "person",
				caseListConfig: config,
				caseSearchConfig: { formsReadSearch: true },
				forms: [
					{
						name: "Visit",
						type: "followup",
						fields: [f({ id: "note", kind: "text" })],
					},
				],
			},
		],
	});
	const verdict = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
	if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
	await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
	await h.seedAppWithBlueprint(verdict.nextDoc, {
		id: scope.appId,
		owner: scope.actorUserId,
		projectId: scope.projectId,
	});
	let current = await startAppTest(scope, {
		requestId: "start",
		expectedBlueprintSeq: 0,
		input: { purpose: "Repeat a search after clearing a field" },
	});
	const step = async (action: AppTestAction) => {
		current = await continueAppTest(scope, {
			testId: current.testId,
			requestId: `step-${current.step}`,
			expectedStep: current.step,
			action,
		});
		return current.observation;
	};
	await step({ kind: "menu", moduleUuid: doc.moduleOrder[0] });
	const check = async (value?: string) => {
		const observed = await step({
			kind: "search",
			answers: value === undefined ? [] : [{ name: "case_name", value }],
		});
		return z
			.object({ errors: z.record(z.string(), z.string()) })
			.parse(observed.search).errors;
	};
	expect(await check()).toEqual({ case_name: "Please add a name." });
	expect(await check()).toEqual({ case_name: "Please add a name." });
	expect(await check("Ada")).toEqual({ code: "Please add a code." });
	expect(await check("")).toEqual({ code: "Please add a code." });
	expect(await check()).toEqual({ code: "Please add a code." });
});

it.each([
	["off", false, false],
	["on", true, false],
	["on with a required field", true, true],
] as const)(
	"offers Clear for a submitted name only while the Search pane stays beside Results (%s)",
	async (_label, searchOnClear, required) => {
		const doc = editDoc(noMatchesDoc(), (doc) => {
			const mod = doc.modules[HOST_MODULE];
			if (
				!mod?.caseSearchConfig ||
				"searchActionEnabled" in mod.caseSearchConfig
			)
				throw new Error("The worker journey needs an ordinary search.");
			if (searchOnClear) mod.caseSearchConfig.searchOnClear = true;
			/* Web Apps skips the search after Clear while a required field is
			 * blank, and shows no error for it (`query.js::updateSearchResults`). */
			if (required && mod.caseListConfig)
				mod.caseListConfig.searchInputs = mod.caseListConfig.searchInputs.map(
					(input) =>
						input.kind === "hidden" || input.kind === "address"
							? input
							: { ...input, required: {} },
				);
		});
		const { step, search } = await startPatientSearch(doc);
		const typed = await search("Nia");
		const oneMatch = {
			screen: "results",
			search: { answers: [{ name: "patient_name", value: "Nia" }] },
			results: { rows: [{ case_id: "nia" }] },
		};
		expect(typed).toMatchObject(oneMatch);
		const allMatches = {
			screen: "results",
			completed: true,
			search: { answers: [], errors: {} },
			results: {
				rows: expect.arrayContaining([
					expect.objectContaining({ case_id: "maya-1" }),
					expect.objectContaining({ case_id: "maya-2" }),
					expect.objectContaining({ case_id: "nia" }),
				]),
			},
		};
		if (!searchOnClear) {
			// Search again opens blank. The submitted name only belongs to
			// Results, so even a direct Clear must leave that page intact.
			expect(typed.actions).not.toContain("clearSearch");
			expect(typed.controls).not.toHaveProperty("clearSearch");
			expect(await step({ kind: "clearSearch" })).toMatchObject({
				completed: false,
				error: "This screen has no search to clear.",
			});
			expect(await step({ kind: "observe" })).toMatchObject(oneMatch);
			expect(await step({ kind: "search", answers: [] })).toMatchObject(
				allMatches,
			);
			return;
		}
		expect(typed).toMatchObject({
			actions: expect.arrayContaining(["clearSearch"]),
			controls: { clearSearch: "Clear search" },
		});
		const cleared = await step({ kind: "clearSearch" });
		expect(cleared.actions).not.toContain("clearSearch");
		if (required) {
			expect(cleared).toMatchObject({
				screen: "search",
				search: { answers: [], errors: {} },
			});
			expect(cleared.results).toBeUndefined();
		} else expect(cleared).toMatchObject(allMatches);
	},
);

async function openPatients(
	workflow: "searchFirst" | "skipToResults",
	selection?: "multiple",
) {
	const offered = testUuid("journey-offered-registration");
	const list = caseListConfig([{ field: "case_name", header: "Name" }]);
	let doc = buildDoc({
		appName: "Registry",
		appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "web-apps" },
		caseTypes: [
			{
				name: "patient",
				properties: [{ name: "case_name", label: proseText("Name") }],
			},
		],
		modules: [
			{
				uuid: HOST_MODULE,
				name: "Patients",
				caseType: "patient",
				caseListConfig: {
					...list,
					...(selection && { selection: { kind: selection, maximum: 5 } }),
					searchInputs: [
						simpleSearchInputDef(
							NAME_INPUT,
							"patient_name",
							"Patient name",
							"text",
							"case_name",
							{ required: { message: "Please add a name." } },
						),
					],
				},
				caseSearchConfig: {
					formsReadSearch: true,
					...(workflow === "skipToResults" && { workflow }),
				},
				forms: [
					{
						uuid: FOLLOWUP_FORM,
						name: "Visit",
						type: "followup",
						fields: [f({ kind: "text", id: "note", label: proseText("Note") })],
					},
				],
			},
			{
				name: "Registration",
				caseType: "patient",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						uuid: offered,
						name: "Register patient",
						type: "registration",
						fields: [
							f({
								kind: "text",
								id: "case_name",
								label: proseText("Name"),
								caseWrite: { caseType: "patient", property: "case_name" },
							}),
						],
					},
				],
			},
		],
	});
	doc = editDoc(doc, (doc) => {
		doc.modules[HOST_MODULE].caseListRegistrationForm = {
			kind: "always",
			formUuid: offered,
			afterSubmit: "case-list",
		};
	});
	return { ...(await startPatientSearch(doc)), offered };
}

async function startPatientSearch(doc: BlueprintDoc) {
	admitNoMatchesDoc(doc);
	await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
	await h.seedAppWithBlueprint(doc, {
		id: scope.appId,
		owner: scope.actorUserId,
		projectId: scope.projectId,
	});
	let current = await startAppTest(scope, {
		requestId: "start",
		expectedBlueprintSeq: 0,
		input: {
			purpose: "Register from a searched list",
			scenario: {
				records: [
					{ id: "maya-1", caseType: "patient", name: "Maya" },
					{ id: "maya-2", caseType: "patient", name: "Maya" },
					{ id: "nia", caseType: "patient", name: "Nia" },
				],
			},
		},
	});
	let request = 0;
	const step = async (action: AppTestAction) => {
		current = await continueAppTest(scope, {
			testId: current.testId,
			requestId: `step-${++request}`,
			expectedStep: current.step,
			action,
		});
		return current.observation;
	};
	if (doc.appSettings.runsOnlyOn === "android") {
		await step({ kind: "continue" });
	}
	await step({ kind: "menu", moduleUuid: HOST_MODULE });
	const search = (value: string) =>
		step({
			kind: "search",
			answers: [{ name: "patient_name", value }],
		});
	return { step, search };
}

it.each([
	["Search again", "strict", false, false],
	["Search again after automatic Results", "", false, true],
	["Search beside Results", "strict", true, false],
] as const)(
	"clears the only starting answer when a hidden value blocks an untouched Search (%s)",
	async (_label, startingValue, searchOnClear, skipToResults) => {
		const mode = testUuid("search-mode");
		const message = "Please add a name.";
		const doc = editDoc(noMatchesDoc(), (doc) => {
			const menu = doc.modules[HOST_MODULE];
			menu.caseSearchConfig = {
				formsReadSearch: true,
				...(skipToResults && { workflow: "skipToResults" as const }),
				...(searchOnClear && { searchOnClear: true as const }),
			};
			const list = menu.caseListConfig;
			if (!list) throw new Error("The patients menu needs a list.");
			list.searchInputs = [
				hiddenSearchInputDef(
					mode,
					"mode",
					"Mode",
					term(literal(startingValue)),
				),
				simpleSearchInputDef(
					NAME_INPUT,
					"patient_name",
					"Patient name",
					"text",
					"case_name",
					{
						required: {
							when: gt(count(term(input(mode))), literal(0)),
							message,
						},
					},
				),
			];
		});
		const { step } = await startPatientSearch(doc);
		const press = () => step({ kind: "search", answers: [] });
		const blocked = {
			screen: "search",
			completed: false,
			search: {
				questions: [{ name: "patient_name" }],
				answers: [],
				errors: { patient_name: message },
			},
			actions: expect.arrayContaining(["clearSearch"]),
			controls: { clearSearch: "Clear search" },
		};
		expect(await press()).toMatchObject(blocked);
		// Observing a failed manual search must never launch the default
		// query again. Even an empty starting node still blocks another press.
		if (skipToResults) expect(await press()).toMatchObject(blocked);
		const cleared = await step({ kind: "clearSearch" });
		expect(cleared).toMatchObject({
			screen: searchOnClear ? "results" : "search",
			completed: true,
			search: { answers: [], errors: {} },
		});
		expect(cleared.actions).not.toContain("clearSearch");
		expect(await step({ kind: "clearSearch" })).toMatchObject({
			completed: false,
			error: "This screen has no search to clear.",
		});
		const found = await press();
		expect(found).toMatchObject({ screen: "results", completed: true });

		// A press in the pane beside Results keeps the cleared widgets.
		// Search again instead restores the hidden answer, even a blank one.
		if (searchOnClear) {
			expect(found.actions).not.toContain("clearSearch");
			await step({ kind: "home" });
			await step({ kind: "menu", moduleUuid: HOST_MODULE });
		} else {
			expect(found).toMatchObject({
				actions: expect.arrayContaining(["clearSearch"]),
				controls: { clearSearch: "Search again → Clear search" },
			});
			expect(await step({ kind: "clearSearch" })).toMatchObject({
				screen: "search",
				completed: true,
				search: { answers: [], errors: {} },
			});
			expect(await press()).toMatchObject({
				screen: "results",
				completed: true,
			});
		}
		expect(await press()).toMatchObject(blocked);
		await step({ kind: "finish" });
	},
);

it.each(["searchFirst", "skipToResults"] as const)(
	"keeps a rejected Search on its prompts after a successful Search (%s)",
	async (workflow) => {
		const { step, search, offered } = await openPatients(workflow, "multiple");
		expect(await search("Nia")).toMatchObject({
			screen: "results",
			results: { rows: [{ case_id: "nia" }] },
			registration: { uuid: offered },
			actions: expect.arrayContaining(["checkRecords"]),
		});
		const check = { kind: "checkRecords" as const, caseIds: ["nia"] };
		expect(await step({ ...check, checked: true })).toMatchObject({
			checkedCount: 1,
		});
		expect(await step({ ...check, checked: false })).toMatchObject({
			checkedCount: 0,
		});
		const rejected = await search("");
		expect(rejected).toMatchObject({
			screen: "search",
			completed: false,
			search: { answers: [], errors: { patient_name: "Please add a name." } },
			actions: expect.arrayContaining(["search"]),
		});
		expect(rejected.results).toBeUndefined();
		expect(rejected.registration).toBeUndefined();
		const staleActions: AppTestAction[] = [
			{ ...check, checked: false },
			{ kind: "select", caseIds: ["nia"] },
			{ kind: "page", offset: 50 },
			{ kind: "form", formUuid: offered },
		];
		for (const action of staleActions) {
			expect(rejected.actions).not.toContain(action.kind);
			expect(await step(action)).toMatchObject({ completed: false });
		}
		expect(await search("Maya")).toMatchObject({
			screen: "results",
			completed: true,
			results: { rows: [{ case_name: "Maya" }, { case_name: "Maya" }] },
			registration: { uuid: offered },
		});
	},
);

it("keeps Android on Search without Register or paging after zero matches", async () => {
	const doc = editDoc(noMatchesDoc(), (doc) => {
		doc.appSettings.runsOnlyOn = "android";
	});
	const { step, search } = await startPatientSearch(doc);
	const empty = await search("Zed");
	expect(empty).toMatchObject({
		screen: "search",
		completed: true,
		results: { kind: "empty" },
	});
	expect(empty.registration).toBeUndefined();
	expect(empty.actions).not.toContain("clearSearch");
	expect(await step({ kind: "clearSearch" })).toMatchObject({
		completed: false,
		error: "This screen has no Clear button.",
	});
	expect(empty.actions).not.toContain("form");
	expect(empty.actions).not.toContain("page");
	expect(await step({ kind: "form", formUuid: REGISTER_FORM })).toMatchObject({
		completed: false,
	});
	expect(await step({ kind: "page", offset: 50 })).toMatchObject({
		completed: false,
	});
	expect(await search("Nia")).toMatchObject({
		screen: "results",
		results: { rows: [{ case_id: "nia" }] },
	});
});

it("returns a Register from a list whose forms read the search to that search keyed to the new case, listing no row", async () => {
	/* The Patients list always offers Registration's form, Back to this list.
	 * The return frame runs Patients' search again over the registered case
	 * alone (HQ's `case_fixture` query) and ends there, and Formplayer
	 * rebuilds such a frame without the list's rows
	 * (`MenuSessionFactory.rebuildSessionFromFrame`,
	 * `EntityScreen.initListSubScreen`): Results list neither that case nor
	 * the earlier search's matches (`proof/formplayer/test_search.py`). */
	const { step, search, offered } = await openPatients("searchFirst");
	expect(await search("Maya")).toMatchObject({
		screen: "results",
		results: { kind: "rows", rows: [expect.anything(), expect.anything()] },
		registration: { uuid: offered },
	});
	await step({ kind: "form", formUuid: offered });
	await step({
		kind: "answer",
		answers: [{ path: "case_name", value: "Zed" }],
	});
	const saved = await step({ kind: "submit" });
	expect(saved).toMatchObject({
		savedInTest: true,
		screen: "results",
		results: { kind: "empty" },
	});
});

// A start, fourteen persisted worker actions (two of them submissions) and two
// evidence reads, each its own durable transaction. Give the journey the same
// budget as the other complete journeys.
it("starts at visible entry, preserves answers between calls and persists a close only in disposable records", {
	timeout: 15_000,
}, async () => {
	const doc = await createEvaluationApp(
		[
			{
				name: "Equipment",
				caseType: "equipment",
				forms: [
					{ name: "Register", type: "registration" },
					{ name: "Retire", type: "close" },
				],
			},
		],
		[
			{
				toolName: "addFields",
				input: {
					moduleUuid: "Equipment",
					formUuid: "Register",
					fields: [
						{
							kind: "text",
							id: "name",
							label: "Equipment name",
							required: true,
						},
					],
				},
			},
			{
				toolName: "updateForm",
				input: {
					moduleUuid: "Equipment",
					formUuid: "Register",
					recordName: "#form/name",
				},
			},
			{
				toolName: "removeField",
				input: {
					moduleUuid: "Equipment",
					formUuid: "Register",
					fieldUuid: "fixture_placeholder",
				},
			},
			{
				toolName: "addFields",
				input: {
					moduleUuid: "Equipment",
					formUuid: "Retire",
					fields: [
						{
							kind: "text",
							id: "reason",
							label: "Reason for retirement",
							required: true,
							caseWrite: {
								caseType: "equipment",
								property: "retirement_reason",
							},
						},
					],
				},
			},
			{
				toolName: "removeField",
				input: {
					moduleUuid: "Equipment",
					formUuid: "Retire",
					fieldUuid: "fixture_placeholder",
				},
			},
		],
	);
	await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
	await h.seedAppWithBlueprint(doc, {
		id: scope.appId,
		owner: scope.actorUserId,
		projectId: scope.projectId,
	});
	const call = sharedJourneyCalls(doc);
	let current = stepSchema.parse(
		await call("startAppTest", {
			purpose: "Register equipment, retire it, and check the next task.",
		}),
	);
	expect(current.observation.suppliedRecords).toEqual([]);
	const testId = current.testId;
	const step = async (action: AppTestAction) => {
		const args = {
			testId,
			expectedStep: current.step,
			action,
		};
		current = stepSchema.parse(await call("continueAppTest", args));
		expect(current.observation.error).toBeUndefined();
		return current.observation;
	};
	expect(current.observation).toMatchObject({
		screen: "home",
		worker: { personaUuid: null },
	});
	const moduleUuid = doc.moduleOrder.find(
		(uuid) => doc.modules[uuid].name === "Equipment",
	);
	const register = Object.values(doc.forms).find(
		(form) => form.name === "Register",
	);
	const retire = Object.values(doc.forms).find(
		(form) => form.name === "Retire",
	);
	if (!moduleUuid || !register || !retire)
		throw new Error("Fixture is incomplete.");
	await step({ kind: "menu", moduleUuid });
	const opened = await step({ kind: "form", formUuid: register.uuid });
	expect(opened).toMatchObject({ screen: "form", valid: false });
	expect(opened.questions).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				label: "Equipment name",
				required: true,
				visible: true,
			}),
		]),
	);
	await step({
		kind: "answer",
		answers: [{ path: "name", value: "Clinic pump" }],
	});
	const registration = await step({ kind: "submit" });
	expect(registration.savedInTest).toBe(true);
	const effects = registration.effects as { primaryCaseIds: string[] };
	const id = effects.primaryCaseIds[0];
	expect(id).toBeTruthy();
	await step({ kind: "home" });
	await step({ kind: "menu", moduleUuid });
	await step({ kind: "form", formUuid: retire.uuid });
	expect(await step({ kind: "select", caseIds: [id] })).toMatchObject({
		screen: "details",
		canContinue: true,
	});
	const selected = await step({ kind: "continue" });
	expect(selected).toMatchObject({ screen: "form", name: "Retire" });
	await step({
		kind: "answer",
		answers: [{ path: "reason", value: "Broken seal" }],
	});
	const closed = await step({ kind: "submit" });
	expect(closed).toMatchObject({
		savedInTest: true,
		effects: {
			caseDatabasePatch: {
				rows: expect.arrayContaining([
					expect.objectContaining({
						case_id: id,
						status: "closed",
						properties: expect.objectContaining({
							retirement_reason: "Broken seal",
						}),
					}),
				]),
			},
		},
	});
	const synced = await step({ kind: "sync" });
	expect(synced.availableRecords).not.toEqual(
		expect.arrayContaining([expect.objectContaining({ id })]),
	);
	const live = await sql<{
		count: string;
	}>`SELECT count(*)::text AS count FROM cases WHERE app_id = ${scope.appId}`.execute(
		h.db(),
	);
	expect(live.rows[0].count).toBe("0");
	await step({ kind: "finish" });
	const evidence = await readAppTestSteps({ ...scope, testId, limit: 20 });
	expect(evidence.steps).toHaveLength(current.step + 1);
	expect(evidence.steps[0].observation?.suppliedRecords).toEqual([]);
	// A recorded journey must be usable by the next real model step, including
	// database timestamps after disposal. SDK JSON output rejects Date objects.
	const listed = await call("readAppTest", {});
	expect(listed).toMatchObject({
		tests: [
			expect.objectContaining({
				id: testId,
				purpose: "Register equipment, retire it, and check the next task.",
				step: current.step,
			}),
		],
	});
	const toolEvidence = await call("readAppTest", { testId });
	for (const evidence of [listed, toolEvidence]) {
		expect(() =>
			modelMessageSchema.parse({
				role: "tool",
				content: [
					{
						type: "tool-result",
						toolName: "readAppTest",
						toolCallId: "history",
						output: { type: "json", value: evidence },
					},
				],
			}),
		).not.toThrow();
	}
});

// Nineteen persisted worker actions include two submissions and linked-form
// entry. Give the complete integration journey the same budget as page journeys.
it("requires a saved role and parent selection, then executes additional operations before opening the next form", {
	timeout: 15_000,
}, async () => {
	// This fixture exercises the saved journey, not private authoring persistence.
	const author = makeAuthoringHarness(
		{},
		namedFormFixture([
			{
				name: "Households",
				caseType: "household",
				forms: [{ name: "Visit", type: "followup" }],
			},
			{
				name: "Equipment",
				caseType: "equipment",
				forms: [
					{ name: "Inspect", type: "followup" },
					{ name: "Receipt", type: "survey" },
				],
			},
			// A child the Inspect form creates under its equipment needs a
			// menu that lists its case type.
			{ name: "Inspections", caseType: "inspection", forms: [] },
		]),
	);
	const write = async (name: string, input: unknown) =>
		expect(await author.call(name, input)).toMatchObject({ ok: true });
	await write("addUserProperties", {
		properties: [
			{ slug: "role_code", label: "Role", required: true },
			{ slug: "last_inspection", label: "Last inspection" },
		],
	});
	await write("addUserTypes", {
		userTypes: [
			{
				name: "Inspector",
				values: [{ userPropertyUuid: "role_code", value: "inspector" }],
			},
		],
	});
	await write("addPersonas", {
		personas: [{ name: "Inspection worker", userTypeUuid: "Inspector" }],
	});
	await write("addFields", {
		formUuid: "Visit",
		moduleUuid: "Households",
		fields: [{ kind: "label", id: "intro", label: "Select this household" }],
	});
	await write("addFields", {
		formUuid: "Inspect",
		moduleUuid: "Equipment",
		fields: [
			{
				kind: "text",
				id: "condition",
				label: "Condition",
				required: true,
				caseWrite: { caseType: "equipment", property: "condition" },
			},
			{ kind: "text", id: "note", label: "Temporary note" },
			{
				kind: "text",
				id: "worker_note",
				label: "Worker note",
				caseWrite: {
					caseType: "commcare-user",
					property: "last_inspection",
				},
			},
		],
	});
	await write("setCaseTypeParent", {
		caseType: "equipment",
		parentType: "household",
	});
	await write("updateModule", {
		moduleUuid: "Equipment",
		parentCaseModuleUuid: "Households",
		displayCondition: "#user/role_code = 'inspector'",
	});
	await write("updateModule", {
		moduleUuid: "Households",
		displayCondition: "#user/role_code = 'inspector'",
	});
	await write("updateForm", {
		moduleUuid: "Equipment",
		formUuid: "Receipt",
		post_submit: "previous",
	});

	await write("addCaseOperations", {
		moduleUuid: "Equipment",
		formUuid: "Inspect",
		operations: [
			{
				operation: {
					id: "inspection",
					action: "create",
					caseType: "inspection",
					target: { kind: "new" },
					name: "'Inspection receipt'",
					writes: [{ property: "condition", value: "#form/condition" }],
					links: [
						{
							identifier: "parent",
							targetType: "equipment",
							target: { kind: "session" },
							relationship: "child",
						},
					],
				},
			},
			{
				operation: {
					id: "record_household_inspection",
					action: "update",
					caseType: "household",
					target: {
						kind: "expression",
						expr: "via(ancestor('parent'), #case/case_id)",
					},
					writes: [{ property: "last_equipment_id", value: "#case/case_id" }],
				},
			},
		],
	});
	await write("addFields", {
		formUuid: "Receipt",
		moduleUuid: "Equipment",
		fields: [
			{
				kind: "hidden",
				id: "inspection_count",
				calculate:
					"count(instance('casedb')/casedb/case[@case_type = 'inspection'])",
			},
			{
				kind: "text",
				id: "saved_worker_note",
				label: "Saved worker note",
				default_value: "#user/last_inspection",
			},
		],
	});
	await write("addFormLinks", {
		moduleUuid: "Equipment",
		formUuid: "Inspect",
		links: [
			{
				link: {
					condition:
						"#case/condition = 'Working' and #user/last_inspection = 'Checked'",
					target: {
						type: "form",
						moduleUuid: "Equipment",
						formUuid: "Receipt",
					},
				},
			},
		],
	});
	await write("addOrganizationLevels", {
		levels: [
			{
				code: "clinic",
				name: "Clinic",
				caseFlow: {
					workers: "assigned",
					ownsCases: true,
					descendantCases: { kind: "none" },
				},
				addressBook: { reach: "own-branch" },
			},
		],
	});
	for (const [moduleUuid, formUuid] of [
		["Households", "Visit"],
		["Equipment", "Inspect"],
		["Equipment", "Receipt"],
	]) {
		await write("removeField", {
			moduleUuid,
			formUuid,
			fieldUuid: "fixture_placeholder",
		});
	}
	const doc = author.currentDoc();
	const worker = Object.values(doc.personas ?? {})[0];
	const equipment = Object.values(doc.modules).find(
		(module) => module.name === "Equipment",
	);
	if (!equipment) throw new Error("Equipment menu missing.");
	await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
	await h.seedAppWithBlueprint(doc, {
		id: scope.appId,
		owner: scope.actorUserId,
		projectId: scope.projectId,
	});
	const records = [
		{ id: "home-a", caseType: "household", name: "Home A" },
		{ id: "home-b", caseType: "household", name: "Home B" },
		{ id: "pump-a", caseType: "equipment", parentId: "home-a", name: "Pump A" },
		{ id: "pump-b", caseType: "equipment", parentId: "home-b", name: "Pump B" },
		{
			id: "other-clinic",
			caseType: "household",
			name: "Other clinic household",
		},
	];
	const call = sharedJourneyCalls(doc);
	const inputs = {
		purpose:
			"Inspect equipment at an assigned clinic, belonging to one selected household.",
		scenario: { records },
		places: [
			{ name: "Example north", levelUuid: "Clinic" },
			{ name: "Example south", levelUuid: "Clinic" },
		],
		assignments: [
			{ personaUuid: "Inspection worker", locationUuids: ["Example north"] },
		],
		owners: records.map((record) => ({
			recordId: record.id,
			owner: {
				kind: "place",
				locationUuid:
					record.id === "other-clinic" ? "Example south" : "Example north",
			},
		})),
	};
	let current = stepSchema.parse(await call("startAppTest", inputs, "start"));
	expect(current.observation.suppliedRecords).toEqual([
		{ caseType: "household", count: 3 },
		{ caseType: "equipment", count: 2 },
	]);
	expect(await call("startAppTest", inputs, "start")).toEqual(current);
	const retainedStart = await call("readAppTest", { testId: current.testId });
	expect(retainedStart).toMatchObject({
		steps: [
			{ observation: { suppliedRecords: current.observation.suppliedRecords } },
		],
	});
	expect(doc.personas?.[worker.uuid].locations).toBeUndefined();
	expect(
		await h
			.db()
			.selectFrom("app_locations")
			.selectAll()
			.where("app_id", "=", scope.appId)
			.execute(),
	).toEqual([]);
	const step = async (action: AppTestAction) => {
		current = stepSchema.parse(
			await call("continueAppTest", {
				testId: current.testId,
				expectedStep: current.step,
				action,
			}),
		);
		return current.observation;
	};
	expect(current.observation.menus).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ name: "Equipment", visibility: "hidden" }),
		]),
	);
	expect(
		await step({ kind: "menu", moduleUuid: equipment.uuid }),
	).toMatchObject({ completed: false });
	const entry = await step({ kind: "identity", personaUuid: worker.uuid });
	expect(entry.worker).toMatchObject({
		role: "Inspector",
		assignmentTestOnly: true,
		places: [{ name: "Example north", testOnly: true }],
	});
	expect(entry.menus).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ name: "Equipment", visibility: "shown" }),
		]),
	);
	// Equipment lists a survey beside its follow-up, so CommCare lists its
	// forms first and asks for the household after Inspect's command
	// (`parentCaseSelection.ts::previewParentCaseBeforeMenu`).
	expect(
		await step({ kind: "menu", moduleUuid: equipment.uuid }),
	).toMatchObject({ screen: "menu", name: "Equipment" });
	const inspect = Object.values(doc.forms).find(
		(form) => form.name === "Inspect",
	);
	if (!inspect) throw new Error("Inspection form missing.");
	expect(await step({ kind: "form", formUuid: inspect.uuid })).toMatchObject({
		name: "Households",
		results: {
			kind: "rows",
			rows: [
				expect.objectContaining({ case_id: "home-a" }),
				expect.objectContaining({ case_id: "home-b" }),
			],
		},
	});
	// The household's datum in Inspect's entry names no details screen, so
	// the household goes on at its row, though Households' own list shows
	// details (`previewParentCaseListHasDetails`).
	const children = await step({ kind: "select", caseIds: ["home-a"] });
	expect(children).toMatchObject({
		name: "Equipment",
		results: {
			kind: "rows",
			rows: [expect.objectContaining({ case_id: "pump-a" })],
		},
	});
	// Back lets the household go and shows its list again, and Back once
	// more reaches the menu holding none, so Inspect asks for the household
	// again (`CommCareSession.stepBack`; `navigation.ts::appTestStepBack`).
	expect(await step({ kind: "back" })).toMatchObject({
		name: "Households",
		screen: "browse",
	});
	expect(await step({ kind: "back" })).toMatchObject({
		screen: "menu",
		name: "Equipment",
	});
	expect(await step({ kind: "form", formUuid: inspect.uuid })).toMatchObject({
		name: "Households",
		screen: "browse",
	});
	expect(await step({ kind: "select", caseIds: ["home-a"] })).toMatchObject({
		name: "Equipment",
		results: {
			kind: "rows",
			rows: [expect.objectContaining({ case_id: "pump-a" })],
		},
	});
	expect(await step({ kind: "select", caseIds: ["pump-b"] })).toMatchObject({
		completed: false,
	});
	expect(await step({ kind: "select", caseIds: ["pump-a"] })).toMatchObject({
		screen: "details",
	});
	expect(await step({ kind: "continue" })).toMatchObject({
		screen: "form",
		name: "Inspect",
	});
	await step({
		kind: "answer",
		answers: [
			{ path: "condition", value: "Working" },
			{ path: "note", value: "Unsaved note" },
			{ path: "worker_note", value: "Checked" },
		],
	});
	expect(await step({ kind: "submit" })).toMatchObject({
		savedInTest: true,
		screen: "form",
		name: "Receipt",
		questions: expect.arrayContaining([
			expect.objectContaining({ path: "inspection_count", value: "1" }),
			expect.objectContaining({ path: "saved_worker_note", value: "Checked" }),
		]),
		effects: {
			caseDatabasePatch: {
				rows: expect.arrayContaining([
					expect.objectContaining({
						case_id: "pump-a",
						properties: expect.objectContaining({ condition: "Working" }),
					}),
					expect.objectContaining({
						case_type: "inspection",
						properties: expect.objectContaining({ condition: "Working" }),
					}),
					expect.objectContaining({
						case_id: "home-a",
						properties: expect.objectContaining({
							last_equipment_id: "pump-a",
						}),
					}),
				]),
			},
		},
	});
	expect(await step({ kind: "submit" })).toMatchObject({
		savedInTest: true,
		screen: "menu",
		name: "Equipment",
	});
	// A survey's Previous drops its form command. Starting Inspect from that
	// menu requires its own parent and record selectors, even if they were
	// selected before the Receipt command was entered.
	const previousStep = current.step;
	const reopened = stepSchema
		.extend({
			results: z.array(stepSchema),
			stopped: z.unknown().optional(),
		})
		.parse(
			await call("continueAppTest", {
				testId: current.testId,
				expectedStep: previousStep,
				actions: [
					{ action: { kind: "form", formUuid: inspect.uuid } },
					{ action: { kind: "select", caseIds: ["home-a"] } },
					{ action: { kind: "select", caseIds: ["pump-a"] } },
					{ action: { kind: "continue" } },
				],
			}),
		);
	expect(reopened.testId).toBe(current.testId);
	expect(reopened.stopped).toBeUndefined();
	expect(reopened.step).toBe(previousStep + 4);
	expect(
		reopened.results.map(({ testId, step }) => ({ testId, step })),
	).toEqual(
		[1, 2, 3, 4].map((offset) => ({
			testId: current.testId,
			step: previousStep + offset,
		})),
	);
	expect(reopened.results[0].observation).toMatchObject({
		name: "Households",
		screen: "browse",
	});
	expect(reopened.results[3].observation).toMatchObject({
		screen: "form",
		name: "Inspect",
		questions: expect.arrayContaining([
			expect.objectContaining({ path: "condition", value: "Working" }),
			expect.objectContaining({ path: "note", value: "" }),
		]),
	});
});

it.each(["web-apps", "android"] as const)(
	"uses a local hidden prompt in a case filter on %s",
	async (platform) => {
		const author = await makeDurableAuthoringHarness(h);
		expect(
			await author.call("createModule", {
				name: "People",
				case_type: "person",
			}),
		).toMatchObject({ ok: true });
		expect(
			await author.call("createForm", {
				moduleUuid: "People",
				name: "Visit",
				type: "followup",
			}),
		).toMatchObject({ ok: true });
		expect(
			await author.call("addFields", {
				formUuid: "Visit",
				moduleUuid: "People",
				fields: [
					{
						kind: "text",
						id: "region",
						label: "Region",
						caseWrite: { caseType: "person", property: "region" },
					},
				],
			}),
		).toMatchObject({ ok: true });
		expect(
			await author.call("addSearchInputs", {
				moduleUuid: "People",
				searchInputs: [
					{
						kind: "hidden",
						name: "local_region",
						label: "Region",
						value: "'north'",
					},
				],
			}),
		).toMatchObject({ ok: true });
		expect(
			await author.call("setCaseListFilter", {
				moduleUuid: "People",
				filter:
					"when-provided(#search/local_region, #case/region = #search/local_region)",
			}),
		).toMatchObject({ ok: true });
		const doc = await author.currentDoc();
		const people = Object.values(doc.modules).find(
			(module) => module.name === "People",
		);
		if (!people) throw new Error("Missing people menu");

		await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
		await h.seedAppWithBlueprint(doc, {
			id: scope.appId,
			owner: scope.actorUserId,
			projectId: scope.projectId,
		});
		const begun = await startAppTest(scope, {
			requestId: "start",
			expectedBlueprintSeq: 0,
			input: {
				purpose: "Browse only the assigned region",
				platform,
				scenario: {
					records: [
						{
							id: "north-person",
							caseType: "person",
							name: "North person",
							properties: { region: "north" },
						},
						{
							id: "south-person",
							caseType: "person",
							name: "South person",
							properties: { region: "south" },
						},
					],
				},
			},
		});
		const home =
			platform === "android"
				? await continueAppTest(scope, {
						testId: begun.testId,
						expectedStep: 0,
						requestId: "start-on-device",
						action: { kind: "continue" },
					})
				: begun;
		const result = await continueAppTest(scope, {
			testId: begun.testId,
			expectedStep: home.step,
			requestId: "open",
			action: { kind: "menu", moduleUuid: people.uuid },
		});
		/* A search with no visible field opens on its results: the input planner
		 * writes `workflow: "skipToResults"`, and Web Apps runs the default
		 * search as the menu opens. */
		if (platform === "web-apps") {
			expect(result.observation).toMatchObject({
				screen: "results",
				results: {
					kind: "rows",
					rows: [expect.objectContaining({ case_id: "north-person" })],
				},
			});
		} else {
			expect(result.observation).toMatchObject({
				screen: "browse",
				search: {
					questions: [{ name: "local_region", type: "text" }],
					answers: [{ name: "local_region", value: "north" }],
				},
			});
			const changed = await continueAppTest(scope, {
				testId: begun.testId,
				expectedStep: result.step,
				requestId: "change-region",
				action: {
					kind: "search",
					answers: [{ name: "local_region", value: "south" }],
				},
			});
			expect(changed.observation).toMatchObject({
				completed: true,
				search: { answers: [{ name: "local_region", value: "south" }] },
				results: {
					kind: "rows",
					rows: [expect.objectContaining({ case_id: "south-person" })],
				},
			});
		}
	},
);

it("runs a skip-to-results menu's default search without its fields' starting values, which a Search press sends", async () => {
	const author = await makeDurableAuthoringHarness(h);
	expect(
		await author.call("createModule", { name: "People", case_type: "person" }),
	).toMatchObject({ ok: true });
	expect(
		await author.call("createForm", {
			moduleUuid: "People",
			name: "Visit",
			type: "followup",
		}),
	).toMatchObject({ ok: true });
	expect(
		await author.call("addFields", {
			formUuid: "Visit",
			moduleUuid: "People",
			fields: [
				{
					kind: "text",
					id: "region",
					label: "Region",
					caseWrite: { caseType: "person", property: "region" },
				},
			],
		}),
	).toMatchObject({ ok: true });
	expect(
		await author.call("addSearchInputs", {
			moduleUuid: "People",
			searchInputs: [
				{
					kind: "simple",
					type: "text",
					name: "region",
					label: "Region",
					property: "region",
					hidden: true,
					default: "'north'",
				},
			],
		}),
	).toMatchObject({ ok: true });
	expect(
		await author.call("setCaseSearchAdvanced", {
			moduleUuid: "People",
			excludedOwnerIds: null,
			searchWorkflow: "skipToResults",
			formsReadSearch: null,
		}),
	).toMatchObject({ ok: true });
	expect(
		await author.call("addPersonas", { personas: [{ name: "Other worker" }] }),
	).not.toHaveProperty("error");
	const doc = await author.currentDoc();
	const [other] = Object.values(doc.personas ?? {});
	const people = Object.values(doc.modules).find(
		(module) => module.name === "People",
	);
	if (!people) throw new Error("Missing people menu");

	await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
	await h.seedAppWithBlueprint(doc, {
		id: scope.appId,
		owner: scope.actorUserId,
		projectId: scope.projectId,
	});
	const begun = await startAppTest(scope, {
		requestId: "start",
		expectedBlueprintSeq: 0,
		input: {
			purpose: "Open every person, then search the assigned region",
			owners: [
				{
					recordId: "south-person",
					owner: { kind: "persona", personaUuid: other.uuid },
				},
			],
			scenario: {
				records: [
					{
						id: "north-person",
						caseType: "person",
						name: "North person",
						properties: { region: "north" },
					},
					{
						id: "south-person",
						caseType: "person",
						name: "South person",
						properties: { region: "south" },
					},
				],
			},
		},
	});
	const opened = await continueAppTest(scope, {
		testId: begun.testId,
		expectedStep: 0,
		requestId: "open",
		action: { kind: "menu", moduleUuid: people.uuid },
	});
	/* Formplayer's default search sends no prompt's answer
	 * (`RemoteQuerySessionManager.getRawQueryParams(true)`), so the region's
	 * starting value narrows nothing as the menu opens. */
	expect(opened.observation).toMatchObject({ screen: "results" });
	expect(
		(
			opened.observation as { results?: { rows?: { case_id: string }[] } }
		).results?.rows
			?.map((row) => row.case_id)
			.sort(),
	).toEqual(["north-person", "south-person"]);
	const searched = await continueAppTest(scope, {
		testId: begun.testId,
		expectedStep: 1,
		requestId: "search",
		action: { kind: "search", answers: [] },
	});
	/* A Search press sends every answer, the hidden field's among them, so
	 * the request now matches region by the project space's own matching,
	 * which this local app has not confirmed; the default search sent no
	 * prompt and needed none. */
	expect(searched.observation).toMatchObject({
		completed: false,
		error:
			"Confirm how the project space matches “Region” in Preview search settings.",
	});
	// The failed Search left the automatic Results in place. Claiming
	// the southern record must still omit the northern starting value.
	let chosen = await continueAppTest(scope, {
		testId: begun.testId,
		expectedStep: searched.step,
		requestId: "choose-south",
		action: { kind: "select", caseIds: ["south-person"] },
	});
	if (chosen.observation.screen === "details")
		chosen = await continueAppTest(scope, {
			testId: begun.testId,
			expectedStep: chosen.step,
			requestId: "confirm-south",
			action: { kind: "continue" },
		});
	expect(chosen.observation.error).toBeUndefined();
	expect(await appTestClaimRows(begun.testId)).toMatchObject([
		{ host: "south-person" },
	]);
});

it("searches every open record of the type when only the device list has a condition", async () => {
	const author = await makeDurableAuthoringHarness(h);
	expect(
		await author.call("createModule", { name: "People", case_type: "person" }),
	).toMatchObject({ ok: true });
	expect(
		await author.call("createForm", {
			moduleUuid: "People",
			name: "Visit",
			type: "followup",
		}),
	).toMatchObject({ ok: true });
	expect(
		await author.call("addFields", {
			formUuid: "Visit",
			moduleUuid: "People",
			fields: [
				{
					kind: "text",
					id: "stage",
					label: "Stage",
					caseWrite: { caseType: "person", property: "stage" },
				},
			],
		}),
	).toMatchObject({ ok: true });
	expect(
		await author.call("addSearchInputs", {
			moduleUuid: "People",
			searchInputs: [
				{
					kind: "simple",
					name: "person_name",
					label: "Name",
					type: "text",
					property: "case_name",
				},
			],
		}),
	).toMatchObject({ ok: true });
	expect(
		await author.call("setCaseListFilter", {
			moduleUuid: "People",
			surface: "list",
			filter: "#case/stage = 'active'",
		}),
	).toMatchObject({ ok: true });
	const doc = await author.currentDoc();
	const people = Object.values(doc.modules).find(
		(module) => module.name === "People",
	);
	if (!people?.caseListConfig) throw new Error("Missing people menu");
	/* The list condition alone was edited: the search keeps sending no
	 * restriction, stored as its explicit all-records arm. */
	expect(people.caseListConfig.searchCondition).toEqual({ kind: "match-all" });

	await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
	await h.seedAppWithBlueprint(doc, {
		id: scope.appId,
		owner: scope.actorUserId,
		projectId: scope.projectId,
	});
	const records = [
		{
			id: "maya-active",
			caseType: "person",
			name: "Maya",
			properties: { stage: "active" },
		},
		{
			id: "maya-closed",
			caseType: "person",
			name: "Maya",
			properties: { stage: "done" },
		},
	];
	const begun = await startAppTest(scope, {
		requestId: "start",
		expectedBlueprintSeq: 0,
		input: { purpose: "Search past the list condition", scenario: { records } },
	});
	let step = begun.step;
	const act = async (requestId: string, action: AppTestAction) => {
		const result = await continueAppTest(scope, {
			testId: begun.testId,
			expectedStep: step,
			requestId,
			action,
		});
		step = result.step;
		return result.observation;
	};
	await act("open", { kind: "menu", moduleUuid: people.uuid });
	const searched = await act("search", {
		kind: "search",
		answers: [{ name: "person_name", value: "Maya" }],
	});
	/* HQ's search is sent no `_xpath_query` restriction, so it finds both
	 * open records named Maya, the one the device list hides among them. */
	expect(searched).toMatchObject({ results: { kind: "rows" } });
	const rows = (searched as { results: { rows: { case_id: string }[] } })
		.results.rows;
	expect(rows.map((row) => row.case_id).sort()).toEqual([
		"maya-active",
		"maya-closed",
	]);
});

function shuffledOrder(): CalculatedSort {
	return {
		uuid: testUuid("app-test-visit-order"),
		expression: { kind: "call", fn: "random", args: [] },
		direction: "asc",
		priority: 0,
		comparator: "decimal",
	};
}

async function startShuffledList(
	doc: BlueprintDoc,
	platform: "web-apps" | "android",
	count: number,
) {
	await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
	await h.seedAppWithBlueprint(doc, {
		id: scope.appId,
		owner: scope.actorUserId,
		projectId: scope.projectId,
	});
	const records = Array.from({ length: count }, (_, index) => ({
		id: `person-${index}`,
		caseType: "person",
		name: `Person ${index}`,
	}));
	let current = await startAppTest(scope, {
		requestId: "start",
		expectedBlueprintSeq: 0,
		input: {
			purpose: "Choose a record from a shuffled list",
			platform,
			scenario: { records },
		},
	});
	const act = async (action: AppTestAction) => {
		current = await continueAppTest(scope, {
			testId: current.testId,
			expectedStep: current.step,
			requestId: `step-${current.step}`,
			action,
		});
		return current.observation;
	};
	if (current.observation.screen === "device-home")
		await act({ kind: "continue" });
	return { act, testId: current.testId };
}

it.each([
	{ platform: "web-apps", viewOnly: false },
	{ platform: "android", viewOnly: false },
	{ platform: "android", viewOnly: true },
] as const)(
	"selects only the case offered on the last page of a shuffled Search ($platform, view only $viewOnly)",
	async ({ platform, viewOnly }) => {
		const doc = buildDoc({
			caseTypes: [{ name: "person", properties: [] }],
			modules: [
				{
					name: "People",
					caseType: "person",
					...(viewOnly && { caseListMenuItem: {} }),
					caseListConfig: {
						...caseListConfig([{ field: "case_name", header: "Name" }]),
						calculatedSorts: [shuffledOrder()],
						searchInputs: [
							simpleSearchInputDef(
								testUuid("app-test-visit-name"),
								"person_name",
								"Name",
								"text",
								"case_name",
							),
						],
					},
					forms: viewOnly
						? []
						: [
								{
									name: "Visit",
									type: "followup",
									fields: [f({ id: "note", kind: "text" })],
								},
							],
				},
			],
		});
		const { act, testId } = await startShuffledList(doc, platform, 51);
		const ids = (observation: unknown) =>
			z
				.object({
					results: z.object({
						rows: z.array(z.object({ case_id: z.string() })),
					}),
				})
				.parse(observation)
				.results.rows.map(({ case_id }) => case_id);
		await act({ kind: "menu", moduleUuid: doc.moduleOrder[0] });
		const first = ids(await act({ kind: "search", answers: [] }));
		expect(first).toHaveLength(50);
		const last = ids(await act({ kind: "page", offset: 50 }));
		expect(last).toHaveLength(1);
		const again = ids(await act({ kind: "page", offset: 0 }));
		if (platform === "android") {
			expect(again).toEqual(first);
			expect(first).not.toContain(last[0]);
		} else expect(again).not.toEqual(first);
		const fresh = ids(await act({ kind: "search", answers: [] }));
		expect(fresh).not.toEqual(again);
		const offered = ids(await act({ kind: "page", offset: 50 }));
		expect(offered).toHaveLength(1);
		const other = fresh.find((id) => !offered.includes(id));
		if (!other) throw new Error("Expected an eligible record off this page.");
		expect(await act({ kind: "select", caseIds: [other] })).toMatchObject({
			completed: false,
			error: "A selected record is not on this page of results.",
		});
		const details = await act({ kind: "select", caseIds: offered });
		expect(details).toMatchObject({
			screen: "details",
			record: { case_id: offered[0] },
		});
		if (platform === "android") {
			if (viewOnly) expect(details).toMatchObject({ continueLabel: "Done" });
			const resumed = await act({ kind: viewOnly ? "continue" : "back" });
			expect(ids(resumed)).toEqual(offered);
			expect(ids(await act({ kind: "page", offset: 0 }))).toEqual(fresh);
			if (!viewOnly) {
				expect(ids(await act({ kind: "page", offset: 50 }))).toEqual(offered);
				await act({ kind: "select", caseIds: offered });
				expect(await act({ kind: "continue" })).toMatchObject({
					screen: "menu",
				});
				expect(await act({ kind: "back" })).toMatchObject({
					screen: "details",
					record: { case_id: offered[0] },
				});
				const reopened = ids(await act({ kind: "back" }));
				expect(reopened).toHaveLength(50);
				expect(reopened).not.toEqual(fresh);
			}
		} else {
			// The only case on the last page leaves the Search population.
			// Fifty other cases are still eligible on the preceding page.
			const finalPage = ids(await act({ kind: "back" }));
			expect(finalPage).toHaveLength(1);
			const [removed] = finalPage;
			const cases = sql.id(appTestNamespace(testId), "cases");
			await sql`UPDATE ${cases} SET status = 'closed', closed_on = now()
				WHERE case_id = ${removed}`.execute(h.db());
			expect(await act({ kind: "select", caseIds: [removed] })).toMatchObject({
				completed: false,
				error: "A selected record is not on this page of results.",
			});
		}
		await act({ kind: "finish" });
	},
);

async function changingSearchList(selection: "single" | "multiple") {
	const doc = buildDoc({
		appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "web-apps" },
		caseTypes: [{ name: "person", properties: [] }],
		modules: [
			{
				name: "People",
				caseType: "person",
				caseListConfig: {
					...caseListConfig([{ field: "case_name", header: "Name" }]),
					...(selection === "multiple" && {
						selection: { kind: selection, maximum: 5 },
					}),
					calculatedSorts: [shuffledOrder()],
				},
				caseSearchConfig: {
					workflow: "skipToResults",
					searchButtonDisplayCondition: eq(today(), dateLiteral("2026-02-02")),
				},
				forms: [
					{
						name: "Visit",
						type: "followup",
						fields: [f({ id: "note", kind: "text" })],
					},
				],
			},
		],
	});
	const { act } = await startShuffledList(
		doc,
		"web-apps",
		selection === "multiple" ? 51 : 1,
	);
	// Run the Search worker's entry point under a controlled device clock.
	// The database and the journey's own expiry keep their actual time.
	let day = 1;
	const search = vi
		.spyOn(evaluation, "evaluateSearch")
		.mockImplementation(async (...args) => {
			vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 1, day, 12) });
			try {
				return await evaluateSearchSnapshot(...args);
			} finally {
				vi.useRealTimers();
			}
		});
	try {
		const stale = {
			completed: false,
			error:
				"The record list changed. You can check it again before choosing a record.",
		};
		const opened = await act({ kind: "menu", moduleUuid: doc.moduleOrder[0] });
		if (selection === "multiple") {
			expect(opened).toMatchObject({ screen: "browse" });
			const page = await act({ kind: "page", offset: 50 });
			const [last] = z
				.object({ rows: z.array(z.object({ case_id: z.string() })).length(1) })
				.parse(page.results).rows;
			expect(
				await act({
					kind: "checkRecords",
					caseIds: [last.case_id],
					checked: true,
				}),
			).toMatchObject({ checkedCount: 1 });
			// The checked case is still eligible, but the worker never
			// selected it from the Search that just became available.
			day = 2;
			expect(await act({ kind: "continueSelection" })).toMatchObject(stale);
			const observed = await act({ kind: "observe" });
			expect(observed).toMatchObject({
				screen: "results",
				results: { pageOffset: 0, totalCount: 51 },
			});
			expect(observed.checkedCount).toBeUndefined();
			expect(observed.actions).not.toContain("continueSelection");
			expect(observed.renderedResults).toMatchObject({
				rows: expect.not.arrayContaining([
					expect.objectContaining({ checked: true }),
				]),
			});
			expect(await act({ kind: "continueSelection" })).toMatchObject({
				completed: false,
				error: "Check at least one record to continue.",
			});
			return;
		}
		const results = { rows: [{ case_id: "person-0" }] };
		const select = () => act({ kind: "select", caseIds: ["person-0"] });
		expect(opened).toMatchObject({ screen: "browse", results });
		day = 2;
		expect(await select()).toMatchObject(stale);
		expect(await act({ kind: "observe" })).toMatchObject({
			screen: "results",
			results,
		});
		day = 3;
		expect(await select()).toMatchObject(stale);
		expect(await act({ kind: "observe" })).toMatchObject({
			screen: "browse",
			results,
		});
		expect(await select()).toMatchObject({ screen: "details" });
	} finally {
		search.mockRestore();
		await act({ kind: "finish" });
	}
}

it.each(["single", "multiple"] as const)(
	"rejects a shuffled choice when Search availability changes (%s)",
	changingSearchList,
);

it("ignores a shadowed draw on a named tile", async () => {
	const list = caseListConfig(
		NAMED_TILE_SLOTS.map((header) => ({ field: "case_name", header })),
	);
	list.tile = {
		namedSlots: namedTileSlotsSchema.parse(
			Object.fromEntries(
				NAMED_TILE_SLOTS.map((slot, index) => [slot, list.columns[index].uuid]),
			),
		),
	};
	const kept = testUuid("app-test-name-order");
	const dropped = shuffledOrder();
	list.calculatedSorts = [
		{
			uuid: kept,
			priority: 0,
			direction: "asc",
			expression: term(prop("person", "case_name")),
		},
		{ ...dropped, priority: 1 },
	];
	const doc = buildDoc({
		caseTypes: [{ name: "person", properties: [] }],
		modules: [
			{
				name: "People",
				caseType: "person",
				caseListConfig: list,
				caseListMenuItem: {},
				forms: [],
			},
		],
	});
	const { act, testId } = await startShuffledList(doc, "web-apps", 51);
	await act({ kind: "menu", moduleUuid: doc.moduleOrder[0] });
	const page = await act({ kind: "page", offset: 50 });
	const [last] = z
		.object({
			rows: z
				.array(z.object({ case_id: z.string(), calculated: z.unknown() }))
				.length(1),
		})
		.parse(page.results).rows;
	expect(last.calculated).toHaveProperty(kept);
	expect(last.calculated).not.toHaveProperty(dropped.uuid);
	// The surviving order is deterministic. An eligible case that moves to
	// page one is no longer selectable on the last page.
	const cases = sql.id(appTestNamespace(testId), "cases");
	await sql`UPDATE ${cases} SET case_name = 'A'
		WHERE case_id = ${last.case_id}`.execute(h.db());
	expect(await act({ kind: "select", caseIds: [last.case_id] })).toMatchObject({
		completed: false,
		error: "A selected record is not on this page of results.",
	});
	await act({ kind: "finish" });
});

it("offers only the first record in a shuffled Web Apps tile group", async () => {
	const list = caseListConfig([{ field: "case_name", header: "Name" }]);
	list.columns[0].tile = tileCell(0, 0, 6, 1);
	list.tile = { grouping: { identifier: "parent", headerRows: 1 } };
	list.calculatedSorts = [shuffledOrder()];
	const doc = buildDoc({
		appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "web-apps" },
		caseTypes: [{ name: "person", properties: [] }],
		modules: [
			{
				name: "People",
				caseType: "person",
				caseListConfig: list,
				caseListMenuItem: {},
				forms: [],
			},
		],
	});
	// Both records have the same empty parent key.
	const { act } = await startShuffledList(doc, "web-apps", 2);
	const page = await act({ kind: "menu", moduleUuid: doc.moduleOrder[0] });
	const [group] = z
		.object({
			groups: z
				.array(
					z.object({
						selectedRecordId: z.string(),
						recordIds: z.array(z.string()).length(2),
					}),
				)
				.length(1),
		})
		.parse(page.renderedResults).groups;
	const [first, second] = group.recordIds;
	expect(group.selectedRecordId).toBe(first);
	expect(await act({ kind: "select", caseIds: [second] })).toMatchObject({
		completed: false,
		error: "A selected record is not on this page of results.",
	});
	expect(await act({ kind: "select", caseIds: [first] })).toMatchObject({
		screen: "details",
		record: { case_id: first },
	});
	await act({ kind: "finish" });
});

it.each([
	{ mode: "text", platform: "web-apps" },
	{ mode: "compound", platform: "web-apps" },
	{ mode: "returned records", platform: "web-apps" },
	{ mode: "returned records", platform: "android" },
	{ mode: "Android Search bindings", platform: "android" },
] as const)(
	"shows the completed Search values on $platform ($mode)",
	async ({ mode, platform }) => {
		const inputUuid = testUuid("app-test-result-detail-input");
		const columnUuid = testUuid("app-test-result-detail-column");
		const bindings = mode === "Android Search bindings";
		const returned = mode === "returned records" || bindings;
		const calculation = bindings
			? ifExpr(
					eq(prop("person", "case_name"), literal("Maya")),
					concat({ kind: "detail-language" }, term(literal("|")), {
						kind: "here",
					}),
					count({ kind: "cases", source: "search-results", where: [] }),
				)
			: returned
				? concat(
						term(literal("Found ")),
						count({ kind: "cases", source: "search-results", where: [] }),
					)
				: concat(
						term(prop("person", "case_name")),
						term(literal(" Entered [")),
						{ kind: "call", fn: "string", args: [term(input(inputUuid))] },
						term(literal("]")),
					);
		const textId = testUuid("app-test-result-text-day");
		const dayId = testUuid("app-test-result-calendar-day");
		// The same ISO day is a label in one result and a calendar day in
		// the other. Both columns have the opposite type on a local record.
		const day = dateCoerce(term(literal(0)));
		const mixed = ifExpr(
			eq(prop("person", "case_name"), literal("Maya")),
			day,
			term(literal("pending")),
		);
		const temporal =
			mode !== "text"
				? [
						{
							...calculatedColumn(textId, "Status", today()),
							searchResultCalculation: { expression: mixed },
						},
						{
							...calculatedColumn(dayId, "Appointment", mixed),
							searchResultCalculation: { expression: day },
						},
					]
				: [];
		const temporalIds = temporal.map(({ uuid }) => uuid);
		const cells = expect.arrayContaining([
			expect.objectContaining({ uuid: textId, text: "1970-01-01" }),
			expect.objectContaining({
				uuid: dayId,
				dateTime: "1970-01-01T00:00:00.000Z",
			}),
		]);
		const list = caseListConfig([{ field: "case_name", header: "Name" }]);
		const fixture = buildDoc({
			appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: platform },
			caseTypes: [{ name: "person", properties: [] }],
			modules: [
				{
					name: "People",
					caseType: "person",
					...(platform === "android" && {
						caseSearchConfig: { formsReadSearch: true as const },
					}),
					caseListConfig: {
						columns: [
							...list.columns,
							{
								...calculatedColumn(
									columnUuid,
									returned ? "Matches" : "Submitted name",
									term(literal("Local")),
									{
										...(mode === "text" && {
											notOnList: true,
											visibleInList: false,
										}),
									},
								),
								...(mode === "text"
									? {
											searchResultDetail: {
												inputUuid,
												prefix: "Entered [",
												suffix: "]",
											},
										}
									: { searchResultCalculation: { expression: calculation } }),
							},
							...temporal,
						],
						listColumnOrder: [
							...list.listColumnOrder,
							columnUuid,
							...temporalIds,
						],
						detailColumnOrder: [
							...list.detailColumnOrder,
							columnUuid,
							...temporalIds,
						],
						...(mode === "compound" && { calculatedSorts: [shuffledOrder()] }),
						searchInputs: [
							simpleSearchInputDef(
								inputUuid,
								"person_name",
								"Name",
								"text",
								"case_name",
							),
						],
					},
					forms: [
						{
							name: "Visit",
							type: "followup",
							fields: [f({ id: "note", kind: "text" })],
						},
					],
				},
			],
		});
		// $lang reads the app's own language label, which can differ from
		// the session language code.
		const language = bindings
			? collectTranslationUnits(fixture).find(
					(unit) => unit.id === generatedWordingId("app", "detailLanguage"),
				)
			: undefined;
		const verdict = mutationCommitVerdict(
			fixture,
			language
				? [
						{
							kind: "setTranslation",
							language: "eng",
							unitId: language.id,
							entry: {
								value: "zone-1",
								sourceFingerprint: language.sourceFingerprint,
								origin: "human",
								review: "reviewed",
								translatedFrom: "eng",
							},
						},
					]
				: [],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
		const doc = verdict.nextDoc;
		await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
		await h.seedAppWithBlueprint(doc, {
			id: scope.appId,
			owner: scope.actorUserId,
			projectId: scope.projectId,
		});
		for (const answer of returned ? [undefined] : ["Maya", undefined]) {
			const expected = bindings
				? "zone-1|40.0 -74.0 12.34 7.99"
				: returned
					? "Found 1"
					: `${mode === "compound" ? "Maya " : ""}Entered [${answer ?? ""}]`;
			let current = await startAppTest(scope, {
				requestId: answer ?? "without-answer",
				expectedBlueprintSeq: 0,
				input: {
					platform,
					purpose: "Show the calculation from the completed Search",
					...(bindings && {
						locationFix: {
							latitude: 40,
							longitude: -74,
							altitude: 12.349,
							accuracy: 7.999,
						},
					}),
					scenario: {
						records: [
							{
								id: "maya-person",
								caseType: "person",
								name: "Maya",
								properties: {},
							},
						],
					},
				},
			});
			const act = async (action: AppTestAction) => {
				current = await continueAppTest(scope, {
					testId: current.testId,
					expectedStep: current.step,
					requestId: `step-${current.step}`,
					action,
				});
				return current.observation;
			};
			try {
				if (current.observation.screen === "device-home")
					await act({ kind: "continue" });
				expect(
					await act({ kind: "menu", moduleUuid: doc.moduleOrder[0] }),
				).toMatchObject({
					screen: "search",
				});
				expect(
					await act({
						kind: "search",
						answers: answer ? [{ name: "person_name", value: answer }] : [],
					}),
				).toMatchObject({
					screen: "results",
					...(mode !== "text" && {
						renderedResults: { rows: [{ recordId: "maya-person", cells }] },
					}),
					results: {
						kind: "rows",
						...(mode !== "text" && {
							rows: [
								{
									case_id: "maya-person",
									calculated: { [columnUuid]: expected },
								},
							],
						}),
					},
				});
				expect(
					await act({ kind: "select", caseIds: ["maya-person"] }),
				).toMatchObject({
					screen: "details",
					...(mode !== "text" && { fields: cells }),
					record: { calculated: { [columnUuid]: expected } },
				});
			} finally {
				await act({ kind: "finish" });
			}
		}
	},
	15_000,
);

it.each([
	{ platform: "web-apps", borrowed: false, needsPlace: false },
	{ platform: "android", borrowed: false, needsPlace: false },
	{ platform: "web-apps", borrowed: true, needsPlace: false },
	{ platform: "web-apps", borrowed: true, needsPlace: true },
] as const)(
	"expands the selected page two result only on the originating visit on $platform (borrowed tile $borrowed, Details needs a place $needsPlace)",
	async ({ platform, borrowed, needsPlace }) => {
		const moduleUuid = testUuid("patients-menu");
		const review = testUuid("review-visit");
		const directory = testUuid("directory-menu");
		const appointment = testUuid("appointment");
		const layout = {
			columns: [
				plainColumn(testUuid("patient-name"), "case_name", "Name", {
					tile: tileCell(0, 0, 12, 1),
				}),
				{
					...calculatedColumn(
						appointment,
						"Appointment",
						dateCoerce(term(literal(0))),
						{ notOnList: true, visibleInList: false },
					),
					searchResultCalculation: {
						expression: needsPlace
							? term(sessionUser("commcare_location_id"))
							: borrowed
								? dateCoerce(term(literal(2)))
								: ifExpr(
										eq(
											count({
												kind: "cases",
												source: "search-results",
												where: [],
											}),
											literal(51),
										),
										dateCoerce(term(literal(1))),
										term(literal("pending")),
									),
					},
				},
			],
		};
		const fixture = buildDoc({
			appSettings: NEW_APP_SETTINGS,
			caseTypes: [{ name: "person", properties: [] }],
			modules: [
				{
					uuid: moduleUuid,
					name: "Patients",
					caseType: "person",
					caseSearchConfig: { formsReadSearch: true },
					caseListConfig: {
						...(borrowed
							? {
									...caseListConfig([{ field: "case_name", header: "Name" }]),
									contextAboveForm: {
										kind: "menu-tile" as const,
										moduleUuid: directory,
										expandDetails: true as const,
									},
								}
							: {
									...layout,
									tile: { persistOnForms: true as const },
									contextAboveForm: {
										kind: "own-tile" as const,
										expandDetails: true as const,
									},
								}),
						searchInputs: [
							simpleSearchInputDef(
								testUuid("patient-search"),
								"patient_name",
								"Name",
								"text",
								"case_name",
							),
						],
					},
					forms: [
						{
							name: "Visit",
							type: "followup",
							fields: [f({ id: "note", kind: "text" })],
							formLinks: [
								{ target: { type: "form", moduleUuid, formUuid: review } },
							],
						},
						{
							uuid: review,
							name: "Review visit",
							type: "followup",
							fields: [f({ id: "comment", kind: "text" })],
						},
					],
				},
				...(borrowed
					? [
							{
								uuid: directory,
								name: "Directory",
								caseType: "person",
								caseSearchConfig: {},
								caseListConfig: { ...layout, tile: {}, searchInputs: [] },
								caseListMenuItem: {},
							},
						]
					: []),
			],
		});
		const verdict = mutationCommitVerdict(
			fixture,
			[],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
		const doc = verdict.nextDoc;
		const [visit] = doc.formOrder[moduleUuid];
		await h.seedAppWithBlueprint(doc, {
			id: scope.appId,
			owner: scope.actorUserId,
			projectId: scope.projectId,
		});
		let current = await startAppTest(scope, {
			requestId: "expand-details",
			expectedBlueprintSeq: 0,
			input: {
				purpose: "Check which appointment appears above the visit form",
				platform,
				scenario: {
					records: Array.from({ length: 51 }, (_, index) => ({
						id: `patient-${index}`,
						caseType: "person",
						name: `Patient ${index}`,
					})),
				},
			},
		});
		const act = async (action: AppTestAction) => {
			current = await continueAppTest(scope, {
				testId: current.testId,
				expectedStep: current.step,
				requestId: `step-${current.step}`,
				action,
			});
			return current.observation;
		};
		try {
			if (current.observation.screen === "device-home")
				await act({ kind: "continue" });
			expect(await act({ kind: "menu", moduleUuid })).toMatchObject({
				screen: "search",
			});
			expect(await act({ kind: "search", answers: [] })).toMatchObject({
				results: { totalCount: 51 },
			});
			const page = await act({ kind: "page", offset: 50 });
			const [last] = z
				.object({
					pageOffset: z.literal(50),
					rows: z
						.array(z.object({ case_id: z.string(), case_name: z.string() }))
						.length(1),
				})
				.parse(page.results).rows;
			// Another worker closes a different record. A fresh query would
			// now find only 50 records and report "pending" for this visit.
			const cases = sql.id(appTestNamespace(current.testId), "cases");
			const other = last.case_id === "patient-0" ? "patient-1" : "patient-0";
			await sql`UPDATE ${cases} SET status = 'closed', closed_on = now()
				WHERE case_id = ${other}`.execute(h.db());
			// Android keeps the name the worker saw on the list even if
			// someone corrects it before the visit opens.
			if (platform === "android")
				await sql`UPDATE ${cases} SET case_name = 'Corrected patient'
					WHERE case_id = ${last.case_id}`.execute(h.db());
			expect(
				await act({ kind: "select", caseIds: [last.case_id] }),
			).toMatchObject({ screen: "menu" });
			expect(await act({ kind: "form", formUuid: visit })).toMatchObject({
				screen: "form",
				caseContext: {
					expandable: true,
					expanded: false,
					...((platform === "android" || borrowed) && {
						cells: [
							expect.objectContaining({
								uuid: testUuid("patient-name"),
								text: last.case_name,
							}),
						],
					}),
				},
			});
			if (needsPlace) {
				// The band only needs the name. Expanding the borrowed Details
				// reaches a field that the current worker does not have.
				expect(
					await act({ kind: "caseContext", expanded: true }),
				).toMatchObject({
					completed: false,
					error: expect.stringContaining("worker information you don't have"),
				});
				return;
			}
			// The borrowed layout has no Search of its own in this session.
			// Its saved roster test still selects the third day, a date.
			// The selecting menu's mixed result is the second day as text.
			const borrowedDay = { dateTime: "1970-01-03T00:00:00.000Z" };
			const visitView = {
				route: { formUuid: visit, selectedRecordIds: [last.case_id] },
				caseContext: {
					details: {
						moduleUuid: borrowed ? directory : moduleUuid,
						fields: expect.arrayContaining([
							expect.objectContaining({
								uuid: appointment,
								...(borrowed ? borrowedDay : { text: "1970-01-02" }),
							}),
						]),
					},
				},
			};
			expect(await act({ kind: "caseContext", expanded: true })).toMatchObject(
				visitView,
			);
			// The link carries the same case into the same menu. Only Back
			// restores the Search that supplied the original visit.
			expect(await act({ kind: "submit" })).toMatchObject({
				savedInTest: true,
				screen: "form",
				route: { formUuid: review, selectedRecordIds: [last.case_id] },
				caseContext: { expandable: true, expanded: false },
			});
			expect(await act({ kind: "caseContext", expanded: true })).toMatchObject({
				caseContext: {
					caseId: last.case_id,
					details: {
						fields: expect.arrayContaining([
							expect.objectContaining({
								uuid: appointment,
								...(borrowed
									? borrowedDay
									: { dateTime: "1970-01-01T00:00:00.000Z" }),
							}),
						]),
					},
				},
			});
			expect(await act({ kind: "back" })).toMatchObject(visitView);
		} finally {
			await act({ kind: "finish" });
		}
	},
);

it.each([
	{ literalKey: false, formRead: false },
	{ literalKey: true, formRead: false },
	{ literalKey: false, formRead: true },
	{ literalKey: true, formRead: true },
])(
	"restores range and field answers independently (literal key $literalKey, form read $formRead)",
	async ({ literalKey, formRead }) => {
		const rangeUuid = testUuid("app-test-saved-visit-range");
		const otherUuid = testUuid("app-test-saved-range-looking-field");
		const list = caseListConfig([{ field: "case_name", header: "Name" }]);
		const columnUuid = testUuid("app-test-saved-visit-range-detail");
		const secondColumnUuid = testUuid("app-test-saved-literal-key-detail");
		const columns = [
			{
				uuid: columnUuid,
				inputUuid: rangeUuid,
				label: "Submitted visit range",
			},
			...(literalKey
				? [
						{
							uuid: secondColumnUuid,
							inputUuid: otherUuid,
							label: "Submitted reference",
						},
					]
				: []),
		];
		const mod = {
			name: "People",
			caseType: "person",
			caseListConfig: {
				...list,
				columns: [
					...list.columns,
					...(formRead
						? []
						: columns.map(({ uuid, label, inputUuid }) => ({
								...calculatedColumn(uuid, label, term(literal("Local")), {
									notOnList: true,
									visibleInList: false,
								}),
								searchResultDetail: { inputUuid, prefix: "[", suffix: "]" },
							}))),
				],
				listColumnOrder: formRead
					? list.listColumnOrder
					: [...list.listColumnOrder, ...columns.map(({ uuid }) => uuid)],
				detailColumnOrder: formRead
					? list.detailColumnOrder
					: [...list.detailColumnOrder, ...columns.map(({ uuid }) => uuid)],
				searchInputs: [
					simpleSearchInputDef(
						rangeUuid,
						"visit_date",
						"Visit dates",
						"date-range",
						"visit_date",
					),
					...(literalKey
						? [
								advancedSearchInputDef(
									otherUuid,
									"visit_date:from",
									"Reference",
									"text",
									{ kind: "match-all" },
								),
							]
						: []),
				],
			},
			...(formRead && { caseSearchConfig: { formsReadSearch: true as const } }),
			forms: [
				{
					name: "Visit",
					type: "followup" as const,
					fields: [
						f({
							id: "range_entered",
							kind: "text",
							...(formRead && { default_value: term(input(rangeUuid)) }),
						}),
						...(formRead && literalKey
							? [
									f({
										id: "reference",
										kind: "text",
										default_value: term(input(otherUuid)),
									}),
								]
							: []),
					],
				},
			],
		};
		const doc = buildDoc({
			appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "web-apps" },
			caseTypes: [
				{
					name: "person",
					properties: [
						{
							name: "visit_date",
							data_type: "date",
							label: proseText("Visit date"),
						},
					],
				},
			],
			modules: [mod],
		});
		await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
		await h.seedAppWithBlueprint(doc, {
			id: scope.appId,
			owner: scope.actorUserId,
			projectId: scope.projectId,
		});
		let current = await startAppTest(scope, {
			requestId: "visit-range",
			expectedBlueprintSeq: 0,
			input: {
				purpose: "Read the submitted visit range and reference",
				scenario: {
					records: [
						{
							id: "maya-person",
							caseType: "person",
							name: "Maya",
							properties: { visit_date: "2025-03-12" },
						},
						{
							id: "nia-person",
							caseType: "person",
							name: "Nia",
							properties: { visit_date: "2025-04-12" },
						},
					],
				},
			},
		});
		const act = async (action: AppTestAction) => {
			current = await continueAppTest(scope, {
				testId: current.testId,
				expectedStep: current.step,
				requestId: `step-${current.step}`,
				action,
			});
			return current.observation;
		};
		expect(
			await act({ kind: "menu", moduleUuid: doc.moduleOrder[0] }),
		).toMatchObject({ screen: "search" });
		expect(
			await act({
				kind: "search",
				answers: [
					{
						name: literalKey ? "=from:visit_date" : "visit_date:from",
						value: "2025-03-01",
					},
					{ name: "visit_date:to", value: "2025-03-31" },
					...(literalKey
						? [{ name: "visit_date:from", value: "Field reference" }]
						: []),
				],
			}),
		).toMatchObject({
			screen: "results",
			results: { rows: [expect.objectContaining({ case_id: "maya-person" })] },
		});
		const details = await act({ kind: "select", caseIds: ["maya-person"] });
		expect(details).toMatchObject({ screen: "details" });
		const range = "__range__2025-03-01__2025-03-31";
		if (formRead) {
			expect(await act({ kind: "continue" })).toMatchObject({ screen: "menu" });
			expect(
				await act({
					kind: "form",
					formUuid: doc.formOrder[doc.moduleOrder[0]][0],
				}),
			).toMatchObject({
				screen: "form",
				questions: expect.arrayContaining([
					expect.objectContaining({ path: "range_entered", value: range }),
					...(literalKey
						? [
								expect.objectContaining({
									path: "reference",
									value: "Field reference",
								}),
							]
						: []),
				]),
			});
		} else {
			expect(details).toMatchObject({
				record: {
					calculated: {
						[columnUuid]: `[${range}]`,
						...(literalKey && { [secondColumnUuid]: "[Field reference]" }),
					},
				},
			});
		}
	},
);

it("creates a place-owned record from empty entry using the worker reading advertised to authors", async () => {
	const author = await makeDurableAuthoringHarness(h);
	const write = async (name: string, input: unknown) =>
		expect(await author.call(name, input)).toMatchObject({ ok: true });
	const readings = z
		.object({
			builtInPlaces: z.object({
				primarySharingGroup: z.object({ recordExpression: z.string() }),
			}),
		})
		.parse(await author.call("getUsers", {}));
	await write("addPersonas", {
		personas: [{ name: "Collecting worker" }, { name: "Reviewing worker" }],
	});
	await write("addOrganizationLevels", {
		levels: [
			{
				code: "branch",
				name: "Branch",
				caseFlow: {
					workers: "assigned",
					ownsCases: true,
					descendantCases: { kind: "none" },
				},
				addressBook: { reach: "own-branch" },
			},
		],
	});
	await write("createModule", { name: "Groups", case_type: "group" });
	await write("createForm", {
		moduleUuid: "Groups",
		name: "Register group",
		type: "survey",
	});
	await write("addFields", {
		formUuid: "Register group",
		moduleUuid: "Groups",
		fields: [{ kind: "text", id: "name", label: "Group name", required: true }],
	});
	await write("createForm", {
		moduleUuid: "Groups",
		name: "Review group",
		type: "followup",
	});
	await write("addFields", {
		formUuid: "Review group",
		moduleUuid: "Groups",
		fields: [{ kind: "label", id: "intro", label: "Review this group" }],
	});
	await write("addCaseOperations", {
		moduleUuid: "Groups",
		formUuid: "Register group",
		operations: [
			{
				operation: {
					id: "create_group",
					action: "create",
					caseType: "group",
					target: { kind: "new" },
					name: "#form/name",
					owner: readings.builtInPlaces.primarySharingGroup.recordExpression,
				},
			},
		],
	});
	const doc = await author.currentDoc();
	const module = Object.values(doc.modules).find((m) => m.name === "Groups");
	const register = Object.values(doc.forms).find(
		(f) => f.name === "Register group",
	);
	const review = Object.values(doc.forms).find(
		(f) => f.name === "Review group",
	);
	const collector = Object.values(doc.personas ?? {}).find(
		(p) => p.name === "Collecting worker",
	);
	const reviewer = Object.values(doc.personas ?? {}).find(
		(p) => p.name === "Reviewing worker",
	);
	if (!module || !register || !review || !collector || !reviewer)
		throw new Error("Authored journey missing");
	await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
	await h.seedAppWithBlueprint(doc, {
		id: scope.appId,
		owner: scope.actorUserId,
		projectId: scope.projectId,
	});
	const call = sharedJourneyCalls(doc);
	let current = stepSchema.parse(
		await call("startAppTest", {
			purpose: "Register first shared group",
			scenario: { records: [] },
			places: [{ name: "Example branch", levelUuid: "Branch" }],
			assignments: [
				{ personaUuid: "Collecting worker", locationUuids: ["Example branch"] },
				{ personaUuid: "Reviewing worker", locationUuids: ["Example branch"] },
			],
		}),
	);
	const step = async (action: AppTestAction) => {
		current = stepSchema.parse(
			await call("continueAppTest", {
				testId: current.testId,
				expectedStep: current.step,
				action,
			}),
		);
		return current.observation;
	};
	await step({ kind: "identity", personaUuid: collector.uuid });
	await step({ kind: "menu", moduleUuid: module.uuid });
	await step({ kind: "form", formUuid: register.uuid });
	await step({
		kind: "answer",
		answers: [{ path: "name", value: "Shared group" }],
	});
	expect(await step({ kind: "submit" })).toMatchObject({ savedInTest: true });
	await step({ kind: "identity", personaUuid: reviewer.uuid });
	await step({ kind: "menu", moduleUuid: module.uuid });
	const selection = await step({ kind: "form", formUuid: review.uuid });
	expect(selection).toMatchObject({
		screen: "browse",
		results: {
			kind: "rows",
			rows: [expect.objectContaining({ case_name: "Shared group" })],
		},
	});
	await step({ kind: "finish" });
});

it("reports its local clock and uses the same day in list calculations and forms", async () => {
	const doc = await createEvaluationApp(
		[
			{
				name: "Appointments",
				caseType: "appointment",
				forms: [{ name: "Visit", type: "followup" }],
			},
		],
		[
			{
				toolName: "addFields",
				input: {
					moduleUuid: "Appointments",
					formUuid: "Visit",
					fields: [
						{
							kind: "date",
							id: "visit_date",
							label: "Visit date",
							default_value: "today()",
						},
					],
				},
			},
			{
				toolName: "removeField",
				input: {
					moduleUuid: "Appointments",
					formUuid: "Visit",
					fieldUuid: "fixture_placeholder",
				},
			},
			{
				toolName: "addCaseListColumns",
				input: {
					moduleUuid: "Appointments",
					columns: [
						{
							kind: "calculated",
							header: "Today",
							expression: "format-date(today(), '%Y-%m-%d')",
						},
					],
				},
			},
			{
				toolName: "removeCaseListColumn",
				input: { moduleUuid: "Appointments", columnUuid: "Name" },
			},
		],
	);
	await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
	await h.seedAppWithBlueprint(doc, {
		id: scope.appId,
		owner: scope.actorUserId,
		projectId: scope.projectId,
	});
	let current = await startAppTest(scope, {
		requestId: "calendar-start",
		expectedBlueprintSeq: 0,
		input: {
			purpose: "Compare the list and form day",
			scenario: {
				records: [
					{ id: "appointment-1", caseType: "appointment", name: "Visit" },
				],
			},
		},
	});
	let request = 0;
	const step = async (action: AppTestAction) => {
		current = await continueAppTest(scope, {
			testId: current.testId,
			requestId: `calendar-${++request}`,
			expectedStep: current.step,
			action,
		});
		expect(current.observation.error).toBeUndefined();
		return current.observation;
	};
	const clock = z
		.object({ timeZone: z.string(), today: z.string() })
		.parse(current.observation.clock);
	expect(clock.timeZone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
	const mod = Object.values(doc.modules).find(
		(item) => item.name === "Appointments",
	);
	const form = Object.values(doc.forms).find((item) => item.name === "Visit");
	if (!mod || !form) throw new Error("Missing calendar fixture");
	const listed = await step({ kind: "menu", moduleUuid: mod.uuid });
	const column = mod.caseListConfig?.columns[0];
	if (!column) throw new Error("Missing calendar column");
	expect(listed).toMatchObject({
		clock,
		results: {
			kind: "rows",
			rows: [
				expect.objectContaining({
					case_id: "appointment-1",
					calculated: { [column.uuid]: clock.today },
				}),
			],
		},
	});
	expect(
		await step({ kind: "select", caseIds: ["appointment-1"] }),
	).toMatchObject({ screen: "details" });
	/* CommCare lists the menu's one form once the case is chosen
	 * (`CommCareSession.getNeededData`: a menu's command names no entry). */
	expect(await step({ kind: "continue" })).toMatchObject({ screen: "menu" });
	const opened = await step({ kind: "form", formUuid: form.uuid });
	expect(opened).toMatchObject({
		clock,
		questions: expect.arrayContaining([
			expect.objectContaining({ label: "Visit date", value: clock.today }),
		]),
	});
	await step({ kind: "finish" });
});

it.each(["android", "web-apps"] as const)(
	"returns to the first menu with the submitted patient on %s",
	{ timeout: 15_000 },
	async (platform) => {
		let doc = buildDoc({
			caseTypes: [
				{
					name: "patient",
					properties: [
						{ name: "visit_status", label: proseText("Visit status") },
					],
				},
			],
			modules: ["Visits", "Checks"].map((name, i) => ({
				uuid: `first-menu-patient-${i}`,
				name,
				caseType: "patient",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						uuid: `first-menu-patient-form-${i}`,
						name: i === 0 ? "Visit" : "Check",
						type: "followup" as const,
						fields: [
							f({
								kind: "text",
								id: "status",
								label: proseText("Visit status"),
								caseWrite: { caseType: "patient", property: "visit_status" },
							}),
						],
					},
				],
			})),
		});
		const [visits, checks] = doc.moduleOrder;
		const visit = doc.formOrder[visits][0],
			check = doc.formOrder[checks][0];
		doc = editDoc(doc, (doc) => {
			doc.modules[visits].formsInMenuAbove = true;
			doc.modules[checks].formsInMenuAbove = true;
			doc.forms[visit].postSubmit = "previous";
		});
		await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
		await h.seedAppWithBlueprint(doc, {
			id: scope.appId,
			owner: scope.actorUserId,
			projectId: scope.projectId,
		});
		let current = await startAppTest(scope, {
			requestId: "first-menu-start",
			expectedBlueprintSeq: 0,
			input: {
				purpose: "Carry the patient from Visit to Check",
				platform,
				scenario: {
					records: [
						{
							id: "patient-a",
							caseType: "patient",
							name: "Anne",
							properties: { visit_status: "Planned" },
						},
						{
							id: "patient-b",
							caseType: "patient",
							name: "Bao",
							properties: { visit_status: "Scheduled" },
						},
					],
				},
			},
		});
		let request = 0;
		const step = async (action: AppTestAction) => {
			current = await continueAppTest(scope, {
				testId: current.testId,
				requestId: `first-menu-${++request}`,
				expectedStep: current.step,
				action,
			});
			expect(current.observation.error).toBeUndefined();
			return current.observation;
		};
		if (platform === "android") await step({ kind: "continue" });
		expect(await step({ kind: "form", formUuid: visit })).toMatchObject({
			screen: "browse",
		});
		await step({ kind: "select", caseIds: ["patient-b"] });
		await step({ kind: "continue" });
		await step({
			kind: "answer",
			answers: [{ path: "status", value: "Seen" }],
		});
		expect(await step({ kind: "submit" })).toMatchObject({
			screen: "home",
			savedInTest: true,
		});
		const sibling = await step({ kind: "form", formUuid: check });
		if (platform === "android") {
			expect(sibling).toMatchObject({
				screen: "form",
				questions: expect.arrayContaining([
					expect.objectContaining({ path: "status", value: "Seen" }),
				]),
			});
			await step({ kind: "home" });
			await step({ kind: "continue" });
			expect(await step({ kind: "form", formUuid: check })).toMatchObject({
				screen: "browse",
			});
		} else {
			expect(sibling).toMatchObject({ screen: "browse" });
			await step({ kind: "select", caseIds: ["patient-a"] });
			expect(await step({ kind: "continue" })).toMatchObject({
				screen: "form",
				questions: expect.arrayContaining([
					expect.objectContaining({ path: "status", value: "Planned" }),
				]),
			});
		}
		await step({ kind: "finish" });
	},
);

it.each([
	{
		chooser: false,
		destination: "previous",
		formsFirst: false,
		conditionalFallback: false,
	},
	{
		chooser: true,
		destination: "previous",
		formsFirst: false,
		conditionalFallback: false,
	},
	{
		chooser: false,
		destination: "module",
		formsFirst: false,
		conditionalFallback: false,
	},
	{
		chooser: true,
		destination: "module",
		formsFirst: false,
		conditionalFallback: false,
	},
	{
		chooser: false,
		destination: "previous",
		formsFirst: true,
		conditionalFallback: false,
	},
	{
		chooser: false,
		destination: "previous",
		formsFirst: true,
		conditionalFallback: true,
	},
	{
		chooser: false,
		destination: "previous",
		formsFirst: false,
		conditionalFallback: true,
	},
] as const)(
	"resolves the saved task independently of visited Details (chooser $chooser, return $destination, forms first $formsFirst, conditional fallback $conditionalFallback)",
	// Each case builds an app through the shared tools and persists a whole
	// worker journey, so give it the budget of the file's other journeys.
	{ timeout: 15_000 },
	async ({ chooser, destination, formsFirst, conditionalFallback }) => {
		const doc = await createEvaluationApp(
			[
				{
					name: "Repairs",
					caseType: "repair",
					forms: [
						{ name: "Update condition", type: "followup" },
						...(formsFirst
							? [{ name: "Register", type: "registration" as const }]
							: []),
						...(chooser
							? [{ name: "Inspect", type: "followup" as const }]
							: []),
					],
				},
			],
			[
				{
					toolName: "addFields",
					input: {
						moduleUuid: "Repairs",
						formUuid: "Update condition",
						fields: [
							{
								kind: "text",
								id: "condition",
								label: "Condition",
								caseWrite: { caseType: "repair", property: "condition" },
							},
						],
					},
				},
				{
					toolName: "updateForm",
					input: {
						moduleUuid: "Repairs",
						formUuid: "Update condition",
						post_submit: destination,
					},
				},
				{
					toolName: "removeField",
					input: {
						moduleUuid: "Repairs",
						formUuid: "Update condition",
						fieldUuid: "fixture_placeholder",
					},
				},
				...(conditionalFallback
					? [
							{
								toolName: "addFormLinks",
								input: {
									moduleUuid: "Repairs",
									formUuid: "Update condition",
									links: [
										{
											link: {
												condition: "#case/condition = 'Unavailable'",
												target: { type: "module", moduleUuid: "Repairs" },
											},
										},
									],
								},
							},
						]
					: []),
				...(chooser
					? [
							{
								toolName: "addFields",
								input: {
									moduleUuid: "Repairs",
									formUuid: "Inspect",
									fields: [
										{
											kind: "text",
											id: "condition",
											label: "Inspection condition",
											caseWrite: { caseType: "repair", property: "condition" },
										},
									],
								},
							},
							{
								toolName: "removeField",
								input: {
									moduleUuid: "Repairs",
									formUuid: "Inspect",
									fieldUuid: "fixture_placeholder",
								},
							},
							{
								toolName: "updateForm",
								input: {
									moduleUuid: "Repairs",
									formUuid: "Inspect",
									post_submit: "module",
								},
							},
						]
					: []),
				{
					toolName: "addCaseListColumns",
					input: {
						moduleUuid: "Repairs",
						columns: [
							{ kind: "plain", field: "case_name", header: "Equipment" },
							{ kind: "plain", field: "condition", header: "Condition" },
						],
					},
				},
				{
					toolName: "removeCaseListColumn",
					input: { moduleUuid: "Repairs", columnUuid: "Name" },
				},
			],
		);
		const form = Object.values(doc.forms).find(
			(item) => item.name === "Update condition",
		);
		if (!form) throw new Error("Missing repair form");
		const module = Object.values(doc.modules).find(
			(item) => item.name === "Repairs",
		);
		if (!module) throw new Error("Missing repair menu");
		await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
		await h.seedAppWithBlueprint(doc, {
			id: scope.appId,
			owner: scope.actorUserId,
			projectId: scope.projectId,
		});
		const call = sharedJourneyCalls(doc);
		let current = stepSchema.parse(
			await call("startAppTest", {
				purpose:
					"Confirm a record, change it, inspect the return screen, and start the next task.",
				scenario: {
					records: [
						{
							id: "repair-a",
							caseType: "repair",
							name: "Pump",
							properties: { condition: "Broken" },
						},
					],
				},
			}),
		);
		const step = async (action: AppTestAction) => {
			current = stepSchema.parse(
				await call("continueAppTest", {
					testId: current.testId,
					expectedStep: current.step,
					action,
				}),
			);
			return current.observation;
		};
		await step({ kind: "menu", moduleUuid: module.uuid });
		if (formsFirst) await step({ kind: "form", formUuid: form.uuid });
		expect(await step({ kind: "select", caseIds: ["repair-a"] })).toMatchObject(
			{
				screen: "details",
				canContinue: true,
				fields: expect.arrayContaining([
					{
						uuid: expect.any(String),
						label: "Condition",
						format: "plain",
						kind: "value",
						text: "Broken",
					},
				]),
			},
		);
		expect(
			await step({
				kind: "answer",
				answers: [{ path: "condition", value: "Fixed" }],
			}),
		).toMatchObject({ completed: false });
		/* A case-first menu lists its forms once the case is chosen, however
		 * many it holds; the form chosen before the case opens on its own. */
		const openTask = async () => {
			const continued = await step({ kind: "continue" });
			if (chooser || !formsFirst) {
				expect(continued).toMatchObject({
					screen: "menu",
					selected: [expect.objectContaining({ caseId: "repair-a" })],
				});
				return step({ kind: "form", formUuid: form.uuid });
			}
			return continued;
		};
		expect(await openTask()).toMatchObject({
			screen: "form",
			questions: expect.arrayContaining([
				expect.objectContaining({ value: "Broken" }),
			]),
		});
		// Ordinary Back still follows the visited Details destination. Submit's
		// preceding task is independently derived from the native entry.
		expect(await step({ kind: "back" })).toMatchObject({ screen: "details" });
		await openTask();
		await step({
			kind: "answer",
			answers: [{ path: "condition", value: "Fixed" }],
		});
		const submitted = await step({ kind: "submit" });
		expect(submitted.savedInTest).toBe(true);
		if (destination === "module" || formsFirst) {
			expect(submitted).toMatchObject({
				screen: "browse",
				results: {
					rows: [
						expect.objectContaining({
							case_id: "repair-a",
							properties: expect.objectContaining({ condition: "Fixed" }),
						}),
					],
				},
			});
			await step({ kind: "select", caseIds: ["repair-a"] });
		} else {
			expect(submitted).toMatchObject({
				screen: "menu",
				selected: [
					expect.objectContaining({
						caseId: "repair-a",
						caseProperties: expect.objectContaining({ condition: "Fixed" }),
					}),
				],
			});
		}
		expect(
			destination === "previous" && !formsFirst
				? await step({ kind: "form", formUuid: form.uuid })
				: await openTask(),
		).toMatchObject({
			screen: "form",
			questions: expect.arrayContaining([
				expect.objectContaining({ value: "Fixed" }),
			]),
		});
		expect(await step({ kind: "back" })).toMatchObject({
			screen: destination === "previous" && !formsFirst ? "menu" : "details",
		});
		if (chooser && destination === "previous" && !formsFirst) {
			const inspect = Object.values(doc.forms).find(
				(item) => item.name === "Inspect",
			);
			if (!inspect) throw new Error("Missing inspection form");
			expect(
				await step({ kind: "form", formUuid: inspect.uuid }),
			).toMatchObject({
				questions: expect.arrayContaining([
					expect.objectContaining({ path: "condition", value: "Fixed" }),
				]),
			});
			await step({
				kind: "answer",
				answers: [{ path: "condition", value: "Inspected" }],
			});
			// Previous installed the leaf selection. The second form's explicit
			// module frame drops that slot and starts fresh Results with its own
			// committed value instead of the first receipt's selected menu.
			const returned = await step({ kind: "submit" });
			expect(returned).toMatchObject({
				savedInTest: true,
				screen: "browse",
				results: {
					rows: [
						expect.objectContaining({
							case_id: "repair-a",
							properties: expect.objectContaining({ condition: "Inspected" }),
						}),
					],
				},
			});
			expect(
				z
					.object({
						route: z.object({
							ancestorSelections: z.array(z.object({ moduleUuid: z.string() })),
						}),
					})
					.parse(returned).route.ancestorSelections,
			).not.toContainEqual(
				expect.objectContaining({ moduleUuid: module.uuid }),
			);
		}
		await step({ kind: "finish" });
	},
);

it("shows a bare case list again after its choice in Web Apps, and returns to it from Android's Done", async () => {
	const doc = await createEvaluationApp(
		[{ name: "Directory", caseType: "entry", forms: [] }],
		[],
	);
	const module = Object.values(doc.modules).find(
		(item) => item.name === "Directory",
	);
	if (!module) throw new Error("Missing directory");
	await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
	await h.seedAppWithBlueprint(doc, {
		id: scope.appId,
		owner: scope.actorUserId,
		projectId: scope.projectId,
	});
	let current = await startAppTest(scope, {
		requestId: "directory-start",
		expectedBlueprintSeq: 0,
		input: {
			purpose: "Read information without a submission task",
			scenario: {
				records: [{ id: "entry-a", caseType: "entry", name: "Clinic" }],
			},
		},
	});
	let request = 0;
	const step = async (action: AppTestAction) => {
		current = await continueAppTest(scope, {
			testId: current.testId,
			requestId: `directory-${++request}`,
			expectedStep: current.step,
			action,
		});
		return current.observation;
	};
	await step({ kind: "menu", moduleUuid: module.uuid });
	expect(await step({ kind: "select", caseIds: ["entry-a"] })).toMatchObject({
		screen: "details",
		canContinue: true,
		record: { case_name: "Clinic" },
	});
	/* The case list menu entry is a view command: Formplayer steps back over
	 * the choice (`MenuSession.getNextScreen`, `isViewCommand` → `stepBack`),
	 * so the list shows again with nothing chosen. */
	expect(await step({ kind: "continue" })).toMatchObject({
		screen: "browse",
		name: "Directory",
	});
	await step({ kind: "finish" });

	/* On Android the detail's button is Done, which returns to the list
	 * (`EntityDetailActivity.java` in view mode). */
	current = await startAppTest(scope, {
		requestId: "directory-android-start",
		expectedBlueprintSeq: 0,
		input: {
			purpose: "Read information on a phone",
			platform: "android",
			scenario: {
				records: [{ id: "entry-a", caseType: "entry", name: "Clinic" }],
			},
		},
	});
	await step({ kind: "continue" });
	await step({ kind: "menu", moduleUuid: module.uuid });
	expect(await step({ kind: "select", caseIds: ["entry-a"] })).toMatchObject({
		screen: "details",
		canContinue: true,
		continueLabel: "Done",
	});
	expect(await step({ kind: "continue" })).toMatchObject({
		screen: "browse",
		name: "Directory",
	});
	await step({ kind: "finish" });
});

it("cannot open a menu or a form that is off the menu from a menu", async () => {
	const base = await createEvaluationApp(
		[
			{
				name: "Surveys",
				forms: [
					{ name: "Shown", type: "survey" },
					{ name: "Hidden", type: "survey" },
				],
			},
			{ name: "Back office", forms: [{ name: "Inside", type: "survey" }] },
		],
		[],
	);
	const surveys = Object.values(base.modules).find(
		(item) => item.name === "Surveys",
	);
	const backOffice = Object.values(base.modules).find(
		(item) => item.name === "Back office",
	);
	if (!surveys || !backOffice) throw new Error("Missing menus");
	const hiddenForm = base.formOrder[surveys.uuid][1];
	const doc = produce(base, (draft) => {
		draft.forms[hiddenForm].hiddenFromMenu = true;
		draft.modules[backOffice.uuid].hiddenFromMenu = true;
	});
	await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
	await h.seedAppWithBlueprint(doc, {
		id: scope.appId,
		owner: scope.actorUserId,
		projectId: scope.projectId,
	});
	let current = await startAppTest(scope, {
		requestId: "hidden-start",
		expectedBlueprintSeq: 0,
		input: { purpose: "Items off the menu stay off it" },
	});
	let request = 0;
	const step = async (action: AppTestAction) => {
		current = await continueAppTest(scope, {
			testId: current.testId,
			requestId: `hidden-${++request}`,
			expectedStep: current.step,
			action,
		});
		return current.observation;
	};
	expect(
		await step({ kind: "menu", moduleUuid: backOffice.uuid }),
	).toMatchObject({
		completed: false,
		error: "This menu is not available on the current screen.",
	});
	expect(await step({ kind: "menu", moduleUuid: surveys.uuid })).toMatchObject({
		screen: "menu",
		forms: [
			{ uuid: base.formOrder[surveys.uuid][0], visibility: "shown" },
			{ uuid: hiddenForm, visibility: "hidden" },
		],
	});
	expect(await step({ kind: "form", formUuid: hiddenForm })).toMatchObject({
		completed: false,
		error: "This form is not available on the current menu.",
	});
	await step({ kind: "finish" });
});

it.each([true, false])(
	"opens only an unambiguous form on two shortcuts (first hidden %s)",
	async (hidden) => {
		const base = await createEvaluationApp(
			[
				{
					name: "Intake",
					forms: [{ name: "Register visitor", type: "survey" }],
				},
			],
			[],
		);
		const owner = base.moduleOrder.find(
			(id) => base.modules[id].name === "Intake",
		);
		if (!owner) throw new Error("Missing Intake");
		const formUuid = base.formOrder[owner][0];
		const first = testUuid("first-intake");
		const second = testUuid("second-intake");
		const doc = produce(base, (draft) => {
			for (const uuid of [first, second]) {
				draft.modules[uuid] = {
					uuid,
					id: uuid === first ? "first_intake" : "second_intake",
					name: uuid === first ? "First" : "Second",
					formsInMenuAbove: true,
					formsFromMenu: { menuUuid: owner },
					...(uuid === first && hidden && { hiddenFromMenu: true as const }),
				};
				draft.moduleOrder.push(uuid);
				draft.formOrder[uuid] = [];
			}
		});
		await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
		await h.seedAppWithBlueprint(doc, {
			id: scope.appId,
			owner: scope.actorUserId,
			projectId: scope.projectId,
		});
		const start = await startAppTest(scope, {
			requestId: "two-shortcuts",
			expectedBlueprintSeq: 0,
			input: { purpose: "Choose the visible form", scenario: { records: [] } },
		});
		const opened = await continueAppTest(scope, {
			testId: start.testId,
			requestId: "choose-shortcut",
			expectedStep: start.step,
			action: { kind: "form", formUuid },
		});
		if (hidden)
			expect(opened.observation).toMatchObject({
				screen: "form",
				route: { moduleUuid: second, formUuid },
			});
		else expect(opened.observation.error).toContain("appears more than once");
		await continueAppTest(scope, {
			testId: start.testId,
			requestId: "finish-shortcuts",
			expectedStep: opened.step,
			action: { kind: "finish" },
		});
	},
);

it("chooses a form listed on the home screen, and a submenu's form on its parent's screen with the case chosen there", async () => {
	const base = await createEvaluationApp(
		[
			{ name: "Intake", forms: [{ name: "Register visitor", type: "survey" }] },
			{
				name: "Households",
				caseType: "household",
				forms: [{ name: "Visit household", type: "followup" }],
			},
			{
				name: "Members",
				caseType: "household",
				forms: [{ name: "Check members", type: "followup" }],
			},
		],
		[],
	);
	const byName = (name: string) => {
		const module = Object.values(base.modules).find(
			(item) => item.name === name,
		);
		if (!module) throw new Error(`Missing ${name}`);
		return module.uuid;
	};
	const intake = byName("Intake");
	const households = byName("Households");
	const members = byName("Members");
	const register = base.formOrder[intake][0];
	const check = base.formOrder[members][0];
	const doc = produce(base, (draft) => {
		draft.modules[intake].formsInMenuAbove = true;
		/* Members keeps its place in the module order right after its
		 * parent, and shows its follow-up on the households screen. */
		draft.modules[members].parentModuleUuid = households;
		draft.modules[members].formsInMenuAbove = true;
	});
	await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
	await h.seedAppWithBlueprint(doc, {
		id: scope.appId,
		owner: scope.actorUserId,
		projectId: scope.projectId,
	});
	let current = await startAppTest(scope, {
		requestId: "above-start",
		expectedBlueprintSeq: 0,
		input: {
			purpose: "Forms listed in the menu above open in place",
			scenario: {
				records: [{ id: "house-a", caseType: "household", name: "Okafor" }],
			},
		},
	});
	let request = 0;
	const step = async (action: AppTestAction) => {
		current = await continueAppTest(scope, {
			testId: current.testId,
			requestId: `above-${++request}`,
			expectedStep: current.step,
			action,
		});
		return current.observation;
	};
	/* The intake menu has no tile: its form lists on the home screen,
	 * beside the tiles of the starter Survey menu and of Households. */
	expect(current.observation).toMatchObject({
		screen: "home",
		menus: [
			{ name: "Survey", visibility: "shown" },
			{ uuid: households, visibility: "shown" },
		],
		forms: [{ uuid: register, menuUuid: intake, visibility: "shown" }],
	});
	expect(await step({ kind: "form", formUuid: register })).toMatchObject({
		screen: "form",
	});
	await step({ kind: "home" });
	/* The households screen chooses its case first; once chosen, it lists
	 * the members follow-up, which opens with that household. */
	await step({ kind: "menu", moduleUuid: households });
	await step({ kind: "records" });
	expect(await step({ kind: "select", caseIds: ["house-a"] })).toMatchObject({
		screen: "details",
	});
	expect(await step({ kind: "continue" })).toMatchObject({
		screen: "menu",
		forms: expect.arrayContaining([
			expect.objectContaining({ uuid: check, menuUuid: members }),
		]),
	});
	/* A follow-up with no case would open its own record list first; it
	 * opens as a form because the household chosen above reaches it. */
	expect(await step({ kind: "form", formUuid: check })).toMatchObject({
		screen: "form",
	});
	await step({ kind: "finish" });
});

it("limits a mixed module's inline chooser to case forms and goes back to Results without Details", async () => {
	const created = await createEvaluationApp(
		[
			{
				name: "Equipment",
				caseType: "equipment",
				forms: [
					{ name: "Register", type: "registration" },
					{ name: "Inspect", type: "followup" },
					{ name: "Retire", type: "close" },
				],
			},
		],
		[
			{
				toolName: "addFields",
				input: {
					moduleUuid: "Equipment",
					formUuid: "Register",
					fields: [{ kind: "text", id: "name", label: "Name", required: true }],
				},
			},
			{
				toolName: "updateForm",
				input: {
					moduleUuid: "Equipment",
					formUuid: "Register",
					recordName: "#form/name",
				},
			},
			{
				toolName: "removeField",
				input: {
					moduleUuid: "Equipment",
					formUuid: "Register",
					fieldUuid: "fixture_placeholder",
				},
			},
			{
				toolName: "addFields",
				input: {
					moduleUuid: "Equipment",
					formUuid: "Inspect",
					fields: [
						{ kind: "label", id: "info", label: "Inspect this equipment." },
					],
				},
			},
			{
				toolName: "removeField",
				input: {
					moduleUuid: "Equipment",
					formUuid: "Inspect",
					fieldUuid: "fixture_placeholder",
				},
			},
			{
				toolName: "addFields",
				input: {
					moduleUuid: "Equipment",
					formUuid: "Retire",
					fields: [
						{ kind: "label", id: "info", label: "Retire this equipment." },
					],
				},
			},
			{
				toolName: "removeField",
				input: {
					moduleUuid: "Equipment",
					formUuid: "Retire",
					fieldUuid: "fixture_placeholder",
				},
			},
			{
				toolName: "addCaseListColumns",
				input: {
					moduleUuid: "Equipment",
					columns: [
						{
							kind: "plain",
							field: "case_name",
							header: "Equipment",
							visibleInDetail: false,
						},
					],
				},
			},
			{
				toolName: "removeCaseListColumn",
				input: { moduleUuid: "Equipment", columnUuid: "Name" },
			},
		],
	);
	/* The menu's records action without a case list menu entry: its list
	 * leads to the inline chooser. With the entry, the list is a view command
	 * whose choice opens no form. */
	const doc = produce(created, (draft) => {
		for (const module of Object.values(draft.modules))
			delete module.caseListMenuItem;
	});
	const mod = Object.values(doc.modules).find(
		(module) => module.name === "Equipment",
	);
	const register = Object.values(doc.forms).find(
		(form) => form.name === "Register",
	);
	const inspect = Object.values(doc.forms).find(
		(form) => form.name === "Inspect",
	);
	if (!mod || !register || !inspect) throw new Error("Incomplete mixed module");
	await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
	await h.seedAppWithBlueprint(doc, {
		id: scope.appId,
		owner: scope.actorUserId,
		projectId: scope.projectId,
	});
	const call = sharedJourneyCalls(doc);
	let current = stepSchema.parse(
		await call("startAppTest", {
			purpose:
				"Choose a case task without inventing registration in the inline chooser",
			scenario: {
				records: [{ id: "pump", caseType: "equipment", name: "Pump" }],
			},
		}),
	);
	const step = async (action: AppTestAction) => {
		current = stepSchema.parse(
			await call("continueAppTest", {
				testId: current.testId,
				expectedStep: current.step,
				action,
			}),
		);
		return current.observation;
	};
	const menu = await step({ kind: "menu", moduleUuid: mod.uuid });
	expect(menu.forms).toEqual(
		expect.arrayContaining([expect.objectContaining({ name: "Register" })]),
	);
	await step({ kind: "records" });
	const chooser = await step({ kind: "select", caseIds: ["pump"] });
	expect(chooser).toMatchObject({
		screen: "menu",
		forms: [
			expect.objectContaining({ name: "Inspect" }),
			expect.objectContaining({ name: "Retire" }),
		],
	});
	expect(await step({ kind: "form", formUuid: register.uuid })).toMatchObject({
		completed: false,
	});
	expect(await step({ kind: "form", formUuid: inspect.uuid })).toMatchObject({
		screen: "form",
		name: "Inspect",
	});
	expect(await step({ kind: "back" })).toMatchObject({ screen: "browse" });
	await step({ kind: "finish" });
});

// Each action persists a checkpoint in Postgres and uses the production worker.
// Fourteen sequential actions exceeded 5 seconds on the hosted runner.
it("visits form pages using retained entry state before allowing submission", {
	timeout: 15_000,
}, async () => {
	const evaluated = vi.spyOn(evaluation, "evaluateForm");
	try {
		let doc = sectionEntryDoc();
		const moduleUuid = doc.moduleOrder[0];
		const formUuid = doc.formOrder[moduleUuid][0];
		const first = Object.values(doc.fields).find(
			(field) => field.id === "first",
		);
		const second = Object.values(doc.fields).find(
			(field) => field.id === "second",
		);
		if (!first || !second) throw new Error("Missing sections");
		const question = testUuid("follow-up-question-on-second-screen");
		doc = editDoc(doc, (doc) => {
			doc.fields[question] = {
				uuid: question,
				kind: "text",
				id: "follow_up",
				label: proseText("Follow-up question"),
				submissionPlacement: { parent: first.uuid },
			};
			doc.fieldOrder[second.uuid].push(question);
			doc.fieldParent[question] = second.uuid;
		});
		await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
		await h.seedAppWithBlueprint(doc, {
			id: scope.appId,
			owner: scope.actorUserId,
			projectId: scope.projectId,
		});
		let current = await startAppTest(scope, {
			requestId: "start",
			expectedBlueprintSeq: 0,
			input: {
				purpose:
					"Choose an area, inspect its assets, and retain answers on return",
				/* Sections page one at a time on Android. */
				platform: "android",
			},
		});
		let request = 0;
		const step = async (action: AppTestAction) => {
			const before = evaluated.mock.calls.length;
			current = await continueAppTest(scope, {
				testId: current.testId,
				requestId: `page-${++request}`,
				expectedStep: current.step,
				action,
			});
			if (action.kind === "answer" || action.kind === "section")
				expect(evaluated.mock.calls.length - before).toBe(1);
			if (action.kind === "pageNext" || action.kind === "pagePrevious")
				expect(evaluated.mock.calls.length - before).toBe(2);
			return current.observation;
		};
		await step({ kind: "continue" });
		await step({ kind: "menu", moduleUuid });
		expect(await step({ kind: "form", formUuid })).toMatchObject({
			canSubmit: false,
			questions: expect.arrayContaining([
				expect.objectContaining({
					path: "first/zone",
					value: "north",
					label: "Area",
				}),
			]),
		});
		expect((await step({ kind: "submit" })).savedInTest).toBe(false);
		await step({
			kind: "answer",
			answers: [{ path: "first/zone", value: "" }],
		});
		expect(
			(await step({ kind: "section", sectionUuid: second.uuid })).sections,
		).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ uuid: first.uuid, current: true }),
			]),
		);
		await step({
			kind: "answer",
			answers: [{ path: "first/zone", value: "south" }],
		});
		await expect(
			step({
				kind: "answer",
				answers: [{ path: "second/rounds[0]/assets[0]/note", value: "early" }],
			}),
		).resolves.toMatchObject({
			completed: false,
			error: "Open that section before answering its questions.",
		});
		await expect(
			step({
				kind: "answer",
				answers: [{ path: "first/follow_up", value: "too early" }],
			}),
		).resolves.toMatchObject({
			error: "Open that section before answering its questions.",
		});
		const opened = await step({ kind: "pageNext" });
		expect(opened).toMatchObject({
			canSubmit: true,
			questions: expect.arrayContaining([
				expect.objectContaining({
					path: "second/rounds[0]/assets",
					repeatCount: 1,
				}),
				expect.objectContaining({
					path: "second/rounds[0]/assets[0]/note",
					value: "tank",
				}),
			]),
		});
		expect(
			(
				await step({
					kind: "answer",
					answers: [{ path: "first/follow_up", value: "returned" }],
				})
			).questions,
		).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					path: "first/follow_up",
					value: "returned",
					onCurrentPage: true,
				}),
			]),
		);
		await step({
			kind: "answer",
			answers: [{ path: "second/rounds[0]/assets[0]/note", value: "retained" }],
		});
		expect(await step({ kind: "pagePrevious" })).toMatchObject({
			pageNavigation: { canNext: true, canPrevious: false },
			actions: expect.arrayContaining(["pageNext", "routeBack"]),
		});
		await step({
			kind: "answer",
			answers: [{ path: "first/zone", value: "north" }],
		});
		/* The nested query reads an answer, so its rows follow it: back on the
		 * page, the north area's two assets have their rows, the first row's
		 * answer stays at its place, and the new row starts from its own id. */
		const returned = await step({ kind: "pageNext" });
		expect(returned).toMatchObject({
			questions: expect.arrayContaining([
				expect.objectContaining({
					path: "second/rounds[0]/assets",
					repeatCount: 2,
				}),
				expect.objectContaining({
					path: "second/rounds[0]/assets[0]/note",
					value: "retained",
				}),
			]),
		});
		expect(returned.questions).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					path: "second/rounds[0]/assets[1]/note",
					value: "tap",
				}),
			]),
		);
		expect(await step({ kind: "submit" })).toMatchObject({
			savedInTest: true,
			effects: {
				primaryCaseIds: [],
				operations: [],
				caseDatabasePatch: { rows: [], indices: [] },
			},
			evidence: {
				collectionScope: "disposable-case-store",
				caseTransaction: "committed",
				submissionReceipt: "persisted",
				casePatch: "none",
				answerDocumentArchive: "not-created",
			},
		});
		const receipts = await sql<{
			result: Record<string, unknown>;
		}>`SELECT result FROM ${sql.id(appTestNamespace(current.testId), "form_submission_intents")} WHERE form_uuid = ${formUuid}`.execute(
			h.db(),
		);
		expect(receipts.rows).toHaveLength(1);
		expect(receipts.rows[0].result).toMatchObject({
			primaryCaseIds: [],
			caseDatabasePatch: { rows: [], indices: [] },
		});
		expect(receipts.rows[0].result).not.toHaveProperty("answers");
		expect(JSON.stringify(receipts.rows)).not.toContain("retained");
	} finally {
		evaluated.mockRestore();
	}
});

it("binds ordered public section aliases after navigation, stops at failed forward validation, and replays the whole call", async () => {
	const doc = sectionEntryDoc();
	await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
	await h.seedAppWithBlueprint(doc, {
		id: scope.appId,
		owner: scope.actorUserId,
		projectId: scope.projectId,
	});
	const call = sharedJourneyCalls(doc);
	const started = stepSchema.parse(
		await call("startAppTest", {
			purpose: "Inspect the chosen area's assets",
			/* Sections page one at a time on Android. */
			platform: "android",
		}),
	);
	const input = {
		testId: started.testId,
		expectedStep: 0,
		actions: [
			{ action: { kind: "continue" } },
			{ action: { kind: "menu", moduleUuid: "Visits" } },
			{
				action: { kind: "form", formUuid: "Inspect" },
				expect: { screen: "form" },
			},
			{
				action: {
					kind: "answer",
					answers: [{ path: "first/zone", value: "" }],
				},
			},
			{ action: { kind: "section", sectionUuid: "second" } },
			{ action: { kind: "submit" } },
		],
	};
	const failed = await call("continueAppTest", input, "ordered-failure");
	expect(failed).toMatchObject({
		step: 5,
		stopped: { index: 4 },
		results: [
			{ step: 1 },
			{ step: 2 },
			{ step: 3 },
			{ step: 4 },
			{
				step: 5,
				observation: {
					completed: false,
					questions: expect.arrayContaining([
						expect.objectContaining({
							path: "first/zone",
							error: "This field is required",
						}),
					]),
				},
			},
		],
	});
	const recovered = await call(
		"continueAppTest",
		{
			testId: started.testId,
			expectedStep: 5,
			actions: [
				{
					action: {
						kind: "answer",
						answers: [{ path: "first/zone", value: "south" }],
					},
				},
				{ action: { kind: "section", sectionUuid: "#form/second" } },
				{
					action: { kind: "submit" },
					expect: { screen: "details", submitted: true },
				},
				{ action: { kind: "home" } },
			],
		},
		"ordered-submit",
	);
	expect(recovered).toMatchObject({
		step: 8,
		stopped: { index: 2 },
		observation: {
			savedInTest: true,
			expectationMet: false,
			evidence: {
				caseTransaction: "committed",
				serializedSubmission: "not-observed",
				retainedReport: "not-observed",
			},
		},
	});
	// Reauthorize, then return the original bytes before checking the later step
	// or resolving section names against the now-different current screen.
	expect(await call("continueAppTest", input, "ordered-failure")).toEqual(
		failed,
	);
	const page = await readAppTestSteps({ ...scope, testId: started.testId });
	expect(page.steps.map((step) => step.step)).toEqual([
		0, 1, 2, 3, 4, 5, 6, 7, 8,
	]);
	await call("continueAppTest", {
		testId: started.testId,
		expectedStep: 8,
		actions: [{ action: { kind: "finish" } }],
	});
});

it("uses selected worker language, preserves authored messages and retains page/repeat answers through language changes", {
	timeout: 15_000,
}, async () => {
	const author = makeAuthoringHarness({}, sectionEntryDoc());
	expect(
		await author.call("addFields", {
			moduleUuid: "Visits",
			formUuid: "Inspect",
			parentUuid: "first",
			fields: [
				{ id: "count", kind: "int", label: "Count", required: true },
				{
					id: "code",
					kind: "text",
					label: "Code",
					validate: {
						expr: "#form/first/code = 'ok'",
						msg: "Enter ok exactly",
					},
				},
			],
		}),
	).not.toHaveProperty("error");
	for (const language of ["spa", "fra"])
		expect(
			await author.call("addLanguage", { language: { language } }),
		).not.toHaveProperty("error");
	let doc = author.currentDoc();
	const moduleUuid = doc.moduleOrder[0];
	const formUuid = doc.formOrder[moduleUuid][0];
	const count = Object.values(doc.fields).find((field) => field.id === "count");
	if (!count) throw new Error("Missing count field");
	const translated = new Map<string, string>([
		[makeTranslationUnitId("module", moduleUuid, "name"), "Visitas"],
		[makeTranslationUnitId("form", formUuid, "name"), "Inspeccionar"],
		[makeTranslationUnitId("field", count.uuid, "label"), "Cantidad"],
	]);
	const updates = collectTranslationUnits(doc).flatMap((unit) => {
		const value = translated.get(unit.id);
		return value === undefined
			? []
			: [
					{
						operation: "set",
						unitId: unit.id,
						expectedSourceFingerprint: authoringFingerprint(
							unit.sourceFingerprint,
						),
						value,
					},
				];
	});
	expect(updates).toHaveLength(3);
	expect(
		await author.call("updateTranslations", {
			language: { language: "spa" },
			updates,
		}),
	).not.toHaveProperty("error");
	expect(
		await author.call("updateLanguage", {
			action: "set-default",
			language: { language: "spa" },
		}),
	).not.toHaveProperty("error");
	doc = author.currentDoc();
	await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
	await h.seedAppWithBlueprint(doc, {
		id: scope.appId,
		owner: scope.actorUserId,
		projectId: scope.projectId,
	});
	const call = sharedJourneyCalls(doc);
	let current = stepSchema.parse(
		await call("startAppTest", {
			purpose: "Fill an inspection in the worker's language",
		}),
	);
	expect(current.observation).toMatchObject({
		language: {
			selected: { language: "spa" },
			runtime: { catalogLanguage: "spa", fallback: false },
		},
		menus: [expect.objectContaining({ name: "Visitas" })],
	});
	const advance = async (actions: unknown[]) => {
		current = stepSchema.parse(
			await call("continueAppTest", {
				testId: current.testId,
				expectedStep: current.step,
				actions,
			}),
		);
		return current.observation;
	};
	const opened = await advance([
		{ action: { kind: "menu", moduleUuid: "Visitas" } },
		{ action: { kind: "form", formUuid: "Inspeccionar" } },
	]);
	expect(opened).toMatchObject({
		name: "Inspeccionar",
		controls: { back: "Atrás" },
		questions: expect.arrayContaining([
			expect.objectContaining({
				path: "first/count",
				label: "Cantidad",
				error: "Este campo es obligatorio",
			}),
		]),
	});
	const invalid = await advance([
		{
			action: {
				kind: "answer",
				answers: [
					{ path: "first/count", value: "1.5" },
					{ path: "first/code", value: "no" },
				],
			},
		},
	]);
	expect(invalid.questions).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				path: "first/count",
				error: "Esta pregunta necesita un número entero.",
			}),
			expect.objectContaining({
				path: "first/code",
				error: "Enter ok exactly",
			}),
		]),
	);
	const english = await advance([
		{ action: { kind: "language", language: { language: "eng" } } },
	]);
	expect(english.questions).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				path: "first/count",
				value: "1.5",
				label: "Count",
				error: "This question needs a whole number.",
			}),
		]),
	);
	const retained = await advance([
		{
			action: {
				kind: "answer",
				answers: [
					{ path: "first/count", value: "2" },
					{ path: "first/code", value: "ok" },
					{ path: "first/zone", value: "south" },
				],
			},
		},
		{ action: { kind: "section", sectionUuid: "second" } },
		{
			action: {
				kind: "answer",
				answers: [
					{ path: "second/rounds[0]/assets[0]/note", value: "Checked tank" },
				],
			},
		},
		{ action: { kind: "language", language: { language: "spa" } } },
	]);
	expect(retained).toMatchObject({
		controls: { submit: "Enviar" },
		questions: expect.arrayContaining([
			expect.objectContaining({
				path: "second/rounds[0]/assets[0]/note",
				value: "Checked tank",
			}),
		]),
	});
	expect(
		await advance([
			{ action: { kind: "language", language: { language: "fra" } } },
		]),
	).toMatchObject({
		language: {
			selected: { language: "fra" },
			runtime: { catalogLanguage: "eng", fallback: true },
		},
	});
	expect(
		await advance([
			{ action: { kind: "language", language: { language: "deu" } } },
		]),
	).toMatchObject({
		completed: false,
		error: "Choose a language configured in this app.",
	});
	await advance([{ action: { kind: "finish" } }]);
});

it("replays a pre-batch named action against its pinned source after a deploy and app rename", async () => {
	const doc = sectionEntryDoc();
	await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
	await h.seedAppWithBlueprint(doc, {
		id: scope.appId,
		owner: scope.actorUserId,
		projectId: scope.projectId,
	});
	const call = sharedJourneyCalls(doc);
	const started = stepSchema.parse(
		await call("startAppTest", { purpose: "Preserve predeploy evidence" }),
	);
	const moduleUuid = doc.moduleOrder[0];
	// This is the old shared boundary's persisted canonical action and digest.
	const first = await call(
		"continueAppTest",
		{
			testId: started.testId,
			expectedStep: 0,
			action: { kind: "menu", moduleUuid },
		},
		"legacy-menu",
	);
	await h
		.db()
		.deleteFrom("app_test_requests")
		.where("test_id", "=", started.testId)
		.where("request_id", "=", "legacy-menu")
		.execute();
	await h
		.db()
		.updateTable("app_test_sessions")
		.set({ runtime_version: 6 })
		.where("id", "=", started.testId)
		.execute();
	await h
		.db()
		.updateTable("apps")
		.set({ mutation_seq: 1 })
		.where("id", "=", scope.appId)
		.execute();
	const renamed = editDoc(doc, (doc) => {
		doc.modules[moduleUuid].name = "Renamed visits";
	});
	const retry = sharedJourneyCalls(renamed);
	expect(
		await retry(
			"continueAppTest",
			{
				testId: started.testId,
				expectedStep: 0,
				action: { kind: "menu", moduleUuid: "Visits" },
			},
			"legacy-menu",
		),
	).toEqual(first);
	await expect(
		retry(
			"continueAppTest",
			{
				testId: started.testId,
				expectedStep: 1,
				action: { kind: "menu", moduleUuid: "Visits" },
			},
			"legacy-menu",
		),
	).rejects.toThrow("different inputs");
	await expect(
		retry(
			"continueAppTest",
			{ testId: started.testId, expectedStep: 0, action: { kind: "home" } },
			"legacy-menu",
		),
	).rejects.toThrow("different inputs");
	expect(
		(await readAppTestSteps({ ...scope, testId: started.testId })).steps,
	).toHaveLength(2);
});

it("shows a worker's case map as map markers and layers, separate from the ordinary Results cells", async () => {
	const columns = [
		plainColumn(testUuid("clinic-name"), "case_name", "Clinic"),
		mapLocationColumn(testUuid("clinic-point"), "location", "Location"),
		mapLayerColumn(testUuid("clinic-points"), "visits", "Visits", "points"),
	];
	const order = columns.map((column) => column.uuid);
	const doc = buildDoc({
		appId: scope.appId,
		appName: "Clinic rounds",
		caseTypes: [
			{
				name: "clinic",
				properties: [
					{ name: "case_name", label: proseText("Clinic"), data_type: "text" },
					{
						name: "location",
						label: proseText("Location"),
						data_type: "geopoint",
					},
					{ name: "visits", label: proseText("Visits"), data_type: "text" },
				],
			},
		],
		modules: [
			{
				name: "Clinics",
				caseType: "clinic",
				caseListConfig: {
					columns,
					listColumnOrder: order,
					detailColumnOrder: order,
					searchInputs: [],
				},
				forms: [
					{
						name: "Visit",
						type: "followup",
						fields: [
							f({ id: "notes", kind: "text", label: proseText("Notes") }),
						],
					},
				],
			},
		],
	});
	await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
	await h.seedAppWithBlueprint(doc, {
		id: scope.appId,
		owner: scope.actorUserId,
		projectId: scope.projectId,
	});
	for (const platform of ["web-apps", "android"] as const) {
		const started = await startAppTest(scope, {
			requestId: `rounds-${platform}`,
			expectedBlueprintSeq: 0,
			input: {
				platform,
				purpose: "Check the clinic map",
				scenario: {
					records: [
						{
							id: "clinic-1",
							caseType: "clinic",
							name: "Hilltop",
							properties: {
								location: "10 20 0 0",
								visits: "11 21 12 22",
							},
						},
					],
				},
			},
		});
		// Android opens on the device's home screen, and the app's menus follow.
		const entered =
			platform === "android"
				? await continueAppTest(scope, {
						testId: started.testId,
						requestId: `enter-rounds-${platform}`,
						expectedStep: started.step,
						action: { kind: "continue" },
					})
				: started;
		const opened = await continueAppTest(scope, {
			testId: started.testId,
			requestId: `open-rounds-${platform}`,
			expectedStep: entered.step,
			action: { kind: "menu", moduleUuid: doc.moduleOrder[0] },
		});
		expect(opened.observation).toMatchObject({
			renderedResults: {
				rows: [
					{
						recordId: "clinic-1",
						cells: [{ label: "Clinic", text: "Hilltop" }],
					},
				],
			},
		});
		if (platform === "android")
			expect(opened.observation).toMatchObject({
				renderedResults: {
					availableMap: [
						{
							recordId: "clinic-1",
							location: { lat: 10, lng: 20 },
							points: [
								{ lat: 11, lng: 21 },
								{ lat: 12, lng: 22 },
							],
						},
					],
				},
			});
		else
			expect(opened.observation.renderedResults).not.toHaveProperty(
				"availableMap",
			);
	}
});

it("projects translated choice labels in Results and Details while preserving stored values", async () => {
	const author = makeAuthoringHarness(
		{},
		namedFormFixture([
			{
				name: "Clients",
				caseType: "client",
				forms: [{ name: "Update", type: "followup" }],
			},
		]),
	);
	const ok = async (name: string, input: unknown) =>
		expect(await author.call(name, input)).not.toHaveProperty("error");
	await ok("addFields", {
		moduleUuid: "Clients",
		formUuid: "Update",
		fields: [
			{
				id: "status",
				kind: "single_select",
				label: "Status",
				optionsSource: {
					kind: "inline",
					options: [
						{ value: "open", label: "Open" },
						{ value: "closed", label: "Closed" },
					],
				},
				caseWrite: { caseType: "client", property: "condition" },
			},
			{
				id: "needs",
				kind: "multi_select",
				label: "Needs",
				optionsSource: {
					kind: "inline",
					options: [
						{ value: "food", label: "Food" },
						{ value: "water", label: "Water" },
					],
				},
				caseWrite: { caseType: "client", property: "needs" },
			},
		],
	});
	await ok("updateCaseProperty", {
		caseType: "client",
		property: "condition",
		updates: {
			options: [
				{ value: "open", label: "Open" },
				{ value: "closed", label: "Closed" },
			],
		},
	});
	await ok("updateCaseProperty", {
		caseType: "client",
		property: "needs",
		updates: {
			options: [
				{ value: "food", label: "Food" },
				{ value: "water", label: "Water" },
			],
		},
	});
	await ok("addCaseListColumns", {
		moduleUuid: "Clients",
		columns: [
			{ kind: "plain", field: "condition", header: "Status" },
			{ kind: "plain", field: "needs", header: "Needs" },
		],
	});
	await ok("addLanguage", { language: { language: "spa" } });
	const choices: Record<string, string> = {
		open: "Abierto",
		closed: "Cerrado",
		food: "Comida",
		water: "Agua",
	};
	const updates = collectTranslationUnits(author.currentDoc()).flatMap(
		(unit) => {
			const value =
				unit.owner.kind === "case-property-option"
					? choices[unit.owner.value]
					: unit.role === "case-list-header"
						? unit.source === "Status"
							? "Estado"
							: unit.source === "Needs"
								? "Necesidades"
								: undefined
						: undefined;
			return value === undefined
				? []
				: [
						{
							operation: "set",
							unitId: unit.id,
							expectedSourceFingerprint: authoringFingerprint(
								unit.sourceFingerprint,
							),
							value,
						},
					];
		},
	);
	expect(updates).toHaveLength(6);
	await ok("updateTranslations", { language: { language: "spa" }, updates });
	const doc = author.currentDoc();
	const module = Object.values(doc.modules).find(
		(module) => module.name === "Clients",
	);
	if (!module) throw new Error("Missing clients fixture");
	await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
	await h.seedAppWithBlueprint(doc, {
		id: scope.appId,
		owner: scope.actorUserId,
		projectId: scope.projectId,
	});
	let current = await startAppTest(scope, {
		requestId: "localized-cells",
		expectedBlueprintSeq: 0,
		input: {
			purpose: "Check the worker's translated record choices",
			language: { language: "spa" },
			scenario: {
				records: [
					{
						id: "client-1",
						caseType: "client",
						name: "Maya",
						properties: { condition: "open", needs: ["food", "water"] },
					},
				],
			},
		},
	});
	const step = async (action: AppTestAction) => {
		current = await continueAppTest(scope, {
			testId: current.testId,
			requestId: `localized-cells-${current.step + 1}`,
			expectedStep: current.step,
			action,
		});
		expect(current.observation.error).toBeUndefined();
		return current.observation;
	};
	const spanishCells = [
		expect.objectContaining({ label: "Estado", text: "Abierto" }),
		expect.objectContaining({ label: "Necesidades", text: "Comida Agua" }),
	];
	expect(await step({ kind: "menu", moduleUuid: module.uuid })).toMatchObject({
		renderedResults: {
			rows: [
				{ recordId: "client-1", cells: expect.arrayContaining(spanishCells) },
			],
		},
		results: {
			rows: [
				expect.objectContaining({
					properties: { condition: "open", needs: ["food", "water"] },
				}),
			],
		},
	});
	expect(await step({ kind: "select", caseIds: ["client-1"] })).toMatchObject({
		screen: "details",
		fields: expect.arrayContaining(spanishCells),
	});
	expect(
		await step({ kind: "language", language: { language: "eng" } }),
	).toMatchObject({
		fields: expect.arrayContaining([
			expect.objectContaining({ label: "Status", text: "Open" }),
			expect.objectContaining({ label: "Needs", text: "Food Water" }),
		]),
	});
	await step({ kind: "finish" });
});

it.each([
	[false, "direct"],
	[true, "direct"],
	[true, "linked"],
] as const)(
	"retains two open worker forms across a competing submission and explicit sync (current-store guard: %s, %s Cancel)",
	{
		timeout: 20_000,
	},
	async (guarded, entry) => {
		const linked = entry === "linked";
		const target = { type: "form", moduleUuid: "Jobs", formUuid: "Cancel" };
		const linkToCancel = {
			toolName: "addFormLinks",
			input: {
				moduleUuid: "Jobs",
				formUuid: "Start",
				links: [{ link: { target } }],
			},
		};
		const doc = await createEvaluationApp(
			[
				{
					name: "Jobs",
					caseType: "job",
					forms: [
						{ name: "Complete", type: "followup" },
						{ name: "Cancel", type: "followup" },
						...(linked ? [{ name: "Start", type: "followup" as const }] : []),
					],
				},
			],
			[
				{
					toolName: "addFields",
					input: {
						moduleUuid: "Jobs",
						formUuid: "Complete",
						fields: [
							{
								id: "job_state",
								kind: "hidden",
								calculate: "'completed'",
								caseWrite: { caseType: "job", property: "job_state" },
							},
							{
								id: "note",
								kind: "text",
								label: "Completion note",
								required: true,
								caseWrite: { caseType: "job", property: "completion_note" },
							},
						],
					},
				},
				{
					toolName: "addFields",
					input: {
						moduleUuid: "Jobs",
						formUuid: "Cancel",
						fields: [
							{
								id: "status_at_entry",
								kind: "text",
								label: "Status at entry",
								default_value: "#case/job_state",
							},
							{
								id: "note",
								kind: "text",
								label: "Cancellation note",
								required: true,
								caseWrite: { caseType: "job", property: "cancellation_note" },
							},
							{
								id: "pending_jobs",
								kind: "repeat",
								label: "Pending jobs",
								repeat: {
									mode: "query_bound",
									ids_query:
										"instance('casedb')/casedb/case[@case_type = 'job'][job_state = 'pending']/@case_id",
								},
							},
							{
								id: "job_id",
								parentUuid: "pending_jobs",
								kind: "text",
								label: "Pending job",
								default_value: "current()/../@id",
							},
						],
					},
				},
				{
					toolName: "addCaseOperations",
					input: {
						moduleUuid: "Jobs",
						formUuid: "Cancel",
						operations: [
							{
								operation: {
									id: "cancel",
									action: "update",
									caseType: "job",
									target: { kind: "session" },
									...(guarded
										? { condition: "#case/job_state = 'pending'" }
										: {}),
									writes: [{ property: "job_state", value: "'cancelled'" }],
								},
							},
						],
					},
				},
				...(["Complete", "Cancel"] as const).flatMap((formUuid) => [
					{
						toolName: "removeField",
						input: {
							moduleUuid: "Jobs",
							formUuid,
							fieldUuid: "fixture_placeholder",
						},
					},
					{
						toolName: "updateForm",
						input: { moduleUuid: "Jobs", formUuid, post_submit: "app_home" },
					},
				]),
				...(linked ? [linkToCancel] : []),
			],
		);
		await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
		await h.seedAppWithBlueprint(doc, {
			id: scope.appId,
			owner: scope.actorUserId,
			projectId: scope.projectId,
		});
		const call = sharedJourneyCalls(doc);
		const startInput = {
			purpose:
				"Hold a cancellation open while another worker completes the same job",
			sessions: [{ id: "coordinator", platform: "web-apps" }, { id: "worker" }],
			scenario: {
				records: [
					{
						id: "job-1",
						caseType: "job",
						name: "Inspect pump",
						properties: { job_state: "pending" },
					},
				],
			},
		};
		const started = stepSchema.parse(await call("startAppTest", startInput));
		expect(started.observation).toMatchObject({
			sessionId: "coordinator",
			sessions: [
				{ id: "coordinator", screen: "home" },
				{ id: "worker", screen: "home" },
			],
			recordSources: { submission: "Preview/Postgres-current-isolated-store" },
		});
		let current = started;
		let request = 0;
		const advance = async (actions: unknown[]) => {
			const result = await call(
				"continueAppTest",
				{ testId: current.testId, expectedStep: current.step, actions },
				`interleave-${++request}`,
			);
			current = stepSchema.parse(result);
			return result;
		};
		const open = (sessionId: string, formUuid: string) => [
			{ sessionId, action: { kind: "menu", moduleUuid: "Jobs" } },
			{ sessionId, action: { kind: "select", caseIds: ["job-1"] } },
			{ sessionId, action: { kind: "routeContinue" } },
			{
				sessionId,
				action: { kind: "form", formUuid },
				expect: { screen: "form" },
			},
		];
		// Case-first entry offers record selection, not a search prerequisite or
		// a direct followup launch. The same saved form opens after selection.
		expect(
			await advance([
				{ action: { kind: "menu", moduleUuid: "Jobs" } },
				{ action: { kind: "form", formUuid: "Cancel" } },
			]),
		).toMatchObject({
			stopped: { index: 1 },
			observation: {
				completed: false,
				error: "This form is not offered by the current record list.",
			},
		});
		const enter = open("coordinator", linked ? "Start" : "Cancel").slice(1);
		if (linked) {
			// Start makes no change. Its link supplies the same job to Cancel
			// through the menu's ordinary single-case choice.
			const opened = await advance([...enter, { action: { kind: "submit" } }]);
			expect(opened).toMatchObject({
				observation: {
					savedInTest: true,
					screen: "form",
					name: "Cancel",
					route: { selectedRecordIds: ["job-1"] },
				},
			});
		}
		const held = await advance([
			...(linked ? [] : enter),
			{
				action: {
					kind: "answer",
					answers: [{ path: "note", value: "Retained coordinator answer" }],
				},
			},
		]);
		expect(held).toMatchObject({
			observation: {
				sessionId: "coordinator",
				recordSources: { openForm: "retained-entry-snapshot" },
				questions: expect.arrayContaining([
					expect.objectContaining({
						path: "status_at_entry",
						value: "pending",
					}),
				]),
			},
		});
		const refused = await advance([
			{ sessionId: "missing", action: { kind: "submit" } },
			{ sessionId: "worker", action: { kind: "home" } },
		]);
		expect(refused).toMatchObject({
			stopped: { index: 0 },
			observation: { sessionId: "missing", completed: false },
		});
		const competed = await advance([
			...open("worker", "Complete"),
			{
				sessionId: "worker",
				action: {
					kind: "answer",
					answers: [
						{ path: "note", value: "Completed while cancellation was open" },
					],
				},
			},
			{
				sessionId: "worker",
				action: { kind: "submit" },
				expect: { submitted: true, screen: "home" },
			},
		]);
		expect(competed).toMatchObject({
			observation: {
				sessionId: "worker",
				sessions: [
					{ id: "coordinator", screen: "form" },
					{ id: "worker", screen: "home" },
				],
			},
		});
		const caseRows = async () =>
			(
				await sql<{
					properties: Record<string, unknown>;
				}>`SELECT properties FROM ${sql.id(appTestNamespace(started.testId), "cases")} WHERE case_id = 'job-1'`.execute(
					h.db(),
				)
			).rows;
		expect(await caseRows()).toEqual([
			{
				properties: {
					job_state: "completed",
					completion_note: "Completed while cancellation was open",
				},
			},
		]);
		const synced = await advance([{ action: { kind: "sync" } }]);
		expect(synced).toMatchObject({
			observation: {
				sessionId: "coordinator",
				synced: true,
				screen: "form",
				recordSources: { openForm: "retained-entry-snapshot" },
				questions: expect.arrayContaining([
					expect.objectContaining({
						path: "status_at_entry",
						value: "pending",
					}),
					expect.objectContaining({
						path: "note",
						value: "Retained coordinator answer",
					}),
					expect.objectContaining({ path: "pending_jobs", repeatCount: 1 }),
					expect.objectContaining({
						path: "pending_jobs[0]/job_id",
						value: "job-1",
					}),
				]),
			},
		});
		const submitInput = {
			testId: current.testId,
			expectedStep: current.step,
			actions: [{ action: { kind: "submit" }, expect: { submitted: true } }],
		};
		const submitted = await call(
			"continueAppTest",
			submitInput,
			"held-form-submission",
		);
		current = stepSchema.parse(submitted);
		expect(submitted).toMatchObject({
			observation: {
				sessionId: "coordinator",
				savedInTest: true,
				evidence: {
					caseTransaction: "committed",
					serializedSubmission: "not-observed",
				},
			},
		});
		expect(await caseRows()).toEqual([
			{
				properties: {
					job_state: guarded ? "completed" : "cancelled",
					completion_note: "Completed while cancellation was open",
					cancellation_note: "Retained coordinator answer",
				},
			},
		]);
		expect(
			await call("continueAppTest", submitInput, "held-form-submission"),
		).toEqual(submitted);
		const badFinish = await advance([
			{ sessionId: "missing", action: { kind: "finish" } },
		]);
		expect(badFinish).toMatchObject({
			observation: { completed: false, sessionId: "missing" },
			stopped: { index: 0 },
		});
		expect(await caseRows()).toHaveLength(1);
		await advance([{ action: { kind: "finish" } }]);
		expect(
			(
				await sql`SELECT 1 FROM pg_namespace WHERE nspname = ${appTestNamespace(started.testId)}`.execute(
					h.db(),
				)
			).rows,
		).toEqual([]);
		expect(
			(
				await sql`SELECT 1 FROM public.cases WHERE app_id = ${scope.appId}`.execute(
					h.db(),
				)
			).rows,
		).toEqual([]);
		const evidence = await readAppTestSteps({
			...scope,
			testId: started.testId,
			limit: 20,
		});
		expect(
			evidence.steps.filter((step) => step.action?.sessionId === "worker"),
		).toHaveLength(6);
	},
);

it("preserves linked and Previous entry worlds until Sync precedes a fresh entry", {
	timeout: 30_000,
}, async () => {
	const doc = await createEvaluationApp(
		[
			{
				name: "Equipment",
				caseType: "equipment",
				forms: [
					{ name: "Register", type: "registration" },
					{ name: "Review", type: "followup" },
				],
			},
		],
		[
			{
				toolName: "addFields",
				input: {
					moduleUuid: "Equipment",
					formUuid: "Register",
					fields: [
						{ id: "name", kind: "text", label: "Name", required: true },
						{
							id: "entry_count",
							kind: "text",
							label: "Known equipment",
							default_value:
								"count(instance('casedb')/casedb/case[@case_type = 'equipment'])",
						},
					],
				},
			},
			{
				toolName: "updateForm",
				input: {
					moduleUuid: "Equipment",
					formUuid: "Register",
					recordName: "#form/name",
				},
			},
			{
				toolName: "addFields",
				input: {
					moduleUuid: "Equipment",
					formUuid: "Review",
					fields: [
						{
							id: "name",
							kind: "text",
							label: "Equipment name",
							default_value: "#case/case_name",
						},
						{
							id: "entry_count",
							kind: "text",
							label: "Known equipment",
							default_value:
								"count(instance('casedb')/casedb/case[@case_type = 'equipment'])",
						},
					],
				},
			},
			...(["Register", "Review"] as const).map((formUuid) => ({
				toolName: "removeField",
				input: {
					moduleUuid: "Equipment",
					formUuid,
					fieldUuid: "fixture_placeholder",
				},
			})),
			{
				toolName: "updateForm",
				input: {
					moduleUuid: "Equipment",
					formUuid: "Review",
					post_submit: "previous",
				},
			},
			{
				toolName: "addFormLinks",
				input: {
					moduleUuid: "Equipment",
					formUuid: "Register",
					links: [
						{
							link: {
								target: {
									type: "form",
									moduleUuid: "Equipment",
									formUuid: "Review",
								},
							},
						},
					],
				},
			},
		],
	);
	await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
	await h.seedAppWithBlueprint(doc, {
		id: scope.appId,
		owner: scope.actorUserId,
		projectId: scope.projectId,
	});
	const call = sharedJourneyCalls(doc);
	let current = stepSchema.parse(
		await call("startAppTest", {
			purpose: "Sync another registration while an unrelated form stays open",
			sessions: [{ id: "held" }, { id: "other" }],
		}),
	);
	const advance = async (sessionId: string, action: unknown) => {
		current = stepSchema.parse(
			await call("continueAppTest", {
				testId: current.testId,
				expectedStep: current.step,
				actions: [{ sessionId, action }],
			}),
		);
		expect(current.observation.error).toBeUndefined();
		return current.observation;
	};
	try {
		for (const [sessionId, name] of [
			["held", "Held registration"],
			["other", "Learned by Sync"],
		]) {
			await advance(sessionId, { kind: "menu", moduleUuid: "Equipment" });
			await advance(sessionId, { kind: "form", formUuid: "Register" });
			await advance(sessionId, {
				kind: "answer",
				answers: [{ path: "name", value: name }],
			});
		}
		const created = z
			.object({
				savedInTest: z.literal(true),
				effects: z.object({ primaryCaseIds: z.array(z.string()).length(1) }),
			})
			.parse(await advance("other", { kind: "submit" }));
		const learnedId = created.effects.primaryCaseIds[0];
		expect(await advance("held", { kind: "sync" })).toMatchObject({
			availableRecords: expect.arrayContaining([
				expect.objectContaining({ id: learnedId, type: "equipment" }),
			]),
			questions: expect.arrayContaining([
				expect.objectContaining({ path: "entry_count", value: "0" }),
				expect.objectContaining({ path: "name", value: "Held registration" }),
			]),
		});
		// A direct link uses the submitting entry plus its own exact patch. It
		// must not borrow the unrelated row learned after this entry opened.
		expect(await advance("held", { kind: "submit" })).toMatchObject({
			savedInTest: true,
			screen: "form",
			name: "Review",
			questions: expect.arrayContaining([
				expect.objectContaining({ path: "entry_count", value: "1" }),
				expect.objectContaining({ path: "name", value: "Held registration" }),
			]),
		});
		const stored = await sql<{
			case_name: string;
		}>`SELECT case_name FROM ${sql.id(appTestNamespace(current.testId), "cases")} WHERE case_type = 'equipment' ORDER BY case_name`.execute(
			h.db(),
		);
		expect(stored.rows).toEqual([
			{ case_name: "Held registration" },
			{ case_name: "Learned by Sync" },
		]);
		await advance("held", { kind: "home" });
		await advance("held", { kind: "menu", moduleUuid: "Equipment" });
		await advance("held", { kind: "form", formUuid: "Review" });
		expect(
			await advance("held", { kind: "select", caseIds: [learnedId] }),
		).toMatchObject({ screen: "details", canContinue: true });
		// An ordinary new entry uses the catalog's Sync plus both commits. No
		// additional Sync may be needed to recover the already learned identity.
		expect(await advance("held", { kind: "routeContinue" })).toMatchObject({
			screen: "form",
			name: "Review",
			questions: expect.arrayContaining([
				expect.objectContaining({ path: "name", value: "Learned by Sync" }),
				expect.objectContaining({ path: "entry_count", value: "2" }),
			]),
		});
		const createElsewhere = async (name: string) => {
			await advance("other", { kind: "home" });
			await advance("other", { kind: "menu", moduleUuid: "Equipment" });
			await advance("other", { kind: "form", formUuid: "Register" });
			await advance("other", {
				kind: "answer",
				answers: [{ path: "name", value: name }],
			});
			return advance("other", { kind: "submit" });
		};
		await createElsewhere("Third equipment");
		expect(await advance("held", { kind: "submit" })).toMatchObject({
			savedInTest: true,
			screen: "browse",
		});
		await advance("held", { kind: "select", caseIds: [learnedId] });
		// The Previous selector survives a persisted call and carries the
		// submitting entry's two rows despite the third row now in the store.
		expect(await advance("held", { kind: "routeContinue" })).toMatchObject({
			questions: expect.arrayContaining([
				expect.objectContaining({ path: "entry_count", value: "2" }),
			]),
		});
		expect(await advance("held", { kind: "sync" })).toMatchObject({
			questions: expect.arrayContaining([
				expect.objectContaining({ path: "entry_count", value: "2" }),
			]),
		});
		await advance("held", { kind: "back" });
		// Sync refreshed the visited Details source for this new entry while
		// leaving the already-open form's entry unchanged.
		expect(await advance("held", { kind: "routeContinue" })).toMatchObject({
			questions: expect.arrayContaining([
				expect.objectContaining({ path: "entry_count", value: "3" }),
			]),
		});
		await advance("held", { kind: "submit" });
		await advance("held", { kind: "select", caseIds: [learnedId] });
		await createElsewhere("Fourth equipment");
		await advance("held", { kind: "sync" });
		// Sync while Details is open updates its pending selector, so Continue
		// uses all four rows rather than an older retained receipt.
		expect(await advance("held", { kind: "routeContinue" })).toMatchObject({
			questions: expect.arrayContaining([
				expect.objectContaining({ path: "entry_count", value: "4" }),
			]),
		});
	} finally {
		await call("continueAppTest", {
			testId: current.testId,
			expectedStep: current.step,
			action: { kind: "finish" },
		});
	}
	expect(
		(
			await sql`SELECT 1 FROM public.cases WHERE app_id = ${scope.appId}`.execute(
				h.db(),
			)
		).rows,
	).toEqual([]);
});

it("refuses duplicate session IDs and invented Preview identities before retaining a test namespace", async () => {
	const doc = sectionEntryDoc();
	await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
	await h.seedAppWithBlueprint(doc, {
		id: scope.appId,
		owner: scope.actorUserId,
		projectId: scope.projectId,
	});
	for (const sessions of [
		[{ id: "same" }, { id: "same" }],
		[{ id: "worker", personaUuid: "Invented worker" }],
	]) {
		await expect(
			startAppTest(scope, {
				requestId: "invalid-start",
				expectedBlueprintSeq: 0,
				input: { purpose: "Refuse unavailable sessions", sessions },
			}),
		).rejects.toThrow();
	}
	expect(
		await h.db().selectFrom("app_test_sessions").select("id").execute(),
	).toEqual([]);
	expect(
		(
			await sql`SELECT 1 FROM pg_namespace WHERE nspname LIKE 'nova_app_test_%'`.execute(
				h.db(),
			)
		).rows,
	).toEqual([]);
});

it("keeps saved identities, language, pages and answers local to four retained sessions", {
	timeout: 15_000,
}, async () => {
	const author = makeAuthoringHarness({}, sectionEntryDoc());
	expect(
		await author.call("addLanguage", { language: { language: "spa" } }),
	).not.toHaveProperty("error");
	expect(
		await author.call("addPersonas", {
			personas: [{ name: "Alice" }, { name: "Bob" }],
		}),
	).not.toHaveProperty("error");
	const doc = author.currentDoc();
	const alice = Object.values(doc.personas ?? {}).find(
		(persona) => persona.name === "Alice",
	);
	const bob = Object.values(doc.personas ?? {}).find(
		(persona) => persona.name === "Bob",
	);
	if (!alice || !bob) throw new Error("Missing saved workers.");
	await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
	await h.seedAppWithBlueprint(doc, {
		id: scope.appId,
		owner: scope.actorUserId,
		projectId: scope.projectId,
	});
	const call = sharedJourneyCalls(doc);
	let current = stepSchema.parse(
		await call("startAppTest", {
			purpose: "Retain separate worker forms and settings",
			/* The first two page by section on Android; the others run in Web
			 * Apps, where the form is one screen. */
			sessions: [
				{ id: "first", personaUuid: "Alice", platform: "android" },
				{
					id: "second",
					personaUuid: "Bob",
					language: { language: "spa" },
					platform: "android",
				},
				{ id: "third" },
				{ id: "fourth", personaUuid: alice.uuid },
			],
		}),
	);
	expect(current.observation).toMatchObject({
		worker: { personaUuid: alice.uuid, name: "Alice" },
		sessions: [
			{ id: "first", personaUuid: alice.uuid },
			{ id: "second", personaUuid: bob.uuid },
			{ id: "third", personaUuid: null },
			{ id: "fourth", personaUuid: alice.uuid },
		],
	});
	let request = 0;
	const advance = async (actions: unknown[]) => {
		current = stepSchema.parse(
			await call(
				"continueAppTest",
				{ testId: current.testId, expectedStep: current.step, actions },
				`workers-${++request}`,
			),
		);
		return current.observation;
	};
	await advance([
		{ action: { kind: "continue" } },
		{ action: { kind: "menu", moduleUuid: "Visits" } },
		{ action: { kind: "form", formUuid: "Inspect" } },
		{
			action: {
				kind: "answer",
				answers: [{ path: "first/zone", value: "north" }],
			},
		},
	]);
	await advance([
		{ sessionId: "second", action: { kind: "continue" } },
		{ sessionId: "second", action: { kind: "menu", moduleUuid: "Visits" } },
		{ sessionId: "second", action: { kind: "form", formUuid: "Inspect" } },
		{
			sessionId: "second",
			action: {
				kind: "answer",
				answers: [{ path: "first/zone", value: "south" }],
			},
		},
		{ sessionId: "second", action: { kind: "pageNext" } },
	]);
	expect(current.observation).toMatchObject({
		sessionId: "second",
		worker: { personaUuid: bob.uuid },
		language: { selected: { language: "spa" } },
		pageNavigation: { canNext: false, canPrevious: true },
		questions: expect.arrayContaining([
			expect.objectContaining({
				path: "second/rounds[0]/assets[0]/note",
				value: "tank",
			}),
		]),
	});
	expect(await advance([{ action: { kind: "observe" } }])).toMatchObject({
		sessionId: "first",
		worker: { personaUuid: alice.uuid },
		language: { selected: { language: "eng" } },
		pageNavigation: { canNext: true, canPrevious: false },
		questions: expect.arrayContaining([
			expect.objectContaining({ path: "first/zone", value: "north" }),
		]),
	});
	await advance([
		{
			sessionId: "second",
			action: { kind: "language", language: { language: "eng" } },
		},
		{ sessionId: "second", action: { kind: "identity", personaUuid: null } },
		{ sessionId: "third", action: { kind: "menu", moduleUuid: "Visits" } },
		{ action: { kind: "observe" } },
	]);
	expect(current.observation).toMatchObject({
		sessionId: "first",
		worker: { personaUuid: alice.uuid },
		screen: "form",
		sessions: [
			{ id: "first", personaUuid: alice.uuid, screen: "form" },
			{ id: "second", personaUuid: null, screen: "device-home" },
			{ id: "third", screen: "menu" },
			{ id: "fourth", personaUuid: alice.uuid, screen: "home" },
		],
		questions: expect.arrayContaining([
			expect.objectContaining({ path: "first/zone", value: "north" }),
		]),
	});
	await advance([{ sessionId: "fourth", action: { kind: "finish" } }]);
	expect(current.observation).toEqual({ ended: true, sessionId: "fourth" });
	expect(
		(
			await sql`SELECT 1 FROM pg_namespace WHERE nspname = ${appTestNamespace(current.testId)}`.execute(
				h.db(),
			)
		).rows,
	).toEqual([]);
});

it("returns invalid seed data as authoring input and retains completed actions when a calendar value is out of range", async () => {
	const doc = await createEvaluationApp(
		[
			{
				name: "Inspections",
				caseType: "inspection",
				forms: [{ name: "Register", type: "registration" }],
			},
		],
		[
			{
				toolName: "addFields",
				input: {
					moduleUuid: "Inspections",
					formUuid: "Register",
					fields: [
						{
							id: "duration",
							kind: "decimal",
							label: "Duration",
							caseWrite: { caseType: "inspection", property: "flow" },
						},
						{
							id: "review_day",
							kind: "date",
							label: "Review day",
							caseWrite: { caseType: "inspection", property: "review_day" },
						},
					],
				},
			},
			{
				toolName: "addCaseOperations",
				input: {
					moduleUuid: "Inspections",
					formUuid: "Register",
					operations: [
						{
							operation: {
								id: "flow_receipt",
								action: "create",
								caseType: "inspection",
								target: { kind: "new" },
								name: "'Flow receipt'",
								writes: [
									{ property: "flow", value: "60 div #form/duration" },
									{
										property: "review_day",
										value: "date(if(#form/duration < 0, 2147483648, 1))",
									},
								],
							},
						},
					],
				},
			},
			{
				toolName: "updateForm",
				input: {
					moduleUuid: "Inspections",
					formUuid: "Register",
					recordName: "'Inspection'",
				},
			},
			{
				toolName: "removeField",
				input: {
					moduleUuid: "Inspections",
					formUuid: "Register",
					fieldUuid: "fixture_placeholder",
				},
			},
		],
	);
	await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
	await h.seedAppWithBlueprint(doc, {
		id: scope.appId,
		owner: scope.actorUserId,
		projectId: scope.projectId,
	});
	const call = sharedJourneyCalls(doc);
	await expect(
		call("startAppTest", {
			purpose: "Invalid seed",
			scenario: {
				records: [
					{
						id: "p2",
						caseType: "inspection",
						properties: { flow: "not a number" },
					},
				],
			},
		}),
	).rejects.toMatchObject({
		name: "AuthoringInputError",
		cause: { name: "FormEvaluationInputError" },
		message: expect.stringContaining("p2"),
	});
	const started = stepSchema.parse(
		await call("startAppTest", {
			purpose: "Out-of-range date and retained infinity",
		}),
	);
	const input = {
		testId: started.testId,
		expectedStep: 0,
		actions: [
			{ action: { kind: "menu", moduleUuid: "Inspections" } },
			{ action: { kind: "form", formUuid: "Register" } },
			{
				action: {
					kind: "answer",
					answers: [{ path: "duration", value: "-1" }],
				},
			},
			{ action: { kind: "submit" } },
		],
	};
	const refused = stepSchema.parse(
		await call("continueAppTest", input, "failed-calculation"),
	);
	expect(refused.step).toBe(4);
	expect(refused.observation).toMatchObject({
		completed: false,
		error: expect.stringContaining("flow_receipt"),
	});
	expect(JSON.stringify(refused.observation)).toContain("property: review_day");
	expect(
		stepSchema.parse(
			await call("continueAppTest", input, "failed-calculation"),
		),
	).toEqual(refused);
	const repaired = stepSchema.parse(
		await call("continueAppTest", {
			testId: started.testId,
			expectedStep: refused.step,
			actions: [
				{
					action: {
						kind: "answer",
						answers: [{ path: "duration", value: "0" }],
					},
				},
				{ action: { kind: "submit" } },
			],
		}),
	);
	expect(repaired.observation).toMatchObject({ savedInTest: true });
	const receipt = await sql<{ properties: unknown }>`
		SELECT properties FROM ${sql.id(appTestNamespace(started.testId), "cases")}
		WHERE case_name = 'Flow receipt'
	`.execute(h.db());
	expect(receipt.rows).toEqual([
		{ properties: { flow: "Infinity", review_day: "1970-01-02" } },
	]);
});

/** Open claims in the journey namespace and the case each host index names. */
async function appTestClaimRows(testId: string) {
	const namespace = appTestNamespace(testId);
	return (
		await sql<{ owner_id: string; host: string }>`
			SELECT c.owner_id, i.ancestor_id AS host
			FROM ${sql.id(namespace, "cases")} c
			JOIN ${sql.id(namespace, "case_indices")} i
				ON i.case_id = c.case_id AND i.depth = 1
			WHERE c.case_type = 'commcare-case-claim'
				AND c.status = 'open'
				AND i.identifier = 'host'
				AND i.relationship = 'extension'
		`.execute(h.db())
	).rows;
}

it.each(["web-apps", "android"] as const)(
	"%s finds another household's member through standalone Search for an Advanced visit choice",
	async (platform) => {
		const list = () => caseListConfig([{ field: "case_name", header: "Name" }]);
		const households = list();
		households.filter = eq(prop("household", "first_note"), literal("Open"));
		if (platform === "android")
			households.searchInputs = [
				simpleSearchInputDef(
					testUuid("household-id"),
					"case_id",
					"Household ID",
					"text",
					"case_id",
				),
			];
		const doc = buildDoc(
			{
				appId: scope.appId,
				caseTypes: [
					{
						name: "household",
						properties: [{ name: "first_note", label: "First note" }],
					},
					{ name: "member", parent_type: "household", properties: [] },
				],
				modules: [
					{
						name: "Households",
						caseType: "household",
						caseListConfig: households,
						forms: [
							{
								name: "Review",
								type: "followup",
								fields: [f({ kind: "text", id: "review" })],
							},
						],
					},
					{
						name: "Members",
						caseType: "member",
						caseListConfig: {
							...list(),
							searchInputs: [
								simpleSearchInputDef(
									testUuid("member-id"),
									"case_id",
									"Member ID",
									"text",
									"case_id",
								),
							],
						},
						...(platform === "android" && {
							caseSearchConfig: { workflow: "listFirst" },
						}),
						forms: [
							{
								name: "Visit",
								type: "followup",
								postSubmit: "previous",
								fields: [f({ kind: "text", id: "note" })],
							},
							{
								name: "Other work",
								type: "survey",
								fields: [f({ kind: "text", id: "other" })],
							},
						],
					},
				],
			},
			(candidate) => {
				const [households, members] = candidate.moduleOrder;
				const parent = testUuid("visit-parent");
				const visit = candidate.forms[candidate.formOrder[members][0]];
				visit.caseSelections = [
					{
						uuid: parent,
						tag: "home",
						name: "Household",
						caseType: "household",
						source: { kind: "choose", module: households },
					},
					{
						uuid: testUuid("visit-member"),
						tag: "person",
						name: "Member",
						caseType: "member",
						source: {
							kind: "choose",
							module: members,
							under: { selection: parent, identifier: "parent" },
						},
					},
				];
				visit.caseOperations = [
					{
						action: "update",
						id: "finish_household",
						uuid: testUuid("finish-household"),
						caseType: "household",
						target: {
							kind: "expression",
							expr: term({
								kind: "session-datum",
								datum: { kind: "form-selection", selection: parent },
							}),
						},
						writes: [{ property: "first_note", value: term(literal("Done")) }],
					},
				];
			},
		);
		const admitted = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
		if (!admitted.ok) throw new Error(JSON.stringify(admitted.findings));
		await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
		await h.seedAppWithBlueprint(admitted.nextDoc, {
			id: scope.appId,
			owner: scope.actorUserId,
			projectId: scope.projectId,
		});
		const [, moduleUuid] = doc.moduleOrder;
		const [formUuid] = doc.formOrder[moduleUuid];
		let current = await startAppTest(scope, {
			requestId: "parent-entry",
			expectedBlueprintSeq: 0,
			input: {
				platform,
				purpose: "Find a member outside the chosen household",
				scenario: {
					records: [
						...["a", "b"].map((id) => ({
							id,
							caseType: "household",
							name: id.toUpperCase(),
							properties: { first_note: "Open" },
						})),
						{ id: "child-a", caseType: "member", name: "Amy", parentId: "a" },
						{ id: "child-b", caseType: "member", name: "Bea", parentId: "b" },
					],
				},
			},
		});
		const step = async (action: AppTestAction) => {
			current = await continueAppTest(scope, {
				testId: current.testId,
				requestId: `parent-${current.step}`,
				expectedStep: current.step,
				action,
			});
			expect(current.observation.error).toBeUndefined();
			return current.observation;
		};
		if (platform === "android") await step({ kind: "continue" });
		await step({ kind: "menu", moduleUuid });
		await step({ kind: "form", formUuid });
		const local = {
			screen: "browse",
			results: { rows: [{ case_id: "child-a" }] },
		};
		const search = (value: string) =>
			step({
				kind: "search",
				answers: [{ name: "case_id", value }],
			});
		if (platform === "android") {
			// The local parent choice has no confirmation because a later
			// list depends on it. Standalone Search has its own Details.
			await search("a");
			expect(await step({ kind: "select", caseIds: ["a"] })).toMatchObject({
				screen: "details",
				record: { case_id: "a" },
			});
			expect(await step({ kind: "continue" })).toMatchObject(local);
		} else {
			expect(await step({ kind: "select", caseIds: ["a"] })).toMatchObject({
				screen: "search",
			});
		}
		expect(await search("child-b")).toMatchObject({
			results: { rows: [{ case_id: "child-b", heldOnDevice: true }] },
		});
		expect(await step({ kind: "select", caseIds: ["child-b"] })).toMatchObject({
			screen: "details",
			record: { case_id: "child-b" },
		});
		await step({ kind: "continue" });
		if (platform === "web-apps") {
			expect(current.observation.screen).toBe("search");
			await search("child-a");
			await step({ kind: "select", caseIds: ["child-a"] });
			await step({ kind: "continue" });
		}
		expect(current.observation).toMatchObject({
			screen: "form",
			route: {
				formUuid,
				selectedRecordIds: [platform === "android" ? "child-b" : "child-a"],
			},
		});
		await step({ kind: "answer", answers: [{ path: "note", value: "Seen" }] });
		// The save removes household A from the first list. Web Apps
		// stops there. Android keeps A and asks for its member again.
		expect(await step({ kind: "submit" })).toMatchObject({
			...(platform === "android"
				? local
				: { screen: "browse", results: { kind: "empty" } }),
			savedInTest: true,
		});
		if (platform === "web-apps")
			expect(await step({ kind: "page", offset: 0 })).toMatchObject({
				screen: "browse",
				results: { rows: [{ case_id: "b" }] },
			});
	},
);

it.each(["Basic", "Advanced"] as const)(
	"follows an existing job across menus with inline Search saved on the %s destination",
	async (kind) => {
		const built = buildJobNoteBlueprint(scope.appId);
		const [jobs, notes] = built.moduleOrder;
		const [check] = built.formOrder[jobs];
		const [note] = built.formOrder[notes];
		const doc = editDoc(built, (doc) => {
			doc.appSettings = { ...NEW_APP_SETTINGS, runsOnlyOn: "web-apps" };
			doc.forms[check].type = "followup";
			delete doc.forms[check].closeCondition;
			const menu = doc.modules[notes];
			if (!menu.caseListConfig) throw new Error("Expected a Notes list");
			menu.caseSearchConfig = { formsReadSearch: true };
			menu.caseListConfig.searchInputs = [
				simpleSearchInputDef(
					NAME_INPUT,
					"job_name",
					"Job name",
					"text",
					"case_name",
				),
			];
			if (kind === "Advanced") {
				// The stored inline flag is dormant. The local list still
				// has to reject the valve and offer the pipe on refresh.
				menu.heldKind = "advanced";
				menu.caseListConfig.filter = eq(
					prop("job", "case_name"),
					literal("Pipe"),
				);
			}
		});
		const verdict = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
		if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
		await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
		await h.seedAppWithBlueprint(verdict.nextDoc, {
			id: scope.appId,
			owner: scope.actorUserId,
			projectId: scope.projectId,
		});
		let current = await startAppTest(scope, {
			requestId: "start",
			expectedBlueprintSeq: 0,
			input: {
				platform: "web-apps",
				purpose: "Follow the checked job into Notes",
				scenario: {
					records: [
						{ id: "valve", caseType: "job", name: "Valve" },
						{ id: "pipe", caseType: "job", name: "Pipe" },
					],
				},
			},
		});
		const step = async (...actions: AppTestAction[]) => {
			current = await continueAppTest(scope, {
				testId: current.testId,
				requestId: `notes-${current.step}`,
				expectedStep: current.step,
				actions: actions.map((action) => ({ action })),
			});
			expect(current.observation.error).toBeUndefined();
			return current.observation;
		};
		const linked = await step(
			{ kind: "menu", moduleUuid: jobs },
			{ kind: "select", caseIds: ["valve"] },
			{ kind: "continue" },
			{ kind: "form", formUuid: check },
			{ kind: "answer", answers: [{ path: "done", value: "no" }] },
			{ kind: "submit" },
		);
		expect(linked.savedInTest).toBe(true);
		if (kind === "Basic") {
			// The link supplies the ID to the inline query. The worker
			// never submitted a Search on the destination menu.
			expect(linked).toMatchObject({
				screen: "form",
				route: {
					moduleUuid: notes,
					formUuid: note,
					selectedRecordIds: ["valve"],
				},
			});
		} else {
			expect(linked).toMatchObject({
				screen: "browse",
				route: { moduleUuid: notes },
				results: { kind: "empty" },
			});
			expect(await step({ kind: "page", offset: 0 })).toMatchObject({
				results: { rows: [{ case_id: "pipe" }] },
			});
		}
		await step({ kind: "finish" });
	},
);

it.each(["implicit", "explicit"] as const)(
	"saves a linked follow-up only on the Android device that closed the restored case (%s choice)",
	{ timeout: 30_000 },
	verifyLinkedJobNote,
);

async function verifyLinkedJobNote(choice: "implicit" | "explicit") {
	const doc = buildJobNoteBlueprint(scope.appId, choice);
	const verdict = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
	if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
	await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
	await h.seedAppWithBlueprint(verdict.nextDoc, {
		id: scope.appId,
		owner: scope.actorUserId,
		projectId: scope.projectId,
	});
	let current = await startAppTest(scope, {
		requestId: "start-job-check",
		expectedBlueprintSeq: 0,
		input: {
			purpose:
				"Follow a job into its note form after deciding whether to close it",
			sessions: [
				{ id: "first", platform: "android" },
				{ id: "second", platform: "android" },
				{ id: "browser", platform: "web-apps" },
			],
			scenario: {
				records: ["pump", "valve", "pipe"].map((id) => ({
					id,
					caseType: "job",
					name: id,
				})),
			},
		},
	});
	const [jobs, notes] = doc.moduleOrder;
	const [check] = doc.formOrder[jobs];
	const [note] = doc.formOrder[notes];
	const advance = async (sessionId: string, ...actions: AppTestAction[]) => {
		current = await continueAppTest(scope, {
			testId: current.testId,
			requestId: `job-${current.step}`,
			expectedStep: current.step,
			actions: actions.map((action) => ({ sessionId, action })),
		});
		return current.observation;
	};
	const checkJob = async (sessionId: string, caseId: string, done: string) => {
		if (sessionId !== "browser")
			expect(await advance(sessionId, { kind: "continue" })).toMatchObject({
				screen: "home",
			});
		return advance(
			sessionId,
			{ kind: "menu", moduleUuid: jobs },
			{ kind: "select", caseIds: [caseId] },
			{ kind: "continue" },
			{ kind: "form", formUuid: check },
			{ kind: "answer", answers: [{ path: "done", value: done }] },
			{ kind: "submit" },
		);
	};
	const linked = {
		savedInTest: true,
		screen: "form",
		route: { formUuid: note, selectedRecordIds: ["pump"] },
	};
	// Both phones have the same worker and open the same next form. Only
	// one receipt contains an actual change to the device's case.
	expect(await checkJob("first", "pump", "no")).toMatchObject({
		...linked,
		effects: { caseDatabasePatch: { unchangedCaseIds: "all" } },
	});
	expect(await checkJob("second", "pump", "yes")).toMatchObject({
		...linked,
		effects: {
			caseDatabasePatch: { rows: [{ case_id: "pump", status: "closed" }] },
		},
	});
	const saveNote = (sessionId: string) =>
		advance(
			sessionId,
			{ kind: "answer", answers: [{ path: "note", value: sessionId }] },
			{ kind: "submit" },
		);
	expect(await saveNote("second")).toMatchObject({ savedInTest: true });
	expect(await saveNote("first")).toMatchObject({
		completed: false,
		error: expect.stringContaining("not-found-or-out-of-scope"),
	});
	const records = sql.id(appTestNamespace(current.testId), "cases");
	const saved = await sql`
		SELECT status, properties->>'note' AS note FROM ${records} WHERE case_id = 'pump'
	`.execute(h.db());
	expect(saved.rows).toEqual([{ status: "closed", note: "second" }]);
	expect(await checkJob("browser", "valve", "yes")).toMatchObject({
		savedInTest: true,
		screen: "browse",
		route: { moduleUuid: notes },
		results: { kind: "empty" },
	});
	expect(await advance("browser", { kind: "page", offset: 0 })).toMatchObject({
		results: { rows: [{ case_id: "pipe" }] },
	});
	expect(
		await advance("browser", { kind: "select", caseIds: ["pipe"] }),
	).toMatchObject({ screen: "details", record: { case_id: "pipe" } });
	expect(await advance("browser", { kind: "continue" })).toMatchObject({
		screen: "menu",
		forms: [{ uuid: note }],
	});
	expect(
		await advance("browser", { kind: "form", formUuid: note }),
	).toMatchObject({
		screen: "form",
		route: { formUuid: note, selectedRecordIds: ["pipe"] },
	});
	expect(await saveNote("browser")).toMatchObject({
		savedInTest: true,
		effects: {
			caseDatabasePatch: {
				rows: [{ case_id: "pipe", properties: { note: "browser" } }],
			},
		},
	});
	await advance("second", { kind: "finish" });
}

it.each([
	["web-apps", "basic"],
	["web-apps", "advanced"],
	["web-apps", "multilingual"],
	["web-apps", "automatic"],
	["android", "basic"],
] as const)(
	"%s returns to the %s case-first ticket list or its saved commands after closing a ticket",
	async (platform, kind) => {
		const { moduleUuid, closeFormUuid, inspectFormUuid } =
			PREVIOUS_TASK_SEED.caseFirst;
		const doc = editDoc(buildPreviousTaskBlueprint(scope.appId), (doc) => {
			const menu = doc.modules[moduleUuid];
			if (!menu.caseListConfig) throw new Error("Missing ticket list");
			// Both entries use the menu's own choice. Basic lists include the
			// second record type. Advanced loads use only their declared type.
			menu.caseListConfig.additionalCaseTypes = ["repair"];
			menu.caseListConfig.filter = eq(
				prop("ticket", "condition"),
				literal("Open"),
			);
			if (kind !== "basic") menu.heldKind = "advanced";
			if (kind === "automatic") {
				menu.autoSelectSingle = true;
				for (const column of menu.caseListConfig.columns)
					column.visibleInDetail = false;
			}
		});
		const admitted = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
		if (!admitted.ok) throw new Error(JSON.stringify(admitted.findings));
		await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
		await h.seedAppWithBlueprint(admitted.nextDoc, {
			id: scope.appId,
			owner: scope.actorUserId,
			projectId: scope.projectId,
		});
		let current = await startAppTest(scope, {
			requestId: "ticket",
			expectedBlueprintSeq: 0,
			input: {
				platform,
				purpose: "Check the next task after closing a ticket",
				scenario: {
					records: ["a", "b", "c", "d"].map((id) => ({
						id,
						caseType: id === "c" ? "repair" : "ticket",
						name: id.toUpperCase(),
						properties: { condition: id === "d" ? "On hold" : "Open" },
					})),
				},
			},
		});
		const step = async (action: AppTestAction) => {
			current = await continueAppTest(scope, {
				testId: current.testId,
				requestId: `ticket-${current.step}`,
				expectedStep: current.step,
				action,
			});
			expect(current.observation.error).toBeUndefined();
			return current.observation;
		};
		const choose = async (id: string) => {
			await step({ kind: "select", caseIds: [id] });
			if (current.observation.screen === "details")
				await step({ kind: "continue" });
		};
		const expectTickets = (...ids: string[]) => {
			if (kind === "basic") ids.push("c");
			expect(current.observation).toMatchObject({
				screen: "browse",
				results: {
					totalCount: ids.length,
					rows: expect.arrayContaining(
						ids.map((id) => expect.objectContaining({ case_id: id })),
					),
				},
			});
		};
		if (platform === "android") await step({ kind: "continue" });
		await step({ kind: "menu", moduleUuid });
		expectTickets("a", "b");
		await choose("a");
		await step({ kind: "form", formUuid: closeFormUuid });
		await step({
			kind: "answer",
			answers: [{ path: "state", value: "Closed" }],
		});
		expect(await step({ kind: "submit" })).toMatchObject({ savedInTest: true });
		if (kind === "automatic") {
			expect(current.observation).toMatchObject({
				screen: "menu",
				selected: [{ caseId: "b" }],
			});
		} else if (platform === "web-apps") {
			// B is eligible but the submitted frame offered no rows. Neither
			// observing again nor supplying B by ID can fetch a fresh page.
			expect(current.observation).toMatchObject({
				screen: "browse",
				results: { kind: "empty" },
				actions: expect.arrayContaining(["page"]),
			});
			expect(current.observation.actions).not.toContain("select");
			current = await continueAppTest(scope, {
				testId: current.testId,
				requestId: "unlisted-ticket",
				expectedStep: current.step,
				action: { kind: "select", caseIds: ["b"] },
			});
			expect(current.observation).toMatchObject({
				completed: false,
				error: expect.stringContaining("visible results"),
			});
			expect(await step({ kind: "observe" })).toMatchObject({
				results: { kind: "empty" },
			});
			if (kind === "multilingual") {
				const chooseLanguage = (language: string) =>
					step({ kind: "language", language: { language } });
				expect(await chooseLanguage("eng")).toMatchObject({
					language: { selected: { language: "eng" } },
					results: { kind: "empty" },
				});
				expect(await chooseLanguage("spa")).toMatchObject({
					language: { selected: { language: "spa" } },
					actions: expect.arrayContaining(["select"]),
				});
			} else await step({ kind: "page", offset: 0 });
			expectTickets("b");
			await choose("b");
			expect(current.observation).toMatchObject({
				screen: "menu",
				forms: [{ uuid: closeFormUuid }, { uuid: inspectFormUuid }],
			});
		}
		const retained = platform === "android";
		expect(
			await step({ kind: "form", formUuid: inspectFormUuid }),
		).toMatchObject({
			screen: "form",
			route: { selectedRecordIds: [retained ? "a" : "b"] },
			questions: [{ path: "state", value: retained ? "Closed" : "Open" }],
		});
	},
);

function ticketSearchAuthor() {
	const doc = editDoc(buildPreviousTaskBlueprint(scope.appId), (doc) => {
		const menu = doc.modules[PREVIOUS_TASK_SEED.caseFirst.moduleUuid];
		if (!menu.caseListConfig) throw new Error("Missing ticket list");
		menu.caseListConfig.searchInputs = [
			simpleSearchInputDef(
				testUuid("ticket-id"),
				"case_id",
				"Ticket ID",
				"text",
				"case_id",
			),
		];
	});
	return makeAuthoringHarness({}, doc);
}

it("runs the default Search when Sync first enables it and resumes a submitted Search when it returns", {
	timeout: 30_000,
}, async () => {
	const { moduleUuid } = PREVIOUS_TASK_SEED.caseFirst;
	const repairs = PREVIOUS_TASK_SEED.formsFirst.moduleUuid;
	const author = ticketSearchAuthor();
	expect(
		await author.call("addPersonas", { personas: [{ name: "Other worker" }] }),
	).not.toHaveProperty("error");
	const doc = editDoc(author.currentDoc(), (doc) => {
		const menu = doc.modules[moduleUuid];
		if (!menu.caseListConfig) throw new Error("Missing ticket list");
		menu.caseListConfig.searchInputs = [
			simpleSearchInputDef(
				testUuid("ticket-id"),
				"case_id",
				"Ticket ID",
				"text",
				"case_id",
				{ required: { message: "Please add a ticket ID." } },
			),
		];
		menu.caseSearchConfig = {
			workflow: "skipToResults",
			searchButtonDisplayCondition: isIn(
				count({
					kind: "cases",
					source: "casedb",
					where: [
						eq(
							{ kind: "case-row-type" },
							{ kind: "case-type", caseType: "repair" },
						),
					],
				}),
				literal(1),
				literal(3),
			),
		};
	});
	const verdict = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
	if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
	const [other] = Object.values(doc.personas ?? {});
	await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
	await h.seedAppWithBlueprint(verdict.nextDoc, {
		id: scope.appId,
		owner: scope.actorUserId,
		projectId: scope.projectId,
	});
	let current = await startAppTest(scope, {
		requestId: "sync-tickets",
		expectedBlueprintSeq: 0,
		input: {
			platform: "web-apps",
			purpose: "Keep a ticket Search while Sync hides and restores the action",
			sessions: [{ id: "held" }, { id: "writer" }],
			scenario: {
				records: [
					{ id: "local", caseType: "ticket", name: "Local ticket" },
					{ id: "remote", caseType: "ticket", name: "Remote ticket" },
				],
			},
			owners: [
				{
					recordId: "remote",
					owner: { kind: "persona", personaUuid: other.uuid },
				},
			],
		},
	});
	const advance = async (sessionId: string, ...actions: AppTestAction[]) => {
		current = await continueAppTest(scope, {
			testId: current.testId,
			requestId: `sync-tickets-${current.step}`,
			expectedStep: current.step,
			actions: actions.map((action) => ({ sessionId, action })),
		});
		expect(current.observation.error).toBeUndefined();
		return current.observation;
	};
	const register = async (name: string) => {
		const saved = await advance(
			"writer",
			{ kind: "home" },
			{ kind: "menu", moduleUuid: repairs },
			{ kind: "form", formUuid: doc.formOrder[repairs][1] },
			{ kind: "answer", answers: [{ path: "name", value: name }] },
			{ kind: "submit" },
		);
		expect(saved.savedInTest).toBe(true);
	};
	const browse = {
		screen: "browse",
		results: { rows: [{ case_id: "local" }] },
		actions: expect.not.arrayContaining(["search"]),
	};
	expect(await advance("held", { kind: "menu", moduleUuid })).toMatchObject(
		browse,
	);
	await register("First repair");
	// The other worker's ticket never arrived on this device. Only the
	// automatic Search can return it, bypassing the required prompt.
	expect(await advance("held", { kind: "sync" })).toMatchObject({
		screen: "results",
		results: {
			rows: expect.arrayContaining([
				expect.objectContaining({ case_id: "local" }),
				expect.objectContaining({ case_id: "remote", heldOnDevice: false }),
			]),
		},
	});
	const narrowed = {
		screen: "results",
		results: { rows: [{ case_id: "remote", heldOnDevice: false }] },
	};
	expect(
		await advance("held", {
			kind: "search",
			answers: [{ name: "case_id", value: "remote" }],
		}),
	).toMatchObject(narrowed);
	await register("Second repair");
	expect(await advance("held", { kind: "sync" })).toMatchObject(browse);
	expect(await advance("held", { kind: "observe" })).toMatchObject(browse);
	// A fresh default Search would return both tickets. The worker's
	// submitted Search still narrows the results to the other worker's ticket.
	await register("Third repair");
	expect(await advance("held", { kind: "sync" })).toMatchObject(narrowed);
	expect(await advance("held", { kind: "search", answers: [] })).toMatchObject({
		screen: "search",
		search: { errors: { case_id: "Please add a ticket ID." } },
	});
	// A hidden Search cannot keep its error in front of the local list.
	await register("Fourth repair");
	expect(await advance("held", { kind: "sync" })).toMatchObject(browse);
	await advance("held", { kind: "finish" });
});

it.each(["direct", "Back to Details"])(
	"opens another worker's ticket in Web Apps with a Search claim after Previous (%s)",
	async (route) => {
		const { moduleUuid, closeFormUuid, inspectFormUuid } =
			PREVIOUS_TASK_SEED.caseFirst;
		const author = ticketSearchAuthor();
		expect(
			await author.call("addPersonas", {
				personas: [{ name: "Other worker" }],
			}),
		).not.toHaveProperty("error");
		const saved = author.currentDoc();
		const [other] = Object.values(saved.personas ?? {});
		await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
		await h.seedAppWithBlueprint(saved, {
			id: scope.appId,
			owner: scope.actorUserId,
			projectId: scope.projectId,
		});
		let current = await startAppTest(scope, {
			requestId: "tickets",
			expectedBlueprintSeq: 0,
			input: {
				platform: "web-apps",
				purpose: "Close my ticket and inspect another worker's ticket",
				scenario: {
					records: [
						{ id: "a", caseType: "ticket", name: "Ticket A" },
						{
							id: "b",
							caseType: "ticket",
							name: "Ticket B",
							properties: { condition: "Pending inspection" },
						},
					],
				},
				owners: [
					{
						recordId: "b",
						owner: { kind: "persona", personaUuid: other.uuid },
					},
				],
			},
		});
		const step = async (action: AppTestAction) => {
			current = await continueAppTest(scope, {
				testId: current.testId,
				requestId: `tickets-${current.step}`,
				expectedStep: current.step,
				action,
			});
			expect(current.observation.error).toBeUndefined();
			return current.observation;
		};
		expect(await step({ kind: "menu", moduleUuid })).toMatchObject({
			screen: "search",
		});
		expect(
			await step({
				kind: "search",
				answers: [{ name: "case_id", value: "a" }],
			}),
		).toMatchObject({
			screen: "results",
			results: { rows: [{ case_id: "a" }] },
		});
		await step({ kind: "select", caseIds: ["a"] });
		await step({ kind: "continue" });
		await step({ kind: "form", formUuid: closeFormUuid });
		await step({
			kind: "answer",
			answers: [{ path: "state", value: "Closed" }],
		});
		expect(await step({ kind: "submit" })).toMatchObject({
			savedInTest: true,
			screen: "search",
			actions: expect.arrayContaining(["search"]),
		});
		expect(
			await step({
				kind: "search",
				answers: [{ name: "case_id", value: "b" }],
			}),
		).toMatchObject({
			screen: "results",
			results: { rows: [{ case_id: "b", heldOnDevice: false }] },
		});
		await step({ kind: "select", caseIds: ["b"] });
		expect(await appTestClaimRows(current.testId)).toEqual([]);
		// Standalone Search claims on Continue. Inspect must open with the
		// newly claimed ticket even though Previous kept the earlier cases.
		expect(await step({ kind: "continue" })).toMatchObject({
			screen: "menu",
			selected: [{ caseId: "b" }],
		});
		expect(await appTestClaimRows(current.testId)).toEqual([
			{ owner_id: scope.actorUserId, host: "b" },
		]);
		if (route === "Back to Details") {
			expect(await step({ kind: "back" })).toMatchObject({
				screen: "details",
				record: { case_id: "b" },
			});
			expect(await step({ kind: "continue" })).toMatchObject({
				screen: "menu",
				selected: [{ caseId: "b" }],
			});
			expect(await appTestClaimRows(current.testId)).toEqual([
				{ owner_id: scope.actorUserId, host: "b" },
			]);
		}
		expect(
			await step({ kind: "form", formUuid: inspectFormUuid }),
		).toMatchObject({
			screen: "form",
			route: { selectedRecordIds: ["b"] },
			questions: [{ path: "state", value: "Pending inspection" }],
		});
		await step({ kind: "finish" });
	},
);

it("keeps the Previous task's records for a held Search choice in Web Apps", async () => {
	const { moduleUuid, closeFormUuid, inspectFormUuid } =
		PREVIOUS_TASK_SEED.caseFirst;
	const repairs = PREVIOUS_TASK_SEED.formsFirst.moduleUuid;
	const author = ticketSearchAuthor();
	expect(
		await author.call("addFields", {
			moduleUuid,
			formUuid: inspectFormUuid,
			fields: [
				{
					kind: "text",
					id: "repair_count",
					label: "Known repairs",
					default_value:
						"count(instance('casedb')/casedb/case[@case_type = 'repair'])",
				},
			],
		}),
	).not.toHaveProperty("error");
	const doc = author.currentDoc();
	await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
	await h.seedAppWithBlueprint(doc, {
		id: scope.appId,
		owner: scope.actorUserId,
		projectId: scope.projectId,
	});
	let current = await startAppTest(scope, {
		requestId: "held-tickets",
		expectedBlueprintSeq: 0,
		input: {
			platform: "web-apps",
			purpose: "Sync an unrelated repair while Close ticket stays open",
			sessions: [{ id: "first" }, { id: "other" }],
			scenario: {
				records: [
					{ id: "a", caseType: "ticket", name: "Ticket A" },
					{ id: "b", caseType: "ticket", name: "Ticket B" },
					{ id: "known", caseType: "repair", name: "Known repair" },
				],
			},
		},
	});
	const advance = async (sessionId: string, ...actions: AppTestAction[]) => {
		current = await continueAppTest(scope, {
			testId: current.testId,
			requestId: `held-tickets-${current.step}`,
			expectedStep: current.step,
			actions: actions.map((action) => ({ sessionId, action })),
		});
		expect(current.observation.error).toBeUndefined();
		return current.observation;
	};
	const search = (value: string): AppTestAction => ({
		kind: "search",
		answers: [{ name: "case_id", value }],
	});
	await advance(
		"first",
		{ kind: "menu", moduleUuid },
		search("a"),
		{ kind: "select", caseIds: ["a"] },
		{ kind: "continue" },
		{ kind: "form", formUuid: closeFormUuid },
		{ kind: "answer", answers: [{ path: "state", value: "Closed" }] },
	);
	const created = await advance(
		"other",
		{ kind: "menu", moduleUuid: repairs },
		{ kind: "form", formUuid: doc.formOrder[repairs][1] },
		{ kind: "answer", answers: [{ path: "name", value: "New repair" }] },
		{ kind: "submit" },
	);
	const [learned] = z
		.object({ primaryCaseIds: z.array(z.string()).length(1) })
		.parse(created.effects).primaryCaseIds;
	expect(await advance("first", { kind: "sync" })).toMatchObject({
		screen: "form",
		route: { formUuid: closeFormUuid },
		availableRecords: expect.arrayContaining([
			{ id: "known", type: "repair" },
			{ id: learned, type: "repair" },
		]),
	});
	expect(await advance("first", { kind: "submit" })).toMatchObject({
		savedInTest: true,
		screen: "search",
	});
	expect(await advance("first", search("b"))).toMatchObject({
		results: { rows: [{ case_id: "b", heldOnDevice: true }] },
	});
	// Ticket B was already in the original task. Choosing it adds no
	// claim and cannot bring the later repair into Inspect.
	const inspected = await advance(
		"first",
		{ kind: "select", caseIds: ["b"] },
		{ kind: "continue" },
		{ kind: "form", formUuid: inspectFormUuid },
	);
	expect(await appTestClaimRows(current.testId)).toEqual([]);
	expect(inspected).toMatchObject({
		screen: "form",
		route: { selectedRecordIds: ["b"] },
		questions: expect.arrayContaining([
			expect.objectContaining({ path: "repair_count", value: "1" }),
		]),
	});
	await advance("first", { kind: "finish" });
});

it.each([
	["android", "episodes only", "direct"],
	["android", "episodes only", "nested substring"],
	["web-apps", "episodes only", "direct"],
	["web-apps", "episodes and reviewed cases", "direct"],
] as const)(
	"%s follows an allocated child ID after Save to Case changes its type (%s, %s)",
	async (platform, listed, copy) => {
		const {
			doc: allocated,
			households,
			episodes,
			start,
			finish,
			inspect,
		} = allocatedChildDoc(scope.appId, {
			createId: copy === "nested substring" ? nestedChildId : undefined,
		});
		const doc = editDoc(allocated, (doc) => {
			if (platform === "android") {
				// The second link carries the submitted primary. Finish never
				// created this case, and the list still excludes reviewed cases.
				doc.forms[finish].formLinks = [
					{
						uuid: testUuid("inspect-reviewed-episode"),
						target: { type: "form", moduleUuid: episodes, formUuid: inspect },
					},
				];
			}
			if (listed === "episodes and reviewed cases") {
				const list = doc.modules[episodes].caseListConfig;
				if (!list) throw new Error("Expected an episode list");
				list.additionalCaseTypes = ["reviewed"];
			}
		});
		const verdict = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
		if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
		await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
		await h.seedAppWithBlueprint(verdict.nextDoc, {
			id: scope.appId,
			owner: scope.actorUserId,
			projectId: scope.projectId,
		});
		let current = await startAppTest(scope, {
			requestId: "episode",
			expectedBlueprintSeq: 0,
			input: {
				platform,
				purpose: "Check which episode receives the note after review",
				scenario: {
					records: [
						{ id: "home", caseType: "household", name: "Home" },
						{ id: "eligible", caseType: "episode", name: "Eligible" },
					],
				},
			},
		});
		const step = async (...actions: AppTestAction[]) => {
			current = await continueAppTest(scope, {
				testId: current.testId,
				requestId: `episode-${current.step}`,
				expectedStep: current.step,
				actions: actions.map((action) => ({ action })),
			});
			expect(current.observation.error).toBeUndefined();
			return current.observation;
		};
		if (platform === "android") await step({ kind: "continue" });
		const linked = await step(
			{ kind: "menu", moduleUuid: households },
			{ kind: "select", caseIds: ["home"] },
			{ kind: "form", formUuid: start },
			{ kind: "answer", answers: [{ path: "episode_name", value: "New" }] },
			{ kind: "submit" },
		);
		expect(linked.savedInTest).toBe(true);
		const cases = sql.id(appTestNamespace(current.testId), "cases");
		const reviewed = await sql<{ case_id: string }>`
			SELECT case_id FROM ${cases} WHERE case_type = 'reviewed'
		`.execute(h.db());
		expect(reviewed.rows).toHaveLength(1);
		const retry = platform === "web-apps" && listed === "episodes only";
		if (retry) {
			expect(linked).toMatchObject({
				screen: "browse",
				route: { moduleUuid: episodes },
				results: { kind: "empty" },
			});
			expect(await step({ kind: "page", offset: 0 })).toMatchObject({
				results: { totalCount: 1, rows: [{ case_id: "eligible" }] },
			});
			expect(
				await step({ kind: "select", caseIds: ["eligible"] }),
			).toMatchObject({ screen: "menu", route: { moduleUuid: episodes } });
			await step({ kind: "form", formUuid: finish });
		}
		const caseId = retry ? "eligible" : reviewed.rows[0].case_id;
		expect(current.observation).toMatchObject({
			screen: "form",
			route: { formUuid: finish, selectedRecordIds: [caseId] },
		});
		expect(
			await step(
				{ kind: "answer", answers: [{ path: "note", value: "Done" }] },
				{ kind: "submit" },
			),
		).toMatchObject({
			savedInTest: true,
			effects: {
				caseDatabasePatch: {
					rows: [
						{
							case_id: caseId,
							case_type: retry ? "episode" : "reviewed",
							properties: { note: "Done" },
						},
					],
				},
			},
		});
		if (platform === "android")
			expect(current.observation).toMatchObject({
				screen: "form",
				route: { formUuid: inspect, selectedRecordIds: [caseId] },
				questions: [{ path: "comment" }],
			});
		await step({ kind: "finish" });
	},
);

it("Web Apps rechecks a linked Basic parent against the next household list", async () => {
	const all = testUuid("all-households");
	const patients = testUuid("patients");
	const review = testUuid("review-patient");
	const eligible = testUuid("eligible-households");
	const followUp = testUuid("follow-up-household");
	const list = () => {
		const config = caseListConfig([{ field: "case_name", header: "Name" }]);
		config.columns[0].visibleInDetail = false;
		return config;
	};
	const view = (name: string) => ({
		name,
		type: "followup" as const,
		fields: [f({ kind: "text", id: "comment" })],
	});
	const doc = buildDoc({
		appId: scope.appId,
		caseTypes: [
			{ name: "household", properties: [{ name: "note", label: "Note" }] },
			{ name: "patient", parent_type: "household", properties: [] },
		],
		modules: [
			{
				uuid: all,
				name: "All households",
				caseType: "household",
				caseListConfig: list(),
				forms: [view("View household")],
			},
			{
				uuid: patients,
				name: "Patients",
				caseType: "patient",
				parentCaseModuleUuid: all,
				caseListConfig: list(),
				forms: [
					{
						...view("Review patient"),
						uuid: review,
						formLinks: [
							{
								target: {
									type: "form",
									moduleUuid: eligible,
									formUuid: followUp,
								},
							},
						],
					},
					view("View patient"),
				],
			},
			{
				uuid: eligible,
				name: "Eligible households",
				caseType: "household",
				caseListConfig: {
					...list(),
					filter: eq(prop("household", "case_name"), literal("Eligible")),
				},
				forms: [
					{
						uuid: followUp,
						name: "Follow up",
						type: "followup",
						fields: [
							f({
								kind: "text",
								id: "note",
								caseWrite: { caseType: "household", property: "note" },
							}),
						],
					},
					view("Inspect household"),
				],
			},
		],
	});
	const verdict = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
	if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
	await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
	await h.seedAppWithBlueprint(verdict.nextDoc, {
		id: scope.appId,
		owner: scope.actorUserId,
		projectId: scope.projectId,
	});
	let current = await startAppTest(scope, {
		requestId: "review-patient",
		expectedBlueprintSeq: 0,
		input: {
			platform: "web-apps",
			purpose: "Check the household offered after reviewing a patient",
			scenario: {
				records: [
					{ id: "h", caseType: "household", name: "Excluded" },
					{ id: "b", caseType: "household", name: "Eligible" },
					{ id: "p", caseType: "patient", name: "Pat", parentId: "h" },
					{ id: "q", caseType: "patient", name: "Quinn", parentId: "b" },
				],
			},
		},
	});
	const step = async (...actions: AppTestAction[]) => {
		current = await continueAppTest(scope, {
			testId: current.testId,
			requestId: `patient-${current.step}`,
			expectedStep: current.step,
			actions: actions.map((action) => ({ action })),
		});
		expect(current.observation.error).toBeUndefined();
		return current.observation;
	};
	// The parent comes from the menu path. The form has no named pickers.
	expect(
		await step(
			{ kind: "menu", moduleUuid: patients },
			{ kind: "select", caseIds: ["h"] },
		),
	).toMatchObject({
		screen: "browse",
		results: { totalCount: 1, rows: [{ case_id: "p" }] },
	});
	expect(
		await step(
			{ kind: "select", caseIds: ["p"] },
			{ kind: "form", formUuid: review },
			{ kind: "answer", answers: [{ path: "comment", value: "Reviewed" }] },
			{ kind: "submit" },
		),
	).toMatchObject({
		savedInTest: true,
		screen: "browse",
		route: { moduleUuid: eligible },
		results: { kind: "empty" },
	});
	expect(await step({ kind: "page", offset: 0 })).toMatchObject({
		results: { totalCount: 1, rows: [{ case_id: "b" }] },
	});
	expect(
		await step(
			{ kind: "select", caseIds: ["b"] },
			{ kind: "form", formUuid: followUp },
			{ kind: "answer", answers: [{ path: "note", value: "Done" }] },
			{ kind: "submit" },
		),
	).toMatchObject({
		savedInTest: true,
		effects: {
			caseDatabasePatch: {
				rows: [{ case_id: "b", properties: { note: "Done" } }],
			},
		},
	});
	await step({ kind: "finish" });
});

it.each([
	["web-apps", "survey", "automatic", "visit"],
	["web-apps", "same-type survey", "explicit", "visit"],
	["web-apps", "registration", "explicit", "visit"],
	["web-apps", "followup", "automatic", "visit"],
	["android", "survey", "automatic", "clinic"],
	["android", "same-type survey", "explicit", "visit"],
	["android", "registration", "automatic", "clinic"],
	["android", "followup", "automatic", "clinic"],
	["android", "registration", "explicit", "clinic"],
	["android", "registration", "explicit", "visit"],
] as const)(
	"%s checks a linked %s choice on an ordinary Basic form with an %s link and a %s",
	async (platform, entry, link, selectedType) => {
		const android = platform === "android";
		const sameType = entry === "same-type survey";
		const type = sameType ? "survey" : entry;
		const start = testUuid("review-menu");
		const review = testUuid("review-visit");
		const all = testUuid("all-visits");
		const selection = testUuid("visit-to-review");
		const eligible = testUuid("eligible-visits");
		const finish = testUuid("finish-visit");
		const list = () => {
			const config = caseListConfig([{ field: "case_name", header: "Name" }]);
			config.columns[0].visibleInDetail = false;
			return config;
		};
		const doc = buildDoc(
			{
				appId: scope.appId,
				caseTypes: [
					{ name: "household", properties: [] },
					{ name: "visit", properties: [{ name: "note", label: "Note" }] },
					...(android
						? [
								{
									name: "clinic",
									properties: [{ name: "note", label: "Note" }],
								},
							]
						: []),
				],
				modules: [
					{
						uuid: start,
						name: sameType ? "Visit reviews" : "Households",
						caseType: sameType ? "visit" : "household",
						caseListConfig: list(),
						forms: [
							{
								uuid: review,
								name: "Review visit",
								type,
								fields: [
									f({
										kind: "text",
										id: "name",
										...(type === "registration" && {
											caseWrite: {
												caseType: "household",
												property: "case_name",
											},
										}),
									}),
								],
								formLinks: [
									{
										target: {
											type: "form",
											moduleUuid: eligible,
											formUuid: finish,
										},
									},
								],
							},
							{
								name: sameType ? "Check visit" : "View household",
								type: "followup",
								fields: [f({ kind: "text", id: "check_note" })],
							},
						],
					},
					{
						uuid: all,
						name: "All visits",
						caseType: "visit",
						caseListConfig: list(),
						forms: [
							{
								name: "View visit",
								type: "followup",
								fields: [f({ kind: "text", id: "check_note" })],
							},
						],
					},
					{
						uuid: eligible,
						name: "Eligible visits",
						caseType: "visit",
						caseListConfig: {
							...list(),
							filter: eq(prop("visit", "case_name"), literal("Eligible")),
						},
						forms: [
							{
								uuid: finish,
								name: "Finish visit",
								type: "followup",
								fields: [
									f({
										kind: "text",
										id: "note",
										caseWrite: { caseType: "visit", property: "note" },
									}),
								],
							},
							{
								name: "Inspect visit",
								type: "followup",
								fields: [f({ kind: "text", id: "check_note" })],
							},
						],
					},
				],
			},
			(doc) => {
				const form = doc.forms[review];
				if (android) {
					doc.appSettings.runsOnlyOn = "android";
					const visits = doc.modules[all];
					visits.caseSearchConfig = { workflow: "listFirst" };
					visits.caseListConfig = {
						...list(),
						additionalCaseTypes: ["clinic"],
						searchInputs: [
							simpleSearchInputDef(
								testUuid("visit-id"),
								"case_id",
								"Visit ID",
								"text",
								"case_id",
							),
						],
					};
				}
				form.caseSelections = [
					{
						uuid: selection,
						name: "Visit to review",
						tag: "review",
						caseType: "visit",
						source: { kind: "choose", module: all },
					},
				];
				if (type === "followup")
					form.caseSelections.push({
						uuid: testUuid("household-to-review"),
						name: "Household",
						tag: "household",
						caseType: "household",
						source: { kind: "choose", module: start },
					});
				if (sameType && form.formLinks) {
					const prior = testUuid("prior-visit");
					form.caseSelections.push({
						uuid: prior,
						name: "Prior visit",
						tag: "prior",
						caseType: "visit",
						source: { kind: "choose", module: start },
					});
					form.formLinks[0].condition = eq(
						{
							kind: "session-datum",
							datum: { kind: "form-selection", selection: prior },
						},
						literal("b"),
					);
					form.otherwise = { kind: "destination", destination: "previous" };
				}
				if (link === "explicit" && form.formLinks)
					form.formLinks[0].datums = [
						{
							name: { kind: "selected-case", module: eligible },
							xpath: term({
								kind: "session-datum",
								datum: { kind: "form-selection", selection },
							}),
						},
					];
			},
		);
		const verdict = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
		if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
		await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
		await h.seedAppWithBlueprint(verdict.nextDoc, {
			id: scope.appId,
			owner: scope.actorUserId,
			projectId: scope.projectId,
		});
		let current = await startAppTest(scope, {
			requestId: "review",
			expectedBlueprintSeq: 0,
			input: {
				platform,
				purpose: "Check which record gets the note",
				scenario: {
					records: [
						{
							id: "a",
							caseType: selectedType,
							name: "Excluded",
						},
						{ id: "b", caseType: "visit", name: "Eligible" },
						...(sameType ? [{ id: "c", caseType: "visit", name: "Old" }] : []),
						{ id: "home", caseType: "household", name: "Home" },
					],
				},
			},
		});
		const step = async (...actions: AppTestAction[]) => {
			current = await continueAppTest(scope, {
				testId: current.testId,
				requestId: `review-${current.step}`,
				expectedStep: current.step,
				actions: actions.map((action) => ({ action })),
			});
			expect(current.observation.error).toBeUndefined();
			return current.observation;
		};
		if (android) await step({ kind: "continue" });
		await step(
			{ kind: "menu", moduleUuid: start },
			{ kind: "form", formUuid: review },
		);
		if (android) {
			// Advanced Browse sees only visits. Standalone Search also finds clinics.
			expect(
				await step({
					kind: "search",
					answers: [{ name: "case_id", value: "a" }],
				}),
			).toMatchObject({ results: { rows: [{ case_id: "a" }] } });
		}
		await step({ kind: "select", caseIds: ["a"] });
		if (current.observation.screen === "details")
			await step({ kind: "continue" });
		if (type === "followup") await step({ kind: "select", caseIds: ["home"] });
		if (sameType) {
			// Previous keeps A from All visits and asks only for the prior
			// visit again. Replacing C with B must leave the link pointing to A.
			expect(
				await step(
					{ kind: "select", caseIds: ["c"] },
					{ kind: "answer", answers: [{ path: "name", value: "Again" }] },
					{ kind: "submit" },
				),
			).toMatchObject({
				savedInTest: true,
				effects: { primaryCaseIds: [] },
				screen: "browse",
				route: { moduleUuid: start },
			});
			expect(await step({ kind: "select", caseIds: ["b"] })).toMatchObject({
				screen: "form",
				route: { formUuid: review, selectedRecordIds: [] },
			});
		}
		const linked = await step(
			{ kind: "answer", answers: [{ path: "name", value: "Reviewed" }] },
			{ kind: "submit" },
		);
		if (type === "survey")
			expect(linked.effects).toMatchObject({ primaryCaseIds: [] });
		// An explicit assignment checks the destination's type on the
		// device. The same ID on an automatic link has no such guard.
		if (link === "explicit" && selectedType === "clinic") {
			expect(linked).toMatchObject({
				savedInTest: true,
				screen: "device-home",
			});
			await step({ kind: "finish" });
			return;
		}
		if (android) {
			expect(linked).toMatchObject({
				savedInTest: true,
				screen: "form",
				route: { formUuid: finish, selectedRecordIds: ["a"] },
			});
		} else {
			expect(linked).toMatchObject({
				savedInTest: true,
				screen: "browse",
				route: { moduleUuid: eligible },
				results: { kind: "empty" },
			});
			expect(await step({ kind: "page", offset: 0 })).toMatchObject({
				results: { totalCount: 1, rows: [{ case_id: "b" }] },
			});
			expect(await step({ kind: "select", caseIds: ["b"] })).toMatchObject({
				screen: "menu",
				route: { moduleUuid: eligible },
			});
			await step({ kind: "form", formUuid: finish });
		}
		expect(
			await step(
				{ kind: "answer", answers: [{ path: "note", value: "Done" }] },
				{ kind: "submit" },
			),
		).toMatchObject({
			savedInTest: true,
			effects: {
				caseDatabasePatch: {
					rows: [
						{ case_id: android ? "a" : "b", properties: { note: "Done" } },
					],
				},
			},
		});
		await step({ kind: "finish" });
	},
);

it.each([
	["web-apps", "implicit", "closed registration", "both forms"],
	["web-apps", "implicit", "closed registration", "a Basic list with clinics"],
	["web-apps", "implicit", "clinic", "both forms"],
	["web-apps", "implicit", "clinic", "Finish alone"],
	["web-apps", "implicit", "clinic", "separate Browse"],
	["web-apps", "implicit", "visit kept open", "a Basic shortcut"],
	["web-apps", "implicit", "visit kept open", "an Advanced shortcut"],
	["web-apps", "explicit", "clinic", "both forms"],
	["web-apps", "explicit", "clinic", "Finish alone"],
	["android", "implicit", "visit kept open", "both forms"],
	["android", "implicit", "visit closed by Finish", "both forms"],
	["android", "implicit", "clinic", "both forms"],
	["android", "explicit", "visit kept open", "both forms"],
	["android", "explicit", "visit closed by Finish", "both forms"],
	["android", "explicit", "clinic", "both forms"],
] as const)(
	"%s follows an %s visit link from a %s with %s",
	async (platform, choice, route, menu) => {
		const registration = route === "closed registration";
		const withClinics = menu === "a Basic list with clinics";
		const closes = route === "visit closed by Finish";
		const initial = route === "clinic" ? "clinic-1" : "visit-1";
		const start = testUuid("start");
		const completion = testUuid("completion");
		const shortcut =
			menu === "a Basic shortcut" || menu === "an Advanced shortcut"
				? testUuid("completion-shortcut")
				: undefined;
		const destination = shortcut ?? completion;
		const picker = menu === "an Advanced shortcut" ? completion : destination;
		const finish = testUuid("finish");
		const inspect = testUuid("inspect");
		const forms = menu === "Finish alone" ? [finish] : [finish, inspect];
		const condition = registration
			? matchAll()
			: eq(
					{
						kind: "session-datum",
						datum: { kind: "selected-case", module: start },
					},
					literal(initial),
				);
		const list = () => {
			const config = caseListConfig([{ field: "case_name", header: "Name" }]);
			config.columns[0].visibleInDetail = false;
			return config;
		};
		const doc = buildDoc(
			{
				appId: scope.appId,
				caseTypes: ["visit", "clinic"].map((name) => ({
					name,
					properties: [{ name: "note", label: "Note" }],
				})),
				modules: [
					{
						uuid: start,
						name: "Start",
						caseType: "visit",
						caseListConfig: registration
							? list()
							: { ...list(), additionalCaseTypes: ["clinic"] },
						forms: [
							{
								name: "Begin visit",
								type: registration ? "registration" : "followup",
								...(registration && { closeCondition: matchAll() }),
								fields: [
									f({
										kind: "text",
										id: "opening",
										caseWrite: {
											caseType: "visit",
											property: registration ? "case_name" : "note",
										},
									}),
								],
								formLinks: [
									{
										condition,
										target: {
											type: "form",
											moduleUuid: destination,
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
						caseListConfig: withClinics
							? { ...list(), additionalCaseTypes: ["clinic"] }
							: list(),
						forms: forms.map((uuid) => ({
							uuid,
							name: uuid === finish ? "Finish visit" : "Inspect visit",
							type: "followup" as const,
							fields: [
								f({
									kind: "text",
									id: "note",
									caseWrite: { caseType: "visit", property: "note" },
								}),
							],
						})),
					},
				],
			},
			(candidate) => {
				if (shortcut) {
					if (menu === "an Advanced shortcut")
						candidate.modules[completion].heldKind = "advanced";
					candidate.modules[shortcut] = {
						uuid: shortcut,
						id: "completion_shortcut",
						name: "Visit shortcut",
						formsFromMenu: { menuUuid: completion },
						caseListConfig: list(),
					};
					candidate.moduleOrder.push(shortcut);
					candidate.formOrder[shortcut] = [];
					// Only the physical picker excludes the submitted visit.
					// Advanced uses the owner's list, Basic the shortcut's.
					candidate.modules[picker].caseListConfig = {
						...list(),
						filter: eq(prop("visit", "note"), literal("Open")),
					};
				} else if (!withClinics)
					candidate.modules[completion].autoSelectSingle = true;
				if (choice === "explicit") {
					// Each form owns its choice. The common tag puts the same
					// case before either command on the Completion menu.
					for (const uuid of forms)
						candidate.forms[uuid].caseSelections = [
							{
								uuid: testUuid(`${uuid}-visit`),
								name: "Visit",
								tag: "visit",
								caseType: "visit",
								source: { kind: "choose", module: completion },
							},
						];
				}
				if (menu === "separate Browse")
					candidate.modules[completion].caseListMenuItem = {};
				if (platform === "android") {
					candidate.forms[finish].postSubmit = "previous";
					if (closes) candidate.forms[finish].type = "close";
				}
			},
		);
		const verdict = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
		if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
		await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
		await h.seedAppWithBlueprint(verdict.nextDoc, {
			id: scope.appId,
			owner: scope.actorUserId,
			projectId: scope.projectId,
		});
		let current = await startAppTest(scope, {
			requestId: "completion",
			expectedBlueprintSeq: 0,
			input: {
				platform,
				purpose: "Check which visit the Completion menu keeps",
				scenario: {
					records: [
						{ id: "clinic-1", caseType: "clinic", name: "Clinic" },
						...["First visit", "Second visit"].map((name, i) => ({
							id: `visit-${i + 1}`,
							caseType: "visit",
							name,
							...(shortcut && { properties: { note: "Open" } }),
						})),
					],
				},
			},
		});
		const step = async (...actions: AppTestAction[]) => {
			current = await continueAppTest(scope, {
				testId: current.testId,
				requestId: `completion-${current.step}`,
				expectedStep: current.step,
				actions: actions.map((action) => ({ action })),
			});
			expect(current.observation.error).toBeUndefined();
			return current.observation;
		};
		if (platform === "android") await step({ kind: "continue" });
		await step({ kind: "menu", moduleUuid: start });
		if (!registration) await step({ kind: "select", caseIds: [initial] });
		const linked = await step(
			{ kind: "form", formUuid: doc.formOrder[start][0] },
			{
				kind: "answer",
				answers: [{ path: "opening", value: shortcut ? "Done" : "Begin" }],
			},
			{ kind: "submit" },
		);
		const visit =
			platform === "android" ? initial : withClinics ? "clinic-1" : "visit-2";
		if (shortcut)
			expect(linked.effects).toMatchObject({
				caseDatabasePatch: {
					rows: [
						{ case_id: initial, status: "open", properties: { note: "Done" } },
					],
				},
			});
		if (platform === "android") {
			// Finish got its case through the link. Previous keeps that same
			// choice on the menu even when only the other visit is still open.
			expect(linked).toMatchObject({
				savedInTest: true,
				screen: "form",
				route: { formUuid: finish, selectedRecordIds: [visit] },
			});
			expect(
				await step(
					{ kind: "answer", answers: [{ path: "note", value: "Finished" }] },
					{ kind: "submit" },
				),
			).toMatchObject({
				savedInTest: true,
				effects: {
					caseDatabasePatch: {
						rows: [{ case_id: visit, status: closes ? "closed" : "open" }],
					},
				},
			});
		} else {
			expect(linked).toMatchObject({
				savedInTest: true,
				screen: "browse",
				route: { moduleUuid: picker },
				results: { kind: "empty" },
			});
			expect(await step({ kind: "page", offset: 0 })).toMatchObject({
				results: shortcut
					? { totalCount: 1, rows: [{ case_id: "visit-2" }] }
					: { totalCount: withClinics ? 3 : 2 },
			});
			await step({ kind: "select", caseIds: [visit] });
		}
		// Browse has a different case datum, so this menu already chose
		// Finish before reaching its picker. Otherwise choose a command now.
		const formUuid = menu === "both forms" ? inspect : finish;
		if (menu !== "separate Browse") {
			expect(current.observation).toMatchObject({
				screen: "menu",
				route: { moduleUuid: destination },
				selected: [platform === "android" ? { caseId: visit } : { id: visit }],
				forms: forms.map((uuid) => ({ uuid, visibility: "shown" })),
			});
			await step({ kind: "form", formUuid });
		}
		expect(current.observation).toMatchObject({
			screen: "form",
			route: { moduleUuid: destination, formUuid, selectedRecordIds: [visit] },
		});
		expect(
			await step(
				{ kind: "answer", answers: [{ path: "note", value: "Checked" }] },
				{ kind: "submit" },
			),
		).toMatchObject({
			savedInTest: true,
			effects: {
				caseDatabasePatch: {
					rows: [{ case_id: visit, properties: { note: "Checked" } }],
				},
			},
		});
	},
);

it.each([
	["web-apps", "Search"],
	["web-apps", "default Search"],
	["android", "Search"],
	["android", "Search with automatic local selection"],
	["web-apps", "form link"],
	["web-apps", "form link then default Search"],
	["android", "form link"],
	["web-apps", "implicit form link"],
	["android", "implicit form link"],
	["web-apps", "filtered implicit form link"],
	["android", "form link then Previous"],
	["web-apps", "form link then Previous"],
	["web-apps", "form link then Previous on a shortcut"],
	["web-apps", "form link then Previous with an Open visit"],
	["web-apps", "form link then extra visit"],
] as const)(
	"%s receives a clinic through %s for an Advanced visit choice",
	async (platform, route) => {
		const stillOpen = route === "form link then Previous with an Open visit";
		const longer = route === "form link then extra visit";
		const shortcut =
			route === "form link then Previous on a shortcut"
				? testUuid("visit-shortcut")
				: undefined;
		const previous =
			route === "form link then Previous" || !!shortcut || stillOpen || longer;
		const filtered = route === "filtered implicit form link";
		const implicit = route === "implicit form link" || filtered;
		const linkedSearch = route === "form link then default Search";
		const linked =
			route === "form link" || linkedSearch || previous || implicit;
		const automatic = route === "Search with automatic local selection";
		const defaultSearch = route === "default Search" || linkedSearch;
		const list = () => caseListConfig([{ field: "case_name", header: "Name" }]);
		const visits = list();
		if (!linked) visits.additionalCaseTypes = ["clinic"];
		if (!linked || linkedSearch)
			visits.searchInputs = [
				simpleSearchInputDef(
					testUuid("visit-id"),
					"case_id",
					"Visit ID",
					"text",
					"case_id",
				),
			];
		// A list that automatically chooses one record can run on Web Apps
		// only without confirmation. Keep both implicit link tests on that
		// same list, including the two-match case that needs a manual choice.
		if (platform === "android" || implicit)
			visits.columns[0].visibleInDetail = false;
		if (filtered)
			visits.filter = eq(prop("visit", "case_name"), literal("Second visit"));
		if (previous) visits.filter = eq(prop("visit", "note"), literal("Open"));
		const doc = buildDoc(
			{
				appId: scope.appId,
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
										caseWrite: { caseType: "household", property: "note" },
									}),
								],
							},
						],
					},
					{
						name: "Visits",
						caseType: "visit",
						caseListConfig: visits,
						...(defaultSearch && {
							caseSearchConfig: { workflow: "skipToResults" },
						}),
						...(automatic && { caseSearchConfig: { workflow: "listFirst" } }),
						forms: [
							{
								name: "Visit note",
								type: "followup",
								fields: implicit
									? [
											f({
												kind: "text",
												id: "note",
												caseWrite: { caseType: "visit", property: "note" },
											}),
										]
									: [],
							},
							previous
								? { name: "Another note", type: "followup" }
								: {
										name: "Other work",
										type: "survey",
										fields: [f({ kind: "text", id: "description" })],
									},
						],
					},
					{
						name: "Start",
						caseType: "visit",
						caseListConfig: { ...list(), additionalCaseTypes: ["clinic"] },
						forms: [
							{
								name: "Begin visit",
								type: "followup",
								fields: [f({ kind: "text", id: "opening" })],
							},
							{
								name: "Review visit",
								type: "followup",
								fields: [f({ kind: "text", id: "summary" })],
							},
						],
					},
				],
			},
			(candidate) => {
				const [owner, target, source] = candidate.moduleOrder;
				const [parent] = candidate.formOrder[owner];
				const [shared] = candidate.formOrder[target];
				candidate.modules[target].heldKind = "advanced";
				const selection = testUuid("household-choice");
				candidate.forms[parent].caseSelections = [
					{
						uuid: selection,
						tag: "destination",
						name: "Household",
						caseType: "household",
						source: { kind: "choose", module: owner },
					},
				];
				if (implicit || automatic)
					candidate.modules[target].autoSelectSingle = true;
				if (!implicit)
					candidate.forms[shared].shadowOf = {
						form: parent,
						selections: [
							{
								kind: "replace",
								selection,
								caseType: "visit",
								source: { kind: "choose", module: target },
							},
						],
					};
				if (automatic && candidate.forms[shared].shadowOf) {
					// The automatic load checks existence in the device database.
					// Evaluating the suffix before the claim cannot find this case.
					candidate.forms[shared].shadowOf.selections.push({
						kind: "add",
						uuid: testUuid("confirmed-choice"),
						tag: "confirmed",
						name: "Confirmed record",
						caseType: "visit",
						source: {
							kind: "expression",
							value: term({
								kind: "session-datum",
								datum: { kind: "form-selection", selection },
							}),
						},
					});
				}
				if (linked) {
					if (shortcut) {
						candidate.modules[shortcut] = {
							uuid: shortcut,
							id: "shortcut",
							name: "Shortcut",
							formsFromMenu: { menuUuid: target },
							caseListConfig: list(),
						};
						candidate.moduleOrder.push(shortcut);
						candidate.formOrder[shortcut] = [];
					}
					candidate.forms[candidate.formOrder[source][0]].formLinks = [
						{
							uuid: testUuid("open-visit"),
							target: {
								type: "form",
								moduleUuid: shortcut ?? target,
								formUuid: shared,
							},
						},
					];
					if (previous) {
						candidate.forms[shared].postSubmit = "previous";
						const sibling = candidate.formOrder[target][1];
						candidate.forms[sibling].shadowOf = structuredClone(
							candidate.forms[shared].shadowOf,
						);
						if (longer || stillOpen)
							candidate.forms[
								longer ? shared : sibling
							].shadowOf?.selections.push({
								kind: "add",
								uuid: testUuid("other-visit"),
								tag: "other_visit",
								name: "Other visit",
								caseType: "visit",
								source: { kind: "choose", module: target },
							});
						return;
					}
					candidate.forms[shared].formLinks = [
						{
							uuid: testUuid("review-visit"),
							target: {
								type: "form",
								moduleUuid: source,
								formUuid: candidate.formOrder[source][1],
							},
						},
					];
				}
			},
		);
		const author = makeAuthoringHarness({}, doc);
		expect(
			await author.call("addPersonas", {
				personas: [{ name: "Other worker" }],
			}),
		).not.toHaveProperty("error");
		const saved = author.currentDoc();
		if (implicit) expect(saved.appSettings.runsOnlyOn).toBeUndefined();
		const [other] = Object.values(saved.personas ?? {});
		await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
		await h.seedAppWithBlueprint(saved, {
			id: scope.appId,
			owner: scope.actorUserId,
			projectId: scope.projectId,
		});
		const [, target, source] = saved.moduleOrder;
		const [shared, sibling] = saved.formOrder[target];
		let current = await startAppTest(scope, {
			requestId: "entry",
			expectedBlueprintSeq: 0,
			input: {
				platform,
				purpose: "Record a visit through a shared form",
				scenario: {
					records: [
						{ id: "clinic-1", caseType: "clinic", name: "Clinic" },
						...["First visit", "Second visit"].map((name, index) => ({
							id: `visit-${index + 1}`,
							caseType: "visit",
							name,
							properties: { note: "Open" },
						})),
					],
				},
				owners: linked
					? []
					: [
							{
								recordId: "clinic-1",
								owner: { kind: "persona", personaUuid: other.uuid },
							},
						],
			},
		});
		const step = async (action: AppTestAction) => {
			current = await continueAppTest(scope, {
				testId: current.testId,
				requestId: `entry-${current.step}`,
				expectedStep: current.step,
				action,
			});
			expect(current.observation.error).toBeUndefined();
			return current.observation;
		};
		const choose = async (caseId: string) => {
			await step({ kind: "select", caseIds: [caseId] });
			if (current.observation.screen === "details")
				await step({ kind: "continue" });
		};
		const expectVisitMenu = (caseId: string) => {
			expect(current.observation).toMatchObject({
				screen: "menu",
				route: { moduleUuid: shortcut ?? target },
				selected: [{ caseId }],
				forms: [
					{ uuid: shared, visibility: "shown" },
					{ uuid: sibling, visibility: "shown" },
				],
			});
		};
		const expectSavedNote = async (note: string, caseId: string) => {
			const records = sql.id(appTestNamespace(current.testId), "cases");
			const updated = await sql<{ case_id: string; case_type: string }>`
				SELECT case_id, case_type FROM ${records} WHERE properties->>'note' = ${note}
			`.execute(h.db());
			expect(updated.rows).toEqual([
				{
					case_id: caseId,
					case_type: platform === "android" ? "clinic" : "visit",
				},
			]);
		};
		if (platform === "android") await step({ kind: "continue" });
		if (linked) {
			await step({ kind: "menu", moduleUuid: source });
			await choose("clinic-1");
			await step({ kind: "form", formUuid: saved.formOrder[source][0] });
			await step({
				kind: "answer",
				answers: [{ path: "opening", value: "Begin" }],
			});
			expect(await step({ kind: "submit" })).toMatchObject({
				savedInTest: true,
			});
		} else {
			await step({ kind: "menu", moduleUuid: target });
			await step({ kind: "form", formUuid: shared });
			const search = () =>
				step({
					kind: "search",
					answers: [{ name: "case_id", value: "clinic-1" }],
				});
			const found = await search();
			expect(found.results).toMatchObject({
				rows: [{ case_id: "clinic-1", heldOnDevice: false }],
			});
			expect(await appTestClaimRows(current.testId)).toEqual([]);
			await choose("clinic-1");
			expect(await appTestClaimRows(current.testId)).toMatchObject([
				{ host: "clinic-1" },
			]);
			if (platform === "web-apps") {
				const reopened = defaultSearch ? "results" : "search";
				expect(current.observation.screen).toBe(reopened);
				expect((await search()).results).toMatchObject({
					rows: [{ case_id: "clinic-1", heldOnDevice: true }],
				});
				await choose("clinic-1");
				expect(current.observation.screen).toBe(reopened);
				await step({
					kind: "search",
					answers: [{ name: "case_id", value: "visit-2" }],
				});
				await choose("visit-2");
			}
		}
		if (platform === "web-apps" && linked && !filtered) {
			// An automatic Search skips the partial list and has its own
			// Results. A local list first needs a new navigation request.
			if (!linkedSearch) {
				expect(current.observation).toMatchObject({
					screen: "browse",
					results: { kind: "empty" },
				});
				await step({ kind: "page", offset: 0 });
			}
			expect(current.observation).toMatchObject({
				screen: linkedSearch ? "results" : "browse",
				results: {
					totalCount: 2,
					rows: expect.arrayContaining([
						expect.objectContaining({ case_id: "visit-1" }),
						expect.objectContaining({ case_id: "visit-2" }),
					]),
				},
			});
			await choose("visit-2");
			if (previous) {
				// Both entries need this case. The link stopped before its
				// form command, so the worker still has to choose a form.
				expectVisitMenu("visit-2");
				await step({ kind: "form", formUuid: shared });
				if (longer) {
					expect(current.observation.screen).toBe("browse");
					await choose("visit-1");
				}
			}
		}
		const chosen = platform === "android" ? "clinic-1" : "visit-2";
		expect(current.observation).toMatchObject({
			screen: "form",
			route: { formUuid: shared, selectedRecordIds: [chosen] },
		});
		await step({
			kind: "answer",
			answers: [{ path: "note", value: stillOpen ? "Open" : "Seen" }],
		});
		expect(await step({ kind: "submit" })).toMatchObject({ savedInTest: true });
		if (!stillOpen) await expectSavedNote("Seen", chosen);
		if (previous) {
			const chooseAgain = platform === "web-apps" && !stillOpen;
			if (chooseAgain) {
				// Seen removed the submitted visit from the shared list.
				// Previous must clear the old choice even on a shortcut and
				// ask on the original list before listing either form.
				expect(current.observation).toMatchObject({
					screen: "browse",
					route: { moduleUuid: target, ancestorSelections: [] },
					results: { kind: "empty" },
				});
				expect(await step({ kind: "page", offset: 0 })).toMatchObject({
					results: { rows: [{ case_id: "visit-1" }] },
				});
				await choose("visit-1");
			}
			const nextVisit = chooseAgain ? "visit-1" : chosen;
			expectVisitMenu(nextVisit);
			await step({ kind: "form", formUuid: sibling });
			if (stillOpen) {
				// The second form asks for another visit. The first visit
				// remains the one the note belongs to.
				expect(current.observation.screen).toBe("browse");
				await choose("visit-1");
			}
			expect(current.observation).toMatchObject({
				screen: "form",
				route: {
					moduleUuid: shortcut ?? target,
					formUuid: sibling,
					selectedRecordIds: [nextVisit],
				},
			});
			await step({
				kind: "answer",
				answers: [{ path: "note", value: "Reviewed" }],
			});
			expect(await step({ kind: "submit" })).toMatchObject({
				savedInTest: true,
			});
			await expectSavedNote("Reviewed", nextVisit);
		} else if (linked)
			expect(current.observation).toMatchObject({
				screen: "form",
				route: {
					formUuid: saved.formOrder[source][1],
					selectedRecordIds: [chosen],
				},
			});
	},
);

async function patientClaimJourney(
	prompt?:
		| "case_name"
		| "patient_name"
		| "manual with clock"
		| "beside Results with clock",
) {
	const manualClock =
		prompt === "manual with clock" || prompt === "beside Results with clock";
	const fixture = editDoc(noMatchesDoc(), (doc) => {
		if (prompt === "beside Results with clock") {
			const list = doc.modules[HOST_MODULE].caseListConfig;
			if (!list) throw new Error("Missing patient list");
			list.calculatedSorts = [shuffledOrder()];
			doc.modules[HOST_MODULE].caseSearchConfig = {
				formsReadSearch: true,
				workflow: "skipToResults",
				searchOnClear: true,
			};
		}
		if (prompt && !manualClock) {
			const patients = doc.modules[HOST_MODULE];
			if (!patients.caseListConfig) throw new Error("Missing patient list");
			patients.caseSearchConfig = {
				formsReadSearch: true,
				workflow: "skipToResults",
			};
			patients.caseListConfig.searchInputs = [
				simpleSearchInputDef(
					NAME_INPUT,
					prompt,
					"Patient name",
					"text",
					"case_name",
					{ default: term(literal("Nobody registered")) },
				),
			];
		}
	});
	const author = makeAuthoringHarness({}, fixture);
	if (manualClock)
		expect(
			await author.call("addSearchInputs", {
				moduleUuid: HOST_MODULE,
				searchInputs: [
					{
						kind: "hidden",
						name: "searched_at",
						label: "Search time",
						value: "format-date(now(), '%H:%M:%S.%3')",
					},
				],
			}),
		).toMatchObject({ ok: true });
	expect(
		await author.call("addPersonas", {
			personas: [{ name: "Alice" }, { name: "Bob" }],
		}),
	).not.toHaveProperty("error");
	expect(
		await author.call("addFields", {
			moduleUuid: HOST_MODULE,
			formUuid: FOLLOWUP_FORM,
			fields: [
				{ kind: "hidden", id: "seen_name", calculate: "#patient/case_name" },
				...(manualClock
					? [
							{
								kind: "hidden",
								id: "seen_time",
								calculate: "#search/searched_at",
							},
						]
					: []),
			],
		}),
	).not.toHaveProperty("error");
	const doc = author.currentDoc();
	const bob = Object.values(doc.personas ?? {}).find(
		(persona) => persona.name === "Bob",
	);
	if (!bob) throw new Error("Missing saved worker.");
	await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
	await h.seedAppWithBlueprint(doc, {
		id: scope.appId,
		owner: scope.actorUserId,
		projectId: scope.projectId,
	});
	const call = sharedJourneyCalls(doc);
	let current = stepSchema.parse(
		await call("startAppTest", {
			purpose: "Search for another worker's patient and visit them",
			sessions: [
				{ id: "alice", personaUuid: "Alice" },
				{ id: "again", personaUuid: "Alice" },
			],
			scenario: {
				records: [{ id: "p-bob", caseType: "patient", name: "Maya" }],
			},
			owners: [
				{
					recordId: "p-bob",
					owner: { kind: "persona", personaUuid: bob.uuid },
				},
			],
		}),
	);
	let request = 0;
	const advance = async (actions: unknown[]) => {
		current = stepSchema.parse(
			await call(
				"continueAppTest",
				{ testId: current.testId, expectedStep: current.step, actions },
				`claim-${++request}`,
			),
		);
		return current.observation;
	};
	const claimRows = () => appTestClaimRows(current.testId);
	const alice = Object.values(doc.personas ?? {}).find(
		(persona) => persona.name === "Alice",
	);
	if (!alice) throw new Error("Missing saved worker.");
	const openPatients = (sessionId: string) => ({
		sessionId,
		action: { kind: "menu", moduleUuid: HOST_MODULE },
	});
	return { openPatients, advance, claimRows, alice, testId: current.testId };
}

it.each(["manual with clock", "beside Results with clock"] as const)(
	"replays a hidden clock value when claiming a Web Apps Search result (%s)",
	async (prompt) => {
		const { openPatients, advance, claimRows, alice } =
			await patientClaimJourney(prompt);
		const opened = await advance([openPatients("alice")]);
		expect(opened.screen).toBe(
			prompt === "manual with clock" ? "search" : "results",
		);
		const answers = [{ name: "patient_name", value: "Maya" }];
		const found = await advance([{ action: { kind: "search", answers } }]);
		expect(found).toMatchObject({
			screen: "results",
			search: { questions: [{ name: "patient_name" }], answers },
			results: { rows: [{ case_id: "p-bob", heldOnDevice: false }] },
		});
		expect(JSON.stringify(found.search)).not.toContain("=observed:");
		const continued = await advance([
			{ action: { kind: "select", caseIds: ["p-bob"] } },
			{ action: { kind: "continue" } },
		]);
		expect(continued).toMatchObject({
			screen: "menu",
			selected: [{ caseId: "p-bob" }],
		});
		expect(JSON.stringify(continued)).not.toContain("=observed:");
		expect(continued).not.toHaveProperty("selected.0.searchSource");
		expect(await claimRows()).toEqual([]);
		// The inline claim must replay the Search clock when the form opens.
		expect(
			await advance([{ action: { kind: "form", formUuid: FOLLOWUP_FORM } }]),
		).toMatchObject({
			screen: "form",
			questions: expect.arrayContaining([
				expect.objectContaining({ path: "seen_name", value: "Maya" }),
				expect.objectContaining({
					path: "seen_time",
					value: expect.stringMatching(/^\d\d:\d\d:\d\d\.\d{3}$/),
				}),
			]),
		});
		expect(await claimRows()).toEqual([
			{ owner_id: alice.uuid, host: "p-bob" },
		]);
		await advance([{ action: { kind: "finish" } }]);
	},
);

it.each(["case_name", "patient_name"] as const)(
	"replays the inline automatic Search with a %s prompt at claim time",
	async (prompt) => {
		const { openPatients, advance, claimRows, alice } =
			await patientClaimJourney(prompt);
		const opened = await advance([openPatients("alice")]);
		expect(opened).toMatchObject({
			screen: "results",
			search: { answers: [{ name: prompt, value: "Nobody registered" }] },
		});
		expect(await claimRows()).toEqual([]);
		// A prompt named for the property sends no parameter on automatic
		// Search. A different name generates a separate filter which still
		// reads the prompt's starting value (searchInputSendsAnswer).
		if (prompt === "patient_name") {
			expect(opened.results).toMatchObject({ kind: "empty" });
		} else {
			expect(opened.results).toMatchObject({
				kind: "rows",
				rows: [{ case_id: "p-bob", heldOnDevice: false }],
			});
			expect(
				await advance([
					{ action: { kind: "select", caseIds: ["p-bob"] } },
					{ action: { kind: "continue" } },
				]),
			).toMatchObject({ screen: "menu" });
			expect(await claimRows()).toEqual([]);
			expect(
				await advance([{ action: { kind: "form", formUuid: FOLLOWUP_FORM } }]),
			).toMatchObject({
				screen: "form",
				questions: expect.arrayContaining([
					expect.objectContaining({ path: "seen_name", value: "Maya" }),
				]),
			});
			expect(await claimRows()).toEqual([
				{ owner_id: alice.uuid, host: "p-bob" },
			]);
		}
		await advance([{ action: { kind: "finish" } }]);
	},
);

it("finds a searched record beyond the session's restore and writes its claim row when its form opens, which a second session of the worker reads at its next device read", {
	timeout: 30_000,
}, async () => {
	const { openPatients, advance, claimRows, alice, testId } =
		await patientClaimJourney();
	const searchFor = (sessionId: string) => [
		openPatients(sessionId),
		{
			sessionId,
			action: {
				kind: "search",
				answers: [{ name: "patient_name", value: "Maya" }],
			},
		},
	];

	// The search reads the Project's open patients, not Alice's restore.
	expect(await advance(searchFor("alice"))).toMatchObject({
		results: {
			kind: "rows",
			rows: [
				expect.objectContaining({ case_id: "p-bob", heldOnDevice: false }),
			],
		},
	});
	expect(await claimRows()).toEqual([]);
	// Choosing the record opens its Details; in a menu whose forms read the
	// search the claim posts only once a form is chosen.
	await advance([{ action: { kind: "select", caseIds: ["p-bob"] } }]);
	expect(await claimRows()).toEqual([]);
	// Continue lists the menu's one case form, as CommCare lists a menu's
	// forms once its case is chosen, and posts nothing yet.
	expect(await advance([{ action: { kind: "continue" } }])).toMatchObject({
		screen: "menu",
	});
	expect(await claimRows()).toEqual([]);
	// Choosing the form posts the claim: a claim row Alice owns in the
	// journey's namespace, so the form opens with the record held and its
	// case data preloaded.
	expect(
		await advance([{ action: { kind: "form", formUuid: FOLLOWUP_FORM } }]),
	).toMatchObject({
		screen: "form",
		questions: expect.arrayContaining([
			expect.objectContaining({ path: "seen_name", value: "Maya" }),
		]),
	});
	expect(await claimRows()).toEqual([{ owner_id: alice.uuid, host: "p-bob" }]);

	// A second session of the same worker shares the worker's claim rows, as
	// two devices of one worker share HQ's: its search finds the record held,
	// and its device holds it at its next read.
	expect(await advance(searchFor("again"))).toMatchObject({
		sessionId: "again",
		results: {
			kind: "rows",
			rows: [expect.objectContaining({ case_id: "p-bob", heldOnDevice: true })],
		},
	});
	expect(
		await advance([
			{ sessionId: "again", action: { kind: "home" } },
			{ sessionId: "again", action: { kind: "sync" } },
		]),
	).toMatchObject({
		sessionId: "again",
		synced: true,
		availableRecords: expect.arrayContaining([
			{ id: "p-bob", type: "patient" },
			expect.objectContaining({ type: "commcare-case-claim" }),
		]),
	});

	// Home and Sync keep the claim, as a claim on HQ outlives the task.
	expect(
		await advance([
			{ sessionId: "alice", action: { kind: "home" } },
			{ sessionId: "alice", action: { kind: "sync" } },
		]),
	).toMatchObject({
		sessionId: "alice",
		synced: true,
		availableRecords: expect.arrayContaining([
			{ id: "p-bob", type: "patient" },
		]),
	});
	expect(await claimRows()).toEqual([{ owner_id: alice.uuid, host: "p-bob" }]);

	// The journey leaves no claim behind.
	await advance([{ sessionId: "alice", action: { kind: "finish" } }]);
	const finished = await h
		.db()
		.selectFrom("app_test_sessions")
		.select("state")
		.where("id", "=", testId)
		.executeTakeFirstOrThrow();
	expect(finished.state).toEqual({});
});

/** Arrive always queues Check, then Leave. Only a registration allocates
 *  a new visit ID when Check opens. */
async function twoDestinationDoc(
	checkType: "survey" | "registration" = "survey",
) {
	const created = await createEvaluationApp(
		[
			{
				name: "Visits",
				...(checkType === "registration" && { caseType: "visit" }),
				forms: [
					{ name: "Arrive", type: "survey" },
					{ name: "Check", type: checkType },
					{ name: "Leave", type: "survey" },
				],
			},
		],
		[],
	);
	const formNamed = (name: string) => {
		const form = Object.values(created.forms).find(
			(item) => item.name === name,
		);
		if (!form) throw new Error(`Missing form ${name}`);
		return form.uuid;
	};
	const menu = Object.values(created.modules).find(
		(item) => item.name === "Visits",
	);
	if (!menu) throw new Error("Missing the Visits menu");
	const [arrive, check, leave] = ["Arrive", "Check", "Leave"].map(formNamed);
	const linked = mutationCommitVerdict(
		created,
		[check, leave].map((formUuid, index) => ({
			kind: "addFormLink" as const,
			formUuid: arrive,
			link: {
				uuid: `018f0000-0000-7000-8000-00000000f00${index}` as never,
				target: { type: "form" as const, moduleUuid: menu.uuid, formUuid },
			},
		})),
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (!linked.ok) throw new Error(JSON.stringify(linked.findings));
	return { doc: linked.nextDoc, menu: menu.uuid, arrive, check };
}

it.each([
	{ type: "registration", back: null },
	{ type: "registration", back: "routeBack" },
	{ type: "survey", back: "back" },
] as const)(
	"keeps Leave queued on Android unless Back abandons an allocated visit ($type, $back)",
	async ({ type, back }) => {
		const { doc, menu, arrive, check } = await twoDestinationDoc(type);
		await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
		await h.seedAppWithBlueprint(doc, {
			id: scope.appId,
			owner: scope.actorUserId,
			projectId: scope.projectId,
		});
		let current = await startAppTest(scope, {
			requestId: "start-visit",
			expectedBlueprintSeq: 0,
			input: { purpose: "Follow the visit through Check", platform: "android" },
		});
		const step = async (...actions: AppTestAction[]) => {
			current = await continueAppTest(scope, {
				testId: current.testId,
				requestId: `visit-${current.step}`,
				expectedStep: current.step,
				actions: actions.map((action) => ({ action })),
			});
			expect(current.observation.error).toBeUndefined();
			return current.observation;
		};
		expect(
			await step(
				{ kind: "continue" },
				{ kind: "menu", moduleUuid: menu },
				{ kind: "form", formUuid: arrive },
				{ kind: "submit" },
			),
		).toMatchObject({ screen: "form", name: "Check", savedInTest: true });
		if (back) {
			// Return through Arrive to the menu and open the exact same form.
			expect(
				await step(
					{ kind: back },
					{ kind: "back" },
					{ kind: "form", formUuid: check },
				),
			).toMatchObject({ screen: "form", name: "Check" });
		}
		if (type === "registration")
			await step({
				kind: "answer",
				answers: [{ path: "fixture_placeholder", value: "Hill visit" }],
			});
		const saved = await step({ kind: "submit" });
		expect(saved.savedInTest).toBe(true);
		if (type === "registration")
			expect(saved.effects).toMatchObject({
				caseDatabasePatch: {
					rows: [{ case_type: "visit", case_name: "Hill visit" }],
				},
			});
		if (type === "registration" && back)
			expect(saved.screen).toBe("device-home");
		else expect(saved).toMatchObject({ screen: "form", name: "Leave" });
		await step({ kind: "finish" });
	},
);

it("runs both destinations in turn on Android and opens only the first on Web Apps", {
	timeout: 30_000,
}, async () => {
	const { doc, menu, arrive } = await twoDestinationDoc();
	await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
	await h.seedAppWithBlueprint(doc, {
		id: scope.appId,
		owner: scope.actorUserId,
		projectId: scope.projectId,
	});
	let current = await startAppTest(scope, {
		requestId: "destinations-android-start",
		expectedBlueprintSeq: 0,
		input: { purpose: "Run both destinations on a phone", platform: "android" },
	});
	let request = 0;
	const step = async (action: AppTestAction) => {
		current = await continueAppTest(scope, {
			testId: current.testId,
			requestId: `destinations-${++request}`,
			expectedStep: current.step,
			action,
		});
		return current.observation;
	};
	await step({ kind: "continue" });
	await step({ kind: "menu", moduleUuid: menu });
	await step({ kind: "form", formUuid: arrive });
	/* Core pushes both frames and runs the last pushed first, the author's
	 * first destination; the second waits beneath it
	 * (`CommCareSession.java::finishAndPop`). */
	expect(await step({ kind: "submit" })).toMatchObject({
		screen: "form",
		name: "Check",
	});
	expect(await step({ kind: "submit" })).toMatchObject({
		screen: "form",
		name: "Leave",
	});
	// Nothing is left: the phone's home screen.
	expect(await step({ kind: "submit" })).toMatchObject({
		screen: "device-home",
	});
	await step({ kind: "finish" });

	/* Formplayer rebuilds its session from the frame on top and keeps
	 * nothing beneath it (`MenuSessionFactory.java::rebuildSessionFromFrame`). */
	current = await startAppTest(scope, {
		requestId: "destinations-web-apps-start",
		expectedBlueprintSeq: 0,
		input: { purpose: "Open the first destination in Web Apps" },
	});
	await step({ kind: "menu", moduleUuid: menu });
	await step({ kind: "form", formUuid: arrive });
	expect(await step({ kind: "submit" })).toMatchObject({
		screen: "form",
		name: "Check",
	});
	expect(await step({ kind: "submit" })).toMatchObject({ screen: "home" });
	await step({ kind: "finish" });

	/* A checkpoint retained before after-submit stacks existed has nothing
	 * pending: the second destination does not run after the first. */
	current = await startAppTest(scope, {
		requestId: "destinations-retained-start",
		expectedBlueprintSeq: 0,
		input: {
			purpose: "Continue a retained phone session",
			platform: "android",
		},
	});
	await step({ kind: "continue" });
	await step({ kind: "menu", moduleUuid: menu });
	await step({ kind: "form", formUuid: arrive });
	expect(await step({ kind: "submit" })).toMatchObject({
		screen: "form",
		name: "Check",
	});
	const pending = await sql<{ pending: number }>`
		SELECT jsonb_array_length(state #> '{sessions,default,afterSubmitStack,pending}') AS pending
		FROM app_test_sessions WHERE id = ${current.testId}`.execute(h.db());
	expect(pending.rows).toEqual([{ pending: 1 }]);
	await sql`
		UPDATE app_test_sessions
		SET state = state #- '{sessions,default,afterSubmitStack}'
		WHERE id = ${current.testId}`.execute(h.db());
	expect(await step({ kind: "submit" })).toMatchObject({
		screen: "device-home",
	});
	await step({ kind: "finish" });
});

it("uses the parent chosen on this visit for a conditional list action and follows the target form’s own return", {
	timeout: 15_000,
}, async () => {
	const doc = caseListActionRolesFixture();
	const id = actionRoleIds;
	await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
	await h.seedAppWithBlueprint(doc, {
		id: scope.appId,
		owner: scope.actorUserId,
		projectId: scope.projectId,
	});
	let current = await startAppTest(scope, {
		requestId: "family-rows",
		expectedBlueprintSeq: 0,
		input: {
			purpose: "Open the right household from its member list",
			scenario: {
				records: [
					{
						id: "closed-to-new-members",
						caseType: "household",
						name: "Closed household",
					},
					{
						id: "open-to-new-members",
						caseType: "household",
						name: "Open household",
					},
				],
			},
		},
	});
	let n = 0;
	const step = async (action: AppTestAction) => {
		current = await continueAppTest(scope, {
			testId: current.testId,
			requestId: `family-row-${++n}`,
			expectedStep: current.step,
			action,
		});
		return current.observation;
	};
	await step({ kind: "menu", moduleUuid: id.registerList });
	const closed = await step({
		kind: "select",
		caseIds: ["closed-to-new-members"],
	});
	expect(closed.name).toBe("New members");
	expect(closed.registration).toBeUndefined();
	await step({ kind: "back" });
	const available = await step({
		kind: "select",
		caseIds: ["open-to-new-members"],
	});
	expect(available.registration).toMatchObject({ uuid: id.register });
	await step({ kind: "form", formUuid: id.register });
	await step({
		kind: "answer",
		answers: [
			{ path: "household_name", value: "Second household" },
			{ path: "member_name", value: "New member" },
		],
	});
	const registered = await step({ kind: "submit" });
	expect(registered).toMatchObject({
		savedInTest: true,
		screen: "menu",
		name: "New members",
		selected: [expect.objectContaining({ caseName: "New member" })],
	});
	/* HQ's return frame keys the households datum to the household this
	 * form registered (`_find_best_match`), not the one chosen before the
	 * list: the session now sits under "Second household". */
	const held = await sql<{
		households: { cases: { caseId: string; caseName?: string }[] } | null;
	}>`
		SELECT state #> ${`{sessions,default,selections,${id.households}}`}::text[] AS households
		FROM app_test_sessions WHERE id = ${current.testId}`.execute(h.db());
	expect(held.rows).toEqual([
		{
			households: expect.objectContaining({
				cases: [
					expect.objectContaining({
						caseId: expect.not.stringMatching(/^(closed|open)-to-new-members$/),
						caseName: "Second household",
					}),
				],
			}),
		},
	]);
	await step({ kind: "home" });
	await step({ kind: "menu", moduleUuid: id.parentList });
	const parentAction = await step({
		kind: "select",
		caseIds: ["closed-to-new-members"],
	});
	expect(parentAction.registration).toMatchObject({ uuid: id.edit });
	expect(await step({ kind: "form", formUuid: id.edit })).toMatchObject({
		screen: "form",
		name: "Edit household",
	});
	await step({
		kind: "answer",
		answers: [{ path: "note", value: "Visited the household" }],
	});
	// A follow-up writes no return frame (`CaseListFormWorkflow` skips a form
	// that registers nothing of the list's type), so its own Previous runs:
	// HQ's static frame for the form with its final selection popped, which
	// asks again for the household this form edits.
	expect(await step({ kind: "submit" })).toMatchObject({
		savedInTest: true,
		screen: "browse",
		name: "Household forms",
	});
	await step({ kind: "finish" });
});

/** `Patients` lists patients for a follow-up and always offers
 *  `Registration`'s form from its list. */
function registerFromListDoc(afterSubmit: "case-list" | "new-case") {
	const list = caseListConfig([{ field: "case_name", header: "Name" }]);
	let doc = buildDoc({
		appName: "Register from list",
		caseTypes: [{ name: "patient", properties: [] }],
		modules: [
			{
				uuid: "rfl-host",
				name: "Patients",
				caseType: "patient",
				caseListConfig: list,
				forms: [
					{
						uuid: "rfl-visit",
						name: "Visit",
						type: "followup",
						fields: [f({ kind: "text", id: "note", label: proseText("Note") })],
					},
				],
			},
			{
				uuid: "rfl-registration",
				name: "Registration",
				caseType: "patient",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						uuid: "rfl-register",
						name: "Register patient",
						type: "registration",
						fields: [
							f({
								kind: "text",
								id: "case_name",
								label: proseText("Name"),
								caseWrite: { caseType: "patient", property: "case_name" },
							}),
						],
					},
				],
			},
		],
	});
	doc = editDoc(doc, (doc) => {
		doc.modules[testUuid("rfl-host")].caseListRegistrationForm = {
			kind: "always",
			formUuid: testUuid("rfl-register"),
			afterSubmit,
		};
	});
	const verdict = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
	expect(verdict.ok ? [] : verdict.findings).toEqual([]);
	return doc;
}

it.each(["case-list", "new-case"] as const)(
	"registers from a record list that always offers the form and returns where the list says (%s)",
	async (afterSubmit) => {
		const doc = registerFromListDoc(afterSubmit);
		const host = testUuid("rfl-host");
		const register = testUuid("rfl-register");
		await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
		await h.seedAppWithBlueprint(doc, {
			id: scope.appId,
			owner: scope.actorUserId,
			projectId: scope.projectId,
		});
		let current = await startAppTest(scope, {
			requestId: `rfl-start-${afterSubmit}`,
			expectedBlueprintSeq: 0,
			input: { purpose: "Register from the case list" },
		});
		let request = 0;
		const step = async (action: AppTestAction) => {
			current = await continueAppTest(scope, {
				testId: current.testId,
				requestId: `rfl-${afterSubmit}-${++request}`,
				expectedStep: current.step,
				action,
			});
			return current.observation;
		};
		// The host chooses a case first, so its menu opens on its records,
		// which offer the form with no search to run.
		expect(await step({ kind: "menu", moduleUuid: host })).toMatchObject({
			registration: { uuid: register, name: "Register patient" },
		});
		await step({ kind: "form", formUuid: register });
		await step({
			kind: "answer",
			answers: [{ path: "case_name", value: "Ada" }],
		});
		const saved = await step({ kind: "submit" });
		expect(saved.savedInTest).toBe(true);
		// On to the host's forms with the new case chosen, or back to the
		// list, where the new case now shows.
		if (afterSubmit === "new-case")
			expect(saved).toMatchObject({
				screen: "menu",
				name: "Patients",
				forms: [expect.objectContaining({ name: "Visit" })],
			});
		else
			expect(saved).toMatchObject({
				results: {
					kind: "rows",
					rows: [expect.objectContaining({ case_name: "Ada" })],
				},
				registration: { uuid: register },
			});
		await step({ kind: "finish" });
	},
);

it("routes the offered form as any form when it is opened from its own menu", async () => {
	const doc = registerFromListDoc("new-case");
	await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
	await h.seedAppWithBlueprint(doc, {
		id: scope.appId,
		owner: scope.actorUserId,
		projectId: scope.projectId,
	});
	let current = await startAppTest(scope, {
		requestId: "rfl-own-menu-start",
		expectedBlueprintSeq: 0,
		input: { purpose: "Register from the form's own menu" },
	});
	let request = 0;
	const step = async (action: AppTestAction) => {
		current = await continueAppTest(scope, {
			testId: current.testId,
			requestId: `rfl-own-menu-${++request}`,
			expectedStep: current.step,
			action,
		});
		return current.observation;
	};
	await step({ kind: "menu", moduleUuid: testUuid("rfl-registration") });
	await step({ kind: "form", formUuid: testUuid("rfl-register") });
	await step({
		kind: "answer",
		answers: [{ path: "case_name", value: "Ada" }],
	});
	// A registration's after-submit is Home: no Register launch, no return.
	expect(await step({ kind: "submit" })).toMatchObject({
		savedInTest: true,
		screen: "home",
	});
	await step({ kind: "finish" });
});

for (const platform of PLATFORMS) {
	it(`persists only actual worker message commitments through an ordinary ${platform} journey`, {
		timeout: 15_000,
	}, async () => {
		const doc = buildDoc({
			modules: [
				{
					name: "Visits",
					forms: [
						{
							name: "Checklist",
							type: "survey",
							fields: [
								f({
									kind: "group",
									id: "start",
									fieldList: true,
									children: [
										f({ kind: "text", id: "note" }),
										f({
											kind: "label",
											id: "instruction",
											label: "Read the visit notes",
										}),
									],
								}),
								f({
									kind: "group",
									id: "end",
									fieldList: true,
									children: [
										f({
											kind: "label",
											id: "confirm",
											label: "Check the visit",
											askForConfirmation: true,
										}),
										f({
											kind: "text",
											id: "follow_up",
											relevant: "#form/end/confirm = 'OK'",
										}),
									],
								}),
							],
						},
					],
				},
			],
		});
		await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
		await h.seedAppWithBlueprint(doc, {
			id: scope.appId,
			owner: scope.actorUserId,
			projectId: scope.projectId,
		});
		const moduleUuid = doc.moduleOrder[0],
			formUuid = doc.formOrder[moduleUuid][0];
		let current = await startAppTest(scope, {
				requestId: "start",
				expectedBlueprintSeq: 0,
				input: { purpose: "Read and confirm the visit", platform },
			}),
			request = 0;
		const step = async (action: AppTestAction) => {
			current = await continueAppTest(scope, {
				testId: current.testId,
				requestId: `message-${++request}`,
				expectedStep: current.step,
				action,
			});
			return current.observation;
		};
		await step({ kind: "continue" });
		await step({ kind: "menu", moduleUuid });
		const opened = await step({ kind: "form", formUuid });
		const edited = await step({
			kind: "answer",
			answers: [{ path: "start/note", value: "At the visit" }],
		});
		for (const observation of [opened, edited]) {
			expect(observation.questions).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ path: "start/instruction", value: "" }),
				]),
			);
			if (platform === "web-apps")
				expect(observation.questions).toEqual(
					expect.arrayContaining([
						expect.objectContaining({ path: "end/confirm", value: "" }),
						expect.objectContaining({ path: "end/follow_up", visible: false }),
					]),
				);
		}
		if (platform === "android") {
			expect((await step({ kind: "pageNext" })).questions).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ path: "end/confirm", value: "" }),
				]),
			);
			expect((await step({ kind: "pagePrevious" })).questions).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ path: "start/instruction", value: "OK" }),
				]),
			);
			await step({ kind: "pageNext" });
			expect(
				(
					await step({
						kind: "answer",
						answers: [{ path: "end/confirm", value: "OK" }],
					})
				).questions,
			).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ path: "end/follow_up", visible: true }),
				]),
			);
		}
		expect(await step({ kind: "submit" })).toMatchObject({ savedInTest: true });
	});
}

it("automatically opens and atomically closes the whole ordered case datum", {
	timeout: 30_000,
}, async () => {
	const nameColumn = plainColumn(
		testUuid("automatic-batch-case-name"),
		"case_name",
		"Name",
		{
			sort: columnSort("asc", 0),
		},
	);
	const doc = buildDoc({
		appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "web-apps" },
		caseTypes: [{ name: "person", properties: [] }],
		modules: [
			{
				name: "Batch work",
				caseType: "person",
				caseListConfig: {
					columns: [nameColumn],
					listColumnOrder: [nameColumn.uuid],
					detailColumnOrder: [nameColumn.uuid],
					searchInputs: [],
					selection: { kind: "multiple", maximum: 51, autoSelect: true },
				},
				forms: [
					{
						name: "Read batch",
						type: "followup",
						fields: [f({ kind: "text", id: "note", label: "Note" })],
					},
					{
						name: "Close batch",
						type: "close",
						fields: [f({ kind: "hidden", id: "done", calculate: "'yes'" })],
					},
				],
			},
		],
	});
	const moduleUuid = doc.moduleOrder[0];
	const closeUuid = doc.formOrder[moduleUuid][1];
	const records = Array.from({ length: 51 }, (_, i) => ({
		id: `case-${String(i).padStart(2, "0")}`,
		caseType: "person",
		name: `Name ${51 - i}`,
	}));
	const caseIds = records.map((row) => row.id);
	await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
	await h.seedAppWithBlueprint(doc, {
		id: scope.appId,
		owner: scope.actorUserId,
		projectId: scope.projectId,
	});
	let current = await startAppTest(scope, {
		requestId: "auto-batch-start",
		expectedBlueprintSeq: 0,
		input: {
			purpose: "Close everyone the device restores",
			scenario: { records },
		},
	});
	let request = 0;
	const step = async (action: AppTestAction) => {
		current = await continueAppTest(scope, {
			testId: current.testId,
			requestId: `auto-batch-${++request}`,
			expectedStep: current.step,
			action,
		});
		return current.observation;
	};
	try {
		expect(await step({ kind: "menu", moduleUuid })).toMatchObject({
			screen: "menu",
			selected: caseIds.map((caseId) => expect.objectContaining({ caseId })),
		});
		expect(await step({ kind: "form", formUuid: closeUuid })).toMatchObject({
			screen: "form",
			name: "Close batch",
		});
		expect(await step({ kind: "submit" })).toMatchObject({
			savedInTest: true,
			effects: { primaryCaseIds: caseIds },
		});
		const rows = await sql<{
			case_id: string;
			case_type: string;
			status: string;
		}>`
			SELECT case_id, case_type, status FROM ${sql.id(appTestNamespace(current.testId), "cases")} ORDER BY case_id
		`.execute(h.db());
		expect(rows.rows.filter((row) => row.case_type === "person")).toEqual(
			caseIds.map((case_id) => ({
				case_id,
				case_type: "person",
				status: "closed",
			})),
		);
		expect(rows.rows.filter((row) => row.case_type !== "person")).toEqual([
			expect.objectContaining({ case_type: "commcare-user", status: "open" }),
		]);
	} finally {
		await step({ kind: "finish" });
	}
});

it.each([
	{
		type: "close",
		automatic: false,
		maximum: 101,
		count: 101,
		writesNote: false,
	},
	{
		type: "close",
		automatic: true,
		maximum: 101,
		count: 101,
		writesNote: false,
	},
	{
		type: "followup",
		automatic: true,
		maximum: 501,
		count: 2,
		writesNote: false,
	},
	{
		type: "followup",
		automatic: true,
		maximum: 501,
		count: 101,
		writesNote: true,
	},
	{
		type: "followup",
		automatic: false,
		maximum: 501,
		count: 501,
		writesNote: true,
	},
	{
		type: "followup",
		automatic: false,
		maximum: 501,
		count: 501,
		writesNote: false,
	},
	{
		type: "followup",
		automatic: true,
		maximum: 501,
		count: 501,
		writesNote: false,
	},
] as const)(
	"opens a bounded $type App Test with automatic selection $automatic, a limit of $maximum, $count cases and writes $writesNote",
	{
		timeout: 60_000,
	},
	async ({ type, automatic, maximum, count, writesNote }) => {
		const shuffled = type === "close" && !automatic;
		const name = plainColumn(
			testUuid("bounded-close-case-name"),
			"case_name",
			"Name",
		);
		const doc = buildDoc({
			appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "web-apps" },
			caseTypes: [
				{
					name: "person",
					properties: writesNote
						? [{ name: "visit_note", label: "Visit note" }]
						: [],
				},
			],
			modules: [
				{
					name: "Close records",
					caseType: "person",
					caseListConfig: {
						columns: [name],
						listColumnOrder: [name.uuid],
						detailColumnOrder: [name.uuid],
						searchInputs: [],
						...(shuffled && { calculatedSorts: [shuffledOrder()] }),
						selection: {
							kind: "multiple",
							maximum,
							...(automatic && { autoSelect: true }),
						},
					},
					forms: [
						{
							name: "Close these records",
							type,
							postSubmit: "app_home",
							fields: [
								f({
									kind: "hidden",
									id: "done",
									calculate: "'yes'",
									...(writesNote && {
										caseWrite: { caseType: "person", property: "visit_note" },
									}),
								}),
							],
						},
					],
				},
			],
		});
		const [moduleUuid] = doc.moduleOrder;
		const [formUuid] = doc.formOrder[moduleUuid];
		const records = Array.from({ length: count }, (_, index) => ({
			id: `case-${String(index).padStart(3, "0")}`,
			caseType: "person",
			name: `Name ${count - index}`,
		}));
		const caseIds = records.map(({ id }) => id);
		const seedInDatabase = count > 200;
		const staged = !automatic && seedInDatabase;
		let ordered = automatic ? caseIds : caseIds.toReversed();
		await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
		await h.seedAppWithBlueprint(doc, {
			id: scope.appId,
			owner: scope.actorUserId,
			projectId: scope.projectId,
		});
		let current = await startAppTest(scope, {
			requestId: "flat-batch-start",
			expectedBlueprintSeq: 0,
			input: {
				purpose: "Submit the form for all chosen records together",
				...(!seedInDatabase && { scenario: { records } }),
			},
		});
		let request = 0;
		const step = async (action: AppTestAction) => {
			current = await continueAppTest(scope, {
				testId: current.testId,
				requestId: `flat-batch-${++request}`,
				expectedStep: current.step,
				action,
			});
			return current.observation;
		};
		try {
			if (seedInDatabase) {
				// The normal seed input is limited to 200 rows. Only this isolated
				// namespace supplies the larger worker population for the test.
				const cases = sql.id(appTestNamespace(current.testId), "cases");
				await sql`INSERT INTO ${cases}
					(app_id, project_id, case_id, case_type, case_name, status, owner_id, properties)
					SELECT ${scope.appId}, ${scope.projectId}, record.id, 'person', record.name,
						'open', ${scope.actorUserId}, '{}'::jsonb
					FROM jsonb_to_recordset(${JSON.stringify(records)}::jsonb) AS record(id text, name text)
				`.execute(h.db());
				await step({ kind: "sync" });
			}
			expect(await step({ kind: "menu", moduleUuid })).toMatchObject({
				screen: automatic ? "menu" : "browse",
			});
			if (staged) {
				ordered = [];
				for (let offset = 0; offset < count; offset += 50) {
					const page = await step({ kind: "page", offset });
					const rendered = page.renderedResults as {
						rows: readonly { recordId: string }[];
					};
					const displayed = rendered.rows.map(({ recordId }) => recordId);
					const checked = displayed.toReversed();
					ordered.push(...checked);
					expect(
						await step({
							kind: "checkRecords",
							caseIds: checked,
							checked: true,
						}),
					).toMatchObject({ checkedCount: ordered.length });
				}
				expect(new Set(ordered).size).toBe(count);
				expect(await step({ kind: "continueSelection" })).toMatchObject({
					screen: "menu",
					selectedCount: count,
				});
			} else if (!automatic) {
				// Checking a box still needs a visible row. A direct bounded
				// selection can span all 101 eligible cases in the chosen order.
				const page = z
					.object({ rows: z.array(z.object({ case_id: z.string() })) })
					.parse(current.observation.results);
				expect(page.rows).toHaveLength(50);
				const visible = new Set(page.rows.map((row) => row.case_id));
				const other = ordered.find((id) => !visible.has(id));
				if (!other) throw new Error("Expected a case on another page.");
				expect(
					await step({ kind: "checkRecords", checked: true, caseIds: [other] }),
				).toMatchObject({
					completed: false,
					error: "A record is no longer on this page of results.",
				});
				expect(
					await step({
						kind: "checkRecords",
						checked: true,
						caseIds: [page.rows[0].case_id],
					}),
				).toMatchObject({ checkedCount: 1 });
				expect(await step({ kind: "select", caseIds: ordered })).toMatchObject({
					screen: "menu",
					selected: ordered.map((id) => expect.objectContaining({ id })),
				});
			}
			expect(await step({ kind: "form", formUuid })).toMatchObject({
				screen: "form",
			});
			expect(await step({ kind: "submit" })).toMatchObject({
				savedInTest: true,
				effects: { primaryCaseIds: ordered },
			});
			const saved = await sql<{ case_id: string }>`
			SELECT case_id FROM ${sql.id(appTestNamespace(current.testId), "cases")}
			WHERE status = 'closed' AND case_type = 'person' ORDER BY case_id
		`.execute(h.db());
			expect(saved.rows.map(({ case_id }) => case_id)).toEqual(
				type === "close" ? caseIds : [],
			);
			if (shuffled) {
				expect(await step({ kind: "menu", moduleUuid })).toMatchObject({
					screen: "browse",
				});
				expect(await step({ kind: "select", caseIds: ordered })).toMatchObject({
					completed: false,
					error: "The selected records are no longer available.",
				});
			}
			if (writesNote) {
				const noted = await sql<{ case_id: string }>`
					SELECT case_id FROM ${sql.id(appTestNamespace(current.testId), "cases")}
					WHERE case_type = 'person' AND properties->>'visit_note' = 'yes'
					ORDER BY case_id
				`.execute(h.db());
				expect(noted.rows.map(({ case_id }) => case_id)).toEqual(caseIds);
			}
		} finally {
			await step({ kind: "finish" });
		}
	},
);

it.each(["browse", "search"] as const)(
	"reads the selected household’s tab and pages only its open members in signed Preview (%s)",
	{ timeout: 30_000 },
	async (entry) => {
		const source = JSON.parse(
			readFileSync(
				"proof/hq-reads/worker-choice-journeys/household-member-detail-tab.json",
				"utf8",
			),
		) as LaneReadInput;
		const reading = await readForLane({ ...source, claims: "counts" });
		if (reading.kind !== "read") throw new Error(JSON.stringify(reading));
		const original = produce(reading.doc, (draft) => {
			draft.appId = scope.appId;
			if (entry !== "search") return;
			const household = draft.modules[draft.moduleOrder[0]];
			if (!household.caseListConfig)
				throw new Error("The source has no case list.");
			household.caseListConfig.calculatedSorts = [shuffledOrder()];
			household.caseListConfig.searchInputs = [
				simpleSearchInputDef(
					testUuid("member-details-household-search"),
					"household_name",
					"Name",
					"text",
					"case_name",
				),
			];
			household.caseSearchConfig = {};
		});
		const [menu] = original.moduleOrder;
		const [, form] = original.formOrder[menu];
		const tab = original.modules[menu].caseListConfig?.detailTabs?.find(
			({ title }) => title === "Members",
		);
		if (!tab?.rowSource)
			throw new Error("The imported Members tab has no record source.");
		const members = tab.uuid;
		const edit = mutationCommitVerdict(
			original,
			[{ kind: "renameModule", uuid: menu, newId: "Households and members" }],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!edit.ok) throw new Error(JSON.stringify(edit.findings));
		const doc = edit.nextDoc;
		await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
		await h.seedAppWithBlueprint(doc, {
			id: scope.appId,
			owner: scope.actorUserId,
			projectId: scope.projectId,
		});
		const call = sharedJourneyCalls(doc);
		let current = stepSchema.parse(
			await call("startAppTest", {
				purpose: "Check the household’s member Details tab",
				platform: "web-apps",
				scenario: {
					records: [
						{
							id: "household-opened",
							caseType: "household",
							name: "Selected household",
						},
						{
							id: "household-neighbor",
							caseType: "household",
							name: "Empty household",
						},
						{
							id: "household-outside",
							caseType: "household",
							name: "Different household",
						},
						{
							id: "member-later",
							caseType: "member",
							name: "Alpha member",
							parentId: "household-opened",
							properties: { notes: "zulu" },
						},
						{
							id: "member-earlier",
							caseType: "member",
							name: "Zulu member",
							parentId: "household-opened",
							properties: { notes: "alpha" },
						},
						{
							id: "member-closed",
							caseType: "member",
							name: "Closed member",
							parentId: "household-opened",
							properties: { notes: "middle" },
							closedOn: "2025-12-02T08:00:00.000Z",
						},
						{
							id: "member-outside",
							caseType: "member",
							name: "Different household’s member",
							parentId: "household-outside",
							properties: { notes: "first" },
						},
					],
				},
			}),
		);
		const step = async (action: AppTestAction) => {
			current = stepSchema.parse(
				await call("continueAppTest", {
					testId: current.testId,
					expectedStep: current.step,
					action,
				}),
			);
			expect(current.observation.error).toBeUndefined();
			return current.observation;
		};
		const opened = await step({ kind: "menu", moduleUuid: menu });
		if (opened.screen === "menu") await step({ kind: "form", formUuid: form });
		if (entry === "search") {
			expect(
				await step({
					kind: "search",
					answers: [{ name: "household_name", value: "Selected household" }],
				}),
			).toMatchObject({
				screen: "results",
				results: { rows: [{ case_id: "household-opened" }] },
			});
			const cases = sql.id(appTestNamespace(current.testId), "cases");
			await sql`update ${cases} set case_name = 'Edited after Search'
			where case_id = 'household-opened'`.execute(h.db());
		}
		expect(
			await step({ kind: "select", caseIds: ["household-opened"] }),
		).toMatchObject({
			screen: "details",
			record: { case_id: "household-opened", case_name: "Selected household" },
			tabs: expect.arrayContaining([
				{ uuid: members, title: "Members", selected: false },
			]),
		});
		expect(await step({ kind: "detailTab", tabUuid: members })).toMatchObject({
			records: {
				offset: 0,
				hasMore: false,
				rows: [
					{
						id: "member-earlier",
						fields: [{ label: "Member", text: "Zulu member" }],
					},
					{
						id: "member-later",
						fields: [{ label: "Member", text: "Alpha member" }],
					},
				],
			},
		});
		expect(await step({ kind: "page", offset: 1 })).toMatchObject({
			records: { offset: 1, rows: [{ id: "member-later" }] },
		});
		await step({ kind: "finish" });
	},
);

it("uses the HQ language value in signed Preview list and Details calculations", {
	timeout: 30_000,
}, async () => {
	const source = JSON.parse(
		readFileSync(
			"proof/hq-reads/worker-choice-journeys/calculated-detail-language.json",
			"utf8",
		),
	) as LaneReadInput;
	const reading = await readForLane({ ...source, claims: "counts" });
	if (reading.kind !== "read") throw new Error(JSON.stringify(reading));
	const original = produce(reading.doc, (draft) => {
		draft.appId = scope.appId;
	});
	const [menu] = original.moduleOrder;
	const [, form] = original.formOrder[menu];
	const edit = mutationCommitVerdict(
		original,
		[{ kind: "renameModule", uuid: menu, newId: "Household language values" }],
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (!edit.ok) throw new Error(JSON.stringify(edit.findings));
	const doc = edit.nextDoc;
	await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
	await h.seedAppWithBlueprint(doc, {
		id: scope.appId,
		owner: scope.actorUserId,
		projectId: scope.projectId,
	});
	const call = sharedJourneyCalls(doc);
	for (const [language, expected] of [
		["eng", "worker-zone-1"],
		["fra", "worker-zone-2"],
	] as const) {
		let current = stepSchema.parse(
			await call("startAppTest", {
				purpose: "Read the calculated household language value",
				platform: "web-apps",
				language: { language },
				scenario: {
					records: [
						{ id: "locale-household", caseType: "household", name: "Amina" },
					],
				},
			}),
		);
		const step = async (action: AppTestAction) => {
			current = stepSchema.parse(
				await call("continueAppTest", {
					testId: current.testId,
					expectedStep: current.step,
					action,
				}),
			);
			expect(current.observation.error).toBeUndefined();
			return current.observation;
		};
		try {
			const menuObservation = await step({ kind: "menu", moduleUuid: menu });
			const listed =
				menuObservation.screen === "menu"
					? await step({ kind: "form", formUuid: form })
					: menuObservation;
			expect(listed).toMatchObject({
				renderedResults: {
					rows: [
						{
							recordId: "locale-household",
							cells: expect.arrayContaining([
								expect.objectContaining({
									label: "List",
									text: `List: ${expected}`,
								}),
							]),
						},
					],
				},
			});
			expect(
				await step({ kind: "select", caseIds: ["locale-household"] }),
			).toMatchObject({
				screen: "details",
				fields: expect.arrayContaining([
					expect.objectContaining({
						label: "Details",
						text: `Details: ${expected}`,
					}),
				]),
			});
		} finally {
			await step({ kind: "finish" });
		}
	}
});
