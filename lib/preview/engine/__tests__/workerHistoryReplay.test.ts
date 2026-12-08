/** The submission's worker-history replay, run as the server runs it: the
 * production program builder hands the recorded history to the real
 * evaluation worker, which rebuilds the entry from the signed opening and
 * replays each recorded action under the 30-second verification limit. Each
 * history here is recorded by the Preview controller a worker drives, then
 * submitted as recorded or with actions added. */
import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc } from "@/lib/__tests__/docHelpers";
import { CaptureSubmissionRejectedError } from "@/lib/case-store/errors";
import { runValidation } from "@/lib/commcare/validator/runner";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { createBlueprintDocStore } from "@/lib/doc/store";
import type { BlueprintDoc } from "@/lib/domain";
import {
	and,
	count,
	eq,
	formField,
	ifExpr,
	literal,
	matchesPattern,
	matchNone,
	term,
} from "@/lib/domain/expression";
import { createInProcessXPathWorkerFactory } from "../../xpath/inProcessWorkerClient";
import { XPathRuntime } from "../../xpath/workerClient";
import { validateCaptureSubmissionProjection } from "../captureSubmissionValidation";
import { buildCaseOperationProgramWithRuntime } from "../caseDataBindingHelpers";
import type { SubmissionMutation } from "../caseDataBindingTypes";
import { EngineController } from "../engineController";
import {
	EvaluationDeadlineError,
	withEvaluationDeadline,
} from "../evaluationDeadline";
import type { FormOpeningProjection } from "../formOpeningSnapshot";
import type { FormWorkerHistory } from "../formWorkerHistory";
import { previewAsMe } from "../identity";
import type { PreviewDevice } from "../previewDevice";
import { androidDevice, webAppsDevice } from "./fixtures/previewDevices";

const ENTRY = "11111111-1111-4111-8111-111111111111";
const form = testUuid("replay-visit");
const score = testUuid("replay-score");
const amount = testUuid("replay-amount");
const mode = testUuid("replay-mode");
const UNREACHABLE =
	"This form’s earlier answers or repeat rows no longer match. You can reopen the form and try again.";

/** A visit whose case reads a numeric Hidden Value. `score` reads `amount`
 * directly and through `mode`, and is declared first, so in Web Apps one
 * answer to `amount` evaluates it before `mode` settles and again after: the
 * first pass takes the branch with no `random()`, the second the one with.
 * `flagged` checks `code` with a pattern Java's backtracking takes
 * exponential time over on a long run of `a`. */
const doc: BlueprintDoc = buildDoc(
	{
		appId: "worker-history-replay",
		caseTypes: [
			{
				name: "patient",
				properties: [{ name: "score", label: "Score", data_type: "decimal" }],
			},
		],
		modules: [
			{
				uuid: testUuid("replay-visits"),
				name: "Visits",
				forms: [
					{
						uuid: form,
						name: "Score a visit",
						type: "survey",
						fields: [
							{
								uuid: score,
								kind: "hidden",
								id: "score",
								calculate: ifExpr(
									and(
										eq(formField(mode), literal("random")),
										eq(formField(amount), literal(5)),
									),
									{ kind: "call", fn: "random", args: [] },
									term(formField(amount)),
								),
							},
							{
								uuid: mode,
								kind: "hidden",
								id: "mode",
								calculate: ifExpr(
									eq(formField(amount), literal(5)),
									term(literal("random")),
									term(literal("fixed")),
								),
							},
							{ uuid: amount, kind: "int", id: "amount", label: "Amount" },
							{
								uuid: testUuid("replay-code"),
								kind: "text",
								id: "code",
								label: "Code",
							},
							{
								kind: "hidden",
								id: "flagged",
								calculate: ifExpr(
									matchesPattern(
										formField(testUuid("replay-code")),
										String.raw`^(a+)+\1!$`,
									),
									term(literal(1)),
									term(literal(0)),
								),
							},
							{
								kind: "int",
								id: "locked",
								label: "Locked amount",
								relevant: matchNone(),
							},
							{
								uuid: testUuid("replay-meter"),
								kind: "text",
								id: "meter",
								label: "Meter",
								relevant: matchNone(),
								androidApp: {
									kind: "open-app",
									action: "org.example.meter.READ",
									send: [],
									receive: [
										{ name: "reading", question: testUuid("replay-reading") },
									],
								},
							},
							{
								uuid: testUuid("replay-reading"),
								kind: "text",
								id: "reading",
								label: "Reading",
							},
						],
					},
				],
			},
		],
	},
	(draft) => {
		draft.forms[form].caseOperations = [
			{
				uuid: testUuid("replay-create"),
				id: "score_visit",
				action: "create",
				caseType: "patient",
				target: { kind: "new" },
				name: term(literal("Visit")),
				writes: [{ property: "score", value: term(formField(score)) }],
			},
		];
	},
);

