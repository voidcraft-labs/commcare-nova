/** App Test sessions per platform, through the real service and its
 * persisted checkpoints: where a session starts and returns, which page
 * actions each platform offers, and what a submission's `app_home` opens. */
import { beforeAll, expect, it } from "vitest";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import { setupAppStateTestDb } from "@/lib/db/__tests__/appStateTestDb";
import { RUNTIME_VERSION } from "@/lib/db/appTests";
import { type BlueprintDoc, proseText } from "@/lib/domain";
import { platformUnavailableSentence } from "@/lib/preview/platform";
import { createEvaluationApp } from "../../engine/__tests__/evaluationFixture";
import { sectionEntryDoc } from "../../engine/__tests__/fixtures/sectionEntry";
import { AppTestActionError } from "../errors";
import { continueAppTest, startAppTest } from "../service";
import { type AppTestAction, appTestStartSchema } from "../types";

const h = setupAppStateTestDb("app_test_platforms_", {
	authSchema: "migrated",
});
const scope = {
	appId: "platform-app",
	projectId: "platform-project",
	actorUserId: "author",
};

/** The module and form the test names, by their names. */
function named(doc: BlueprintDoc, moduleName: string, formName: string) {
	const moduleUuid = doc.moduleOrder.find(
		(uuid) => doc.modules[uuid].name === moduleName,
	);
	const formUuid = moduleUuid
		? doc.formOrder[moduleUuid]?.find(
				(uuid) => doc.forms[uuid].name === formName,
			)
		: undefined;
	if (!moduleUuid || !formUuid)
		throw new Error(`Missing ${moduleName} / ${formName}.`);
	return { moduleUuid, formUuid };
}

async function seed(doc: BlueprintDoc): Promise<void> {
	await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
	await h.seedAppWithBlueprint(doc, {
		id: scope.appId,
		owner: scope.actorUserId,
		projectId: scope.projectId,
	});
}

async function begin(input: Record<string, unknown>) {
	let current = await startAppTest(scope, {
		requestId: "start",
		expectedBlueprintSeq: 0,
		input: { purpose: "Run the app on each platform", ...input },
	});
	let request = 0;
	const advance = async (
		input: Pick<Parameters<typeof continueAppTest>[1], "action" | "actions">,
	) => {
		current = await continueAppTest(scope, {
			testId: current.testId,
			requestId: `step-${++request}`,
			expectedStep: current.step,
			...input,
		});
		return current.observation as Record<string, unknown>;
	};
	const step = (action: AppTestAction, sessionId?: string) =>
		advance(
			sessionId === undefined
				? { action }
				: { actions: [{ sessionId, action }] },
		);
	const batch = (sessionId: string, actions: readonly AppTestAction[]) =>
		advance({ actions: actions.map((action) => ({ sessionId, action })) });
	return {
		started: current.observation as Record<string, unknown>,
		step,
		batch,
		testId: () => current.testId,
	};
}

it("admits a platform for the whole test and for one session", () => {
	expect(
		appTestStartSchema.parse({
			purpose: "Both",
			platform: "android",
			sessions: [{ id: "web", platform: "web-apps" }, { id: "phone" }],
		}),
	).toMatchObject({
		platform: "android",
		sessions: [{ id: "web", platform: "web-apps" }, { id: "phone" }],
	});
	expect(() =>
		appTestStartSchema.parse({ purpose: "Neither", platform: "ios" }),
	).toThrow();
});

it("refuses a platform the saved app does not run on, naming the one it does", async () => {
	const doc = await createEvaluationApp(
		[{ name: "Surveys", forms: [{ name: "Survey", type: "survey" }] }],
		[],
	);
	const webOnly = structuredClone(doc);
	webOnly.appSettings = { ...webOnly.appSettings, runsOnlyOn: "web-apps" };
	await seed(webOnly);
	const refusal = startAppTest(scope, {
		requestId: "start",
		expectedBlueprintSeq: 0,
		input: { purpose: "Run it on a phone", platform: "android" },
	});
	await expect(refusal).rejects.toBeInstanceOf(AppTestActionError);
	await expect(refusal).rejects.toThrow(
		platformUnavailableSentence("android", "a session"),
	);
});

