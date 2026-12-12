import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { createBlueprintDocStore } from "@/lib/doc/store";
import { literal, term } from "@/lib/domain/expression";
import { createInProcessXPathWorkerFactory } from "../../xpath/inProcessWorkerClient";
import { XPathRuntime } from "../../xpath/workerClient";
import { EngineController } from "../engineController";
import { FormEngine } from "../formEngine";
import { applyControllerEdit } from "./fixtures/controllerDoc";
import { engineFixtureInput } from "./fixtures/engineInput";
import { androidDevice } from "./fixtures/previewDevices";

it.each([false, true])(
	"refreshes Android app inputs after a calculation edit on the same screen (worker: %s)",
	async (worker) => {
		const formUuid = testUuid("live-meter-form");
		const reading = testUuid("live-meter-reading");
		const { doc } = engineFixtureInput(
			[
				{ kind: "hidden", uuid: reading, id: "reading", calculate: "1" },
				{
					kind: "text",
					id: "meter",
					label: "Meter",
					androidApp: {
						kind: "open-app",
						action: "org.example.meter.READ",
						send: [{ name: "reading", value: "#form/reading" }],
						receive: [],
					},
				},
			],
			{ formUuid, formType: "survey" },
		);
		const store = createBlueprintDocStore();
		store.getState().load({
			...doc,
			appSettings: { ...doc.appSettings, runsOnlyOn: "android" },
		});
		store.getState().startTracking();
		const controller = new EngineController(
			worker
				? new XPathRuntime({
						workerFactory: createInProcessXPathWorkerFactory(),
					})
				: undefined,
		);
		try {
			controller.setDocStore(store);
			controller.setPreviewDevice(androidDevice());
			expect(await controller.activateFormAsync(formUuid)).toBe(true);
			const entry = controller.entryKey;
			if (!entry) throw new Error("The Android form did not open.");
			const open = () =>
				controller.openAndroidApp(
					entry,
					"/data/meter",
					new AbortController().signal,
				);
			expect((await open())?.parameters.get("reading")).toBe("1");
			applyControllerEdit(store, [
				{
					kind: "updateField",
					uuid: reading,
					targetKind: "hidden",
					patch: { calculate: term(literal(2)) },
				},
			]);
			expect(await controller.awaitSettled(entry)).toBe(true);
			expect((await open())?.parameters.get("reading")).toBe("2");
		} finally {
			controller.dispose();
			await controller.awaitSettled();
		}
	},
);

it("keeps an empty invoking Date empty and writes named results past entry widget filters", async () => {
	const owner = testUuid("meter");
	const target = testUuid("reference");
	const formUuid = testUuid("meter-form");
	const { doc } = engineFixtureInput(
		[
			{
				kind: "text",
				uuid: owner,
				id: "meter",
				label: "Meter",
				androidApp: {
					kind: "open-app",
					action: "org.example.meter.READ",
					send: [],
					receive: [{ name: "reference", question: target }],
				},
			},
			{
				kind: "date",
				id: "reading_day",
				label: "Reading day",
				androidApp: { kind: "use-question", question: owner },
			},
			{
				kind: "text",
				uuid: target,
				id: "reference",
				label: "Reference",
				keypad: "numbers",
			},
			{ kind: "hidden", id: "copy", calculate: "#form/reference" },
		],
		{ formUuid, formType: "survey" },
	);
	const store = createBlueprintDocStore();
	store.getState().load({
		...doc,
		appSettings: { ...doc.appSettings, runsOnlyOn: "android" },
	});
	const controller = new EngineController(
		new XPathRuntime({ workerFactory: createInProcessXPathWorkerFactory() }),
	);
	try {
		controller.setDocStore(store);
		controller.setPreviewDevice(androidDevice());
		expect(await controller.activateFormAsync(formUuid)).toBe(true);
		const entryKey = controller.entryKey;
		if (!entryKey) throw new Error("The Android form did not open.");
		const date = "/data/reading_day";
		expect(await controller.enterScreenAsync(date)).toBe(true);
		const launch = await controller.openAndroidApp(
			entryKey,
			date,
			new AbortController().signal,
		);
		expect(launch?.current).toBe("");
		if (!launch) throw new Error("The Date did not open its app.");
		expect(
			await controller.commitAndroidAppResult(
				entryKey,
				date,
				launch.signature,
				{ extras: new Map([["reference", { value: "A12" }]]) },
				new Map(),
				() => {},
			),
		).toBe(true);
		const saved = await controller.snapshotAndroidSave(entryKey, "incomplete");
		expect(saved?.checkpoint.state[date]).toMatchObject({ value: "" });
		expect(saved?.checkpoint.state[date].androidPickerDay).toBeUndefined();
		expect(saved?.checkpoint.state["/data/reference"].value).toBe("A12");
		expect(saved?.checkpoint.state["/data/copy"].value).toBe("A12");
	} finally {
		controller.dispose();
	}
});

it("rejects a late result for a repeat path now occupied by a different row", async () => {
	const repeat = testUuid("readings");
	const formUuid = testUuid("repeated-readings");
	const input = engineFixtureInput(
		[
			{
				kind: "repeat",
				uuid: repeat,
				id: "readings",
				label: "Readings",
				repeat_mode: "user_controlled",
				children: [
					{
						kind: "text",
						id: "meter",
						label: "Meter",
						androidApp: {
							kind: "open-app",
							action: "org.example.meter.READ",
							send: [],
							receive: [],
						},
					},
				],
			},
		],
		{ formUuid, formType: "survey" },
	);
	const engine = new FormEngine(
		input,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		{ device: androidDevice() },
	);
	const repeatPath = "/data/readings";
	const first = `${repeatPath}[0]/meter`;
	const second = `${repeatPath}[1]/meter`;
	expect(engine.addRepeat(repeatPath)).toBe(0);
	expect(engine.addRepeat(repeatPath)).toBe(1);
	expect(engine.setValue(second, "retained")).toBe(true);
	const launch = await engine.openAndroidApp(second);
	if (!launch) throw new Error("The second repeat row did not open its app.");

	engine.removeRepeat(repeatPath, 0);
	expect(engine.addRepeat(repeatPath)).toBe(1);
	expect(
		engine.androidAppResult(second, launch.signature, { primary: "late" }),
	).toBeUndefined();
	expect(engine.getState(first).value).toBe("retained");
	expect(engine.getState(second).value).toBe("");
});