const identity = (() => {
	const resolved = previewAsMe({ id: "replay-worker", name: "Worker" }, doc);
	if (!resolved) throw new Error("Expected the worker's Preview identity.");
	return resolved;
})();

/** What the signed opening of this survey holds: no records, no lookups,
 * and the worker it was opened for. */
const opening: FormOpeningProjection = {
	cases: { rows: [], indices: [] },
	lookup: { projectRevision: "0", definitions: [], rowsByTable: {} },
	choices: [],
	primaryCaseIds: [],
	datums: {},
	resolvedEntries: {},
	sessionData: {},
	workerIdentity: identity,
	complete: true,
};

async function recordEntry(
	device: PreviewDevice,
	drive: (controller: EngineController) => Promise<void>,
	entryDoc: BlueprintDoc = doc,
	entryForm = form,
): Promise<SubmissionMutation> {
	const store = createBlueprintDocStore();
	store.getState().load(entryDoc);
	store.getState().startTracking();
	const controller = new EngineController(
		new XPathRuntime({ workerFactory: createInProcessXPathWorkerFactory() }),
	);
	try {
		controller.setDocStore(store);
		controller.setPreviewDevice(device);
		controller.setPreviewIdentity(identity);
		expect(
			await controller.activateFormAsync(
				entryForm,
				undefined,
				{ rows: [], indices: [] },
				undefined,
				{
					appId: "worker-history-replay",
					boundCases: [],
					menuSelections: {},
					openedEntryKey: ENTRY,
				},
			),
		).toBe(true);
		await drive(controller);
		const checked = await controller.validateAllAsync();
		expect(checked.kind).toBe("valid");
		const submitted = await controller.computeSubmissionMutationAsync(
			{},
			ENTRY,
			checked,
		);
		if (!submitted?.mutation.operationAnswers?.workerHistory)
			throw new Error("The entry did not record the worker's history.");
		return submitted.mutation;
	} finally {
		controller.dispose();
		await controller.awaitSettled();
	}
}

function withHistory(
	mutation: SubmissionMutation,
	change: (history: FormWorkerHistory) => FormWorkerHistory,
): SubmissionMutation {
	const answers = mutation.operationAnswers;
	if (!answers?.workerHistory) throw new Error("Expected recorded history.");
	return {
		...mutation,
		operationAnswers: {
			...answers,
			workerHistory: change(answers.workerHistory),
		},
	};
}

function submitted(
	device: PreviewDevice,
	mutation: SubmissionMutation,
	entryDoc: BlueprintDoc = doc,
) {
	return buildCaseOperationProgramWithRuntime({
		blueprint: entryDoc,
		opening,
		mutation,
		projection: validateCaptureSubmissionProjection(mutation),
		identity,
		device,
	});
}

