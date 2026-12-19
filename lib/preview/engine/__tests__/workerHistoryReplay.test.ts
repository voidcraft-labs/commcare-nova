/** The submission's worker-history replay, run as the server runs it: the
 * production program builder hands the recorded history to the real
 * evaluation worker, which rebuilds the entry from the signed opening and
 * replays each recorded action within the allowance its length earns. Each
 * history here is recorded by the Preview controller a worker drives, then
 * submitted as recorded or with actions added. */
import { expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	type FieldSpec,
} from "@/lib/__tests__/docHelpers";
import { CaptureSubmissionRejectedError } from "@/lib/case-store/errors";
import {
	exportedBody,
	inputFor,
} from "@/lib/commcare/reader/__tests__/novaExport";
import { readHqApp } from "@/lib/commcare/reader/caseManagement/__tests__/heldReading";
import { runValidation } from "@/lib/commcare/validator/runner";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { createBlueprintDocStore } from "@/lib/doc/store";
import type { BlueprintDoc, Uuid } from "@/lib/domain";
import { unknownDeviceTimeZoneMessage } from "@/lib/domain/deviceTimeZone";
import {
	and,
	arith,
	count,
	dateCoerce,
	dateLiteral,
	eq,
	formatDate,
	formField,
	gt,
	ifExpr,
	literal,
	matchesPattern,
	matchNone,
	neq,
	now,
	term,
} from "@/lib/domain/expression";
import type { DeviceLocation } from "@/lib/domain/locationCapture";
import {
	caseChoicePositions,
	choiceWidgetAnswer,
} from "../../choiceWidgetAnswer";
import { evaluateInIsolatedDeviceZone } from "../../xpath/coreDays";
import { createInProcessXPathWorkerFactory } from "../../xpath/inProcessWorkerClient";
import {
	XPathRuntime,
	type XPathWorkerFactory,
} from "../../xpath/workerClient";
import { evaluateXPathWorkerRequest } from "../../xpath/workerRuntime";
import { validateCaptureSubmissionProjection } from "../captureSubmissionValidation";
import { buildCaseOperationProgramWithRuntime } from "../caseDataBindingHelpers";
import type { SubmissionMutation } from "../caseDataBindingTypes";
import { EngineController } from "../engineController";
import { buildEngineInput } from "../engineInput";
import { evaluateForm } from "../evaluateForm";
import {
	EvaluationDeadlineError,
	withEvaluationDeadline,
} from "../evaluationDeadline";
import { FormEngine } from "../formEngine";
import {
	type FormOpeningProjection,
	restoreOpeningCases,
} from "../formOpeningSnapshot";
import type { FormWorkerHistory } from "../formWorkerHistory";
import { previewAsMe } from "../identity";
import type { PreviewDevice } from "../previewDevice";
import {
	replayAllowedMs,
	submissionReplayAllowance,
} from "../submissionReplayLimit";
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
	workerFactory: XPathWorkerFactory = createInProcessXPathWorkerFactory(),
	locationFix?: DeviceLocation,
	entryOpening: FormOpeningProjection = opening,
): Promise<SubmissionMutation> {
	const store = createBlueprintDocStore();
	store.getState().load(entryDoc);
	store.getState().startTracking();
	const controller = new EngineController(
		new XPathRuntime({ workerFactory }),
		undefined,
		() => locationFix,
	);
	try {
		controller.setDocStore(store);
		controller.setPreviewDevice(device);
		controller.setPreviewIdentity(identity);
		expect(
			await controller.activateFormAsync(
				entryForm,
				undefined,
				restoreOpeningCases(entryOpening.cases),
				undefined,
				{
					appId: "worker-history-replay",
					boundCases: entryOpening.primaryCaseIds.map((caseId) => ({ caseId })),
					menuSelections: {},
					openedEntryKey: ENTRY,
				},
			),
		).toBe(true);
		await drive(controller);
		const checked = await controller.validateAllAsync();
		expect(checked.kind).toBe("valid");
		const submitted = await controller.computeSubmissionMutationAsync(
			entryOpening.primaryCaseIds.length
				? { caseIds: entryOpening.primaryCaseIds }
				: {},
			ENTRY,
			checked,
		);
		if (!submitted?.mutation.operationAnswers?.workerHistory)
			throw new Error("The entry did not record the worker's history.");
		/* The fix rides beside the mutation, as `FormScreen` sends it. */
		const fix = controller.submissionLocationFix(ENTRY);
		return fix === undefined
			? submitted.mutation
			: { ...submitted.mutation, locationFix: fix };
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
	viewerTimeZone?: string,
) {
	return buildCaseOperationProgramWithRuntime({
		blueprint: entryDoc,
		opening,
		mutation,
		projection: validateCaptureSubmissionProjection(mutation),
		identity,
		device,
		...(viewerTimeZone !== undefined && { viewerTimeZone }),
	});
}

/** Put one action into a recorded history at `index`, moving the readings and
 * widget clocks taken during later actions along with them. */
function insertAction(
	history: FormWorkerHistory,
	index: number,
	action: FormWorkerHistory["actions"][number],
): FormWorkerHistory {
	// A reading's step is the 1-based position of the action that took it.
	const moved = <T extends { step: number }>(entry: T): T =>
		entry.step > index ? { ...entry, step: entry.step + 1 } : entry;
	return {
		...history,
		actions: [
			...history.actions.slice(0, index),
			action,
			...history.actions.slice(index),
		],
		reads: history.reads.map(moved),
		widgetClocks: history.widgetClocks?.map(moved),
	};
}

/** Hold the next evaluation, or wait for a live repeat count after the
 * answer's choices have settled but before the controller publishes them. */
function heldWorker() {
	let next:
		| {
				readonly liveCount: boolean;
				readonly arrived: () => void;
				readonly release: Promise<void>;
		  }
		| undefined;
	const workerFactory: XPathWorkerFactory = () => {
		const worldCache: NonNullable<
			Parameters<typeof evaluateXPathWorkerRequest>[2]
		> = {};
		return createInProcessXPathWorkerFactory(async (request, tools) => {
			const held = next;
			if (
				held &&
				(!held.liveCount || request.instances.initializationContext)
			) {
				next = undefined;
				held.arrived();
				await held.release;
			}
			return evaluateXPathWorkerRequest(request, tools, worldCache);
		})();
	};
	return {
		workerFactory,
		hold(liveCount = false) {
			let arrived = () => {};
			let release = () => {};
			const reached = new Promise<void>((resolve) => {
				arrived = resolve;
			});
			const released = new Promise<void>((resolve) => {
				release = resolve;
			});
			next = { liveCount, arrived, release: released };
			return { reached, release };
		},
	};
}

const selected =
	"instance('casedb')/casedb/case[@case_id = instance('commcaresession')/session/data/case_id]";
const flags = `count(${selected}[@status = 'open']/flag)`;

function flagVisit(fields: FieldSpec[]) {
	return buildDoc({
		appId: "worker-history-replay",
		caseTypes: [
			{
				name: "patient",
				properties: [
					{ name: "flag", label: "Flag" },
					{ name: "score", label: "Score", data_type: "int" },
				],
			},
		],
		modules: [
			{
				name: "Visits",
				caseType: "patient",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						uuid: form,
						name: "Follow up",
						type: "followup",
						fields,
					},
				],
			},
		],
	});
}

const selectedOpening: FormOpeningProjection = {
	...opening,
	primaryCaseIds: ["patient-1"],
	sessionData: { case_id: "patient-1" },
	cases: {
		rows: [
			{
				case_id: "patient-1",
				app_id: "worker-history-replay",
				case_type: "patient",
				owner_id: identity.ownerId,
				status: "open",
				opened_on: null,
				modified_on: null,
				closed_on: null,
				case_name: "Ada",
				external_id: null,
				parent_case_id: null,
				properties: {},
			},
		],
		indices: [],
	},
};
const scoreField: FieldSpec = {
	uuid: score,
	kind: "hidden",
	id: "score",
	calculate: flags,
	caseWrite: { caseType: "patient", property: "score" },
};
const noteFields: FieldSpec[] = [
	scoreField,
	{ kind: "text", id: "note" },
	{
		kind: "text",
		id: "reason",
		relevant: `count(${selected}[flag = 'yes']) > 0`,
	},
	{
		uuid: amount,
		kind: "hidden",
		id: "after",
		calculate: `if(/data/note = 'Visited', ${flags}, 0)`,
	},
];

const twoPatients: FormOpeningProjection = {
	...selectedOpening,
	cases: {
		...selectedOpening.cases,
		rows: [
			...selectedOpening.cases.rows,
			{
				...selectedOpening.cases.rows[0],
				case_id: "patient-2",
				case_name: "Bea",
			},
		],
	},
};

function ambiguousWarningVisit(required = false) {
	const patients = "instance('casedb')/casedb/case[@case_type='patient']";
	return flagVisit([
		{
			kind: "text",
			id: "note",
			...(required && { required: "true()" }),
			validate: ". = 'Visited'",
			validate_msg: {
				parts: [
					{
						kind: "value",
						expression: `if(random() >= 0, string(${patients}[flag != 'yes']/@case_id), '')`,
					},
				],
			},
		},
		{
			...scoreField,
			calculate: `if(/data/note = 'Visited', count(${patients}/flag), 0)`,
		},
	]);
}

