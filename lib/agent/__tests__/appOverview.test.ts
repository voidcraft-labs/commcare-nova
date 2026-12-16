import { expect, it } from "vitest";
import { buildDoc, editDoc } from "@/lib/__tests__/docHelpers";
import {
	REGISTER,
	ROUTE,
	SOURCE,
	twoMenus,
	VISIT,
} from "@/lib/commcare/__tests__/menuFormRoutesFixture";
import {
	PLATFORM_FEATURE_IDS,
	PLATFORM_FEATURES,
	PLATFORMS,
	type Platform,
	platformBehavior,
} from "@/lib/domain";
import { proseText } from "@/lib/domain/prose";
import { appOverview } from "../appOverview";
import { buildAppStateMessage } from "../prompts";

it("orients an edit without sending every question's content", () => {
	const doc = buildDoc({
		appId: "overview-app",
		appName: "Clinic intake",
		modules: [
			{
				name: "Visits",
				forms: [
					{
						name: "Intake",
						type: "survey",
						fields: Array.from({ length: 220 }, (_, index) => ({
							kind: "text" as const,
							id: `question_${index}`,
							label: `Question ${index}`,
						})),
					},
				],
			},
		],
	});
	const moduleUuid = doc.moduleOrder[0];
	const formUuid = doc.formOrder[moduleUuid][0];
	const overview = appOverview(doc);
	expect(overview).toMatchObject({
		appId: "overview-app",
		name: "Clinic intake",
		modules: [
			{
				uuid: moduleUuid,
				name: "Visits",
				forms: [
					{ uuid: formUuid, name: "Intake", type: "survey", fields: 220 },
				],
			},
		],
	});
	const verbose = editDoc(doc, (draft) => {
		for (const field of Object.values(draft.fields)) {
			if (field.kind === "text")
				field.label = proseText(
					"Detailed clinical question guidance. ".repeat(100),
				);
		}
	});
	expect(appOverview(verbose)).toEqual(overview);
	expect(buildAppStateMessage(verbose)).toEqual(buildAppStateMessage(doc));
	expect(JSON.stringify(buildAppStateMessage(doc))).not.toContain(
		"question_219",
	);
});

it("holds the form lists and ordered Android apps a settings edit can replace", () => {
	const doc = buildDoc({
		appSettings: {
			showSavedForms: true,
			showIncompleteForms: false,
			requiredAndroidApps: ["simprints-id", "commcare-toolkit"],
		},
	});
	expect(appOverview(doc).settings).toEqual({
		firstMenuLayout: "list",
		formMenuLayout: "list",
		showSavedForms: true,
		showIncompleteForms: false,
		requiredAndroidApps: [
			{ app: "simprints-id", name: "Simprints ID" },
			{ app: "commcare-toolkit", name: "CommCare Toolkit" },
		],
		captureLocation: false,
		caseSharing: false,
	});
});

it("holds whether a new case goes to the worker's case-sharing group", () => {
	const doc = buildDoc({
		appSettings: {
			showSavedForms: false,
			showIncompleteForms: false,
			caseSharing: true,
		},
	});
	expect(appOverview(doc).settings).toMatchObject({ caseSharing: true });
});

it("holds the app's own location request, which a form's read does not name", () => {
	const doc = buildDoc({
		appSettings: {
			showSavedForms: false,
			showIncompleteForms: false,
			captureLocation: true,
		},
	});
	expect(appOverview(doc).settings).toMatchObject({ captureLocation: true });
});

it.each([
	[undefined, ["web-apps", "android"]],
	["web-apps", ["web-apps"]],
	["android", ["android"]],
] as const)(
	"names where an app with runsOnlyOn %s runs and every feature refused there",
	(runsOnlyOn, platforms) => {
		const doc = buildDoc({
			appSettings: {
				showSavedForms: false,
				showIncompleteForms: false,
				...(runsOnlyOn !== undefined && { runsOnlyOn }),
			},
		});
		const overview = appOverview(doc);
		expect(overview.platforms).toEqual(platforms);
		const suffix: Record<Platform, string> = {
			"web-apps": "not in Web Apps",
			android: "not on Android",
		};
		const expected = PLATFORM_FEATURE_IDS.flatMap((id) => {
			const platform = PLATFORMS.find(
				(each) =>
					(platforms as readonly Platform[]).includes(each) &&
					platformBehavior(id, each).reading === "unavailable",
			);
			return platform === undefined
				? []
				: [`${PLATFORM_FEATURES[id].label}, ${suffix[platform]}`];
		});
		expect(overview.notOffered).toEqual(expected);
		if (runsOnlyOn === undefined)
			expect(overview.notOffered).toContain(
				`${PLATFORM_FEATURES["datetime-question"].label}, not in Web Apps`,
			);
		if (runsOnlyOn === "android")
			expect(overview.notOffered).not.toContain(
				`${PLATFORM_FEATURES["datetime-question"].label}, not in Web Apps`,
			);
	},
);

it("names the menu that supplies a listing menu's forms, its case type and the forms it shows", () => {
	const doc = twoMenus();
	const clinic = appOverview(doc).modules.find(
		(module) => module.uuid === ROUTE,
	);
	expect(clinic).toMatchObject({
		name: "Clinic",
		caseType: "patient",
		formsFromMenu: {
			menuUuid: SOURCE,
			name: "Patients",
			excludedFormUuids: [REGISTER],
		},
		forms: [{ uuid: VISIT, name: "Visit", type: "followup" }],
	});
	const patients = appOverview(doc).modules.find(
		(module) => module.uuid === SOURCE,
	);
	expect(patients).not.toHaveProperty("formsFromMenu");
	expect(patients?.forms.map((form) => form.uuid)).toEqual([REGISTER, VISIT]);
});