it("matches each recorded random() reading to the evaluation that ran it, past an earlier pass that read none", async () => {
	const mutation = await recordEntry(webAppsDevice(), async (controller) => {
		expect(await controller.setValueAtAsync("/data/amount", "5")).toBe(true);
	});
	const history = mutation.operationAnswers?.workerHistory;
	// The answer is the first action; its one reading is the second pass's.
	expect(history?.reads.filter(({ step }) => step === 1)).toEqual([
		expect.objectContaining({ path: "/data/score" }),
	]);
	const value = mutation.operationAnswers?.root.find(
		({ fieldUuid }) => fieldUuid === score,
	)?.value;
	expect(Number(value)).toBeGreaterThanOrEqual(0);
	expect(Number(value)).toBeLessThan(1);
	expect((await submitted(webAppsDevice(), mutation)).program).toBeDefined();
});

it.each([
	["a question that is never shown", [{ path: "/data/locked", value: "9" }]],
	["the Hidden Value itself", [{ path: "/data/score", value: "9" }]],
	[
		"an app result through a launcher that is never shown",
		[{ path: "/data/reading", value: "9", androidApp: "/data/meter" }],
	],
])(
	"refuses a recorded answer to %s, which the worker had no control to give",
	async (_name, answers) => {
		const mutation = await recordEntry(androidDevice(), async (controller) => {
			expect(await controller.setValueAtAsync("/data/amount", "3")).toBe(true);
		});
		expect((await submitted(androidDevice(), mutation)).program).toBeDefined();
		const forged = withHistory(mutation, (history) => ({
			...history,
			actions: [{ kind: "answers", answers }, ...history.actions],
			reads: history.reads.map((read) => ({ ...read, step: read.step + 1 })),
			widgetClocks: history.widgetClocks?.map((clock) => ({
				...clock,
				step: clock.step + 1,
			})),
		}));
		const refused = submitted(androidDevice(), forged);
		await expect(refused).rejects.toBeInstanceOf(
			CaptureSubmissionRejectedError,
		);
		await expect(refused).rejects.toThrow(UNREACHABLE);
	},
);

/* The transport packs a 12,000-action history in well under 64 KiB
 * (`formWorkerHistory.test.ts`); the replay must finish such a history well
 * within its limit, or a worker's long entry could never be submitted. */
it("replays a long entry's every recorded edit inside the verification limit", async () => {
	const mutation = await recordEntry(webAppsDevice(), async (controller) => {
		expect(await controller.setValueAtAsync("/data/amount", "3")).toBe(true);
	});
	const edits = 12_000;
	const long = withHistory(mutation, (history) => ({
		...history,
		actions: [
			...Array.from({ length: edits }, (_, index) => ({
				kind: "answers" as const,
				answers: [{ path: "/data/amount", value: String((index % 4) + 1) }],
			})),
			...history.actions,
		],
		reads: history.reads.map((read) => ({ ...read, step: read.step + edits })),
		widgetClocks: history.widgetClocks?.map((clock) => ({
			...clock,
			step: clock.step + edits,
		})),
	}));
	const started = performance.now();
	expect((await submitted(webAppsDevice(), long)).program).toBeDefined();
	expect(performance.now() - started).toBeLessThan(10_000);
}, 30_000);

/* The replay evaluates an answer's patterns in the evaluation worker. A
 * pattern that backtracks past the request's deadline must end there, with
 * its worker, rather than hold the server's request thread. */
it("ends a replay whose answer backtracks past the request deadline at that deadline", async () => {
	const mutation = await recordEntry(webAppsDevice(), async (controller) => {
		expect(await controller.setValueAtAsync("/data/amount", "3")).toBe(true);
	});
	const backtracking = withHistory(mutation, (history) => ({
		...history,
		actions: [
			{
				kind: "answers",
				answers: [{ path: "/data/code", value: `${"a".repeat(32)}b` }],
			},
			...history.actions,
		],
		reads: history.reads.map((read) => ({ ...read, step: read.step + 1 })),
		widgetClocks: history.widgetClocks?.map((clock) => ({
			...clock,
			step: clock.step + 1,
		})),
	}));
	const started = performance.now();
	await expect(
		withEvaluationDeadline(Date.now() + 1_000, () =>
			submitted(webAppsDevice(), backtracking),
		),
	).rejects.toBeInstanceOf(EvaluationDeadlineError);
	expect(performance.now() - started).toBeLessThan(5_000);
}, 30_000);

