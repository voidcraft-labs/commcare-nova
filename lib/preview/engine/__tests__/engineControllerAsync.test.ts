import { afterEach, describe, expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { caseListConfig, editDoc } from "@/lib/__tests__/docHelpers";
import { ownCaseUuidFor } from "@/lib/doc/__tests__/ownCaseFixture";
import { createBlueprintDocStore } from "@/lib/doc/store";
import {
	type CaseOperation,
	collectTranslationUnits,
	makeTranslationUnitId,
	materializableCaseTypes,
	type Uuid,
} from "@/lib/domain";
import {
	literal,
	matchAll,
	matchNone,
	sessionUserProperty,
	term,
} from "@/lib/domain/expression";
import { proseText } from "@/lib/domain/prose";
import { createInProcessXPathWorkerFactory } from "../../xpath/inProcessWorkerClient";
import type { XPathWorkerFactory } from "../../xpath/workerClient";
import { XPathRuntime } from "../../xpath/workerClient";
import type { XPathWorkerEvaluateRequest } from "../../xpath/workerProtocol";
import { evaluateXPathWorkerRequest } from "../../xpath/workerRuntime";
import {
	EngineController,
	type EngineValidationCompletion,
} from "../engineController";
import type { ResolvedPreviewIdentity } from "../identity";
import { previewLookupData } from "../lookupEvaluation";
import {
	admittedControllerDoc,
	applyControllerEdit,
	type ControllerDocSource,
	type ControllerFieldSource,
} from "./fixtures/controllerDoc";
import {
	androidDevice,
	TEST_ANDROID_DEVICE_ID,
} from "./fixtures/previewDevices";
import { sectionEntryDoc } from "./fixtures/sectionEntry";

/** The install id of the session's Android device, which arrives after an
 *  entry began on another: the same platform, so the entry rebuilds in
 *  place with its context healed. */
const ARRIVING_DEVICE_ID = "5b7d0c1e-2f43-4a65-8b9c-0d1e2f3a4b5c";
const arrivingAndroidDevice = () => ({
	...androidDevice(),
	androidDeviceId: ARRIVING_DEVICE_ID,
});

const controllers = new Set<EngineController>();
function ownedController(
	...args: ConstructorParameters<typeof EngineController>
) {
	const ctrl = new EngineController(...args);
	controllers.add(ctrl);
	return ctrl;
}

/** Observe the actual host protocol while the default dispatcher executes every expression. */
function observedFactory(
	requests: XPathWorkerEvaluateRequest[],
): XPathWorkerFactory {
	const factory = createInProcessXPathWorkerFactory();
	return () => {
		const port = factory();
		return {
			...port,
			postMessage(message) {
				if (message.operation === "evaluate") requests.push(message);
				port.postMessage(message);
			},
		};
	};
}

const MODULE_UUID = testUuid("async-module");
const FORM_UUID = testUuid("async-form");
const FIELD_UUID = testUuid("async-field");
const SECOND_FIELD_UUID = testUuid("async-second-field");
const RESULT_FIELD_UUID = testUuid("async-result-field");
const REPEAT_UUID = testUuid("async-repeat-field");
const REPEAT_CHILD_UUID = testUuid("async-repeat-child-field");
const OTHER_FORM_UUID = testUuid("async-other-form");
const OPERATION_UUID = testUuid("async-case-operation");

function docWith(...fields: ControllerFieldSource[]): ControllerDocSource {
	return {
		appId: "app",
		appName: "App",
		connectRoles: [],
		appSettings: { showSavedForms: false, showIncompleteForms: false },
		caseTypes: null,
		modules: {
			[MODULE_UUID]: { uuid: MODULE_UUID, id: "module", name: "Module" },
		},
		forms: {
			[FORM_UUID]: {
				uuid: FORM_UUID,
				id: "form",
				name: "Form",
				type: "survey",
			},
		},
		fields: Object.fromEntries(fields.map((field) => [field.uuid, field])),
		moduleOrder: [MODULE_UUID],
		formOrder: { [MODULE_UUID]: [FORM_UUID] },
		fieldOrder: { [FORM_UUID]: fields.map((field) => field.uuid) as Uuid[] },
	};
}

function controller(...fields: ControllerFieldSource[]): EngineController {
	const store = createBlueprintDocStore();
	store.getState().load(admittedControllerDoc(docWith(...fields)));
	store.getState().startTracking();
	const runtime = new XPathRuntime({
		workerFactory: createInProcessXPathWorkerFactory(),
	});
	const result = ownedController(runtime);
	result.setDocStore(store);
	return result;
}

function controllerForDoc(
	doc: ControllerDocSource,
	evaluate?: Parameters<typeof createInProcessXPathWorkerFactory>[0],
	requests?: XPathWorkerEvaluateRequest[],
): EngineController {
	const store = createBlueprintDocStore();
	store.getState().load(admittedControllerDoc(doc));
	store.getState().startTracking();
	const runtime = new XPathRuntime({
		workerFactory:
			requests === undefined
				? createInProcessXPathWorkerFactory(evaluate)
				: observedFactory(requests),
	});
	const result = ownedController(runtime);
	result.setDocStore(store);
	return result;
}

afterEach(async () => {
	for (const ctrl of controllers) ctrl.dispose();
	await Promise.all([...controllers].map((ctrl) => ctrl.awaitSettled()));
	controllers.clear();
	vi.useRealTimers();
});

describe("EngineController async runtime", () => {
	it("defers required errors until submission while blur still checks authored constraints", async () => {
		const ctrl = controller({
			uuid: FIELD_UUID,
			id: "name",
			kind: "text",
			label: proseText("Name"),
			required: matchAll(),
			validate: ". = 'Ada'",
			validate_msg: proseText("Enter Ada"),
		});
		await ctrl.activateFormAsync(FORM_UUID);
		await ctrl.onTouchAsync(FIELD_UUID);
		expect(ctrl.store.getState()[FIELD_UUID]).toMatchObject({
			touched: true,
			valid: true,
		});
		expect(ctrl.store.getState()[FIELD_UUID]?.errorMessage).toBeUndefined();

		expect(await ctrl.validateAllAsync()).toMatchObject({ kind: "invalid" });
		await ctrl.onTouchAsync(FIELD_UUID);
		expect(ctrl.store.getState()[FIELD_UUID]).toMatchObject({
			valid: false,
			errorMessage: "This field is required",
		});

		await ctrl.onValueChangeAsync(FIELD_UUID, "Grace");
		await ctrl.onTouchAsync(FIELD_UUID);
		expect(ctrl.store.getState()[FIELD_UUID]).toMatchObject({
			valid: false,
			errorMessage: "Enter Ada",
		});
		await ctrl.onValueChangeAsync(FIELD_UUID, "Ada");
		await ctrl.onTouchAsync(FIELD_UUID);
		expect(ctrl.store.getState()[FIELD_UUID]).toMatchObject({
			valid: true,
		});
		expect(await ctrl.validateAllAsync()).toEqual({ kind: "valid" });
	});

	it("retains every rapid raw edit and reconciles their shared async DAG once", async () => {
		const ctrl = controller(
			{
				uuid: FIELD_UUID,
				id: "first",
				kind: "text",
				label: proseText("First"),
			},
			{
				uuid: SECOND_FIELD_UUID,
				id: "second",
				kind: "text",
				label: proseText("Second"),
			},
			{
				uuid: RESULT_FIELD_UUID,
				id: "combined",
				kind: "hidden",
				calculate: "sleep(0, concat(/data/first, '-', /data/second))",
			},
		);
		await ctrl.activateFormAsync(FORM_UUID);

		const first = ctrl.onValueChangeAsync(FIELD_UUID, "A");
		const second = ctrl.onValueChangeAsync(SECOND_FIELD_UUID, "B");
		await Promise.all([first, second]);

		expect(ctrl.store.getState()[FIELD_UUID]?.value).toBe("A");
		expect(ctrl.store.getState()[SECOND_FIELD_UUID]?.value).toBe("B");
		expect(ctrl.store.getState()[RESULT_FIELD_UUID]?.value).toBe("A-B");
		expect(ctrl.entryStore.getState().fault).toBeUndefined();
		ctrl.dispose();
	});

	it("preserves typed default values in later worker-world deltas", async () => {
		const ctrl = controller(
			{
				uuid: FIELD_UUID,
				id: "count",
				kind: "int",
				label: proseText("Count"),
				default_value: "0",
			},
			{
				uuid: RESULT_FIELD_UUID,
				id: "count_is_true",
				kind: "hidden",
				calculate: "boolean(/data/count)",
			},
		);

		await ctrl.activateFormAsync(FORM_UUID);

		expect(ctrl.store.getState()[FIELD_UUID]?.value).toBe("0");
		// Recalculate.wrapData holds a boolean result as BooleanData under any
		// bind, and XFormAnswerDataSerializer submits it as 0 or 1.
		expect(ctrl.store.getState()[RESULT_FIELD_UUID]?.value).toBe("0");
		expect(ctrl.entryStore.getState().fault).toBeUndefined();
		ctrl.dispose();
	});

	it("retains a cleared answer when a rebuild supersedes pending blur validation", async () => {
		const ctrl = controller({
			uuid: FIELD_UUID,
			id: "answer",
			kind: "text",
			label: proseText("Answer"),
			default_value: "'original'",
		});
		try {
			await ctrl.activateFormAsync(FORM_UUID);
			const edit = ctrl.onValueChangeAsync(FIELD_UUID, "");
			const blur = ctrl.onTouchAsync(FIELD_UUID);
			const rebuild = ctrl.rebuildActiveFormAsync(FORM_UUID);
			await Promise.all([edit, blur, rebuild]);
			expect(ctrl.store.getState()[FIELD_UUID]).toMatchObject({
				value: "",
				touched: true,
			});
			expect(ctrl.entryStore.getState().fault).toBeUndefined();
		} finally {
			ctrl.dispose();
		}
	});

	it("retains an in-focus cleared answer through a same-entry rebuild without showing validation", async () => {
		const ctrl = controller({
			uuid: FIELD_UUID,
			id: "answer",
			kind: "text",
			label: proseText("Answer"),
			default_value: "'original'",
			required: matchAll(),
		});
		try {
			await ctrl.activateFormAsync(FORM_UUID);
			const edit = ctrl.onValueChangeAsync(FIELD_UUID, "");
			const rebuild = ctrl.rebuildActiveFormAsync(FORM_UUID);
			await Promise.all([edit, rebuild]);
			await ctrl.rebuildActiveFormAsync(FORM_UUID);
			expect(ctrl.store.getState()[FIELD_UUID]).toMatchObject({
				value: "",
				touched: false,
			});
			expect(ctrl.entryStore.getState().fault).toBeUndefined();
			expect(await ctrl.validateAllAsync()).toMatchObject({ kind: "invalid" });
		} finally {
			ctrl.dispose();
		}
	});

	it("settles a staged value before a superseding blur validates it", async () => {
		const ctrl = controller(
			{
				uuid: FIELD_UUID,
				id: "first",
				kind: "text",
				label: proseText("First"),
			},
			{
				uuid: RESULT_FIELD_UUID,
				id: "copy",
				kind: "hidden",
				calculate: "sleep(0, /data/first)",
			},
		);
		await ctrl.activateFormAsync(FORM_UUID);

		const edit = ctrl.onValueChangeAsync(FIELD_UUID, "latest");
		const blur = ctrl.onTouchAsync(FIELD_UUID);
		await Promise.all([edit, blur]);

		expect(ctrl.store.getState()[FIELD_UUID]).toMatchObject({
			value: "latest",
			touched: true,
		});
		expect(ctrl.store.getState()[RESULT_FIELD_UUID]?.value).toBe("latest");
		expect(await ctrl.validateAllAsync()).toEqual({ kind: "valid" });
		ctrl.dispose();
	});

	it("finishes each queued repeat addition before the next mutates topology", async () => {
		vi.useFakeTimers();
		const doc = docWith(
			{
				uuid: REPEAT_UUID,
				id: "items",
				kind: "repeat",
				label: proseText("Items"),
				repeat_mode: "user_controlled",
			},
			{
				uuid: REPEAT_CHILD_UUID,
				id: "name",
				kind: "text",
				label: proseText("Name"),
				default_value: "sleep(1, 'ready')",
			},
		);
		doc.fieldOrder = {
			[FORM_UUID]: [REPEAT_UUID],
			[REPEAT_UUID]: [REPEAT_CHILD_UUID],
		};
		const ctrl = controllerForDoc(doc);
		const activation = ctrl.activateFormAsync(FORM_UUID);
		await vi.runAllTimersAsync();
		await activation;

		const first = ctrl.addRepeatAsync(REPEAT_UUID);
		const second = ctrl.addRepeatAsync(REPEAT_UUID);
		await vi.runAllTimersAsync();
		await expect(Promise.all([first, second])).resolves.toEqual([0, 1]);

		expect(ctrl.getRepeatCount(REPEAT_UUID)).toBe(2);
		expect(ctrl.store.getState()["/data/items[0]/name"]?.value).toBe("ready");
		expect(ctrl.store.getState()["/data/items[1]/name"]?.value).toBe("ready");
		expect(ctrl.entryStore.getState().fault).toBeUndefined();

		const compactions: unknown[] = [];
		ctrl.subscribeRepeatCompaction((event) => compactions.push(event));
		const removal = ctrl.removeRepeatAsync(REPEAT_UUID, 0);
		const replacement = ctrl.addRepeatAsync(REPEAT_UUID);
		await vi.runAllTimersAsync();
		await expect(Promise.all([removal, replacement])).resolves.toEqual([
			true,
			1,
		]);
		expect(compactions).toHaveLength(1);
		expect(ctrl.getRepeatCount(REPEAT_UUID)).toBe(2);
		expect(ctrl.store.getState()["/data/items[1]/name"]?.value).toBe("ready");
		ctrl.dispose();
	});

	it("reapplies untouched defaults when an async rebuild restores repeat rows", async () => {
		const doc = docWith(
			{
				uuid: REPEAT_UUID,
				id: "items",
				kind: "repeat",
				label: proseText("Items"),
				repeat_mode: "user_controlled",
			},
			{
				uuid: REPEAT_CHILD_UUID,
				id: "name",
				kind: "text",
				label: proseText("Name"),
				default_value: "sleep(0, 'ready')",
			},
		);
		doc.fieldOrder = {
			[FORM_UUID]: [REPEAT_UUID],
			[REPEAT_UUID]: [REPEAT_CHILD_UUID],
		};
		const ctrl = controllerForDoc(doc);
		await ctrl.activateFormAsync(FORM_UUID);
		await ctrl.addRepeatAsync(REPEAT_UUID);
		await ctrl.addRepeatAsync(REPEAT_UUID);
		expect(ctrl.store.getState()["/data/items[1]/name"]?.value).toBe("ready");

		await ctrl.rebuildActiveFormAsync(FORM_UUID);

		expect(ctrl.getRepeatCount(REPEAT_UUID)).toBe(2);
		expect(ctrl.store.getState()["/data/items[0]/name"]?.value).toBe("ready");
		expect(ctrl.store.getState()["/data/items[1]/name"]?.value).toBe("ready");
		expect(ctrl.entryStore.getState().fault).toBeUndefined();
		ctrl.dispose();
	});

	it("never reverts an answer while a refused insert is probed again", async () => {
		// The probe inserts a row, waits on the worker, then restores the entry
		// from its checkpoint. A write accepted meanwhile would be reverted by
		// that restore, so the probe holds the revision indivisible.
		let armed = false;
		let reached: () => void = () => {};
		const probeReached = new Promise<void>((resolve) => {
			reached = resolve;
		});
		let release: () => void = () => {};
		const probeReleased = new Promise<void>((resolve) => {
			release = resolve;
		});
		const doc = docWith(
			{
				uuid: FIELD_UUID,
				id: "answer",
				kind: "text",
				label: proseText("Answer"),
			},
			{
				uuid: REPEAT_UUID,
				id: "visits",
				kind: "repeat",
				label: proseText("Visits"),
				repeat_mode: "user_controlled",
			},
			{
				uuid: REPEAT_CHILD_UUID,
				id: "n",
				kind: "int",
				label: proseText("Number"),
				default_value: "concat('a', 'b')",
			},
		);
		doc.fieldOrder = {
			[FORM_UUID]: [FIELD_UUID, REPEAT_UUID],
			[REPEAT_UUID]: [REPEAT_CHILD_UUID],
		};
		const store = createBlueprintDocStore();
		store.getState().load(admittedControllerDoc(doc));
		store.getState().startTracking();
		const ctrl = ownedController(
			new XPathRuntime({
				workerFactory: createInProcessXPathWorkerFactory(
					async (request, tools) => {
						if (armed && request.source.includes("'cd'")) {
							armed = false;
							reached();
							await probeReleased;
						}
						return evaluateXPathWorkerRequest(request, tools);
					},
				),
			}),
		);
		ctrl.setDocStore(store);
		await ctrl.activateFormAsync(FORM_UUID);
		await ctrl.addRepeatAsync(REPEAT_UUID);
		const repeatKey = REPEAT_UUID;
		expect(ctrl.store.getState()[repeatKey]?.insertRefusal).toMatchObject({
			value: "ab",
		});
		await expect(ctrl.onValueChangeAsync(FIELD_UUID, "before")).resolves.toBe(
			true,
		);

		armed = true;
		applyControllerEdit(store, [
			{
				kind: "updateField",
				uuid: REPEAT_CHILD_UUID,
				targetKind: "int",
				patch: {
					default_value: {
						kind: "call",
						fn: "sleep",
						args: [term(literal(0)), term(literal("cd"))],
					},
				},
			},
		]);
		await probeReached;
		expect(ctrl.entryStore.getState().topologySettling).toBe(true);
		const during = ctrl.onValueChangeAsync(FIELD_UUID, "during");
		release();
		await expect(during).resolves.toBe(false);
		await ctrl.awaitSettled();

		expect(ctrl.store.getState()[FIELD_UUID]?.value).toBe("before");
		expect(ctrl.store.getState()[repeatKey]?.insertRefusal).toMatchObject({
			value: "cd",
		});
		expect(ctrl.entryStore.getState().topologySettling).toBe(false);
		expect(ctrl.entryStore.getState().fault).toBeUndefined();
		await expect(ctrl.onValueChangeAsync(FIELD_UUID, "after")).resolves.toBe(
			true,
		);
		expect(ctrl.store.getState()[FIELD_UUID]?.value).toBe("after");
		ctrl.dispose();
	});

	it("rejects a positional edit while repeat compaction owns topology", async () => {
		vi.useFakeTimers();
		const doc = docWith(
			{
				uuid: REPEAT_UUID,
				id: "items",
				kind: "repeat",
				label: proseText("Items"),
				repeat_mode: "user_controlled",
			},
			{
				uuid: REPEAT_CHILD_UUID,
				id: "name",
				kind: "text",
				label: proseText("Name"),
				default_value: "sleep(1, 'ready')",
			},
		);
		doc.fieldOrder = {
			[FORM_UUID]: [REPEAT_UUID],
			[REPEAT_UUID]: [REPEAT_CHILD_UUID],
		};
		const ctrl = controllerForDoc(doc);
		const activation = ctrl.activateFormAsync(FORM_UUID);
		await vi.runAllTimersAsync();
		await activation;
		const additions = [
			ctrl.addRepeatAsync(REPEAT_UUID),
			ctrl.addRepeatAsync(REPEAT_UUID),
			ctrl.addRepeatAsync(REPEAT_UUID),
		];
		await vi.runAllTimersAsync();
		await Promise.all(additions);
		await ctrl.setValueAtAsync("/data/items[0]/name", "first");
		await ctrl.setValueAtAsync("/data/items[1]/name", "second");
		await ctrl.setValueAtAsync("/data/items[2]/name", "third");

		const removal = ctrl.removeRepeatAsync(REPEAT_UUID, 0);
		expect(ctrl.entryStore.getState().topologySettling).toBe(true);
		await expect(
			ctrl.setValueAtAsync("/data/items[1]/name", "stale positional edit"),
		).resolves.toBe(false);
		await vi.runAllTimersAsync();
		await expect(removal).resolves.toBe(true);

		expect(ctrl.store.getState()["/data/items[0]/name"]?.value).toBe("second");
		expect(ctrl.store.getState()["/data/items[1]/name"]?.value).toBe("third");
		expect(ctrl.entryStore.getState().topologySettling).toBe(false);
		ctrl.dispose();
	});

	it("initializes one worker world per revision and reuses its snapshots", async () => {
		const requests: XPathWorkerEvaluateRequest[] = [];
		const ctrl = controllerForDoc(
			docWith(
				{
					uuid: FIELD_UUID,
					id: "answer",
					kind: "text",
					label: proseText("Answer"),
				},
				{
					uuid: RESULT_FIELD_UUID,
					id: "copy",
					kind: "hidden",
					calculate: "/data/answer",
				},
				{
					uuid: SECOND_FIELD_UUID,
					id: "result",
					kind: "hidden",
					calculate: "/data/copy",
				},
			),
			undefined,
			requests,
		);
		await ctrl.activateFormAsync(FORM_UUID);
		requests.length = 0;
		await ctrl.onValueChangeAsync(FIELD_UUID, "changed");

		expect(requests.length).toBeGreaterThan(1);
		expect(requests[0]?.instances).toMatchObject({ initializeWorld: true });
		expect(requests[0]?.instances.main).toBeDefined();
		for (const request of requests.slice(1)) {
			expect(request.instances.initializeWorld).toBe(false);
			expect(request.instances.main).toBeUndefined();
			expect(request.instances.secondary).toBeUndefined();
		}
		ctrl.dispose();
	});

	it("publishes case-write-only edits without starting a worker revision", async () => {
		const requests: XPathWorkerEvaluateRequest[] = [];
		const doc = docWith(
			{
				uuid: FIELD_UUID,
				id: "answer",
				kind: "hidden",
				calculate: "sleep(0, 'ready')",
				caseWrite: { caseType: "patient", property: "age" },
			},
			{
				uuid: SECOND_FIELD_UUID,
				id: "case_name",
				kind: "hidden",
				calculate: "'Patient'",
				caseWrite: { caseType: "patient", property: "case_name" },
			},
		);
		doc.caseTypes = [
			{
				name: "patient",
				properties: [
					{
						name: "case_name",
						label: proseText("Name"),
						data_type: "text",
					},
					{
						name: "age",
						label: proseText("Age"),
						data_type: "text",
					},
					{
						name: "nickname",
						label: proseText("Nickname"),
						data_type: "text",
					},
				],
			},
		];
		doc.modules[MODULE_UUID] = {
			...doc.modules[MODULE_UUID],
			caseType: "patient",
			caseListConfig: caseListConfig([{ field: "case_name", header: "Name" }]),
		};
		doc.forms[FORM_UUID] = {
			...doc.forms[FORM_UUID],
			type: "registration",
		};
		const store = createBlueprintDocStore();
		store.getState().load(admittedControllerDoc(doc));
		store.getState().startTracking();
		const ctrl = ownedController(
			new XPathRuntime({
				workerFactory: observedFactory(requests),
			}),
		);
		ctrl.setDocStore(store);
		await ctrl.activateFormAsync(FORM_UUID);
		const entryKey = ctrl.entryKey;
		if (entryKey === undefined) throw new Error("Expected entry");
		requests.length = 0;
		const before = store.getState().doc;

		// The answer now saves to `nickname` in place of `age`: the own case's
		// write moves, and nothing a worker evaluates changes.
		const ownCase = ownCaseUuidFor(FORM_UUID);
		applyControllerEdit(store, [
			{
				kind: "updateForm",
				uuid: FORM_UUID,
				patch: {},
				caseOperationPatch: {
					operation: "remove-write",
					uuid: ownCase,
					key: { property: "age" },
				},
			},
			{
				kind: "updateForm",
				uuid: FORM_UUID,
				patch: {},
				caseOperationPatch: {
					operation: "add-write",
					uuid: ownCase,
					value: {
						property: "nickname",
						value: { kind: "term", term: { kind: "field", uuid: FIELD_UUID } },
					},
				},
			},
		]);
		await ctrl.awaitSettled();

		expect(store.getState().doc.caseTypes).toBe(before.caseTypes);
		expect(store.getState().doc.fields).toBe(before.fields);
		expect(store.getState().doc.fieldOrder).toBe(before.fieldOrder);
		expect(
			requests.map((request) => ({
				profile: request.profile,
				source: request.source,
			})),
		).toEqual([]);
		const snapshot = await ctrl.computeSubmissionMutationAsync({}, entryKey);
		expect(snapshot?.documentState).toBe(store.getState().doc);
		const own = snapshot?.documentState.forms[FORM_UUID]?.caseOperations?.[0];
		expect(own?.writes?.map((write) => write.property)).toEqual(["nickname"]);
		expect(snapshot?.mutation.kind).toBe("registration");
		expect(
			snapshot?.mutation.operationAnswers?.root.find(
				(entry) => entry.fieldUuid === FIELD_UUID,
			)?.value,
		).toBe("ready");
		expect(ctrl.entryStore.getState().fault).toBeUndefined();
		ctrl.dispose();
	});

	it("retains a neutral document snapshot while a successor value revision settles", async () => {
		vi.useFakeTimers();
		const store = createBlueprintDocStore();
		store.getState().load(
			admittedControllerDoc(
				docWith(
					{
						uuid: FIELD_UUID,
						id: "answer",
						kind: "text",
						label: proseText("Answer"),
					},
					{
						uuid: RESULT_FIELD_UUID,
						id: "copy",
						kind: "hidden",
						calculate: "sleep(20, /data/answer)",
					},
				),
			),
		);
		store.getState().startTracking();
		const ctrl = ownedController(
			new XPathRuntime({ workerFactory: createInProcessXPathWorkerFactory() }),
		);
		ctrl.setDocStore(store);
		const activation = ctrl.activateFormAsync(FORM_UUID);
		await vi.runAllTimersAsync();
		await expect(activation).resolves.toBe(true);
		const entryKey = ctrl.entryKey;
		if (entryKey === undefined) throw new Error("Expected entry");

		const firstEdit = ctrl.onValueChangeAsync(FIELD_UUID, "first");
		await vi.advanceTimersByTimeAsync(0);
		applyControllerEdit(store, [
			{
				kind: "updateField",
				uuid: FIELD_UUID,
				targetKind: "text",
				patch: { label: proseText("Renamed answer") },
			},
		]);
		const secondEdit = ctrl.onValueChangeAsync(FIELD_UUID, "second");
		expect(ctrl.entryStore.getState().settling).toBe(true);
		await vi.runAllTimersAsync();
		await Promise.all([firstEdit, secondEdit]);

		const snapshot = await ctrl.computeSubmissionMutationAsync({}, entryKey);
		expect(snapshot?.documentState).toBe(store.getState().doc);
		expect(ctrl.store.getState()[RESULT_FIELD_UUID]?.value).toBe("second");
		expect(ctrl.entryStore.getState().fault).toBeUndefined();
		ctrl.dispose();
	});

	it("refreshes app-wide writer-derived case types before reconciling a neutral document", async () => {
		vi.useFakeTimers();
		const operation = {
			uuid: OPERATION_UUID,
			id: "type_score",
			action: "update",
			caseType: "patient",
			target: { kind: "session" },
			writes: [{ property: "score", value: term(literal(7)) }],
		} satisfies CaseOperation;
		const doc = docWith(
			{
				uuid: FIELD_UUID,
				id: "source",
				kind: "text",
				label: proseText("Source"),
			},
			{
				uuid: RESULT_FIELD_UUID,
				id: "score",
				kind: "hidden",
				calculate: "sleep(20, /data/source)",
				caseWrite: { caseType: "patient", property: "score" },
			},
			{
				uuid: SECOND_FIELD_UUID,
				id: "case_name",
				kind: "hidden",
				calculate: "'Patient'",
				caseWrite: { caseType: "patient", property: "case_name" },
			},
		);
		doc.modules[MODULE_UUID] = {
			...doc.modules[MODULE_UUID],
			caseType: "patient",
			caseListConfig: caseListConfig([{ field: "case_name", header: "Name" }]),
		};
		doc.forms[FORM_UUID] = {
			...doc.forms[FORM_UUID],
			type: "registration",
		};
		doc.forms[OTHER_FORM_UUID] = {
			uuid: OTHER_FORM_UUID,
			id: "other_form",
			name: "Other form",
			type: "followup",
			caseOperations: [operation],
		};
		doc.formOrder[MODULE_UUID] = [FORM_UUID, OTHER_FORM_UUID];
		const otherNote = testUuid("other-form-note");
		doc.fields[otherNote] = {
			uuid: otherNote,
			id: "notes",
			kind: "text",
			label: proseText("Notes"),
		};
		doc.fieldOrder[OTHER_FORM_UUID] = [otherNote];
		doc.caseTypes = [
			{
				name: "patient",
				properties: [{ name: "score", label: proseText("Score") }],
			},
		];

		const store = createBlueprintDocStore();
		store.getState().load(admittedControllerDoc(doc));
		store.getState().startTracking();
		const ctrl = ownedController(
			new XPathRuntime({ workerFactory: createInProcessXPathWorkerFactory() }),
		);
		ctrl.setDocStore(store);
		const activation = ctrl.activateFormAsync(FORM_UUID);
		await vi.runAllTimersAsync();
		await expect(activation).resolves.toBe(true);

		const firstEdit = ctrl.onValueChangeAsync(FIELD_UUID, "7");
		await vi.advanceTimersByTimeAsync(0);
		applyControllerEdit(store, [
			{
				kind: "updateForm",
				uuid: OTHER_FORM_UUID,
				patch: {},
				caseOperationPatch: {
					operation: "update-write",
					uuid: OPERATION_UUID,
					key: { property: "score" },
					patch: { value: term(literal("text score")) },
				},
			},
		]);
		expect(
			materializableCaseTypes(store.getState().doc)[0]?.properties.find(
				(property) => property.name === "score",
			)?.data_type,
		).toBe("text");
		const secondEdit = ctrl.onValueChangeAsync(FIELD_UUID, "8");
		await vi.runAllTimersAsync();
		await Promise.all([firstEdit, secondEdit]);

		const entryKey = ctrl.entryKey;
		if (entryKey === undefined) throw new Error("Expected entry");
		const snapshot = await ctrl.computeSubmissionMutationAsync({}, entryKey);
		expect(snapshot?.documentState).toBe(store.getState().doc);
		expect(snapshot?.mutation.kind).toBe("registration");
		expect(
			snapshot?.mutation.operationAnswers?.root.find(
				(entry) => entry.fieldUuid === RESULT_FIELD_UUID,
			)?.value,
		).toBe("8");
		expect(ctrl.entryStore.getState().fault).toBeUndefined();
		ctrl.dispose();
	});

	it("exposes the lookup snapshot captured by the active entry", async () => {
		const first = previewLookupData({
			projectRevision: "1",
			definitions: [],
			rowsByTable: new Map(),
		});
		const refreshed = previewLookupData({
			projectRevision: "2",
			definitions: [],
			rowsByTable: new Map(),
		});
		const ctrl = controller({
			uuid: FIELD_UUID,
			id: "answer",
			kind: "text",
			label: proseText("Answer"),
		});
		ctrl.setLookupData(first);
		await ctrl.activateFormAsync(FORM_UUID);
		ctrl.setLookupData(refreshed);

		expect(ctrl.previewLookupDataSnapshot).toBe(first);
		await ctrl.restartActiveEntryAsync();
		expect(ctrl.previewLookupDataSnapshot).toBe(refreshed);
		ctrl.dispose();
	});

	it("surfaces a form-link worker failure instead of choosing a route", async () => {
		const ctrl = controllerForDoc(
			docWith({
				uuid: FIELD_UUID,
				id: "answer",
				kind: "text",
				label: proseText("Answer"),
			}),
			(request) => {
				if (request.profile === "form-link") throw new Error("worker failed");
				return "";
			},
		);
		await ctrl.activateFormAsync(FORM_UUID);
		const entryKey = ctrl.entryKey;
		if (entryKey === undefined) throw new Error("Expected entry");

		await expect(
			ctrl.evaluateFormLinkXPath(
				"true()",
				{ contextPath: "", position: 1 },
				entryKey,
			),
		).rejects.toThrow("after-submit route");
		expect(ctrl.entryStore.getState().fault?.operation).toBe("submission");
		ctrl.dispose();
	});

	it("runs every after-submit XPath in one worker revision and world", async () => {
		const requests: XPathWorkerEvaluateRequest[] = [];
		const ctrl = controllerForDoc(
			docWith({
				uuid: FIELD_UUID,
				id: "answer",
				kind: "text",
				label: proseText("Answer"),
			}),
			(request) => {
				requests.push(request);
				return request.source;
			},
		);
		await ctrl.activateFormAsync(FORM_UUID);
		const entryKey = ctrl.entryKey;
		if (entryKey === undefined) throw new Error("Expected entry");
		requests.length = 0;

		await expect(
			ctrl.evaluateFormLinkXPaths(entryKey, async (evaluate) => {
				const first = await evaluate("first", {
					worldKey: "after-submit-world",
					initializeWorld: true,
					secondary: [],
					contextPath: "",
				});
				const second = await evaluate("second", {
					worldKey: "after-submit-world",
					initializeWorld: false,
					contextPath: "",
				});
				return [first, second];
			}),
		).resolves.toEqual(["first", "second"]);

		expect(requests).toHaveLength(2);
		expect(new Set(requests.map((request) => request.revision)).size).toBe(1);
		expect(
			requests.map((request) => request.instances.initializeWorld),
		).toEqual([true, false]);
		expect(requests[1]?.instances.secondary).toBeUndefined();
		ctrl.dispose();
	});

	it("publishes a staged entry only after worker defaults settle", async () => {
		const ctrl = controller({
			uuid: FIELD_UUID,
			id: "answer",
			kind: "text",
			label: proseText("Answer"),
			default_value: "sleep(0, 'ready')",
		});

		const activation = ctrl.activateFormAsync(FORM_UUID);
		expect(ctrl.entryStore.getState().settling).toBe(true);
		await expect(activation).resolves.toBe(true);
		expect(ctrl.entryStore.getState()).toMatchObject({
			formUuid: FORM_UUID,
			settling: false,
			fault: undefined,
		});
		expect(ctrl.store.getState()[FIELD_UUID]?.value).toBe("ready");
		ctrl.dispose();
	});

	it("restarts activation from the latest document when an edit lands while the worker settles", async () => {
		vi.useFakeTimers();
		const store = createBlueprintDocStore();
		store.getState().load(
			admittedControllerDoc(
				docWith({
					uuid: FIELD_UUID,
					id: "answer",
					kind: "text",
					label: proseText("Answer"),
					default_value: "sleep(10, 'old-default')",
				}),
			),
		);
		store.getState().startTracking();
		const ctrl = ownedController(
			new XPathRuntime({ workerFactory: createInProcessXPathWorkerFactory() }),
		);
		ctrl.setDocStore(store);

		const activation = ctrl.activateFormAsync(FORM_UUID);
		applyControllerEdit(store, [
			{
				kind: "updateField",
				uuid: FIELD_UUID,
				targetKind: "text",
				patch: {
					default_value: {
						kind: "call",
						fn: "sleep",
						args: [term(literal(0)), term(literal("new-default"))],
					},
				},
			},
		]);
		await vi.runAllTimersAsync();

		await expect(activation).resolves.toBe(true);
		expect(ctrl.store.getState()[FIELD_UUID]?.value).toBe("new-default");
		expect(ctrl.entryStore.getState().fault).toBeUndefined();
		ctrl.dispose();
	});

	it("re-derives untouched worker-backed defaults after a property rename", async () => {
		const propertyUuid = testUuid("async-worker-property");
		const doc = docWith({
			uuid: FIELD_UUID,
			id: "region",
			kind: "text",
			label: proseText("Region"),
			default_value: term({
				...sessionUserProperty(propertyUuid),
				source: "worker-record",
			}),
		});
		doc.userProperties = {
			[propertyUuid]: {
				uuid: propertyUuid,
				slug: "assigned_region",
				label: "Assigned region",
			},
		};
		doc.userPropertyOrder = [propertyUuid];
		const identity: ResolvedPreviewIdentity = {
			actorUserId: "worker",
			ownerId: "worker",
			session: {
				context: { userid: "worker" },
				user: { assigned_region: "north", supervision_area: "south" },
				userPropertySlugs: { [propertyUuid]: "assigned_region" },
			},
			usercase: { assigned_region: "north", supervision_area: "south" },
		};
		const store = createBlueprintDocStore();
		store.getState().load(admittedControllerDoc(doc));
		store.getState().startTracking();
		const ctrl = ownedController(
			new XPathRuntime({ workerFactory: createInProcessXPathWorkerFactory() }),
		);
		ctrl.setDocStore(store);
		ctrl.setPreviewIdentity(identity);
		await ctrl.activateFormAsync(FORM_UUID);
		expect(ctrl.store.getState()[FIELD_UUID]?.value).toBe("north");

		applyControllerEdit(store, [
			{
				kind: "updateUserProperty",
				uuid: propertyUuid,
				patch: { slug: "supervision_area", label: "Supervision area" },
			},
		]);
		await ctrl.awaitSettled();

		expect(ctrl.store.getState()[FIELD_UUID]?.value).toBe("south");
		expect(ctrl.entryStore.getState().fault).toBeUndefined();
		ctrl.dispose();
	});

	it("applies worker defaults added, edited, and retyped into a live form", async () => {
		const store = createBlueprintDocStore();
		store.getState().load(
			admittedControllerDoc(
				docWith({
					uuid: FIELD_UUID,
					id: "answer",
					kind: "text",
					label: proseText("Answer"),
				}),
			),
		);
		store.getState().startTracking();
		const ctrl = ownedController(
			new XPathRuntime({ workerFactory: createInProcessXPathWorkerFactory() }),
		);
		ctrl.setDocStore(store);
		await ctrl.activateFormAsync(FORM_UUID);

		applyControllerEdit(store, [
			{
				kind: "updateField",
				uuid: FIELD_UUID,
				targetKind: "text",
				patch: {
					default_value: {
						kind: "call",
						fn: "sleep",
						args: [term(literal(0)), term(literal("edited-default"))],
					},
				},
			},
		]);
		await ctrl.awaitSettled();
		expect(ctrl.store.getState()[FIELD_UUID]?.value).toBe("edited-default");

		await ctrl.onValueChangeAsync(FIELD_UUID, "typed");
		applyControllerEdit(store, [
			{ kind: "convertField", uuid: FIELD_UUID, toKind: "secret" },
		]);
		await ctrl.awaitSettled();
		expect(ctrl.store.getState()[FIELD_UUID]?.value).toBe("edited-default");

		applyControllerEdit(store, [
			{
				kind: "addField",
				parentUuid: FORM_UUID,
				field: {
					uuid: SECOND_FIELD_UUID,
					id: "added",
					kind: "text",
					label: proseText("Added"),
					default_value: {
						kind: "call",
						fn: "sleep",
						args: [term(literal(0)), term(literal("added-default"))],
					},
				},
			},
		]);
		await ctrl.awaitSettled();
		expect(ctrl.store.getState()[SECOND_FIELD_UUID]?.value).toBe(
			"added-default",
		);
		expect(ctrl.entryStore.getState().fault).toBeUndefined();
		ctrl.dispose();
	});

	it("rebuilds localization changes through the worker while preserving the entry", async () => {
		const greeting = {
			parts: [
				{ kind: "text" as const, text: "Hello " },
				{ kind: "field-ref" as const, uuid: FIELD_UUID },
			],
		};
		const translated = {
			parts: [
				{ kind: "text" as const, text: "Hola " },
				{ kind: "field-ref" as const, uuid: FIELD_UUID },
			],
		};
		const doc = docWith(
			{
				uuid: FIELD_UUID,
				id: "name",
				kind: "text",
				label: proseText("Name"),
			},
			{
				uuid: SECOND_FIELD_UUID,
				id: "greeting",
				kind: "text",
				label: greeting,
			},
			{
				uuid: RESULT_FIELD_UUID,
				id: "copy",
				kind: "hidden",
				calculate: "sleep(0, /data/name)",
			},
		);
		const store = createBlueprintDocStore();
		store.getState().load(admittedControllerDoc(doc));
		store.getState().startTracking();
		const unitId = makeTranslationUnitId("field", SECOND_FIELD_UUID, "label");
		const unit = collectTranslationUnits(store.getState().doc).find(
			(candidate) => candidate.id === unitId,
		);
		if (unit === undefined) throw new Error("Expected translation unit");
		applyControllerEdit(store, [
			{ kind: "addLanguage", language: { language: "spa" }, wireCode: "es" },
			{
				kind: "setTranslation",
				language: "spa",
				unitId,
				entry: {
					value: translated,
					sourceFingerprint: unit.sourceFingerprint,
					origin: "human",
					review: "reviewed",
					translatedFrom: "eng",
				},
			},
		]);
		const ctrl = ownedController(
			new XPathRuntime({ workerFactory: createInProcessXPathWorkerFactory() }),
		);
		ctrl.setDocStore(store);
		ctrl.setPresentationLanguage("spa");
		await ctrl.activateFormAsync(FORM_UUID);
		await ctrl.onValueChangeAsync(FIELD_UUID, "Amina");
		const entryKey = ctrl.entryKey;

		applyControllerEdit(store, [
			{
				kind: "setTranslation",
				language: "spa",
				unitId,
				entry: {
					value: {
						parts: [
							{ kind: "text", text: "Paciente: " },
							{ kind: "field-ref", uuid: FIELD_UUID },
						],
					},
					sourceFingerprint: unit.sourceFingerprint,
					origin: "human",
					review: "reviewed",
					translatedFrom: "eng",
				},
			},
		]);
		await ctrl.awaitSettled();

		expect(ctrl.entryKey).toBe(entryKey);
		expect(ctrl.store.getState()[FIELD_UUID]?.value).toBe("Amina");
		expect(ctrl.store.getState()[RESULT_FIELD_UUID]?.value).toBe("Amina");
		expect(ctrl.store.getState()[SECOND_FIELD_UUID]?.resolvedLabel).toBe(
			"Paciente: Amina",
		);
		expect(ctrl.entryStore.getState().fault).toBeUndefined();
		ctrl.dispose();
	});

	it("keeps an explicitly carried closed case database through provider refresh", async () => {
		const ctrl = controller({
			uuid: RESULT_FIELD_UUID,
			id: "status",
			kind: "hidden",
			calculate:
				"string(instance('casedb')/casedb/case[@case_id='closed-1']/@status)",
		});
		const closedCase = {
			case_id: "closed-1",
			app_id: "app",
			case_type: "patient",
			owner_id: "worker-1",
			status: "closed",
			opened_on: null,
			modified_on: null,
			closed_on: null,
			case_name: "Closed patient",
			external_id: null,
			parent_case_id: null,
			properties: {},
		} as const;
		await ctrl.activateFormAsync(FORM_UUID, undefined, {
			rows: [closedCase],
			indices: [],
		});
		expect(ctrl.store.getState()[RESULT_FIELD_UUID]?.value).toBe("closed");

		ctrl.setCaseDatabaseState({
			required: true,
			status: "ready",
			snapshot: { rows: [], indices: [] },
		});
		await ctrl.awaitSettled();
		expect(ctrl.store.getState()[RESULT_FIELD_UUID]?.value).toBe("closed");
		expect(ctrl.entryStore.getState().fault).toBeUndefined();
		ctrl.dispose();
	});

	it("cancels worker delay and fences the late activation on navigation", async () => {
		vi.useFakeTimers();
		const ctrl = controller({
			uuid: FIELD_UUID,
			id: "answer",
			kind: "text",
			label: proseText("Answer"),
			default_value: "sleep(60000, 'late')",
		});
		const activation = ctrl.activateFormAsync(FORM_UUID);
		await vi.advanceTimersByTimeAsync(0);
		expect(vi.getTimerCount()).toBe(1);

		ctrl.deactivate();
		await expect(activation).resolves.toBe(false);
		await vi.advanceTimersByTimeAsync(0);
		expect(ctrl.formUuid).toBeUndefined();
		expect(ctrl.store.getState()).toEqual({});
		expect(vi.getTimerCount()).toBe(0);
		ctrl.dispose();
	});

	it("submission fences on the entry that finished validation", async () => {
		const ctrl = controller({
			uuid: FIELD_UUID,
			id: "answer",
			kind: "text",
			label: proseText("Answer"),
			required: "sleep(0, true())",
		});
		await ctrl.activateFormAsync(FORM_UUID);
		const entryKey = ctrl.entryKey;
		if (entryKey === undefined) throw new Error("Expected entry");
		expect(await ctrl.validateAllAsync()).toMatchObject({ kind: "invalid" });
		await ctrl.restartActiveEntryAsync();
		await expect(
			ctrl.computeSubmissionMutationAsync({}, entryKey),
		).resolves.toBe(undefined);
		ctrl.dispose();
	});
});

it.each(["visibility", "count"] as const)(
	"keeps %s-driven row insertion indivisible during another worker action",
	async (trigger) => {
		vi.useFakeTimers();
		const page = testUuid("conditional-page");
		const doc = docWith(
			{ uuid: page, id: "page", kind: "section", label: proseText("Page") },
			{
				uuid: FIELD_UUID,
				id: "gate",
				kind: trigger === "count" ? "int" : "text",
				label: proseText("Show rows"),
			},
			{
				uuid: REPEAT_UUID,
				id: "rows",
				kind: "repeat",
				repeat_mode: "count_bound",
				repeat_count: trigger === "count" ? "/data/page/gate" : "1",
				...(trigger === "visibility"
					? { relevant: "/data/page/gate = 'yes'" }
					: {}),
			},
			{
				uuid: REPEAT_CHILD_UUID,
				id: "note",
				kind: "text",
				label: proseText("Note"),
				default_value: "sleep(100, 'ready')",
			},
		);
		doc.fieldOrder = {
			[FORM_UUID]: [page],
			[page]: [FIELD_UUID, REPEAT_UUID],
			[REPEAT_UUID]: [REPEAT_CHILD_UUID],
		};
		const ctrl = controllerForDoc(doc);
		let change: Promise<boolean> | undefined;
		let validation: Promise<EngineValidationCompletion> | undefined;
		try {
			await ctrl.activateFormAsync(FORM_UUID);
			change = ctrl.setValueAtAsync(
				"/data/page/gate",
				trigger === "count" ? "1" : "yes",
			);
			await vi.advanceTimersByTimeAsync(0);
			expect(ctrl.entryStore.getState().topologySettling).toBe(true);
			await expect(
				ctrl.setValueAtAsync(
					"/data/page/gate",
					trigger === "count" ? "2" : "no",
				),
			).resolves.toBe(false);
			validation = ctrl.validateAllAsync();
			await vi.runAllTimersAsync();
			await expect(Promise.all([change, validation])).resolves.toEqual([
				true,
				{ kind: "valid" },
			]);
			expect(ctrl.store.getState()["/data/page/rows[0]/note"]?.value).toBe(
				"ready",
			);
			expect(ctrl.entryStore.getState().fault).toBeUndefined();
		} finally {
			ctrl.dispose();
			await Promise.allSettled([change, validation]);
		}
	},
);

it("keeps pending page snapshots reachable after an authored section rename", async () => {
	const doc: ControllerDocSource = sectionEntryDoc();
	const formUuid = doc.formOrder[doc.moduleOrder[0]][0];
	const section = Object.values(doc.fields).find(
		(field) => field.id === "second",
	);
	if (!section) throw new Error("Missing section");
	const store = createBlueprintDocStore();
	store.getState().load(admittedControllerDoc(doc));
	store.getState().startTracking();
	const ctrl = ownedController(
		new XPathRuntime({ workerFactory: createInProcessXPathWorkerFactory() }),
	);
	ctrl.setDocStore(store);
	ctrl.setPreviewDevice(androidDevice());
	await ctrl.activateFormAsync(formUuid);
	await ctrl.setValueAtAsync("/data/first/zone", "south");
	applyControllerEdit(store, [
		{
			kind: "updateField",
			uuid: section.uuid,
			targetKind: "section",
			patch: { id: "later" },
		},
	]);
	await ctrl.awaitSettled();
	await expect(ctrl.enterSectionAsync(section.uuid)).resolves.toBe(true);
	expect(
		ctrl.store.getState()["/data/later/rounds[0]/assets[0]/note"]?.value,
	).toBe("tank");
	expect(ctrl.entryStore.getState().fault).toBeUndefined();
});

it.each([false, true])(
	"preserves entered query rows while same-entry context heals (worker=%s)",
	async (worker) => {
		const built: ControllerDocSource = sectionEntryDoc();
		const form = built.formOrder[built.moduleOrder[0]][0];
		const second = Object.values(built.fields).find(
			(field) => field.id === "second",
		);
		const assets = Object.values(built.fields).find(
			(field) => field.id === "assets",
		);
		if (!second || !assets) throw new Error("Missing fixture fields");
		const selected = testUuid("retained-selected-record");
		const who = testUuid("retained-row-worker");
		const doc = editDoc(built, (doc) => {
			doc.fields[selected] = {
				uuid: selected,
				id: "selected",
				kind: "hidden",
				calculate: "current()/../@id",
			};
			doc.fields[who] = {
				uuid: who,
				id: "who",
				kind: "text",
				label: proseText("Device"),
				default_value: "instance('commcaresession')/session/context/deviceid",
			};
			doc.fieldOrder[assets.uuid].push(selected, who);
		});
		const store = createBlueprintDocStore();
		store.getState().load(admittedControllerDoc(doc));
		const ctrl = ownedController(
			worker
				? new XPathRuntime({
						workerFactory: createInProcessXPathWorkerFactory(),
					})
				: undefined,
		);
		ctrl.setDocStore(store);
		ctrl.setPreviewDevice(androidDevice());
		await ctrl.activateFormAsync(form);
		await ctrl.setValueAtAsync("/data/first/zone", "south");
		await ctrl.enterSectionAsync(second.uuid);
		const row = "/data/second/rounds[0]/assets[0]";
		const entry = ctrl.entryKey;
		await ctrl.setValueAtAsync(`${row}/note`, "");
		await expect(
			ctrl.rebuildActiveFormAsync(form, undefined, true),
		).resolves.toBe(true);
		expect(ctrl.store.getState()[`${row}/selected`]?.value).toBe("tank");
		expect(ctrl.store.getState()[`${row}/note`]).toMatchObject({
			value: "",
			edited: true,
		});
		/* The session's device arriving on the same platform heals the same
		 * entry's context in place. */
		ctrl.setPreviewDevice(arrivingAndroidDevice());
		await ctrl.awaitSettled();
		expect(ctrl.entryKey).toBe(entry);
		expect(ctrl.store.getState()[`${row}/selected`]?.value).toBe("tank");
		expect(ctrl.store.getState()[`${row}/who`]?.value).toBe(
			`commcare_${ARRIVING_DEVICE_ID}`,
		);
		expect(ctrl.store.getState()[`${row}/note`]).toMatchObject({
			value: "",
			edited: true,
		});
		expect(
			ctrl.store.getState()["/data/second/rounds[0]/assets"]?.repeatCount,
		).toBe(1);
		expect(await ctrl.validateAllAsync()).toMatchObject({ kind: "invalid" });
		expect(ctrl.entryStore.getState().fault).toBeUndefined();
	},
);

it("creates newly relevant page rows after a live document edit before validation", async () => {
	const built: ControllerDocSource = sectionEntryDoc();
	const form = built.formOrder[built.moduleOrder[0]][0];
	const fields = Object.values(built.fields);
	const first = fields.find((field) => field.id === "first");
	const second = fields.find((field) => field.id === "second");
	const rounds = fields.find((field) => field.id === "rounds");
	const note = fields.find((field) => field.id === "note");
	if (!first || !second || rounds?.kind !== "repeat" || note?.kind !== "text")
		throw new Error("Missing fixture fields");
	const doc = editDoc(built, (doc) => {
		doc.fieldOrder[first.uuid].push(rounds.uuid);
		doc.fieldOrder[form] = [first.uuid];
		delete doc.fields[second.uuid];
		delete doc.fieldOrder[second.uuid];
		const draftRounds = doc.fields[rounds.uuid];
		const draftNote = doc.fields[note.uuid];
		if (draftRounds?.kind !== "repeat" || draftNote?.kind !== "text")
			throw new Error("Missing fixture fields");
		draftRounds.relevant = matchNone();
		delete draftNote.default_value;
	});
	const store = createBlueprintDocStore();
	store.getState().load(admittedControllerDoc(doc));
	store.getState().startTracking();
	const ctrl = ownedController(
		new XPathRuntime({ workerFactory: createInProcessXPathWorkerFactory() }),
	);
	ctrl.setDocStore(store);
	await ctrl.activateFormAsync(form);
	expect(ctrl.store.getState()[rounds.uuid]?.repeatCount).toBe(0);
	applyControllerEdit(store, [
		{
			kind: "updateField",
			uuid: rounds.uuid,
			targetKind: "repeat",
			patch: { relevant: matchAll() },
		},
	]);
	await ctrl.awaitSettled();
	expect(ctrl.store.getState()[rounds.uuid]?.repeatCount).toBe(1);
	expect(
		ctrl.store.getState()["/data/first/rounds[0]/assets[0]/note"]?.value,
	).toBe("");
	expect(await ctrl.validateAllAsync()).toMatchObject({ kind: "invalid" });
	expect(ctrl.entryStore.getState().fault).toBeUndefined();
});

it("discards queued page navigation when another form replaces its entry", async () => {
	const built: ControllerDocSource = sectionEntryDoc();
	const form = built.formOrder[built.moduleOrder[0]][0];
	const second = Object.values(built.fields).find(
		(field) => field.id === "second",
	);
	if (!second) throw new Error("Missing second section");
	const doc = editDoc(built, (doc) => {
		doc.forms[OTHER_FORM_UUID] = {
			uuid: OTHER_FORM_UUID,
			id: "other",
			name: "Other",
			type: "survey",
		};
		doc.fields[SECOND_FIELD_UUID] = {
			uuid: SECOND_FIELD_UUID,
			id: "answer",
			kind: "text",
			label: proseText("Answer"),
		};
		doc.formOrder[doc.moduleOrder[0]].push(OTHER_FORM_UUID);
		doc.fieldOrder[OTHER_FORM_UUID] = [SECOND_FIELD_UUID];
	});
	const ctrl = controllerForDoc(doc);
	await ctrl.activateFormAsync(form);
	const navigation = ctrl.enterSectionAsync(second.uuid);
	const activation = ctrl.activateFormAsync(OTHER_FORM_UUID);
	await expect(Promise.all([navigation, activation])).resolves.toEqual([
		false,
		true,
	]);
	expect(ctrl.formUuid).toBe(OTHER_FORM_UUID);
	expect(ctrl.store.getState()[SECOND_FIELD_UUID]?.value).toBe("");
	expect(ctrl.entryStore.getState().fault).toBeUndefined();
});

it.each([false, true])(
	"cold context refreshes only unvisited query membership (visited=%s)",
	async (visited) => {
		const built: ControllerDocSource = sectionEntryDoc();
		const form = built.formOrder[built.moduleOrder[0]][0];
		const second = Object.values(built.fields).find(
			(field) => field.id === "second",
		);
		const rounds = Object.values(built.fields).find(
			(field) => field.id === "rounds",
		);
		if (!second || !rounds) throw new Error("Missing fixture fields");
		const doc = editDoc(built, (doc) => {
			doc.fields[rounds.uuid] = {
				uuid: rounds.uuid,
				id: "rounds",
				kind: "repeat",
				repeat_mode: "query_bound",
				data_source: {
					ids_query: `if(instance('commcaresession')/session/context/deviceid = 'commcare_${TEST_ANDROID_DEVICE_ID}', '', 'round')`,
				},
			};
		});
		const ctrl = controllerForDoc(doc);
		ctrl.setPreviewDevice(androidDevice());
		await ctrl.activateFormAsync(form);
		if (visited) await ctrl.enterSectionAsync(second.uuid);
		ctrl.setPreviewDevice(arrivingAndroidDevice());
		await ctrl.awaitSettled();
		await ctrl.enterSectionAsync(second.uuid);
		expect(ctrl.store.getState()[rounds.uuid]?.repeatCount).toBe(
			visited ? 0 : 1,
		);
		expect(ctrl.entryStore.getState().fault).toBeUndefined();
	},
);

it("applies the session's device arriving alongside a presentation rebuild", async () => {
	const ctrl = controller({
		uuid: FIELD_UUID,
		id: "device",
		kind: "text",
		label: proseText("Device"),
		default_value: "instance('commcaresession')/session/context/deviceid",
	});
	ctrl.setPreviewDevice(androidDevice());
	await ctrl.activateFormAsync(FORM_UUID);
	const entry = ctrl.entryKey;
	ctrl.setPresentationLanguage("en");
	ctrl.setPreviewDevice(arrivingAndroidDevice());
	await ctrl.awaitSettled();
	expect(ctrl.entryKey).toBe(entry);
	expect(ctrl.store.getState()[FIELD_UUID]?.value).toBe(
		`commcare_${ARRIVING_DEVICE_ID}`,
	);
	expect(ctrl.entryStore.getState().fault).toBeUndefined();
});

it("reconciles questions added and renamed during a presentation rebuild", async () => {
	const built: ControllerDocSource = sectionEntryDoc();
	const form = built.formOrder[built.moduleOrder[0]][0];
	const fields = Object.values(built.fields);
	const first = fields.find((field) => field.id === "first");
	const second = fields.find((field) => field.id === "second");
	if (!first || !second) throw new Error("Missing fixture sections");
	const doc = editDoc(built, (doc) => {
		doc.fields[RESULT_FIELD_UUID] = {
			uuid: RESULT_FIELD_UUID,
			id: "trigger",
			kind: "hidden",
			calculate: term(literal("ready")),
		};
		doc.fieldOrder[first.uuid].push(RESULT_FIELD_UUID);
	});
	const store = createBlueprintDocStore();
	store.getState().load(admittedControllerDoc(doc));
	store.getState().startTracking();
	let armed = false;
	const base = createInProcessXPathWorkerFactory();
	const ctrl = ownedController(
		new XPathRuntime({
			workerFactory: () => {
				const port = base();
				return {
					...port,
					postMessage(message) {
						if (armed && message.operation === "evaluate") {
							armed = false;
							applyControllerEdit(store, [
								{
									kind: "addField",
									parentUuid: first.uuid,
									field: {
										uuid: SECOND_FIELD_UUID,
										id: "added",
										kind: "text",
										label: proseText("Added question"),
										required: matchAll(),
									},
								},
								{
									kind: "updateField",
									uuid: second.uuid,
									targetKind: "section",
									patch: { id: "inspection" },
								},
							]);
						}
						port.postMessage(message);
					},
				};
			},
		}),
	);
	ctrl.setDocStore(store);
	await ctrl.activateFormAsync(form);
	await ctrl.setValueAtAsync("/data/first/zone", "south");
	await ctrl.enterSectionAsync(second.uuid);
	await ctrl.setValueAtAsync(
		"/data/second/rounds[0]/assets[0]/note",
		"Tank inspected",
	);
	const entry = ctrl.entryKey;
	armed = true;
	await expect(
		ctrl.rebuildActiveFormAsync(form, undefined, true),
	).resolves.toBe(true);
	await ctrl.awaitSettled();
	expect(armed).toBe(false);
	expect(ctrl.entryKey).toBe(entry);
	expect(ctrl.store.getState()[SECOND_FIELD_UUID]).toMatchObject({
		value: "",
		required: true,
	});
	expect(
		ctrl.store.getState()["/data/inspection/rounds[0]/assets[0]/note"]?.value,
	).toBe("Tank inspected");
	expect(await ctrl.validateAllAsync()).toMatchObject({ kind: "invalid" });
	expect(ctrl.entryStore.getState().fault).toBeUndefined();
});

it.each([false, true])(
	"keeps the entry when its active page is removed, refusing queued navigation (worker=%s)",
	async (worker) => {
		const doc: ControllerDocSource = sectionEntryDoc();
		const form = doc.formOrder[doc.moduleOrder[0]][0];
		const second = Object.values(doc.fields).find(
			(field) => field.id === "second",
		);
		if (!second) throw new Error("Missing second section");
		const store = createBlueprintDocStore();
		store.getState().load(admittedControllerDoc(doc));
		store.getState().startTracking();
		const ctrl = ownedController(
			worker
				? new XPathRuntime({
						workerFactory: createInProcessXPathWorkerFactory(),
					})
				: undefined,
		);
		ctrl.setDocStore(store);
		await ctrl.activateFormAsync(form);
		await ctrl.setValueAtAsync("/data/first/zone", "south");
		await ctrl.enterSectionAsync(second.uuid);
		const entry = ctrl.entryKey;
		const navigation = ctrl.enterSectionAsync(second.uuid);
		applyControllerEdit(store, [{ kind: "removeField", uuid: second.uuid }]);
		await expect(navigation).resolves.toBe(false);
		await ctrl.awaitSettled();
		expect(ctrl.entryKey).toBe(entry);
		expect(ctrl.formUuid).toBe(form);
		expect(ctrl.sectionScreens()).toHaveLength(1);
		expect(ctrl.entryStore.getState().fault).toBeUndefined();
		expect(await ctrl.validateAllAsync()).toEqual({ kind: "valid" });
	},
);

it.each([false, true])(
	"rebuilds an entry begun on the controller's own install id when the session's Android device arrives (worker=%s)",
	async (worker) => {
		const doc = docWith({
			uuid: FIELD_UUID,
			id: "device",
			kind: "hidden",
			calculate: "instance('commcaresession')/session/context/deviceid",
		});
		doc.appSettings = { ...doc.appSettings, runsOnlyOn: "android" };
		const store = createBlueprintDocStore();
		store.getState().load(admittedControllerDoc(doc));
		store.getState().startTracking();
		const ctrl = ownedController(
			worker
				? new XPathRuntime({
						workerFactory: createInProcessXPathWorkerFactory(),
					})
				: undefined,
		);
		ctrl.setDocStore(store);
		if (worker) await ctrl.activateFormAsync(FORM_UUID);
		else ctrl.activateForm(FORM_UUID);
		const before = ctrl.store.getState()[FIELD_UUID]?.value;
		expect(before).toMatch(/^commcare_/);
		ctrl.setPreviewDevice(androidDevice());
		await ctrl.awaitSettled();
		expect(ctrl.store.getState()[FIELD_UUID]?.value).toBe(
			`commcare_${androidDevice().androidDeviceId}`,
		);
	},
);