it("lists missing apps on the phone in order, admits a prepared phone and opens the browser", async () => {
	const doc = editDoc(sectionEntryDoc(), (doc) => {
		doc.appSettings = {
			...doc.appSettings,
			requiredAndroidApps: [
				"simprints-id",
				"commcare-toolkit",
				"breath-counter",
			],
		};
	});
	await seed(doc);
	const run = await begin({
		sessions: [
			{
				id: "missing",
				platform: "android",
				installedAndroidApps: ["commcare-toolkit"],
			},
			{
				id: "ready",
				platform: "android",
				installedAndroidApps: doc.appSettings.requiredAndroidApps,
			},
			{ id: "web", platform: "web-apps" },
		],
	});
	expect(run.started.screen).toBe("device-home");
	expect(await run.step({ kind: "continue" }, "missing")).toMatchObject({
		screen: "required-android-apps",
		missingApps: [
			{ app: "simprints-id", name: "Simprints ID" },
			{ app: "breath-counter", name: "Breath Counter" },
		],
		actions: ["observe", "back", "finish"],
	});
	expect(await run.step({ kind: "back" }, "missing")).toMatchObject({
		screen: "device-home",
	});
	expect(await run.step({ kind: "observe" }, "ready")).toMatchObject({
		screen: "device-home",
	});
	expect(await run.step({ kind: "continue" }, "ready")).toMatchObject({
		screen: "home",
	});
	expect(await run.step({ kind: "observe" }, "web")).toMatchObject({
		screen: "home",
	});
	await run.step({ kind: "finish" });
});

it("starts an Android session on the phone's home screen and returns there", async () => {
	await seed(sectionEntryDoc());
	const run = await begin({ platform: "android" });
	expect(run.started).toMatchObject({
		screen: "device-home",
		platform: { selected: "android" },
		actions: expect.arrayContaining(["continue"]),
	});
	expect(await run.step({ kind: "continue" })).toMatchObject({
		screen: "home",
		platform: { selected: "android" },
	});
	expect(await run.step({ kind: "home" })).toMatchObject({
		screen: "device-home",
	});
	await run.step({ kind: "finish" });
});

it("draws a sectioned form as one screen on Web Apps, with no page actions", async () => {
	const doc = sectionEntryDoc();
	await seed(doc);
	const moduleUuid = doc.moduleOrder[0];
	const formUuid = doc.formOrder[moduleUuid][0];
	const second = Object.values(doc.fields).find((f) => f.id === "second");
	if (!second) throw new Error("Missing the second section.");
	const run = await begin({ platform: "web-apps" });
	expect(run.started).toMatchObject({ screen: "home" });
	await run.step({ kind: "menu", moduleUuid });
	const opened = await run.step({ kind: "form", formUuid });
	expect(opened).toMatchObject({ platform: { selected: "web-apps" } });
	expect(opened.actions).not.toContain("pageNext");
	expect(opened.actions).not.toContain("pagePrevious");
	const sectioned = await run.step({
		kind: "section",
		sectionUuid: second.uuid,
	});
	expect(sectioned.questions).toEqual(opened.questions);
	await run.step({ kind: "finish" });
});

/** Two questions on one page each on Android, the first required. Built once
 * for the file: the document is read only, and each test seeds its own copy
 * into its own database. */
let twoPageSurvey: BlueprintDoc;
/** A registration whose submission goes to `app_home`. */
let appHomeRegistration: BlueprintDoc;