/* Rows a query generates inside each row the worker adds take their values
 * as each platform evaluates them; the replay rebuilds every nested row from
 * the recorded additions and holds a changed nested value. */
it.each([
	["Web Apps", webAppsDevice()],
	["Android", androidDevice()],
] as const)(
	"replays rows a query generates inside each row the worker added in %s",
	async (_platform, device) => {
		const nested = testUuid("replay-nested-form");
		const visits = testUuid("replay-nested-visits");
		const items = testUuid("replay-nested-items");
		const total = testUuid("replay-nested-total");
		const value = testUuid("replay-nested-value");
		const nestedDoc = buildDoc(
			{
				appId: "worker-history-nested",
				caseTypes: [
					{
						name: "patient",
						properties: [{ name: "visits", label: "Visits", data_type: "int" }],
					},
				],
				modules: [
					{
						name: "Visits",
						forms: [
							{
								uuid: nested,
								name: "Count items",
								type: "survey",
								fields: [
									{
										kind: "repeat",
										uuid: visits,
										id: "visits",
										repeat_mode: "user_controlled",
										children: [
											{ kind: "text", id: "note", label: "Note" },
											{
												kind: "repeat",
												uuid: items,
												id: "items",
												repeat_mode: "query_bound",
												placement: "count",
												data_source: { ids_query: term(literal("a b")) },
												children: [
													{
														kind: "hidden",
														uuid: value,
														id: "visits_so_far",
														calculate: term(formField(total)),
													},
												],
											},
										],
									},
									{
										kind: "hidden",
										uuid: total,
										id: "total",
										calculate: count(term(formField(visits))),
									},
								],
							},
						],
					},
				],
			},
			(draft) => {
				draft.forms[nested].caseOperations = [
					{
						uuid: testUuid("replay-nested-create"),
						id: "item_visit",
						action: "create",
						caseType: "patient",
						target: { kind: "new" },
						forEach: { repeat: items },
						name: term(literal("Item")),
						writes: [{ property: "visits", value: term(formField(value)) }],
					},
				];
			},
		);
		expect(runValidation(nestedDoc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		const mutation = await recordEntry(
			device,
			async (controller) => {
				for (let index = 0; index < 3; index++) {
					await controller.addRepeatAsync(visits);
					// Android moves to the new row's screen; Web Apps shows one page.
					expect(
						await controller.enterScreenAsync(`/data/visits[${index}]/note`),
					).toBe(device.platform === "android");
				}
			},
			nestedDoc,
			nested,
		);
		const rows = mutation.operationAnswers?.repeats.find(
			({ repeat }) => repeat === items,
		);
		expect(rows?.parentIterations).toEqual([0, 0, 1, 1, 2, 2]);
		expect(
			(await submitted(device, mutation, nestedDoc)).program,
		).toBeDefined();
		const changed: SubmissionMutation = {
			...mutation,
			operationAnswers: mutation.operationAnswers && {
				...mutation.operationAnswers,
				repeats: mutation.operationAnswers.repeats.map((scope) => ({
					...scope,
					iterations: scope.iterations.map((row, index) =>
						scope.repeat === items && index === 3
							? row.map((answer) =>
									answer.fieldUuid === value
										? { ...answer, value: "9" }
										: answer,
								)
							: row,
					),
				})),
			},
		};
		await expect(submitted(device, changed, nestedDoc)).rejects.toThrow(
			"This form’s earlier answers or calculated values no longer match.",
		);
	},
	30_000,
);