it("reads a required blank's custom warning on Android Next while showing the required message", async () => {
	const visit = ambiguousWarningVisit(true);
	expect(runValidation(visit, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	const device = androidDevice();
	const path = "/data/note";
	const engine = flagEngine(visit, device);
	expect(engine.validateScreen(path)).toBe(false);
	expect(engine.getState(path).errorMessage).toBe("This field is required");
	engine.setValue(path, "Visited");
	expect(engine.getState("/data/score").value).toBe("1");

	// With two patients the warning's text is ambiguous. Both case reads
	// still count when the worker corrects the answer and saves the visit.
	const mutation = await recordEntry(
		device,
		async (controller) => {
			expect((await controller.validateScreenAsync(path)).kind).toBe("invalid");
			expect(await controller.setValueAtAsync(path, "Visited")).toBe(true);
		},
		visit,
		form,
		undefined,
		undefined,
		twoPatients,
	);
	expect(
		mutation.operationAnswers?.root.find(({ fieldUuid }) => fieldUuid === score)
			?.value,
	).toBe("2");
	const replay = await buildCaseOperationProgramWithRuntime({
		blueprint: visit,
		opening: twoPatients,
		mutation,
		projection: validateCaptureSubmissionProjection(mutation),
		identity,
		device,
	});
	expect(replay.program).toBeDefined();
});

it("replays the device reads of an ambiguous warning after the worker corrects the answer", async () => {
	const visit = ambiguousWarningVisit();
	expect(runValidation(visit, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	const device = androidDevice();
	const mutation = await recordEntry(
		device,
		async (controller) => {
			expect(await controller.setValueAtAsync("/data/note", "No")).toBe(true);
			expect((await controller.validateAllAsync()).kind).toBe("invalid");
			expect(await controller.setValueAtAsync("/data/note", "Visited")).toBe(
				true,
			);
		},
		visit,
		form,
		undefined,
		undefined,
		twoPatients,
	);
	expect(
		mutation.operationAnswers?.root.find(({ fieldUuid }) => fieldUuid === score)
			?.value,
	).toBe("2");
	const replay = (submission: SubmissionMutation) =>
		buildCaseOperationProgramWithRuntime({
			blueprint: visit,
			opening: twoPatients,
			mutation: submission,
			projection: validateCaptureSubmissionProjection(submission),
			identity,
			device,
		});
	expect((await replay(mutation)).program).toBeDefined();
	const extraDraw = withHistory(mutation, (history) => ({
		...history,
		reads: history.reads.map((read) =>
			read.path === "/data/note"
				? { ...read, values: [...read.values, ...read.values] }
				: read,
		),
	}));
	await expect(replay(extraDraw)).rejects.toThrow(CALCULATED);
});

it("keeps the reads of an ambiguous warning only after Android Submit", async () => {
	const visit = ambiguousWarningVisit();
	const context = {
		identity,
		device: androidDevice(),
		cases: restoreOpeningCases(twoPatients.cases),
		lookup: { projectRevision: "0", definitions: [], rowsByTable: new Map() },
		captureEntry: true,
	};
	const input = (value?: string) => ({
		formUuid: form,
		caseIds: ["patient-1"],
		answers: value === undefined ? [] : [{ path: "note", value }],
	});
	const invalid = await evaluateForm(visit, input("No"), context);
	expect(invalid.valid).toBe(false);
	if (!invalid.entry) throw new Error("Missing App Test entry.");
	const edited = await evaluateForm(visit, input("Visited"), {
		...context,
		entry: JSON.parse(JSON.stringify(invalid.entry)),
	});
	expect(edited.valid).toBe(true);
	expect(edited.fields.find(({ path }) => path === "score")?.value).toBe("0");

	const submitted = await evaluateForm(visit, input(), {
		...context,
		entry: invalid.entry,
		submitEntry: true,
	});
	expect(submitted.valid).toBe(false);
	if (!submitted.entry) throw new Error("Missing App Test entry.");
	const corrected = await evaluateForm(visit, input("Visited"), {
		...context,
		entry: JSON.parse(JSON.stringify(submitted.entry)),
	});
	expect(corrected.valid).toBe(true);
	expect(corrected.fields.find(({ path }) => path === "score")?.value).toBe(
		"2",
	);
});

const review: FieldSpec = {
	kind: "text",
	id: "review",
	default_value: "'Ready'",
	validate: `count(${selected}[flag = 'yes']) = 0`,
	validate_msg: "Check the flag",
};

it("isolates the constraint beside an Android answer until Next in Preview, replay and App Test", async () => {
	const visit = flagVisit([
		{
			kind: "group",
			id: "visit",
			fieldList: true,
			children: [{ kind: "text", id: "note" }, review],
		},
		{ kind: "text", id: "finish" },
		{ ...scoreField, calculate: `if(/data/visit/note != '', ${flags}, -1)` },
	]);
	const device = androidDevice();
	const note = "/data/visit/note";
	const engine = flagEngine(visit, device);
	engine.setValue(note, "Visited");
	expect(engine.getState("/data/score").value).toBe("0");
	expect(engine.validateScreen("/data/visit")).toBe(true);
	engine.setValue(note, "Revised");
	expect(engine.getState("/data/score").value).toBe("1");

	const mutation = await recordEntry(
		device,
		async (controller) => {
			expect(await controller.setValueAtAsync(note, "Visited")).toBe(true);
			expect(controller.store.getState()[score]?.value).toBe("0");
			expect((await controller.validateScreenAsync("/data/visit")).kind).toBe(
				"valid",
			);
		},
		visit,
		form,
		undefined,
		undefined,
		selectedOpening,
	);
	expect(
		mutation.operationAnswers?.root.find(({ fieldUuid }) => fieldUuid === score)
			?.value,
	).toBe("0");
	const result = await buildCaseOperationProgramWithRuntime({
		blueprint: visit,
		opening: selectedOpening,
		mutation,
		projection: validateCaptureSubmissionProjection(mutation),
		identity,
		device,
	});
	expect(result.program).toBeDefined();

	const context = {
		identity,
		device,
		cases: restoreOpeningCases(selectedOpening.cases),
		lookup: { projectRevision: "0", definitions: [], rowsByTable: new Map() },
		captureEntry: true,
	};
	// Opening and editing in one turn also tests reuse of the same worker.
	const edited = await evaluateForm(
		visit,
		{
			formUuid: form,
			caseIds: ["patient-1"],
			answers: [{ path: "visit/note", value: "Visited" }],
		},
		context,
	);
	expect(
		edited.fields.find(({ path }) => path === "visit/review"),
	).toMatchObject({
		onCurrentPage: true,
		value: "Ready",
		valid: true,
	});
	expect(edited.fields.find(({ path }) => path === "score")?.value).toBe("0");
});

it("keeps a future question's case read out of an Android App Test until the worker reaches it", async () => {
	const visit = flagVisit([
		{ kind: "text", id: "note" },
		review,
		{ kind: "text", id: "finish", required: "true()" },
		{ ...scoreField, calculate: `if(/data/note != '', ${flags}, -1)` },
	]);
	const context = {
		identity,
		device: androidDevice(),
		cases: restoreOpeningCases(selectedOpening.cases),
		lookup: { projectRevision: "0", definitions: [], rowsByTable: new Map() },
		captureEntry: true,
	};
	const input = { formUuid: form, caseIds: ["patient-1"], answers: [] };
	const opened = await evaluateForm(visit, input, context);
	expect(opened.fields.find(({ path }) => path === "review")).toMatchObject({
		onCurrentPage: false,
		value: "Ready",
		valid: true,
	});
	// The report still includes validation on later pages.
	expect(opened.fields.find(({ path }) => path === "finish")?.valid).toBe(
		false,
	);
	const editNote = (previous: typeof opened, value: string) =>
		evaluateForm(
			visit,
			{ ...input, answers: [{ path: "note", value }] },
			{ ...context, entry: previous.entry },
		);
	const answered = await editNote(opened, "Visited");
	expect(answered.fields.find(({ path }) => path === "score")?.value).toBe("0");

	// Moving past the review actually checks its constraint. Back on the
	// first page, the same calculation now sees the blank node.
	const advanced = await evaluateForm(
		visit,
		{ ...input, screenPath: "/data/finish" },
		{ ...context, entry: answered.entry },
	);
	expect(advanced.presentation.currentScreenPath).toBe("/data/finish");
	const changed = await editNote(advanced, "Revised");
	expect(changed.fields.find(({ path }) => path === "score")?.value).toBe("1");
});

it("keeps Android's blank child across serialized App Test turns of the same entry", async () => {
	const visit = flagVisit(noteFields);
	const context = {
		identity,
		device: androidDevice(),
		cases: restoreOpeningCases(selectedOpening.cases),
		lookup: { projectRevision: "0", definitions: [], rowsByTable: new Map() },
		captureEntry: true,
	};
	const input = { formUuid: form, caseIds: ["patient-1"], answers: [] };
	const opened = await evaluateForm(visit, input, context);
	if (!opened.entry) throw new Error("Missing App Test entry.");
	const resumed = await evaluateForm(
		visit,
		{ ...input, answers: [{ path: "note", value: "Visited" }] },
		{ ...context, entry: JSON.parse(JSON.stringify(opened.entry)) },
	);
	expect(resumed.fields.find(({ path }) => path === "after")?.value).toBe("1");
	const fresh = await evaluateForm(visit, input, context);
	expect(fresh.fields.find(({ path }) => path === "score")?.value).toBe("0");
});

it.each(["opening", "between", "trailing", "blocked"])(
	"respects the %s Android invitation when App Test requests no rows",
	async (where) => {
		const title = (expression: string) => ({
			parts: [{ kind: "value" as const, expression }],
		});
		const warm = `count(${selected}[flag = 'yes'])`;
		const prompt: FieldSpec = {
			kind: "repeat",
			id: "visit",
			repeat_mode: "user_controlled",
			addFirstLabel: title(where === "opening" ? flags : warm),
			children: [{ kind: "text", id: "detail" }],
		};
		const fields: FieldSpec[] = [];
		if (where !== "opening")
			fields.push({
				kind: "text",
				id: "start",
				...(where === "blocked" && { required: "true()" }),
			});
		fields.push(prompt);
		const last = where === "trailing" || where === "blocked";
		if (!last)
			fields.push({
				kind: "text",
				id: "note",
				label: title(where === "opening" ? warm : flags),
			});
		const visit = flagVisit([...fields, scoreField]);
		const context = {
			identity,
			device: androidDevice(),
			cases: restoreOpeningCases(selectedOpening.cases),
			lookup: { projectRevision: "0", definitions: [], rowsByTable: new Map() },
			captureEntry: true,
		};
		const input = { formUuid: form, caseIds: ["patient-1"], answers: [] };
		const opened = await evaluateForm(visit, input, context);
		const caption = (result: typeof opened) =>
			result.entry?.checkpoint.state["/data/visit"].resolvedAddFirstLabel;
		expect(caption(opened)).toBe(where === "opening" ? "0" : undefined);
		const moved = await evaluateForm(
			visit,
			where === "between" ? { ...input, screenPath: "/data/note" } : input,
			{ ...context, entry: opened.entry, submitEntry: last },
		);
		expect(caption(moved)).toBe(where === "blocked" ? undefined : "0");
		if (where === "between")
			expect(moved.fields.find(({ path }) => path === "note")?.label).toBe("1");
	},
);

const flagChoice: FieldSpec = {
	kind: "single_select",
	id: "patient",
	label: "Patient",
	optionsSource: {
		kind: "query",
		rows: { kind: "cases", source: "casedb", where: [] },
		rowValue: term({ kind: "prop", property: "case_id" }),
		rowLabel: term({ kind: "prop", property: "case_name" }),
		rowSort: term({ kind: "restored-property", name: "flag" }),
	},
};

function flagEngine(visit: BlueprintDoc, device: PreviewDevice) {
	const input = buildEngineInput(visit, form, null);
	if (!input) throw new Error("The visit is missing.");
	return new FormEngine(
		input,
		"patient",
		undefined,
		identity,
		null,
		restoreOpeningCases(selectedOpening.cases),
		{ device, sessionData: selectedOpening.sessionData },
	);
}

it("draws the Web Apps question tree after adding, answering and removing a row", async () => {
	const visits = testUuid("web-flag-visits");
	const remaining = testUuid("web-flag-remaining");
	const visit = flagVisit([
		{
			kind: "text",
			id: "caption",
			label: {
				parts: [
					{ kind: "value", expression: `count(${selected}[flag = 'yes'])` },
				],
			},
		},
		{ kind: "text", id: "note" },
		{
			kind: "repeat",
			uuid: visits,
			id: "visit",
			repeat_mode: "user_controlled",
			children: [{ kind: "int", id: "seen", default_value: flags }],
		},
		{ ...scoreField, calculate: `if(/data/note = 'Visited', ${flags}, -1)` },
		{
			kind: "hidden",
			uuid: remaining,
			id: "remaining",
			calculate: `if(count(/data/visit) = 0, ${flags}, -1)`,
		},
	]);
	const device = webAppsDevice();
	const engine = flagEngine(visit, device);
	const seen = "/data/visit[0]/seen";
	expect(engine.addRepeat("/data/visit")).toBe(0);
	expect(engine.getState(seen).value).toBe("0");
	expect(engine.getState("/data/remaining").value).toBe("-1");
	engine.setValue("/data/note", "Visited");
	expect(engine.getState("/data/score").value).toBe("0");
	engine.removeRepeat("/data/visit", 0);
	expect(engine.getState("/data/remaining").value).toBe("0");
	await recordEntry(
		device,
		async (controller) => {
			await controller.addRepeatAsync(visits);
			expect(controller.store.getState()[seen]?.value).toBe("0");
			expect(controller.store.getState()[remaining]?.value).toBe("-1");
			expect(await controller.setValueAtAsync("/data/note", "Visited")).toBe(
				true,
			);
			expect(controller.store.getState()[score]?.value).toBe("0");
			expect(await controller.removeRepeatAsync(visits, 0)).toBe(true);
			expect(controller.store.getState()[remaining]?.value).toBe("0");
		},
		visit,
		form,
		undefined,
		undefined,
		selectedOpening,
	);
});

it.each([false, true])(
	"orders independent required and relevance checks on opening, edit and submission (required first: %s)",
	async (requiredFirst) => {
		const device = webAppsDevice();
		const expected = !requiredFirst;
		const fields = (guard: string) => {
			const required: FieldSpec = {
				kind: "text",
				id: "detail",
				required: `${guard}${flags} > 0`,
			};
			const relevant: FieldSpec = {
				kind: "text",
				id: "reason",
				relevant: `${guard}count(${selected}[flag = 'yes']) > 0`,
			};
			// The matching required condition shares the first result even
			// across a blank-creating read. A different action evaluates anew.
			const copy: FieldSpec = { ...required, id: "other_detail" };
			const shown: FieldSpec = {
				kind: "text",
				id: "shown",
				relevant: required.required,
			};
			return requiredFirst
				? [required, relevant, copy, shown]
				: [relevant, required, copy, shown];
		};
		const opened = flagEngine(flagVisit(fields("")), device);
		const check = () => {
			expect(opened.getState("/data/detail").required).toBe(expected);
			expect(opened.getState("/data/other_detail").required).toBe(expected);
			expect(opened.getState("/data/shown").visible).toBe(true);
		};
		check();
		opened.prepareSubmit();
		check();

		// Neither expression reads a case during the reload before this edit.
		const visit = flagVisit([
			{ kind: "text", id: "note" },
			...fields("/data/note = 'Visited' and "),
		]);
		const changed = await evaluateForm(
			visit,
			{
				formUuid: form,
				caseIds: ["patient-1"],
				answers: [{ path: "note", value: "Visited" }],
			},
			{
				identity,
				device,
				cases: restoreOpeningCases(selectedOpening.cases),
				lookup: {
					projectRevision: "0",
					definitions: [],
					rowsByTable: new Map(),
				},
				captureEntry: true,
			},
		);
		for (const id of ["detail", "other_detail"])
			expect(changed.fields.find(({ path }) => path === id)?.required).toBe(
				expected,
			);
		expect(changed.fields.find(({ path }) => path === "shown")?.visible).toBe(
			true,
		);
	},
);

it.each([
	["Web Apps", webAppsDevice(), "1"],
	["Android", androidDevice(), "0"],
] as const)(
	"uses the loaded form's bind order on %s",
	(_, device, expected) => {
		const engine = flagEngine(flagVisit(noteFields), device);
		expect(engine.getState("/data/score").value).toBe(expected);
		engine.setValue("/data/note", "Visited");
		expect(engine.getState("/data/score").value).toBe(expected);
		expect(engine.getState("/data/after").value).toBe("1");
	},
);

it("shares an identical case calculation before an intervening calculation reads a flag", async () => {
	const device = webAppsDevice();
	const copy = testUuid("web-flag-copy");
	const calculate = `if(/data/note = 'Visited', ${flags}, -1)`;
	const visit = flagVisit([
		{ kind: "text", id: "note" },
		{ ...scoreField, calculate },
		{
			kind: "hidden",
			id: "matching",
			calculate: `if(/data/note = 'Visited', count(${selected}[flag = 'yes']), 0)`,
		},
		{ kind: "hidden", uuid: copy, id: "copy", calculate },
	]);
	const engine = flagEngine(visit, device);
	engine.setValue("/data/note", "Visited");
	expect(engine.getState("/data/score").value).toBe("0");
	expect(engine.getState("/data/copy").value).toBe("0");
	await recordEntry(
		device,
		async (controller) => {
			expect(await controller.setValueAtAsync("/data/note", "Visited")).toBe(
				true,
			);
			expect(controller.store.getState()[score]?.value).toBe("0");
			expect(controller.store.getState()[copy]?.value).toBe("0");
		},
		visit,
		form,
		undefined,
		undefined,
		selectedOpening,
	);
});

it("keeps shared conditions per repeat row and self reads per answer", () => {
	const visit = flagVisit([
		{
			kind: "repeat",
			id: "visit",
			repeat_mode: "user_controlled",
			children: [
				{ kind: "text", id: "note", required: "string-length(.) > 0" },
				{ kind: "text", id: "other", required: "string-length(.) > 0" },
				{ kind: "text", id: "first", required: "/data/visit/note = 'Visited'" },
				{
					kind: "text",
					id: "second",
					required: "/data/visit/note = 'Visited'",
				},
			],
		},
	]);
	const engine = flagEngine(visit, webAppsDevice());
	engine.addRepeat("/data/visit");
	engine.addRepeat("/data/visit");
	engine.setValue("/data/visit[1]/note", "Visited");
	engine.prepareSubmit();
	for (const id of ["note", "first", "second"]) {
		expect(engine.getState(`/data/visit[0]/${id}`).required).toBe(false);
		expect(engine.getState(`/data/visit[1]/${id}`).required).toBe(true);
	}
	expect(engine.getState("/data/visit[1]/other").required).toBe(false);
});

it("applies a new row's shared condition to its form-level target too", () => {
	const required = `${flags} > 0`;
	const visit = flagVisit([
		{ kind: "text", id: "detail", required },
		{
			kind: "text",
			id: "reason",
			relevant: `count(${selected}[flag = 'yes']) > 0`,
		},
		{
			kind: "repeat",
			id: "visit",
			repeat_mode: "user_controlled",
			children: [{ kind: "text", id: "note", required }],
		},
	]);
	const engine = flagEngine(visit, webAppsDevice());
	expect(engine.getState("/data/detail").required).toBe(false);
	// The reload reads the missing property after the first check. Inserting
	// the row then triggers the whole shared condition in that same request.
	engine.addRepeat("/data/visit");
	expect(engine.getState("/data/detail").required).toBe(true);
	expect(engine.getState("/data/visit[0]/note").required).toBe(true);
	engine.prepareSubmit();
	expect(engine.getState("/data/detail").required).toBe(false);
	expect(engine.getState("/data/visit[0]/note").required).toBe(false);
});

it.each(["random()", "string-length(uuid(4))"])(
	"keeps calculations containing %s independent even on the other branch",
	(draw) => {
		// Core excludes the function when comparing expressions. Selecting
		// the other branch makes the two evaluations observable without a draw.
		const calculate = `if(/data/note = 'Draw', ${draw}, ${flags})`;
		const visit = flagVisit([
			{ kind: "text", id: "note" },
			{ kind: "hidden", id: "before", calculate },
			{
				kind: "hidden",
				id: "matching",
				calculate: `count(${selected}[flag = 'yes'])`,
			},
			{ kind: "hidden", id: "after", calculate },
		]);
		const engine = flagEngine(visit, webAppsDevice());
		expect(engine.getState("/data/before").value).toBe("0");
		expect(engine.getState("/data/after").value).toBe("1");
	},
);

it.each(["constraint", "label", "choice list"])(
	"reads a Web Apps %s at the right time on answer and submit",
	async (kind) => {
		const read = `count(${selected}[flag = 'yes'])`;
		const visit = flagVisit([
			{
				kind: "text",
				id: "note",
				...(kind === "constraint" && {
					validate: `${read} = 0`,
					validate_msg: "Check the flag",
				}),
				...(kind === "label" && {
					label: { parts: [{ kind: "value" as const, expression: read }] },
				}),
			},
			...(kind === "choice list" ? [flagChoice] : []),
			{ ...scoreField, calculate: `if(/data/note = 'Visited', ${flags}, 0)` },
		]);
		const device = webAppsDevice();
		// The submitted answer's constraint is checked before it triggers
		// score. All three reads follow score on the separate submit request.
		const onAnswer = kind === "constraint" ? "1" : "0";
		const engine = flagEngine(visit, device);
		engine.setValue("/data/note", "Visited");
		expect(engine.getState("/data/score").value).toBe(onAnswer);
		engine.prepareSubmit();
		expect(engine.getState("/data/score").value).toBe("0");
		const mutation = await recordEntry(
			device,
			async (controller) => {
				expect(await controller.setValueAtAsync("/data/note", "Visited")).toBe(
					true,
				);
				expect(controller.store.getState()[score]?.value).toBe(onAnswer);
			},
			visit,
			form,
			undefined,
			undefined,
			selectedOpening,
		);
		expect(
			mutation.operationAnswers?.root.find(
				({ fieldUuid }) => fieldUuid === score,
			)?.value,
		).toBe("0");
		const result = await buildCaseOperationProgramWithRuntime({
			blueprint: visit,
			opening: selectedOpening,
			mutation,
			projection: validateCaptureSubmissionProjection(mutation),
			identity,
			device,
		});
		expect(result.program).toBeDefined();
	},
);

it.each([
	["visible choice", "1"],
	["irrelevant choice", "0"],
	["revealed choice", "1"],
	["unvisited label", "0"],
	["visited label", "1"],
] as const)(
	"replays the case reads of an Android %s before a later calculation",
	async (scenario, expected) => {
		const note: FieldSpec = { kind: "text", id: "note" };
		const caption: FieldSpec = {
			kind: "text",
			id: "caption",
			label: {
				parts: [
					{ kind: "value", expression: `count(${selected}[flag = 'yes'])` },
				],
			},
		};
		const controls: FieldSpec[] = [];
		if (scenario === "visible choice") controls.push(flagChoice);
		if (scenario === "irrelevant choice")
			controls.push({ ...flagChoice, relevant: "false()" });
		if (scenario === "revealed choice")
			controls.push({
				kind: "group",
				id: "visit",
				fieldList: true,
				children: [
					{ kind: "text", id: "show" },
					{ ...flagChoice, relevant: "/data/visit/show = 'yes'" },
				],
			});
		controls.push(note);
		if (scenario === "unvisited label" || scenario === "visited label")
			controls.push(caption);
		const visit = flagVisit([
			...controls,
			{ ...scoreField, calculate: `if(/data/note = 'Visited', ${flags}, 0)` },
		]);
		const device = androidDevice();
		const mutation = await recordEntry(
			device,
			async (controller) => {
				if (scenario === "revealed choice")
					expect(
						await controller.setValueAtAsync("/data/visit/show", "yes"),
					).toBe(true);
				if (scenario === "visited label")
					expect(await controller.enterScreenAsync("/data/caption")).toBe(true);
				expect(await controller.enterScreenAsync("/data/note")).toBe(true);
				expect(await controller.setValueAtAsync("/data/note", "Visited")).toBe(
					true,
				);
			},
			visit,
			form,
			undefined,
			undefined,
			selectedOpening,
		);
		expect(
			mutation.operationAnswers?.root.find(
				({ fieldUuid }) => fieldUuid === score,
			)?.value,
		).toBe(expected);
		const result = await buildCaseOperationProgramWithRuntime({
			blueprint: visit,
			opening: selectedOpening,
			mutation,
			projection: validateCaptureSubmissionProjection(mutation),
			identity,
			device,
		});
		expect(result.program).toBeDefined();
	},
);

it.each([
	["group header", "1"],
	["repeat header", "1"],
	["first invitation", "1"],
	["before the next question", "1"],
	["later invitation", "1"],
	["unopened invitation", "0"],
] as const)(
	"replays the displayed Android %s without reading other captions",
	async (scenario, expected) => {
		const container = testUuid("caption-container");
		const caption = {
			parts: [
				{
					kind: "value" as const,
					expression: `count(${selected}[flag = 'yes'])`,
				},
			],
		};
		const children: FieldSpec[] = [{ kind: "text", id: "detail" }];
		const group = scenario === "group header";
		const header = group || scenario === "repeat header";
		const beforeQuestion = scenario === "before the next question";
		const field: FieldSpec = group
			? {
					kind: "group",
					uuid: container,
					id: "visit",
					label: caption,
					children,
				}
			: {
					kind: "repeat",
					uuid: container,
					id: "visit",
					repeat_mode: "user_controlled",
					label: header ? caption : "Visit",
					addFirstLabel: beforeQuestion
						? { parts: [{ kind: "value", expression: flags }] }
						: scenario === "first invitation"
							? caption
							: { parts: [{ kind: "text", text: "First" }] },
					addLabel: caption,
					children,
				};
		const visit = flagVisit([
			field,
			{ kind: "text", id: "note", ...(beforeQuestion && { label: caption }) },
			{ ...scoreField, calculate: `if(/data/note = 'Visited', ${flags}, 0)` },
		]);
		const device = androidDevice();
		const mutation = await recordEntry(
			device,
			async (controller) => {
				const present = async () => {
					const [point] = controller.repeatPromptPoints();
					expect(
						await controller.presentRepeatPromptAsync(point, () => false),
					).toBe(false);
					expect(
						await controller.presentRepeatPromptAsync(point, () => true),
					).toBe(true);
				};
				if (!group) {
					if (!header) await present();
					if (scenario !== "first invitation" && !beforeQuestion) {
						await controller.addRepeatAsync(container);
						expect(
							await controller.enterScreenAsync("/data/visit[0]/detail"),
						).toBe(true);
						if (scenario === "later invitation") await present();
					}
				}
				const state = controller.store.getState()[container];
				if (header) expect(state.resolvedLabel).toBe("0");
				if (scenario === "first invitation" || beforeQuestion)
					expect(state.resolvedAddFirstLabel).toBe("0");
				if (scenario === "later invitation")
					expect(state.resolvedAddLabel).toBe("0");
				expect(await controller.enterScreenAsync("/data/note")).toBe(true);
				expect(await controller.setValueAtAsync("/data/note", "Visited")).toBe(
					true,
				);
			},
			visit,
			form,
			undefined,
			undefined,
			selectedOpening,
		);
		expect(
			mutation.operationAnswers?.workerHistory?.actions.filter(
				({ kind }) => kind === "repeat-prompt-opened",
			),
		).toHaveLength(header ? 0 : scenario === "later invitation" ? 2 : 1);
		expect(
			mutation.operationAnswers?.root.find(
				({ fieldUuid }) => fieldUuid === score,
			)?.value,
		).toBe(expected);
		const result = await buildCaseOperationProgramWithRuntime({
			blueprint: visit,
			opening: selectedOpening,
			mutation,
			projection: validateCaptureSubmissionProjection(mutation),
			identity,
			device,
		});
		expect(result.program).toBeDefined();
	},
);

it.each([
	["own label", "0"],
	["later label", "0"],
	["earlier label", "1"],
	["group caption", "1"],
	["revealed label", "0"],
	["new row's label", "0"],
] as const)(
	"prepares Android app inputs in control order beside a missing-flag read in the %s",
	async (where, expected) => {
		const caption = {
			parts: [
				{
					kind: "value" as const,
					expression: `count(${selected}[flag = 'yes'])`,
				},
			],
		};
		const revealed = where === "revealed label";
		const row = where === "new row's label";
		const meter: FieldSpec = {
			kind: "text",
			id: "meter",
			label: where === "own label" || revealed || row ? caption : "Meter",
			...(revealed && { relevant: "/data/check/gate = 'yes'" }),
			androidApp: {
				kind: "open-app",
				action: "org.example.meter.READ",
				send: [{ name: "flags", value: flags }],
				receive: [],
			},
		};
		const note: FieldSpec = { kind: "text", id: "note", label: caption };
		const children: FieldSpec[] = row
			? [
					{ kind: "int", id: "gate" },
					{
						kind: "repeat",
						id: "rows",
						repeat_mode: "count_bound",
						repeat_count: "/data/check/gate",
						children: [meter],
					},
				]
			: [meter];
		if (where === "earlier label") children.unshift(note);
		if (where === "later label") children.push(note);
		if (revealed) children.unshift({ kind: "text", id: "gate" });
		const single = where === "own label";
		const built = flagVisit([
			single
				? meter
				: {
						kind: "group",
						id: "check",
						fieldList: true,
						label: where === "group caption" ? caption : "Check",
						children,
					},
			scoreField,
		]);
		const visit = editDoc(built, (doc) => {
			doc.appSettings = { ...doc.appSettings, runsOnlyOn: "android" };
		});
		const device = androidDevice();
		const path = single
			? "/data/meter"
			: row
				? "/data/check/rows[0]/meter"
				: "/data/check/meter";
		const engine = flagEngine(visit, device);
		if (revealed || row) engine.setValue("/data/check/gate", row ? "1" : "yes");
		expect(engine.openAndroidApp(path)?.parameters.get("flags")).toBe(expected);
		if (single || revealed || row)
			expect(engine.getState(path).resolvedLabel).toBe("0");
		await recordEntry(
			device,
			async (controller) => {
				if (revealed || row)
					expect(
						await controller.setValueAtAsync(
							"/data/check/gate",
							row ? "1" : "yes",
						),
					).toBe(true);
				const launch = await controller.openAndroidApp(
					ENTRY,
					path,
					new AbortController().signal,
				);
				expect(launch?.parameters.get("flags")).toBe(expected);
			},
			visit,
			form,
			undefined,
			undefined,
			selectedOpening,
		);
	},
);

// buildDoc resolves each send expression in place against its own menu.
function flagMeter(): FieldSpec {
	return {
		kind: "text",
		id: "meter",
		androidApp: {
			kind: "open-app",
			action: "org.example.meter.READ",
			send: [{ name: "flags", value: flags }],
			receive: [],
		},
	};
}

async function checkAndroidFieldList(
	children: FieldSpec[],
	expected: string,
	edit = false,
) {
	const built = flagVisit([
		{ kind: "group", id: "check", fieldList: true, children },
		scoreField,
	]);
	const visit = editDoc(built, (doc) => {
		doc.appSettings = { ...doc.appSettings, runsOnlyOn: "android" };
	});
	const device = androidDevice();
	const path = "/data/check/meter";
	const engine = flagEngine(visit, device);
	if (edit) {
		expect(engine.openAndroidApp(path)?.parameters.get("flags")).toBe("0");
		engine.setValue("/data/check/gate", "yes");
	}
	expect(engine.openAndroidApp(path)?.parameters.get("flags")).toBe(expected);
	await recordEntry(
		device,
		async (controller) => {
			if (edit)
				expect(
					await controller.setValueAtAsync("/data/check/gate", "yes"),
				).toBe(true);
			const launch = await controller.openAndroidApp(
				ENTRY,
				path,
				new AbortController().signal,
			);
			expect(launch?.parameters.get("flags")).toBe(expected);
		},
		visit,
		form,
		undefined,
		undefined,
		selectedOpening,
	);
}

it.each([
	["first", "1"],
	["matching", "1"],
	["after a missing hint", "0"],
	["after a mismatch", "0"],
	["only visible question", "0"],
] as const)(
	"checks shared Android hints before intents (%s)",
	async (where, expected) => {
		const hint = {
			parts: [
				{
					kind: "value" as const,
					expression: `count(${selected}[flag = 'yes'])`,
				},
			],
		};
		const meter = {
			...flagMeter(),
			hint: where === "first" || where === "only visible question" ? hint : "0",
		};
		const prompts: FieldSpec[] = [meter];
		if (where === "after a missing hint" || where === "after a mismatch")
			prompts.push({
				kind: "text",
				id: "middle",
				...(where === "after a mismatch" && { hint: "Different" }),
			});
		prompts.push({
			kind: "text",
			id: "last",
			hint: where === "first" ? "0" : hint,
			...(where === "only visible question" && { relevant: "false()" }),
		});
		await checkAndroidFieldList(prompts, expected);
	},
);

it.each([
	["surviving question", "1"],
	["newly revealed question", "0"],
	["removed question", "0"],
	["another app", "0"],
	["unchanged earlier question with a new hint", "0"],
	["unchanged choice title", "1"],
	["changed choice title", "0"],
] as const)(
	"compares the previous Android prompts on edit (%s)",
	async (where, expected) => {
		const gate = testUuid("flag-check-gate");
		const yes = "/data/check/gate = 'yes'";
		const label = {
			parts: [
				{
					kind: "value" as const,
					expression: `if(${yes}, count(${selected}[flag = 'yes']), 0)`,
				},
			],
		};
		const question: FieldSpec = {
			kind: "text",
			id: "later",
			...(where === "unchanged earlier question with a new hint"
				? { hint: label }
				: { label }),
			...(where === "newly revealed question" && { relevant: yes }),
			...(where === "removed question" && { relevant: `not(${yes})` }),
			...(where === "another app" && { androidApp: flagMeter().androidApp }),
		};
		const choice: FieldSpec = {
			kind: "single_select",
			id: "patient",
			label:
				where === "changed choice title"
					? { parts: [{ kind: "field-ref", uuid: gate }] }
					: "Patient",
			optionsSource: {
				kind: "query",
				rows: {
					kind: "cases",
					source: "casedb",
					where: [eq(formField(gate), literal("yes"))],
				},
				rowValue: term({ kind: "prop", property: "case_id" }),
				rowLabel: term({ kind: "prop", property: "case_name" }),
				rowSort: term({ kind: "restored-property", name: "flag" }),
			},
		};
		const prompts: FieldSpec[] = [{ kind: "text", id: "gate", uuid: gate }];
		if (where === "unchanged earlier question with a new hint")
			prompts.push(question, flagMeter());
		else if (
			where === "changed choice title" ||
			where === "unchanged choice title"
		)
			prompts.push(flagMeter(), choice);
		else prompts.push(flagMeter(), question);
		await checkAndroidFieldList(prompts, expected, true);
	},
);

it("preserves a drawn Android section on mount and Next, then redraws after a real return", async () => {
	const first = testUuid("flag-section-first");
	const second = testUuid("flag-section-second");
	const head = testUuid("flag-section-head");
	const title = (expression: string) => ({
		parts: [{ kind: "value" as const, expression }],
	});
	const visit = flagVisit([
		{
			kind: "section",
			uuid: first,
			id: "check",
			children: [
				{ kind: "text", uuid: head, id: "head", label: title(flags) },
				{
					kind: "text",
					id: "next",
					label: title(`count(${selected}[flag = 'yes'])`),
				},
				scoreField,
			],
		},
		{
			kind: "section",
			uuid: second,
			id: "details",
			children: [{ kind: "text", id: "note" }],
		},
	]);
	const device = androidDevice();
	const engine = flagEngine(visit, device);
	const header = () => engine.getState("/data/check/head").resolvedLabel;
	expect(header()).toBe("0");
	engine.enterSection(first);
	engine.enterScreen("/data/check");
	expect(header()).toBe("0");
	engine.enterSection(second);
	engine.enterSection(first);
	expect(header()).toBe("1");
	await recordEntry(
		device,
		async (controller) => {
			const label = () => controller.store.getState()[head]?.resolvedLabel;
			expect(label()).toBe("0");
			expect(await controller.enterSectionAsync(first)).toBe(true);
			expect(await controller.enterSectionAsync(first)).toBe(true);
			expect(label()).toBe("0");
			expect(await controller.enterSectionAsync(second)).toBe(true);
			expect(await controller.enterSectionAsync(first)).toBe(true);
			expect(label()).toBe("1");
		},
		visit,
		form,
		undefined,
		undefined,
		selectedOpening,
	);
});

it("adds the first Android row before the following app question reads a missing flag", async () => {
	const built = flagVisit([
		{
			kind: "repeat",
			id: "visit",
			repeat_mode: "user_controlled",
			children: [{ kind: "int", id: "seen", default_value: flags }],
		},
		{
			kind: "text",
			id: "meter",
			androidApp: {
				kind: "open-app",
				action: "org.example.meter.READ",
				send: [{ name: "flagged", value: `count(${selected}[flag = 'yes'])` }],
				receive: [],
			},
		},
	]);
	const visit = editDoc(built, (doc) => {
		doc.appSettings = { ...doc.appSettings, runsOnlyOn: "android" };
	});
	const device = androidDevice();
	const cases = restoreOpeningCases(selectedOpening.cases);
	const added = await evaluateForm(
		visit,
		{
			formUuid: form,
			caseIds: ["patient-1"],
			answers: [],
			repeats: [{ path: "visit", count: 1 }],
		},
		{
			identity,
			device,
			cases,
			lookup: { projectRevision: "0", definitions: [], rowsByTable: new Map() },
			captureEntry: true,
		},
	);
	const seen = added.fields.find(({ path }) => path === "visit[0]/seen");
	expect(seen).toMatchObject({
		visible: true,
		onCurrentPage: true,
		value: "0",
	});

	// Declining the invitation draws the meter and caches a blank flag.
	// Starting over must discard both the prepared inputs and that blank.
	const engine = flagEngine(visit, device);
	const meter = "/data/meter";
	engine.enterScreen(meter);
	expect(engine.openAndroidApp(meter)?.parameters.get("flagged")).toBe("0");
	engine.reset();
	expect(engine.openAndroidApp(meter)).toBeUndefined();
	expect(engine.addRepeat("/data/visit")).toBe(0);
	expect(engine.getState("/data/visit[0]/seen").value).toBe("0");
});

it.each(["read", "cancel", "skip", "unvisited"])(
	"replays Android widget case reads with a %s interaction",
	async (action) => {
		const meter: FieldSpec = {
			kind: "text",
			id: "meter",
			androidApp: {
				kind: "open-app",
				action: "org.example.meter.READ",
				send: [{ name: "flagged", value: `count(${selected}[flag = 'yes'])` }],
				receive: [{ name: "reading", question: amount }],
			},
		};
		const reading: FieldSpec = { kind: "text", uuid: amount, id: "reading" };
		const visit = flagVisit([
			...(action === "unvisited" ? [reading, meter] : [meter, reading]),
			{ ...scoreField, calculate: `if(/data/reading != '', ${flags}, 0)` },
		]);
		const device = androidDevice();
		const mutation = await recordEntry(
			device,
			async (controller) => {
				const path = "/data/meter";
				if (action === "read" || action === "cancel") {
					const launch = await controller.openAndroidApp(
						ENTRY,
						path,
						new AbortController().signal,
					);
					if (!launch) throw new Error("The meter did not open.");
					expect(launch.parameters.get("flagged")).toBe("0");
					if (action === "read") {
						expect(
							await controller.commitAndroidAppResult(
								ENTRY,
								path,
								launch.signature,
								{ extras: new Map([["reading", { value: "4" }]]) },
								new Map(),
								() => {},
							),
						).toBe(true);
						return;
					}
				}
				if (action !== "unvisited")
					expect(await controller.enterScreenAsync("/data/reading")).toBe(true);
				expect(await controller.setValueAtAsync("/data/reading", "4")).toBe(
					true,
				);
			},
			visit,
			form,
			undefined,
			undefined,
			selectedOpening,
		);
		expect(
			mutation.operationAnswers?.root.find(
				({ fieldUuid }) => fieldUuid === score,
			)?.value,
		).toBe(action === "unvisited" ? "0" : "1");
		const result = await buildCaseOperationProgramWithRuntime({
			blueprint: visit,
			opening: selectedOpening,
			mutation,
			projection: validateCaptureSubmissionProjection(mutation),
			identity,
			device,
		});
		expect(result.program).toBeDefined();
	},
);

// Inserting the repeat triggers both targets of an identical calculation.
// Android keeps that result. A distinct calculation in the new row leaves
// the root alone. On Web Apps the stored form runs the display condition
// before either calculation, including on reload.
it.each([
	["Web Apps", webAppsDevice(), flags, "1", "1"],
	["Android", androidDevice(), flags, "1", "1"],
	["Web Apps", webAppsDevice(), `${flags} + 0`, "1", "1"],
	["Android", androidDevice(), `${flags} + 0`, "0", "1"],
] as const)(
	"replays a blank case read at the same request boundary on %s with row calculation %#",
	async (_, device, calculate, rootValue, rowValue) => {
		const visits = testUuid("replay-flag-visits");
		const rowCount = testUuid("replay-flag-row-count");
		const visit = flagVisit([
			...noteFields,
			{
				uuid: visits,
				kind: "repeat",
				id: "visits",
				repeat_mode: "user_controlled",
				children: [
					{ kind: "text", id: "details" },
					{
						uuid: rowCount,
						kind: "hidden",
						id: "seen",
						calculate,
					},
				],
			},
		]);
		const mutation = await recordEntry(
			device,
			async (controller) => {
				expect(await controller.setValueAtAsync("/data/note", "Visited")).toBe(
					true,
				);
				await controller.addRepeatAsync(visits);
				if (device.platform === "android")
					expect(
						await controller.enterScreenAsync("/data/visits[0]/details"),
					).toBe(true);
			},
			visit,
			form,
			undefined,
			undefined,
			selectedOpening,
		);
		const answers = mutation.operationAnswers?.root;
		expect(answers?.find(({ fieldUuid }) => fieldUuid === score)?.value).toBe(
			rootValue,
		);
		expect(answers?.find(({ fieldUuid }) => fieldUuid === amount)?.value).toBe(
			"1",
		);
		const added = mutation.operationAnswers?.repeats.find(
			({ repeat }) => repeat === visits,
		);
		expect(
			added?.iterations[0]?.find(({ fieldUuid }) => fieldUuid === rowCount)
				?.value,
		).toBe(rowValue);
		const result = await buildCaseOperationProgramWithRuntime({
			blueprint: visit,
			opening: selectedOpening,
			mutation,
			projection: validateCaptureSubmissionProjection(mutation),
			identity,
			device,
		});
		expect(result.program).toBeDefined();
	},
);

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

/* Core runs an answer's cascade once, in dependency order, and Formplayer
 * loads the form again for every request, running each calculation once more
 * before the request's change; the device runs nothing an answer does not
 * reach. `proof/native/core/BranchEvaluationRuntimeTest.java`
 * (`aCascadeRunsEachCalculationOnceInDependencyOrder`) holds Core to both on
 * this form's calculations. */
it.each([
	["Android", androidDevice(), [1]],
	["Web Apps", webAppsDevice(), [1, 2]],
] as const)(
	"draws random() where %s evaluates the score: once for its answer, and again for an unrelated one only in Web Apps",
	async (_platform, device, steps) => {
		const mutation = await recordEntry(device, async (controller) => {
			expect(await controller.setValueAtAsync("/data/amount", "5")).toBe(true);
			expect(await controller.setValueAtAsync("/data/code", "unrelated")).toBe(
				true,
			);
		});
		const reads = mutation.operationAnswers?.workerHistory?.reads ?? [];
		expect(
			reads
				.filter(({ step }) => step <= 2)
				.map(({ step, path }) => ({ step, path })),
		).toEqual(steps.map((step) => ({ step, path: "/data/score" })));
		expect((await submitted(device, mutation)).program).toBeDefined();
	},
);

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

const CALCULATED =
	"This form’s earlier answers or calculated values no longer match. You can reopen the form and try again.";

/** A household: rows the worker adds, each with rows of its own, rows a
 * query fills, and a Hidden Value counting the worker's rows. */
const pagedForm = testUuid("replay-paged-form");
const pagedRows = testUuid("replay-paged-rows");
const pagedScore = testUuid("replay-paged-score");
const householdOperation = (formUuid: Uuid, score: Uuid) => ({
	uuid: testUuid(`replay-household-create-${formUuid}`),
	id: "household_visit",
	action: "create" as const,
	caseType: "patient",
	target: { kind: "new" as const },
	name: term(literal("Household")),
	writes: [{ property: "score", value: term(formField(score)) }],
});
const householdCaseTypes = [
	{
		name: "patient",
		properties: [{ name: "score", label: "Score", data_type: "int" as const }],
	},
];
const generatedRows = (uuid: Uuid) => ({
	kind: "repeat" as const,
	uuid,
	id: "generated",
	repeat_mode: "query_bound" as const,
	placement: "count" as const,
	data_source: { ids_query: term(literal("a b")) },
	children: [{ kind: "text" as const, id: "slot", label: "Slot" }],
});
const pagedDoc = buildDoc(
	{
		appId: "worker-history-paged",
		caseTypes: householdCaseTypes,
		modules: [
			{
				name: "Visits",
				forms: [
					{
						uuid: pagedForm,
						name: "Household",
						type: "survey",
						fields: [
							{
								kind: "repeat",
								uuid: pagedRows,
								id: "rows",
								repeat_mode: "user_controlled",
								children: [
									{ kind: "text", id: "note", label: "Note" },
									{
										kind: "repeat",
										uuid: testUuid("replay-paged-inner"),
										id: "inner",
										repeat_mode: "user_controlled",
										children: [{ kind: "text", id: "item", label: "Item" }],
									},
								],
							},
							generatedRows(testUuid("replay-paged-generated")),
							{
								uuid: pagedScore,
								kind: "hidden",
								id: "score",
								calculate: count(term(formField(pagedRows))),
							},
						],
					},
				],
			},
		],
	},
	(draft) => {
		draft.forms[pagedForm].caseOperations = [
			householdOperation(pagedForm, pagedScore),
		];
	},
);

/** The same household in two sections, which hold no repeat the worker adds
 * rows to: rows a query fills and their count, then a closing remark. */
const sectionedForm = testUuid("replay-sectioned-form");
const sectionedGenerated = testUuid("replay-sectioned-generated");
const sectionedScore = testUuid("replay-sectioned-score");
const closingPage = testUuid("replay-sectioned-closing");
const sectionedDoc = buildDoc(
	{
		appId: "worker-history-sectioned",
		caseTypes: householdCaseTypes,
		modules: [
			{
				name: "Visits",
				forms: [
					{
						uuid: sectionedForm,
						name: "Household pages",
						type: "survey",
						fields: [
							{
								uuid: testUuid("replay-sectioned-members"),
								kind: "section",
								id: "members",
								label: "Members",
								children: [
									generatedRows(sectionedGenerated),
									{
										uuid: sectionedScore,
										kind: "hidden",
										id: "score",
										calculate: count(term(formField(sectionedGenerated))),
									},
								],
							},
							{
								uuid: closingPage,
								kind: "section",
								id: "closing",
								label: "Closing",
								children: [{ kind: "text", id: "remark", label: "Remark" }],
							},
						],
					},
				],
			},
		],
	},
	(draft) => {
		draft.forms[sectionedForm].caseOperations = [
			householdOperation(sectionedForm, sectionedScore),
		];
	},
);

/* A worker adds rows only to a repeat the worker controls, at a row the
 * entry holds, and moves only to a screen or section the form has. A
 * history naming any other gesture is refused for it, before the replay's
 * values are compared, even where replaying past it would change nothing. */
it.each([
	["Web Apps", webAppsDevice()],
	["Android", androidDevice()],
] as const)(
	"refuses a recorded gesture the worker had no control to make in %s",
	async (_platform, device) => {
		const refusesEach = async (
			entryDoc: BlueprintDoc,
			mutation: SubmissionMutation,
			forgeries: readonly (readonly [
				string,
				FormWorkerHistory["actions"][number],
			])[],
		) => {
			// The honest history, gestures and moves included, replays.
			expect(
				(await submitted(device, mutation, entryDoc)).program,
			).toBeDefined();
			for (const [name, action] of forgeries) {
				const forged = withHistory(mutation, (history) =>
					insertAction(history, history.actions.length - 3, action),
				);
				await expect(submitted(device, forged, entryDoc), name).rejects.toThrow(
					UNREACHABLE,
				);
			}
		};
		expect(runValidation(pagedDoc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		const added = await recordEntry(
			device,
			async (controller) => {
				expect(await controller.addRepeatAsync(pagedRows)).toBe(0);
			},
			pagedDoc,
			pagedForm,
		);
		expect(added.operationAnswers?.workerHistory?.actions).toContainEqual(
			expect.objectContaining({ kind: "repeat-added", path: "/data/rows" }),
		);
		await refusesEach(pagedDoc, added, [
			[
				"a row added to the repeat a query fills",
				{ kind: "repeat-added", path: "/data/generated" },
			],
			[
				"a row removed from the repeat a query fills",
				{ kind: "repeat-removed", path: "/data/generated", index: 0 },
			],
			[
				"a row added inside a row the entry never held",
				{ kind: "repeat-added", path: "/data/rows[4]/inner" },
			],
			[
				"a row added to a question that is no repeat",
				{ kind: "repeat-added", path: "/data/rows[0]/note" },
			],
			[
				"a screen the form does not have",
				{ kind: "screen-opened", path: "/data/nowhere" },
			],
		]);
		expect(runValidation(sectionedDoc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		const moved = await recordEntry(
			device,
			async (controller) => {
				expect(await controller.enterSectionAsync(closingPage)).toBe(true);
			},
			sectionedDoc,
			sectionedForm,
		);
		expect(moved.operationAnswers?.workerHistory?.actions).toContainEqual({
			kind: "section-opened",
			section: closingPage,
		});
		await refusesEach(sectionedDoc, moved, [
			[
				"a section the form does not have",
				{ kind: "section-opened", section: sectionedScore },
			],
			[
				"a screen the form does not have",
				{ kind: "screen-opened", path: "/data/members/nowhere" },
			],
			[
				"a row added to the repeat a query fills",
				{ kind: "repeat-added", path: "/data/members/generated" },
			],
		]);
	},
	30_000,
);

/* Each reading and widget clock belongs to the step, question and
 * expression that took it, every one is used, and the entry ends by saving
 * the screen, preparing Submit and checking the form, in that order. */
it("refuses a history whose readings or closing steps the entry did not take", async () => {
	const device = webAppsDevice();
	const mutation = await recordEntry(device, async (controller) => {
		expect(await controller.setValueAtAsync("/data/amount", "5")).toBe(true);
	});
	const recorded = mutation.operationAnswers?.workerHistory;
	if (!recorded) throw new Error("Expected recorded history.");
	const reading = recorded.reads.findIndex(
		({ step, path }) => step === 1 && path === "/data/score",
	);
	expect(reading).toBeGreaterThanOrEqual(0);
	expect((await submitted(device, mutation)).program).toBeDefined();
	const last = recorded.actions.length;
	const withReading = (
		history: FormWorkerHistory,
		change: Partial<FormWorkerHistory["reads"][number]>,
	): FormWorkerHistory => ({
		...history,
		reads: history.reads.map((read, index) =>
			index === reading ? { ...read, ...change } : read,
		),
	});
	const forgeries: [
		string,
		(history: FormWorkerHistory) => FormWorkerHistory,
	][] = [
		[
			"the screen's save before Submit dropped",
			(history) => ({
				...history,
				actions: history.actions.filter((_action, index) => index !== last - 3),
			}),
		],
		[
			"the form checked before Submit was prepared",
			(history) => ({
				...history,
				actions: [
					...history.actions.slice(0, -2),
					history.actions[last - 1],
					history.actions[last - 2],
				],
			}),
		],
		[
			"a reading no evaluation took",
			(history) => ({
				...history,
				reads: [
					...history.reads,
					{
						step: last,
						path: "/data/score",
						source: "random()",
						values: [{ name: "random", value: 0.5 }],
					},
				],
			}),
		],
		[
			"a widget clock no question took",
			(history) => ({
				...history,
				widgetClocks: [
					...(history.widgetClocks ?? []),
					{ step: last, value: 0 },
				],
			}),
		],
		[
			"the reading moved to a later step",
			(history) =>
				withReading(history, { step: recorded.reads[reading].step + 1 }),
		],
		[
			"the reading credited to another question",
			(history) => withReading(history, { path: "/data/mode" }),
		],
		[
			"the reading credited to another expression",
			(history) => withReading(history, { source: "random()" }),
		],
	];
	for (const [name, change] of forgeries)
		await expect(
			submitted(device, withHistory(mutation, change)),
			name,
		).rejects.toThrow(CALCULATED);
}, 30_000);

/** A visit with a choice that hides its detail question, another question,
 * and the numeric Hidden Value its case reads. */
const raceForm = testUuid("replay-race-form");
const raceDoc = buildDoc(
	{
		appId: "worker-history-race",
		caseTypes: [
			{
				name: "patient",
				properties: [{ name: "score", label: "Score", data_type: "int" }],
			},
		],
		modules: [
			{
				name: "Visits",
				forms: [
					{
						uuid: raceForm,
						name: "Visit with detail",
						type: "survey",
						fields: [
							{
								uuid: testUuid("replay-race-choice"),
								kind: "text",
								id: "choice",
								label: "Choice",
							},
							{
								kind: "text",
								id: "detail",
								label: "Detail",
								relevant: neq(
									formField(testUuid("replay-race-choice")),
									literal("yes"),
								),
							},
							{ kind: "text", id: "other", label: "Other" },
							{
								uuid: testUuid("replay-race-score"),
								kind: "hidden",
								id: "score",
								calculate: term(literal(7)),
							},
						],
					},
				],
			},
		],
	},
	(draft) => {
		draft.forms[raceForm].caseOperations = [
			{
				uuid: testUuid("replay-race-create"),
				id: "race_visit",
				action: "create",
				caseType: "patient",
				target: { kind: "new" },
				name: term(literal("Visit")),
				writes: [
					{
						property: "score",
						value: term(formField(testUuid("replay-race-score"))),
					},
				],
			},
		];
	},
);

/* A worker answers what the form shows. An answer given while an earlier
 * answer's request is out reaches the form after that request, even when the
 * request hid its question: Web Apps queues it and Formplayer writes it to
 * the hidden question. The replay holds the answer to what the worker could
 * see then, and still refuses one to a question hidden for longer. */
it.each([
	["Web Apps", webAppsDevice()],
	["Android", androidDevice()],
] as const)(
	"replays an answer given while an earlier answer's request was out and then hid its question in %s",
	async (_platform, device) => {
		const worker = heldWorker();
		const mutation = await recordEntry(
			device,
			async (controller) => {
				const held = worker.hold();
				const choice = controller.setValueAtAsync("/data/choice", "yes");
				await held.reached;
				// The request for "yes" is out, and the form still shows Detail.
				const detail = controller.setValueAtAsync("/data/detail", "typed");
				held.release();
				expect(await choice).toBe(true);
				expect(await detail).toBe(true);
			},
			raceDoc,
			raceForm,
			worker.workerFactory,
		);
		const history = mutation.operationAnswers?.workerHistory;
		if (!history) throw new Error("Expected recorded history.");
		const answers = history.actions.filter(({ kind }) => kind === "answers");
		// The detail came in its own request, after the choice's.
		expect(answers).toEqual([
			{
				kind: "answers",
				answers: [expect.objectContaining({ path: "/data/choice" })],
			},
			{
				kind: "answers",
				answers: [expect.objectContaining({ path: "/data/detail" })],
			},
		]);
		expect((await submitted(device, mutation, raceDoc)).program).toBeDefined();
		/* The same answer after another request has come and gone is one the
		 * worker could not have given: Detail was hidden all that time. */
		const detailAt = history.actions.findIndex(
			(action) =>
				action.kind === "answers" &&
				action.answers.some(({ path }) => path === "/data/detail"),
		);
		const forged = withHistory(mutation, (recorded) =>
			insertAction(recorded, detailAt, {
				kind: "answers",
				answers: [{ path: "/data/other", value: "later" }],
			}),
		);
		await expect(submitted(device, forged, raceDoc)).rejects.toThrow(
			UNREACHABLE,
		);
	},
	30_000,
);

/* A click on a row's Add, queued behind the removal of that row, reaches no
 * repeat. The entry records only what it did, so its history replays. Only
 * Web Apps offers Remove; Android draws no remove for a repeat. */
it("records no click on a row a queued removal took away", async () => {
	const device = webAppsDevice();
	const repeatForm = testUuid("replay-row-form");
	const outer = testUuid("replay-row-outer");
	const inner = testUuid("replay-row-inner");
	const rowScore = testUuid("replay-row-score");
	const repeatDoc = buildDoc(
		{
			appId: "worker-history-rows",
			caseTypes: [
				{
					name: "patient",
					properties: [{ name: "score", label: "Score", data_type: "int" }],
				},
			],
			modules: [
				{
					name: "Visits",
					forms: [
						{
							uuid: repeatForm,
							name: "Household",
							type: "survey",
							fields: [
								{
									kind: "repeat",
									uuid: outer,
									id: "outer",
									repeat_mode: "user_controlled",
									children: [
										{ kind: "text", id: "note", label: "Note" },
										{
											kind: "repeat",
											uuid: inner,
											id: "inner",
											repeat_mode: "user_controlled",
											children: [{ kind: "text", id: "item", label: "Item" }],
										},
									],
								},
								{
									uuid: rowScore,
									kind: "hidden",
									id: "score",
									calculate: count(term(formField(outer))),
								},
							],
						},
					],
				},
			],
		},
		(draft) => {
			draft.forms[repeatForm].caseOperations = [
				{
					uuid: testUuid("replay-row-create"),
					id: "row_visit",
					action: "create",
					caseType: "patient",
					target: { kind: "new" },
					name: term(literal("Household")),
					writes: [{ property: "score", value: term(formField(rowScore)) }],
				},
			];
		},
	);
	const mutation = await recordEntry(
		device,
		async (controller) => {
			await controller.addRepeatAsync(outer);
			await controller.addRepeatAsync(outer);
			const removal = controller.removeRepeatAsync(outer, 1, "/data/outer");
			const click = controller.addRepeatAsync(inner, "/data/outer[1]/inner");
			expect(await removal).toBe(true);
			expect(await click).toBe(0);
		},
		repeatDoc,
		repeatForm,
	);
	const actions = mutation.operationAnswers?.workerHistory?.actions;
	expect(actions).not.toContainEqual({
		kind: "repeat-added",
		path: "/data/outer[1]/inner",
	});
	expect((await submitted(device, mutation, repeatDoc)).program).toBeDefined();
}, 30_000);

/* A worker adds a row only where the form offers Add: a repeat the form
 * hides offers none. A recorded add the worker had no Add to press replays
 * as nothing, so a submission holding that row does not match its replay. */
it("replays no row added to a repeat the form hid at that step", async () => {
	const device = webAppsDevice();
	const hiddenForm = testUuid("replay-hidden-form");
	const show = testUuid("replay-hidden-show");
	const rows = testUuid("replay-hidden-rows");
	const rowCount = testUuid("replay-hidden-count");
	const hiddenDoc = buildDoc(
		{
			appId: "worker-history-hidden-rows",
			caseTypes: [
				{
					name: "patient",
					properties: [{ name: "score", label: "Score", data_type: "int" }],
				},
			],
			modules: [
				{
					name: "Visits",
					forms: [
						{
							uuid: hiddenForm,
							name: "Household",
							type: "survey",
							fields: [
								{ uuid: show, kind: "text", id: "show", label: "Show rows" },
								{
									kind: "repeat",
									uuid: rows,
									id: "rows",
									repeat_mode: "user_controlled",
									relevant: eq(term(formField(show)), literal("yes")),
									children: [{ kind: "text", id: "note", label: "Note" }],
								},
								{
									uuid: rowCount,
									kind: "hidden",
									id: "score",
									calculate: count(term(formField(rows))),
								},
							],
						},
					],
				},
			],
		},
		(draft) => {
			draft.forms[hiddenForm].caseOperations = [
				{
					uuid: testUuid("replay-hidden-create"),
					id: "hidden_visit",
					action: "create",
					caseType: "patient",
					target: { kind: "new" },
					name: term(literal("Household")),
					writes: [{ property: "score", value: term(formField(rowCount)) }],
				},
			];
		},
	);
	expect(runValidation(hiddenDoc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	const mutation = await recordEntry(
		device,
		async (controller) => {
			expect(await controller.onValueChangeAsync(show, "yes")).toBe(true);
			expect(await controller.addRepeatAsync(rows)).toBe(0);
		},
		hiddenDoc,
		hiddenForm,
	);
	expect((await submitted(device, mutation, hiddenDoc)).program).toBeDefined();
	/* The same submission, its add recorded before the answer that showed
	 * the repeat. */
	const forged = withHistory(mutation, (history) => {
		const added = history.actions.findIndex(
			(action) => action.kind === "repeat-added",
		);
		const shown = history.actions.findIndex(
			(action) =>
				action.kind === "answers" &&
				action.answers.some((answer) => answer.path === "/data/show"),
		);
		expect(shown).toBeGreaterThanOrEqual(0);
		expect(added).toBeGreaterThan(shown);
		const taken = (entry: { step: number }) => entry.step === added + 1;
		expect(history.reads.some(taken)).toBe(false);
		expect(history.widgetClocks?.some(taken) ?? false).toBe(false);
		const reordered = [...history.actions];
		const [add] = reordered.splice(added, 1);
		reordered.splice(shown, 0, add);
		const step = <T extends { step: number }>(entry: T): T =>
			entry.step > shown && entry.step <= added
				? { ...entry, step: entry.step + 1 }
				: entry;
		return {
			...history,
			actions: reordered,
			reads: history.reads.map(step),
			widgetClocks: history.widgetClocks?.map(step),
		};
	});
	await expect(submitted(device, forged, hiddenDoc)).rejects.toThrow(
		CaptureSubmissionRejectedError,
	);
}, 30_000);

it.each(["write", "comparison", "copy"] as const)(
	"replays a calculated date with a short year for a case %s",
	async (use) => {
		const visited = testUuid("replay-short-year");
		const clock = testUuid("replay-short-year-clock");
		const day = dateCoerce(term(literal("0021-06-15")));
		const visit = buildDoc(
			{
				appId: "worker-history-replay",
				caseTypes: [
					{
						name: "patient",
						properties: [
							{ name: "visited", label: "Visited", data_type: "date" },
							{ name: "label", label: "Visit label", data_type: "text" },
						],
					},
				],
				modules: [
					{
						name: "Visits",
						forms: [
							{
								uuid: form,
								name: "Record a visit",
								type: "survey",
								fields: [
									...(use === "copy"
										? [
												{
													uuid: clock,
													kind: "hidden" as const,
													id: "clock",
													answerType: "datetime" as const,
													calculate: day,
												},
											]
										: []),
									{
										uuid: visited,
										kind: "hidden",
										id: "visited",
										...(use === "copy" && { answerType: "date" as const }),
										calculate: use === "copy" ? term(formField(clock)) : day,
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
						uuid: testUuid("replay-short-year-create"),
						id: "record_visit",
						action: "create",
						caseType: "patient",
						target: { kind: "new" },
						name: term(literal("Visit")),
						writes: [
							use !== "comparison"
								? { property: "visited", value: term(formField(visited)) }
								: {
										property: "label",
										value: ifExpr(
											eq(formField(visited), dateLiteral("0021-06-15")),
											term(literal("Padded")),
											term(literal("Other")),
										),
									},
						],
					},
				];
			},
		);
		expect(runValidation(visit, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		const device = webAppsDevice();
		const mutation = await recordEntry(device, async () => {}, visit);
		const answers = mutation.operationAnswers;
		if (!answers) throw new Error("Expected the visit's submitted answers.");
		expect(
			answers.root.filter((answer) => answer.fieldUuid === visited),
		).toEqual([
			{ fieldUuid: visited, value: "21-06-15", calculatedClass: "date" },
		]);
		const { program } = await submitted(device, mutation, visit);
		const row = program?.scopes[0]?.iterations[0];
		expect(row?.formFields.get(visited)).toBe("21-06-15");
		expect(row?.calculatedClasses?.get(visited)).toBe("date");

		// Even the same calendar day with the expression's original padding
		// differs from the worker's calculated answer.
		const changed: SubmissionMutation = {
			...mutation,
			operationAnswers: {
				...answers,
				root: answers.root.map((answer) =>
					answer.fieldUuid === visited
						? { ...answer, value: "0021-06-15" }
						: answer,
				),
			},
		};
		await expect(submitted(device, changed, visit)).rejects.toThrow(CALCULATED);
	},
);

/* The browser evaluates in the zone it reports, whatever its spelling: a
 * name with no slash, an `Area/Location` name, or a fixed offset. The replay
 * reads the same zone, so a value whose calendar day or hour depends on it
 * matches; read in UTC, the same entry would not. */
const zoneForm = testUuid("replay-zone-form");
const zoneDoc = buildDoc(
	{
		appId: "worker-history-zone",
		caseTypes: [
			{
				name: "patient",
				properties: [
					{ name: "score", label: "Score", data_type: "int" },
					{ name: "visited", label: "Visited", data_type: "text" },
				],
			},
		],
		modules: [
			{
				name: "Visits",
				forms: [
					{
						uuid: zoneForm,
						name: "Visit hour",
						type: "survey",
						fields: [
							{
								uuid: testUuid("replay-zone-score"),
								kind: "hidden",
								id: "score",
								calculate: term(literal(7)),
							},
							{
								uuid: testUuid("replay-zone-visited"),
								kind: "hidden",
								id: "visited",
								calculate: formatDate(now(), "%Y-%m-%d %H"),
							},
						],
					},
				],
			},
		],
	},
	(draft) => {
		draft.forms[zoneForm].caseOperations = [
			{
				uuid: testUuid("replay-zone-create"),
				id: "zone_visit",
				action: "create",
				caseType: "patient",
				target: { kind: "new" },
				name: term(literal("Visit")),
				writes: [
					{
						property: "score",
						value: term(formField(testUuid("replay-zone-score"))),
					},
					{
						property: "visited",
						value: term(formField(testUuid("replay-zone-visited"))),
					},
				],
			},
		];
	},
);

it.each([
	// 02:30 UTC on 1 March is still 28 February in each of these.
	["EST5EDT", "2026-02-28 21"],
	["-03:00", "2026-02-28 23"],
	["Etc/GMT+12", "2026-02-28 14"],
	["CET", "2026-03-01 03"],
	["+05:30", "2026-03-01 08"],
	["Pacific/Kiritimati", "2026-03-01 16"],
	["GMT", "2026-03-01 02"],
	["UTC", "2026-03-01 02"],
] as const)(
	"replays a worker's calendar in the zone their browser reports as %s",
	async (zone, visited) => {
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			vi.setSystemTime(new Date("2026-03-01T02:30:00Z"));
			const mutation = await evaluateInIsolatedDeviceZone(zone, () =>
				recordEntry(webAppsDevice(), async () => {}, zoneDoc, zoneForm),
			);
			expect(
				mutation.operationAnswers?.root.find(
					({ fieldUuid }) => fieldUuid === testUuid("replay-zone-visited"),
				)?.value,
			).toBe(visited);
			expect(
				(await submitted(webAppsDevice(), mutation, zoneDoc, zone)).program,
			).toBeDefined();
			if (visited.endsWith(" 02")) return;
			await expect(
				submitted(webAppsDevice(), mutation, zoneDoc, "UTC"),
			).rejects.toThrow(
				"This form’s earlier answers or calculated values no longer match.",
			);
		} finally {
			vi.useRealTimers();
		}
	},
	30_000,
);

const locatedForm = testUuid("replay-located-form");
/** A visit that saves the latitude of the phone's fix to its case: a numeric
 * Hidden Value the replay recomputes from the fix the submission carries. */
const locatedDoc = buildDoc(
	{
		appId: "worker-history-located",
		caseTypes: [
			{
				name: "patient",
				properties: [
					{ name: "latitude", label: "Latitude", data_type: "decimal" },
				],
			},
		],
		modules: [
			{
				name: "Visits",
				forms: [
					{
						uuid: locatedForm,
						name: "Located visit",
						type: "survey",
						fields: [
							{
								uuid: testUuid("replay-latitude"),
								kind: "hidden",
								id: "latitude",
								calculate:
									"if(/data/meta/location = '', 0, number(selected-at(/data/meta/location, 0)))",
							},
						],
					},
				],
			},
		],
	},
	(draft) => {
		draft.forms[locatedForm].captureLocation = true;
		draft.forms[locatedForm].caseOperations = [
			{
				uuid: testUuid("replay-located-create"),
				id: "located_visit",
				action: "create",
				caseType: "patient",
				target: { kind: "new" },
				name: term(literal("Visit")),
				writes: [
					{
						property: "latitude",
						value: term(formField(testUuid("replay-latitude"))),
					},
				],
			},
		];
	},
);

async function checkLocationReplay(visit: BlueprintDoc) {
	const latitude = Object.values(visit.fields).find(
		(field) => field.id === "latitude",
	);
	if (!latitude) throw new Error("Expected a calculated latitude.");
	const fix = { latitude: 12.5, longitude: -73.25, altitude: 940, accuracy: 3 };
	const mutation = await recordEntry(
		androidDevice(),
		async () => {},
		visit,
		Object.values(visit.forms)[0].uuid,
		createInProcessXPathWorkerFactory(),
		fix,
	);
	expect(mutation.locationFix).toEqual(fix);
	const answer = mutation.operationAnswers?.root.find(
		({ fieldUuid }) => fieldUuid === latitude.uuid,
	);
	expect(Number(answer?.value)).toBe(fix.latitude);
	const built = await submitted(androidDevice(), mutation, visit);
	expect(built.program).toBeDefined();
	await expect(
		submitted(
			androidDevice(),
			{ ...mutation, locationFix: { ...fix, latitude: 13 } },
			visit,
		),
	).rejects.toThrow(CALCULATED);
}

it("replays a value read from the phone's location fix with the fix the submission carries", async () => {
	await checkLocationReplay(locatedDoc);
});

it("replays the latitude a visit saves after bringing in app-wide automatic location", async () => {
	const app = editDoc(locatedDoc, (doc) => {
		delete doc.forms[locatedForm].captureLocation;
		doc.appSettings.captureLocation = true;
	});
	const result = readHqApp(await inputFor(exportedBody(app)));
	expect(result.defects).toEqual([]);
	if (result.kind !== "read") throw new Error(JSON.stringify(result.findings));
	await checkLocationReplay(result.draft.doc);
});

it("refuses to check a submission in a time zone the server cannot read", async () => {
	const mutation = await recordEntry(
		webAppsDevice(),
		async () => {},
		zoneDoc,
		zoneForm,
	);
	await expect(
		submitted(webAppsDevice(), mutation, zoneDoc, "Nowhere/Land"),
	).rejects.toThrow(unknownDeviceTimeZoneMessage("Nowhere/Land"));
});

/* A measurement, not a contract, so it runs only when asked
 * (`NOVA_REPLAY_BENCHMARK=1`): the replay of a long entry in a heavy Web Apps
 * form, where every answer reruns each calculation, condition and check. Its
 * cost per recorded action is what the replay's allowance per action
 * (`submissionReplayLimit.ts`) is measured against; a machine's speed is no
 * pass or fail for the required suite. */
it.runIf(process.env.NOVA_REPLAY_BENCHMARK === "1")(
	"measures the replay of a long entry in a heavy Web Apps form",
	async () => {
		const heavyForm = testUuid("replay-heavy-form");
		const level = testUuid("replay-heavy-level");
		const heavyScore = testUuid("replay-heavy-score");
		const heavyDoc = buildDoc(
			{
				appId: "worker-history-heavy",
				caseTypes: [
					{
						name: "patient",
						properties: [{ name: "score", label: "Score", data_type: "int" }],
					},
				],
				modules: [
					{
						name: "Visits",
						forms: [
							{
								uuid: heavyForm,
								name: "Long interview",
								type: "survey",
								fields: [
									{ uuid: level, kind: "int", id: "level", label: "Level" },
									...Array.from({ length: 120 }, (_, index) => ({
										kind: "text" as const,
										id: `note_${index}`,
										label: `Note ${index}`,
										relevant: gt(formField(level), literal(index % 7)),
									})),
									...Array.from({ length: 180 }, (_, index) => ({
										kind: "hidden" as const,
										id: `step_${index}`,
										calculate: arith(
											"+",
											term(formField(level)),
											term(literal(index)),
										),
									})),
									{
										uuid: heavyScore,
										kind: "hidden",
										id: "score",
										calculate: term(formField(level)),
									},
								],
							},
						],
					},
				],
			},
			(draft) => {
				draft.forms[heavyForm].caseOperations = [
					{
						uuid: testUuid("replay-heavy-create"),
						id: "heavy_visit",
						action: "create",
						caseType: "patient",
						target: { kind: "new" },
						name: term(literal("Interview")),
						writes: [{ property: "score", value: term(formField(heavyScore)) }],
					},
				];
			},
		);
		const recorded = await recordEntry(
			webAppsDevice(),
			async (controller) => {
				expect(await controller.setValueAtAsync("/data/level", "3")).toBe(true);
			},
			heavyDoc,
			heavyForm,
		);
		const edits = 400;
		const long = withHistory(recorded, (history) => ({
			...history,
			actions: [
				...Array.from({ length: edits }, (_, index) => ({
					kind: "answers" as const,
					answers: [{ path: "/data/level", value: String((index % 6) + 1) }],
				})),
				...history.actions,
			],
			reads: history.reads.map((read) => ({
				...read,
				step: read.step + edits,
			})),
			widgetClocks: history.widgetClocks?.map((clock) => ({
				...clock,
				step: clock.step + edits,
			})),
		}));
		const actionCount =
			long.operationAnswers?.workerHistory?.actions.length ?? 0;
		const started = performance.now();
		expect(
			(await submitted(webAppsDevice(), long, heavyDoc)).program,
		).toBeDefined();
		const elapsed = performance.now() - started;
		console.log(
			`Heavy Web Apps replay: ${actionCount} actions in ${Math.round(elapsed)} ms, ${(elapsed / actionCount).toFixed(2)} ms per action; allowance ${replayAllowedMs(submissionReplayAllowance(), actionCount)} ms.`,
		);
	},
	120_000,
);

it("skips an irrelevant Web Apps label until the question appears", async () => {
	const total = testUuid("web-visible-flag-count");
	const visit = flagVisit([
		// Its own check puts show in the dependency graph before caption.
		// The independent total still appears after caption in the form.
		{
			kind: "text",
			id: "show",
			validate: ". != 'never'",
			validate_msg: "Choose another value",
		},
		{
			kind: "text",
			id: "caption",
			relevant: "/data/show = 'yes'",
			label: {
				parts: [
					{ kind: "value", expression: `count(${selected}[flag = 'yes'])` },
				],
			},
		},
		{
			uuid: total,
			kind: "text",
			id: "total",
			label: { parts: [{ kind: "value", expression: flags }] },
		},
		scoreField,
	]);
	const device = webAppsDevice();
	const engine = flagEngine(visit, device);
	const label = () => engine.getState("/data/total").resolvedLabel;
	expect(label()).toBe("0");
	engine.setValue("/data/show", "yes");
	expect(label()).toBe("1");
	engine.setValue("/data/show", "no");
	expect(label()).toBe("0");
	await recordEntry(
		device,
		async (controller) => {
			const shown = () => controller.store.getState()[total]?.resolvedLabel;
			expect(shown()).toBe("0");
			expect(await controller.setValueAtAsync("/data/show", "yes")).toBe(true);
			expect(shown()).toBe("1");
			expect(await controller.setValueAtAsync("/data/show", "no")).toBe(true);
			expect(shown()).toBe("0");
		},
		visit,
		form,
		undefined,
		undefined,
		selectedOpening,
	);
});

it("resolves the answered Web Apps itemset before the constraint and calculation", async () => {
	const patient = testUuid("web-selected-patient");
	const visit = flagVisit([
		{
			...flagChoice,
			uuid: patient,
			validate: `${flags} = 1`,
			validate_msg: "Check the selection",
		},
		{ ...scoreField, calculate: `if(/data/patient != '', ${flags}, 0)` },
		{
			kind: "hidden",
			id: "empty",
			calculate: `if(/data/patient = '', ${flags}, -1)`,
		},
	]);
	const device = webAppsDevice();
	const engine = flagEngine(visit, device);
	engine.setValue("/data/patient", "patient-1");
	expect(engine.getState("/data/patient").valid).toBe(true);
	expect(engine.getState("/data/score").value).toBe("1");
	expect(engine.getState("/data/empty").value).toBe("-1");
	// The next request recalculates score before resolving Ada's index again.
	engine.prepareSubmit();
	expect(engine.getState("/data/score").value).toBe("0");
	expect(engine.validateAll()).toBe(true);
	engine.setValue("/data/patient", "");
	expect(engine.getState("/data/empty").value).toBe("0");
	const mutation = await recordEntry(
		device,
		async (controller) => {
			expect(
				await controller.setValueAtAsync("/data/patient", "patient-1"),
			).toBe(true);
			expect(controller.store.getState()[patient]?.valid).toBe(true);
			expect(controller.store.getState()[score]?.value).toBe("1");
		},
		visit,
		form,
		undefined,
		undefined,
		selectedOpening,
	);
	const replay = await buildCaseOperationProgramWithRuntime({
		blueprint: visit,
		opening: selectedOpening,
		mutation,
		projection: validateCaptureSubmissionProjection(mutation),
		identity,
		device,
	});
	expect(replay.program).toBeDefined();
});

it.each([true, false])(
	"keeps the Web Apps answer verdict through blur and App Test inspection (valid %s)",
	async (valid) => {
		const visit = flagVisit([
			{
				kind: "text",
				id: "note",
				validate: `${flags} = ${valid ? 0 : 1}`,
				validate_msg: "Check the flag",
			},
			{
				kind: "text",
				id: "caption",
				label: {
					parts: [
						{ kind: "value", expression: `count(${selected}[flag = 'yes'])` },
					],
				},
			},
			scoreField,
		]);
		const device = webAppsDevice();
		const engine = flagEngine(visit, device);
		engine.setValue("/data/note", "Visited");
		expect(engine.getState("/data/note").valid).toBe(valid);
		engine.touch("/data/note");
		expect(engine.getState("/data/note").valid).toBe(valid);
		const observed = await evaluateForm(
			visit,
			{
				formUuid: form,
				caseIds: ["patient-1"],
				answers: [{ path: "note", value: "Visited" }],
			},
			{
				identity,
				device,
				cases: restoreOpeningCases(selectedOpening.cases),
				lookup: {
					projectRevision: "0",
					definitions: [],
					rowsByTable: new Map(),
				},
				captureEntry: true,
			},
		);
		expect(observed.valid).toBe(valid);
	},
);

it("keeps a Web Apps refusal when its warning reads the missing flag", async () => {
	const note = testUuid("web-refused-note");
	const visit = flagVisit([
		{
			kind: "text",
			uuid: note,
			id: "note",
			validate: `${flags} = 1`,
			validate_msg: {
				parts: [
					{ kind: "value", expression: `count(${selected}[flag = 'yes'])` },
				],
			},
		},
		{
			kind: "text",
			id: "caption",
			label: {
				parts: [
					{ kind: "value", expression: `count(${selected}[flag = 'yes'])` },
				],
			},
		},
		{ ...scoreField, calculate: `if(/data/note != '', ${flags}, 0)` },
	]);
	const device = webAppsDevice();
	const refused = { value: "Visited", valid: false, errorMessage: "0" };
	const engine = flagEngine(visit, device);
	engine.setValue("/data/note", "Visited");
	expect(engine.getState("/data/note")).toMatchObject(refused);
	expect(engine.getState("/data/score").value).toBe("0");
	engine.touch("/data/note");
	expect(engine.getState("/data/note")).toMatchObject(refused);
	await recordEntry(
		device,
		async (controller) => {
			expect(await controller.setValueAtAsync("/data/note", "Visited")).toBe(
				true,
			);
			expect(controller.store.getState()[note]).toMatchObject(refused);
			expect(controller.store.getState()[score]?.value).toBe("0");
			expect(await controller.touchAtAsync("/data/note")).toBe(true);
			expect(controller.store.getState()[note]).toMatchObject(refused);
			expect((await controller.validateAllAsync()).kind).toBe("invalid");
			expect(await controller.setValueAtAsync("/data/note", "")).toBe(true);
		},
		visit,
		form,
		undefined,
		undefined,
		selectedOpening,
	);
});

const webPatient = testUuid("web-patient-position");
const webPatientPath = "/data/patient";
const webVisits = testUuid("web-patient-visits");

function webPatientVisit(
	kind: "single_select" | "multi_select",
	preselected = false,
	code: "case_id" | "service_code" = "case_id",
	lateClick?: "root" | "repeat",
) {
	const filter = testUuid("web-patient-filter");
	const [filterQuestion, caption, patient]: FieldSpec[] = [
		{ kind: "text", id: "filter", uuid: filter },
		{
			kind: "text",
			id: "caption",
			relevant: "/data/filter != 'both'",
			label: {
				parts: [
					{ kind: "value", expression: `count(${selected}[flag = 'yes'])` },
				],
			},
		},
		{
			uuid: webPatient,
			kind,
			id: "patient",
			label: "Patient",
			...(preselected && { default_value: "'patient-2'" }),
			...(kind === "single_select" &&
				code === "case_id" && {
					validate: ". = 'patient-2'",
					validate_msg: "Check the patient",
				}),
			optionsSource: {
				kind: "query",
				rows: {
					kind: "cases",
					source: "casedb",
					where: [
						neq(formField(filter), literal("none")),
						eq(
							count(term({ kind: "restored-property", name: "flag" })),
							literal(0),
						),
					],
				},
				rowValue:
					code === "case_id"
						? term({ kind: "prop", property: code })
						: term({ kind: "restored-property", name: code }),
				rowLabel: term({ kind: "prop", property: "case_name" }),
				rowSort: term({ kind: "prop", property: "case_name" }),
			},
		},
	];
	const fields = [filterQuestion, caption];
	if (lateClick === "repeat")
		fields.push({
			kind: "repeat",
			uuid: webVisits,
			id: "visits",
			repeat_mode: "user_controlled",
			children: [patient],
		});
	else fields.push(patient);
	if (lateClick)
		fields.push(
			{ kind: "int", id: "quantity" },
			{
				kind: "repeat",
				id: "extra",
				repeat_mode: "count_bound",
				repeat_count: "/data/quantity",
				children: [{ kind: "text", id: "comment" }],
			},
		);
	return flagVisit([...fields, scoreField]);
}

it.each(["single_select", "multi_select"] as const)(
	"checks a preselected Web Apps %s position on Submit without an edit",
	async (kind) => {
		const visit = webPatientVisit(kind, true);
		const device = webAppsDevice();
		const cases = restoreOpeningCases(twoPatients.cases);
		const input = buildEngineInput(visit, form, null);
		if (!input) throw new Error("The visit is missing.");
		const engine = new FormEngine(
			input,
			"patient",
			undefined,
			identity,
			null,
			cases,
			{
				device,
				sessionData: twoPatients.sessionData,
			},
		);
		expect(engine.getState(webPatientPath).value).toBe("patient-2");
		expect(engine.getState(webPatientPath).edited).toBeFalsy();
		engine.prepareSubmit();
		expect(engine.validateAll()).toBe(false);
		expect(engine.getState(webPatientPath)).toMatchObject({
			webChoiceRefused: true,
			value: "patient-2",
		});
		engine.setValue(webPatientPath, "");
		engine.prepareSubmit();
		expect(engine.validateAll()).toBe(true);
		const result = await evaluateForm(
			visit,
			{
				formUuid: form,
				caseIds: ["patient-1"],
				answers: [],
			},
			{
				identity,
				device,
				cases: restoreOpeningCases(twoPatients.cases),
				lookup: {
					projectRevision: "0",
					definitions: [],
					rowsByTable: new Map(),
				},
				captureEntry: true,
				submitEntry: true,
			},
		);
		expect(result.valid).toBe(false);
	},
);

it("refuses a Web Apps position that would change Bea to Ada until the worker chooses again", async () => {
	const visit = webPatientVisit("single_select");
	expect(runValidation(visit, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	const device = webAppsDevice();
	const mutation = await recordEntry(
		device,
		async (controller) => {
			const patient = () => controller.store.getState()[webPatient];
			const shown = () => patient().choices?.map(({ label }) => label);
			// The caption materializes only Ada's flag. Position one names
			// Bea here, but names Ada on the fresh request before the caption.
			expect(shown()).toEqual(["Bea"]);
			expect(
				await controller.setValueAtAsync(webPatientPath, "patient-2"),
			).toBe(true);
			expect(patient()).toMatchObject({
				value: "patient-2",
				valid: false,
				errorMessage:
					"The selected cases could not be confirmed. You can review or clear your choices.",
			});
			expect((await controller.validateAllAsync()).kind).toBe("invalid");
			expect(await controller.setValueAtAsync("/data/filter", "both")).toBe(
				true,
			);
			expect(shown()).toEqual(["Ada", "Bea"]);
			expect((await controller.validateAllAsync()).kind).toBe("invalid");
			expect(
				await controller.setValueAtAsync(webPatientPath, "patient-2"),
			).toBe(true);
			expect(patient()).toMatchObject({ value: "patient-2", valid: true });
		},
		visit,
		form,
		undefined,
		undefined,
		twoPatients,
	);
	const replay = (submission: SubmissionMutation) =>
		buildCaseOperationProgramWithRuntime({
			blueprint: visit,
			opening: twoPatients,
			mutation: submission,
			projection: validateCaptureSubmissionProjection(submission),
			identity,
			device,
		});
	expect(
		mutation.operationAnswers?.root.find(
			({ fieldUuid }) => fieldUuid === webPatient,
		)?.value,
	).toBe("patient-2");
	expect((await replay(mutation)).program).toBeDefined();
	// Same final code and score. Only the second answer confirms Bea at
	// her new position, so omitting it must fail the replay's final check.
	const stale = withHistory(mutation, (history) => {
		expect(history.reads).toHaveLength(0);
		const attempts = history.actions.filter(
			(action) =>
				action.kind === "answers" &&
				action.answers.some(({ path }) => path === webPatientPath),
		);
		expect(attempts).toHaveLength(2);
		return {
			...history,
			actions: history.actions.filter((action) => action !== attempts[1]),
		};
	});
	await expect(replay(stale)).rejects.toThrow(CALCULATED);
});

it("keeps an unconfirmed Web Apps selection through automatic removal until an explicit clear", async () => {
	const visit = webPatientVisit("multi_select");
	const device = webAppsDevice();
	const cases = restoreOpeningCases(twoPatients.cases);
	const input = buildEngineInput(visit, form, null);
	if (!input) throw new Error("The visit is missing.");
	const engine = new FormEngine(
		input,
		"patient",
		undefined,
		identity,
		null,
		cases,
		{ device, sessionData: twoPatients.sessionData },
	);
	engine.setValue(webPatientPath, "patient-2");
	expect(engine.getState(webPatientPath)).toMatchObject({
		value: "patient-2",
		valid: false,
	});
	engine.setValue("/data/filter", "none");
	expect(engine.getState(webPatientPath).value).toBe("");
	engine.prepareSubmit();
	expect(engine.validateAll()).toBe(false);
	engine.setValue(webPatientPath, "");
	engine.prepareSubmit();
	expect(engine.validateAll()).toBe(true);

	// A selection made while both patients are shown can become ambiguous
	// only at Submit, after the caption moves Bea to the first position.
	engine.setValue("/data/filter", "both");
	engine.setValue(webPatientPath, "patient-2");
	expect(engine.getState(webPatientPath).valid).toBe(true);
	engine.setValue("/data/filter", "one");
	expect(engine.getState(webPatientPath).value).toBe("patient-2");
	engine.prepareSubmit();
	expect(engine.validateAll()).toBe(false);

	const context = {
		identity,
		device,
		cases,
		lookup: { projectRevision: "0", definitions: [], rowsByTable: new Map() },
		captureEntry: true,
	};
	const entry = { formUuid: form, caseIds: ["patient-1"] };
	const refused = await evaluateForm(
		visit,
		{ ...entry, answers: [{ path: "patient", value: "patient-2" }] },
		context,
	);
	expect(refused.valid).toBe(false);
	if (!refused.entry) throw new Error("Missing App Test entry.");
	const resumed = await evaluateForm(
		visit,
		{ ...entry, answers: [{ path: "filter", value: "both" }] },
		{
			...context,
			entry: JSON.parse(JSON.stringify(refused.entry)),
			submitEntry: true,
		},
	);
	expect(resumed.valid).toBe(false);
	if (!resumed.entry) throw new Error("Missing the resumed entry.");
	const cleared = await evaluateForm(
		visit,
		{ ...entry, answers: [{ path: "patient", value: "" }] },
		{ ...context, entry: resumed.entry, submitEntry: true },
	);
	expect(cleared.valid).toBe(true);

	// When the caption reads Bea instead, Ada is first in both lists.
	const unchanged = await evaluateForm(
		visit,
		{
			formUuid: form,
			caseIds: ["patient-2"],
			answers: [{ path: "patient", value: "patient-1" }],
		},
		{ ...context, submitEntry: true },
	);
	expect(unchanged.valid).toBe(true);
	expect(unchanged.fields.find(({ path }) => path === "patient")?.value).toBe(
		"patient-1",
	);
});

// The caption reads Bea's flag. Ada and Cora both offer A on the screen,
// but a fresh request sees Ada A, Bea B, Cora A before reading the caption.
const sharedCodes: FormOpeningProjection = {
	...twoPatients,
	primaryCaseIds: ["patient-2"],
	sessionData: { case_id: "patient-2" },
	cases: {
		...twoPatients.cases,
		rows: [
			{ ...twoPatients.cases.rows[0], properties: { service_code: "A" } },
			{ ...twoPatients.cases.rows[1], properties: { service_code: "B" } },
			{
				...twoPatients.cases.rows[0],
				case_id: "patient-3",
				case_name: "Cora",
				properties: { service_code: "A" },
			},
		],
	},
};

it.each([
	["single_select", "A", [1]],
	["multi_select", "A A", [0, 1]],
] as const)(
	"uses the first displayed match for each held Web Apps %s code and checks a clicked duplicate separately",
	async (kind, value, positions) => {
		const visit = webPatientVisit(kind, false, "service_code");
		expect(runValidation(visit, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		const device = webAppsDevice();
		const input = buildEngineInput(visit, form, null);
		if (!input) throw new Error("The visit is missing.");
		const cases = restoreOpeningCases(sharedCodes.cases);
		const engine = new FormEngine(
			input,
			"patient",
			undefined,
			identity,
			null,
			cases,
			{ device, sessionData: sharedCodes.sessionData },
		);
		engine.setValue(webPatientPath, value);
		expect(engine.getState(webPatientPath)).toMatchObject({
			value,
			valid: true,
		});
		engine.prepareSubmit();
		expect(engine.validateAll()).toBe(true);
		engine.setValue(webPatientPath, value, { choicePositions: positions });
		expect(engine.getState(webPatientPath)).toMatchObject({
			value,
			valid: false,
			webChoiceRefused: true,
		});
		engine.prepareSubmit();
		expect(engine.validateAll()).toBe(false);

		// Once all three are displayed, Cora at index 2 is safe. A receipt
		// must still carry one matching position per code, in answer order.
		engine.setValue("/data/filter", "both");
		const corrected = kind === "single_select" ? "A" : "B A";
		expect(
			engine.setValue(webPatientPath, corrected, {
				choicePositions: kind === "single_select" ? [1] : [2, 1],
			}),
		).toBe(false);
		expect(
			engine.setValue(webPatientPath, corrected, {
				choicePositions: kind === "single_select" ? [2] : [1, 2],
			}),
		).toBe(true);
		expect(engine.getState(webPatientPath)).toMatchObject({
			value: corrected,
			valid: true,
		});
		const result = await evaluateForm(
			visit,
			{
				formUuid: form,
				caseIds: ["patient-2"],
				answers: [{ path: "patient", value }],
			},
			{
				identity,
				device,
				cases,
				lookup: {
					projectRevision: "0",
					definitions: [],
					rowsByTable: new Map(),
				},
				captureEntry: true,
				submitEntry: true,
			},
		);
		expect(result.valid).toBe(true);
		expect(result.fields.find(({ path }) => path === "patient")?.value).toBe(
			value,
		);
	},
);

it("replays the clicked case row even when a later correction has exactly the same code", async () => {
	const visit = webPatientVisit("single_select", false, "service_code");
	const device = webAppsDevice();
	const mutation = await recordEntry(
		device,
		async (controller) => {
			const patient = () => controller.store.getState()[webPatient];
			expect(patient().choices?.map(({ label }) => label)).toEqual([
				"Ada",
				"Cora",
			]);
			expect(await controller.setValueAtAsync(webPatientPath, "A", [1])).toBe(
				true,
			);
			expect(patient()).toMatchObject({
				value: "A",
				valid: false,
				webChoiceRefused: true,
			});
			expect((await controller.validateAllAsync()).kind).toBe("invalid");
			expect(await controller.setValueAtAsync(webPatientPath, "A")).toBe(true);
			expect(patient()).toMatchObject({ value: "A", valid: true });
		},
		visit,
		form,
		undefined,
		undefined,
		sharedCodes,
	);
	const replay = (submission: SubmissionMutation) =>
		buildCaseOperationProgramWithRuntime({
			blueprint: visit,
			opening: sharedCodes,
			mutation: submission,
			projection: validateCaptureSubmissionProjection(submission),
			identity,
			device,
		});
	expect((await replay(mutation)).program).toBeDefined();
	const stale = withHistory(mutation, (history) => {
		const attempts = history.actions.filter(
			(action) => action.kind === "answers",
		);
		expect(attempts.map(({ answers }) => answers[0].choicePositions)).toEqual([
			[1],
			undefined,
		]);
		return {
			...history,
			actions: history.actions.filter((action) => action !== attempts[1]),
		};
	});
	await expect(replay(stale)).rejects.toThrow(CALCULATED);
	// Cora is third on the request, but the worker never saw a third row.
	const impossible = withHistory(mutation, (history) => ({
		...history,
		actions: history.actions.map((action) =>
			action.kind === "answers" && action.answers[0].choicePositions
				? {
						...action,
						answers: [{ ...action.answers[0], choicePositions: [2] }],
					}
				: action,
		),
	}));
	await expect(replay(impossible)).rejects.toThrow(UNREACHABLE);
});

it.each([
	["Bea", "case_id", twoPatients, [0], "patient-2", undefined],
	["Cora", "service_code", sharedCodes, [1], "A", undefined],
	["Ada and Cora", "service_code", sharedCodes, [0, 1], "A A", undefined],
	["Bea", "case_id", twoPatients, [0], "patient-2", "root"],
	["Bea", "case_id", twoPatients, [0], "patient-2", "repeat"],
] as const)(
	"checks the Web Apps choices clicked for %s while an earlier answer changes the list (#%#)",
	async (patientName, code, opened, positions, value, lateClick) => {
		const kind = positions.length > 1 ? "multi_select" : "single_select";
		const visit = webPatientVisit(kind, false, code, lateClick);
		const path =
			lateClick === "repeat" ? "/data/visits[1]/patient" : webPatientPath;
		const device = webAppsDevice();
		const worker = heldWorker();
		const mutation = await recordEntry(
			device,
			async (controller) => {
				if (lateClick === "repeat") {
					expect(await controller.addRepeatAsync(webVisits)).toBe(0);
					expect(await controller.addRepeatAsync(webVisits)).toBe(1);
				}
				const patient = () =>
					controller.store.getState()[
						lateClick === "repeat" ? path : webPatient
					];
				const held = worker.hold(lateClick !== undefined);
				const requests = [controller.setValueAtAsync("/data/filter", "both")];
				let results: boolean[];
				try {
					await expect(
						Promise.race([held.reached, requests[0]]),
					).resolves.toBeUndefined();
					const rows = patient().choices ?? [];
					const clicked = positions.map((index) => rows[index]);
					expect(clicked.map(({ label }) => label).join(" and ")).toBe(
						patientName,
					);
					// The engine has Ada at index 0 during the live count read,
					// but only Bea was offered to the worker.
					if (lateClick)
						requests.push(controller.setValueAtAsync(path, "patient-1", [0]));
					requests.push(
						controller.setValueAtAsync(
							path,
							choiceWidgetAnswer(rows, clicked, true),
							caseChoicePositions(rows, clicked, true),
						),
					);
				} finally {
					held.release();
					results = await Promise.all(requests);
				}
				expect(results).toEqual(lateClick ? [true, false, true] : [true, true]);
				expect(patient().choices?.map(({ label }) => label)).toEqual(
					code === "case_id" ? ["Ada", "Bea"] : ["Ada", "Bea", "Cora"],
				);
				expect(patient()).toMatchObject({
					value,
					valid: false,
					webChoiceRefused: true,
				});
				expect((await controller.validateAllAsync()).kind).toBe("invalid");
				expect(await controller.setValueAtAsync(path, "")).toBe(true);
			},
			visit,
			form,
			worker.workerFactory,
			undefined,
			opened,
		);
		const replay = (submission: SubmissionMutation) =>
			buildCaseOperationProgramWithRuntime({
				blueprint: visit,
				opening: opened,
				mutation: submission,
				projection: validateCaptureSubmissionProjection(submission),
				identity,
				device,
			});
		expect((await replay(mutation)).program).toBeDefined();

		// A further completed answer puts the old list outside the interval
		// in which this click could have been queued.
		const expired = withHistory(mutation, (history) => {
			const clicked = history.actions.findIndex(
				(action) =>
					action.kind === "answers" &&
					action.answers.some((answer) => answer.path === path),
			);
			expect(history.actions[clicked]).toMatchObject({
				answers: [{ value, choicePositions: positions }],
			});
			return insertAction(history, clicked, {
				kind: "answers",
				answers: [{ path: "/data/filter", value: "both" }],
			});
		});
		await expect(replay(expired)).rejects.toThrow(UNREACHABLE);

		if (kind === "multi_select") {
			// A appeared at index 1 in the old list and 2 in the new one,
			// but never at both positions together.
			const mixed = withHistory(mutation, (history) => ({
				...history,
				actions: history.actions.map((action) =>
					action.kind === "answers" && action.answers[0]?.choicePositions
						? {
								...action,
								answers: [{ ...action.answers[0], choicePositions: [1, 2] }],
							}
						: action,
				),
			}));
			await expect(replay(mixed)).rejects.toThrow(UNREACHABLE);
		}
	},
);