beforeAll(async () => {
	twoPageSurvey = await createEvaluationApp(
		[{ name: "Surveys", forms: [{ name: "Survey", type: "survey" }] }],
		[
			{
				toolName: "addFields",
				input: {
					moduleUuid: "Surveys",
					formUuid: "Survey",
					fields: [
						{ id: "first", kind: "text", label: "First", required: true },
						{ id: "second", kind: "text", label: "Second" },
					],
				},
			},
			{
				toolName: "removeField",
				input: {
					moduleUuid: "Surveys",
					formUuid: "Survey",
					fieldUuid: "fixture_placeholder",
				},
			},
		],
	);
	appHomeRegistration = await createEvaluationApp(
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
					post_submit: "app_home",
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
});

/** The two-page survey opened on Android, on its first page. */
async function openTwoPageSurveyOnAndroid() {
	await seed(twoPageSurvey);
	const { moduleUuid, formUuid } = named(twoPageSurvey, "Surveys", "Survey");
	const run = await begin({ platform: "android" });
	await run.step({ kind: "continue" });
	await run.step({ kind: "menu", moduleUuid });
	const firstScreen = await run.step({ kind: "form", formUuid });
	return { run, formUuid, firstScreen };
}

it("turns an unsectioned form one screen per page on Android, holding a required question on its screen", async () => {
	const { run, firstScreen } = await openTwoPageSurveyOnAndroid();
	expect(firstScreen).toMatchObject({
		pageNavigation: { canNext: true, canPrevious: false },
	});
	/* A required question left empty holds the turn on its screen, and the
	 * turn reports that it did not complete. */
	expect(await run.step({ kind: "pageNext" })).toMatchObject({
		completed: false,
		pageNavigation: { canNext: true, canPrevious: false },
	});
	await run.step({ kind: "finish" });
});

it("turns a held page once its required question is answered on Android and refuses a section", async () => {
	const { run, formUuid } = await openTwoPageSurveyOnAndroid();
	/* The held turn leaves the session able to turn once the question has
	 * its answer. */
	expect(await run.step({ kind: "pageNext" })).toMatchObject({
		completed: false,
		pageNavigation: { canNext: true, canPrevious: false },
	});
	await run.step({
		kind: "answer",
		answers: [{ path: "first", value: "Answered" }],
	});
	const secondScreen = await run.step({ kind: "pageNext" });
	expect(secondScreen).toMatchObject({
		completed: true,
		pageNavigation: { canNext: false, canPrevious: true },
	});
	expect(
		await run.step({ kind: "section", sectionUuid: formUuid }),
	).toMatchObject({ completed: false });
	await run.step({ kind: "finish" });
});

/* Each platform's journey runs in a test started with both sessions, and the
 * submission reports the session that submitted. A second session submitting
 * after the first is proven in journey.postgres.test.ts. */
it.each([
	["the first screen in Web Apps", "web", [], "home", "web-apps"],
	[
		"the phone's home on Android",
		"phone",
		[{ kind: "continue" }],
		"device-home",
		"android",
	],
] as const)(
	"lands a submission's app_home on %s",
	async (_, sessionId, entry, landing, platform) => {
		await seed(appHomeRegistration);
		const { moduleUuid, formUuid } = named(
			appHomeRegistration,
			"Clients",
			"Register",
		);
		const run = await begin({
			sessions: [
				{ id: "web", platform: "web-apps" },
				{ id: "phone", platform: "android" },
			],
		});
		expect(
			await run.batch(sessionId, [
				...entry,
				{ kind: "menu", moduleUuid },
				{ kind: "form", formUuid },
				{
					kind: "answer",
					answers: [{ path: "name", value: `Asha ${sessionId}` }],
				},
				{ kind: "submit" },
			]),
		).toMatchObject({
			sessionId,
			savedInTest: true,
			screen: landing,
			platform: { selected: platform },
		});
		await run.step({ kind: "finish" });
	},
	20_000,
);

const FIX = { latitude: 12.97, longitude: 77.59, altitude: 920, accuracy: 8 };

it("gives the test's device location to its Android sessions and none to a Web Apps session", async () => {
	await seed(sectionEntryDoc());
	const run = await begin({
		locationFix: FIX,
		sessions: [
			{ id: "web", platform: "web-apps" },
			{ id: "phone", platform: "android" },
		],
	});
	const row = await h
		.db()
		.selectFrom("app_test_sessions")
		.select("state")
		.where("id", "=", run.testId())
		.executeTakeFirstOrThrow();
	const sessions = (
		row.state as { sessions: Record<string, { locationFix?: unknown }> }
	).sessions;
	expect(sessions.phone.locationFix).toEqual(FIX);
	expect(sessions.web).not.toHaveProperty("locationFix");
	await run.step({ kind: "finish" }, "phone");
});

it.each([
	[
		"a Web Apps session's own device location",
		{ sessions: [{ id: "web", platform: "web-apps", locationFix: FIX }] },
		"Choose an Android session",
	],
	[
		"a test's device location with no Android session",
		{ locationFix: FIX, platform: "web-apps" },
		"this test starts no Android session",
	],
])("refuses %s", async (_, input, sentence) => {
	await seed(sectionEntryDoc());
	const refusal = begin(input);
	await expect(refusal).rejects.toBeInstanceOf(AppTestActionError);
	await expect(refusal).rejects.toThrow(sentence);
});

it("refuses to continue a test started under the previous runtime", async () => {
	await seed(sectionEntryDoc());
	const run = await begin({});
	await h
		.db()
		.updateTable("app_test_sessions")
		.set({ runtime_version: RUNTIME_VERSION - 1 })
		.where("id", "=", run.testId())
		.execute();
	await expect(run.step({ kind: "observe" })).rejects.toThrow(
		"Nova's test runtime changed. Start a new test.",
	);
});

it("checks the retained Android icon of a menu the journey actually chooses", async () => {
	const built = sectionEntryDoc();
	const [moduleUuid] = built.moduleOrder;
	const doc = editDoc(built, (doc) => {
		doc.modules[moduleUuid].mediaByLanguage = {
			eng: {
				ordinaryIconAddress: "jr://file/commcare/image/removed.png",
				iconAddressOverride: "http://menu-icons.example.test/visit.png",
			},
		};
	});
	await seed(doc);
	const run = await begin({
		sessions: [
			{ id: "phone", platform: "android" },
			{ id: "web", platform: "web-apps" },
		],
	});
	expect(await run.step({ kind: "continue" }, "phone")).toMatchObject({
		screen: "home",
	});
	expect(await run.step({ kind: "menu", moduleUuid }, "phone")).toMatchObject({
		action: "menu",
		completed: false,
		error:
			"CommCare for Android cannot open this choice because its icon uses a web address.",
		sessions: expect.arrayContaining([
			{
				id: "phone",
				screen: "home",
				platform: "android",
				language: "eng",
				personaUuid: null,
			},
		]),
	});
	expect(await run.step({ kind: "menu", moduleUuid }, "web")).toMatchObject({
		screen: "menu",
	});
	await run.step({ kind: "finish" });
});

it("checks the Register icon before Android can choose an existing record", async () => {
	const built = buildDoc({
		caseTypes: [{ name: "patient", properties: [] }],
		modules: [
			{
				name: "Patients",
				caseType: "patient",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				caseListMenuItem: {},
				forms: [],
			},
			{
				name: "Intake",
				caseType: "patient",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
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
	const [moduleUuid, intake] = built.moduleOrder;
	const doc = editDoc(built, (doc) => {
		doc.modules[moduleUuid].caseListRegistrationForm = {
			kind: "always",
			formUuid: doc.formOrder[intake][0],
			afterSubmit: "case-list",
			mediaByLanguage: {
				eng: {
					ordinaryIconAddress: "jr://file/commcare/image/removed.png",
					iconAddressOverride: "http://menu-icons.example.test/register.png",
				},
			},
		};
	});
	await seed(doc);
	const run = await begin({
		scenario: {
			records: [{ id: "patient-1", caseType: "patient", name: "Maya" }],
		},
		sessions: [
			{ id: "phone", platform: "android" },
			{ id: "web", platform: "web-apps" },
		],
	});
	await run.step({ kind: "continue" }, "phone");
	expect(await run.step({ kind: "menu", moduleUuid }, "phone")).toMatchObject({
		action: "menu",
		completed: false,
		error:
			"CommCare for Android cannot open this record list because its Register icon uses a web address.",
	});
	expect(await run.step({ kind: "menu", moduleUuid }, "web")).toMatchObject({
		screen: "browse",
		name: "Patients",
	});
	await run.step({ kind: "finish" });
});
