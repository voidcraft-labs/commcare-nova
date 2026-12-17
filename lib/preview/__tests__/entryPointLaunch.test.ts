import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import type { CaseIndexRow, CaseRow } from "@/lib/case-store";
import {
	ENDPOINT_FORM,
	ENDPOINT_MODULE,
	endpointWireFixture,
} from "@/lib/commcare/__tests__/endpointWireFixture";
import { eq, literal, prop, sessionContext } from "@/lib/domain/expression";
import {
	ANDROID_RULES,
	WEB_APPS_RULES,
} from "../engine/__tests__/fixtures/previewDevices";
import {
	FORM_OFF_THE_MENU_ENTRY_POINT_REFUSAL,
	prepareEntryPointLaunch,
} from "../entryPointLaunch";
import { assertAdmittedPreviewDoc } from "./fixtures/admittedDoc";

function launch(args: Parameters<typeof prepareEntryPointLaunch>[0]) {
	assertAdmittedPreviewDoc(args.doc);
	return prepareEntryPointLaunch(args);
}

const M = testUuid("module"),
	F = testUuid("form"),
	E = testUuid("entry");
function fixture(multiple = false) {
	const doc = buildDoc({
		appName: "Links",
		caseTypes: [{ name: "patient", properties: [] }],
		modules: [
			{
				uuid: "module",
				name: "Patients",
				caseType: "patient",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						uuid: "form",
						name: "Visit",
						type: "followup",
						fields: [f({ kind: "text", id: "notes" })],
					},
				],
			},
		],
	});
	return editDoc(doc, (doc) => {
		if (multiple && doc.modules[M].caseListConfig) {
			doc.modules[M].caseListConfig.selection = {
				kind: "multiple",
				maximum: 3,
			};
			// Choosing several cases runs in Web Apps alone.
			doc.appSettings = { ...doc.appSettings, runsOnlyOn: "web-apps" };
		}
		doc.forms[F].entryPoint = { uuid: E, id: "visit" };
	});
}
const row = (id: string, caseType = "patient"): CaseRow => ({
	case_id: id,
	case_type: caseType,
	case_name: id,
	properties: {},
	parent_case_id: null,
	external_id: null,
	status: "open",
	opened_on: null,
	modified_on: null,
	closed_on: null,
	owner_id: "worker",
	app_id: "app",
});
function args(doc = fixture()) {
	return {
		doc,
		entryPointUuid: E,
		expectedSeq: 4,
		selections: [{ moduleUuid: M, caseIds: ["b"] }],
		database: { rows: [row("a"), row("b")], indices: [] as CaseIndexRow[] },
		session: { context: { userid: "worker" }, user: {}, userPropertySlugs: {} },
		lookup: { kind: "idle" as const },
		notHeld: { rows: [] as CaseRow[], indices: [] as CaseIndexRow[] },
		rules: WEB_APPS_RULES,
	};
}
it("keeps the exact ordered case argument even above the ordinary list limit", () => {
	const launchArgs = args(fixture(true));
	const caseIds = ["b", "a", "b", "a"];
	const result = launch({
		...launchArgs,
		selections: [{ moduleUuid: M, caseIds }],
	});
	if (result.kind !== "ready") throw new Error(result.message);
	expect(
		result.launch.formTarget?.cases?.map((choice) => choice.caseId),
	).toEqual(caseIds);
	expect(result.claimCaseIds).toEqual([]);
});

it.each([
	["Android", ANDROID_RULES],
	["Web Apps", WEB_APPS_RULES],
] as const)(
	"opens a form listed on the first menu and returns to its platform’s first-menu selection on %s",
	(_, rules) => {
		const doc = endpointWireFixture("first-menu");
		const result = launch({
			...args(doc),
			entryPointUuid: testUuid("endpoint-identity"),
			selections: [{ moduleUuid: ENDPOINT_MODULE, caseIds: ["b"] }],
			rules,
		});
		if (result.kind !== "ready") throw new Error(result.message);
		expect(result.launch.formTarget?.cases?.map((item) => item.caseId)).toEqual(
			["b"],
		);
		const returned = result.launch.firstMenuSelections;
		expect(returned).toBeDefined();
		if (rules === ANDROID_RULES) {
			expect(Object.keys(returned ?? {}).sort()).toEqual(
				[ENDPOINT_MODULE, testUuid("endpoint-second-patient-menu")].sort(),
			);
			expect(
				returned?.[testUuid("endpoint-second-patient-menu")].cases[0].caseId,
			).toBe("b");
		} else expect(returned).toEqual({});
	},
);
it.each([
	["Android", ANDROID_RULES],
	["Web Apps", WEB_APPS_RULES],
] as const)(
	"keeps an ordinary menu's claimed case for every menu reading it on the first menu after Back on %s",
	(_, rules) => {
		// Neither menu shows its forms on the first menu, so the frame toward
		// Visit starts with its menu's command; Android still holds the claimed
		// case on Home, because the claim's push comes before every command.
		const doc = editDoc(endpointWireFixture("first-menu"), (doc) => {
			delete doc.modules[ENDPOINT_MODULE].formsInMenuAbove;
		});
		const result = launch({
			...args(doc),
			entryPointUuid: testUuid("endpoint-identity"),
			selections: [{ moduleUuid: ENDPOINT_MODULE, caseIds: ["b"] }],
			rules,
		});
		if (result.kind !== "ready") throw new Error(result.message);
		const returned = result.launch.firstMenuSelections;
		if (rules === ANDROID_RULES) {
			expect(Object.keys(returned ?? {}).sort()).toEqual(
				[ENDPOINT_MODULE, testUuid("endpoint-second-patient-menu")].sort(),
			);
			expect(
				returned?.[testUuid("endpoint-second-patient-menu")].cases[0].caseId,
			).toBe("b");
		} else expect(returned ?? {}).toEqual({});
	},
);
it("installs a supplied registration ID only after validating every argument and a fresh ID in this app", () => {
	const doc = endpointWireFixture("registration-supplied");
	const form = doc.forms[ENDPOINT_FORM];
	const operationUuid = form.entryCaseCreations?.[0];
	if (!form.entryPoint || !operationUuid)
		throw new Error("Missing registration supplier");
	const base = {
		...args(),
		doc,
		entryPointUuid: form.entryPoint.uuid,
		selections: [],
	};
	const input = { operationUuid, caseId: "new-household" };
	const ok = launch({ ...base, creations: [input] });
	expect(ok).toMatchObject({
		kind: "ready",
		claimCaseIds: [],
		launch: {
			formTarget: {
				entrySupplies: {
					entryPointUuid: form.entryPoint.uuid,
					creations: [input],
				},
			},
		},
	});
	expect(launch(base).kind).toBe("refused");
	expect(launch({ ...base, creations: [{ ...input, caseId: "a" }] }).kind).toBe(
		"refused",
	);
	expect(
		launch({
			...base,
			creations: [input],
			notHeld: { rows: [row("new-household")], indices: [] },
		}).kind,
	).toBe("refused");
	expect(launch({ ...base, creations: [input, input] }).kind).toBe("refused");
});
describe("entry point Preview admission", () => {
	it("binds the exact selected case without a first-case fallback or search launch", () => {
		const result = launch(args());
		expect(result.kind).toBe("ready");
		if (result.kind === "ready") {
			// Server Actions reject null-prototype dictionaries even though JSON accepts them.
			expect(Object.getPrototypeOf(result.launch.menuSelections)).toBe(
				Object.prototype,
			);
			expect(result.launch.formTarget).toEqual({
				formUuid: F,
				cases: [expect.objectContaining({ caseId: "b" })],
			});
			expect(result.launch.location).toEqual({
				kind: "form",
				moduleUuid: M,
				formUuid: F,
			});
			expect(result.launch.formTarget?.searchLaunch).toBeUndefined();
		}
	});
	it("preserves ordered multiple selections", () => {
		const input = args(fixture(true));
		input.selections[0].caseIds = ["b", "a"];
		const result = launch(input);
		expect(
			result.kind === "ready" &&
				result.launch.formTarget?.cases?.map((c) => c.caseId),
		).toEqual(["b", "a"]);
	});
	for (const ids of [[], ["a", "b"], ["a", "a"], ["missing"]])
		it(`refuses invalid scalar selection ${JSON.stringify(ids)}`, () => {
			const input = args();
			input.selections[0].caseIds = ids;
			expect(launch(input).kind).toBe("refused");
		});
	it("refuses missing or extra selection bindings", () => {
		expect(launch({ ...args(), selections: [] }).kind).toBe("refused");
		const input = args();
		input.selections.push({ moduleUuid: testUuid("foreign"), caseIds: ["a"] });
		expect(launch(input).kind).toBe("refused");
	});
	it("refuses foreign case types even with an existing device case ID", () => {
		const input = args();
		input.database.rows = [row("b", "other")];
		expect(launch(input).kind).toBe("refused");
	});
	it.each([
		["the form", "form"],
		["its module", "module"],
	] as const)(
		"opens a form off the menu (%s) only from an entry point that ignores display conditions",
		(_label, carrier) => {
			const hide = (input: ReturnType<typeof args>) => {
				input.doc = editDoc(input.doc, (doc) => {
					if (carrier === "form") doc.forms[F].hiddenFromMenu = true;
					else doc.modules[M].hiddenFromMenu = true;
				});
			};
			const plain = args();
			hide(plain);
			expect(launch(plain)).toEqual({
				kind: "refused",
				message: FORM_OFF_THE_MENU_ENTRY_POINT_REFUSAL,
			});
			const ignoring = args();
			hide(ignoring);
			ignoring.doc = editDoc(ignoring.doc, (doc) => {
				doc.forms[F].entryPoint = {
					uuid: E,
					id: "visit",
					ignoreDisplayConditions: true,
				};
			});
			expect(launch(ignoring).kind).toBe("ready");
		},
	);
	it("refuses a form under a module off the menu with the off-the-menu copy", () => {
		const built = buildDoc({
			appName: "Links",
			caseTypes: [{ name: "patient", properties: [] }],
			modules: [
				{
					uuid: "parent",
					name: "Clinic",
					forms: [
						{
							uuid: "intake",
							name: "Intake",
							type: "survey",
							fields: [f({ kind: "text", id: "note" })],
						},
					],
				},
				{
					uuid: "module",
					name: "Patients",
					caseType: "patient",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							uuid: "form",
							name: "Visit",
							type: "followup",
							fields: [f({ kind: "text", id: "notes" })],
						},
					],
				},
			],
		});
		const P = testUuid("parent");
		const offMenu = editDoc(built, (doc) => {
			doc.modules[P].hiddenFromMenu = true;
			doc.forms[F].entryPoint = { uuid: E, id: "visit" };
			doc.modules[M].parentModuleUuid = P;
		});
		expect(launch(args(offMenu))).toEqual({
			kind: "refused",
			message: FORM_OFF_THE_MENU_ENTRY_POINT_REFUSAL,
		});
		const ignoring = editDoc(offMenu, (doc) => {
			doc.forms[F].entryPoint = {
				uuid: E,
				id: "visit",
				ignoreDisplayConditions: true,
			};
		});
		expect(launch(args(ignoring)).kind).toBe("ready");
	});
	it("enforces display conditions unless the form explicitly bypasses them", () => {
		const input = args();
		input.doc = editDoc(input.doc, (doc) => {
			doc.modules[M].displayCondition = eq(
				sessionContext("userid"),
				literal("different-worker"),
			);
		});
		expect(launch(input).kind).toBe("refused");
		input.doc = editDoc(input.doc, (doc) => {
			doc.forms[F].entryPoint = {
				uuid: E,
				id: "visit",
				ignoreDisplayConditions: true,
			};
		});
		expect(launch(input)).toMatchObject({
			kind: "ready",
			launch: { ignoreDisplayConditions: true },
		});
	});
	it("evaluates form visibility against the prospective case", () => {
		const input = args();
		input.doc = editDoc(input.doc, (doc) => {
			doc.forms[F].displayCondition = eq(
				prop("patient", "case_name"),
				literal("b"),
			);
		});
		expect(launch(input).kind).toBe("ready");
		input.selections[0].caseIds = ["a"];
		expect(launch(input).kind).toBe("refused");
	});
	it("does not let a visibility bypass open an unavailable case", () => {
		const input = args();
		input.doc = editDoc(input.doc, (doc) => {
			doc.forms[F].entryPoint = {
				uuid: E,
				id: "visit",
				ignoreDisplayConditions: true,
			};
		});
		input.database.rows = [];
		expect(launch(input)).toMatchObject({
			kind: "refused",
			message:
				"One or more cases are unavailable to this Preview worker. Choose cases this worker has. Preview uses this worker’s cases, including ones they chose from a search.",
		});
	});
	it("preserves a bare module menu destination", () => {
		const input = args();
		input.doc = editDoc(input.doc, (doc) => {
			for (const uuid of doc.fieldOrder[F]) {
				delete doc.fields[uuid];
				delete doc.fieldParent[uuid];
			}
			delete doc.fieldOrder[F];
			delete doc.forms[F];
			doc.formOrder[M] = [];
			doc.modules[M].caseListMenuItem = {};
			doc.modules[M].entryPoint = { uuid: E, id: "patients" };
		});
		input.selections = [];
		expect(launch(input)).toMatchObject({
			kind: "ready",
			launch: {
				location: { kind: "module", moduleUuid: M },
				menuSelections: {},
			},
		});
	});
});

describe("entry point parent selection", () => {
	it("requires the direct child index to match the selected parent", () => {
		const built = buildDoc({
			appName: "Families",
			caseTypes: [
				{ name: "household", properties: [] },
				{ name: "patient", properties: [] },
			],
			modules: [
				{
					uuid: "households",
					name: "Households",
					caseType: "household",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							uuid: "household-visit",
							name: "Visit",
							type: "followup",
							fields: [f({ kind: "text", id: "notes" })],
						},
					],
				},
				{
					uuid: "module",
					name: "Patients",
					parentCaseModuleUuid: "households",
					caseType: "patient",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							uuid: "form",
							name: "Visit",
							type: "followup",
							fields: [f({ kind: "text", id: "notes" })],
						},
					],
				},
			],
		});
		const doc = editDoc(built, (doc) => {
			doc.forms[F].entryPoint = { uuid: E, id: "visit" };
		});
		const input = args(doc);
		input.selections = [
			{ moduleUuid: testUuid("households"), caseIds: ["house"] },
			{ moduleUuid: M, caseIds: ["b"] },
		];
		input.database.rows = [row("house", "household"), row("b")];
		input.database.indices = [
			{
				case_id: "b",
				ancestor_id: "house",
				target_case_type: "household",
				identifier: "clinic",
				relationship: "child",
				depth: 1,
			},
		];
		expect(launch(input).kind).toBe("ready");
		input.database.indices[0].relationship = "extension";
		expect(launch(input).kind).toBe("refused");
		const advancedDoc = editDoc(doc, (doc) => {
			doc.modules[M].heldKind = "advanced";
		});
		const advanced = { ...input, doc: advancedDoc };
		expect(launch(advanced).kind).toBe("refused");
		input.database.indices[0].identifier = "parent";
		expect(launch(advanced).kind).toBe("ready");
		expect(launch(input).kind).toBe("refused");
		const otherLink = {
			...input.database.indices[0],
			relationship: "child" as const,
		};
		input.database.indices.push(otherLink);
		expect(launch(input).kind).toBe("ready");
		input.database.indices = [otherLink];
		input.notHeld = { rows: [row("b")], indices: [otherLink] };
		input.database.rows = [row("house", "household")];
		input.database.indices = [];
		expect(launch(input).kind).toBe("ready");
		otherLink.ancestor_id = "other-house";
		expect(launch(input).kind).toBe("refused");
	});
});

describe("entry point Preview per platform", () => {
	const androidArgs = () => ({ ...args(), rules: ANDROID_RULES });

	it("keeps display conditions on Web Apps and ignores them on Android", () => {
		const web = args();
		web.doc = editDoc(web.doc, (doc) => {
			doc.forms[F].hiddenFromMenu = true;
		});
		expect(launch(web)).toEqual({
			kind: "refused",
			message: FORM_OFF_THE_MENU_ENTRY_POINT_REFUSAL,
		});
		const android = androidArgs();
		android.doc = editDoc(android.doc, (doc) => {
			doc.forms[F].hiddenFromMenu = true;
		});
		const result = launch(android);
		expect(result.kind).toBe("ready");
		expect(
			result.kind === "ready" && result.launch.ignoreDisplayConditions,
		).toBe(true);
	});

	it("claims only case arguments absent from the worker’s restore on Web Apps", () => {
		for (const rules of [WEB_APPS_RULES, ANDROID_RULES]) {
			const input = { ...args(), rules };
			const alreadyHeld = launch(input);
			expect(alreadyHeld).toMatchObject({ kind: "ready", claimCaseIds: [] });
			input.database.rows = [row("a")];
			input.notHeld.rows = [row("b")];
			expect(launch(input)).toMatchObject({
				kind: "ready",
				claimCaseIds: rules === WEB_APPS_RULES ? ["b"] : [],
			});
		}
	});

	it("opens a case the phone lacks with its saved values on Web Apps and blank on Android", () => {
		const outside = { ...row("c"), properties: { village: "north" } };
		for (const [rules, blank] of [
			[WEB_APPS_RULES, false],
			[ANDROID_RULES, true],
		] as const) {
			const input = { ...args(), rules };
			input.selections[0].caseIds = ["c"];
			input.notHeld = { rows: [outside], indices: [] };
			const result = launch(input);
			if (result.kind !== "ready") throw new Error(result.message);
			expect(result.blankCaseIds).toEqual(blank ? ["c"] : []);
			const chosen = result.launch.menuSelections[M].cases[0];
			expect(chosen.caseId).toBe("c");
			if (blank) expect(chosen.caseProperties).toEqual({});
			else expect(chosen.caseProperties).toMatchObject({ village: "north" });
		}
	});
});

it("keeps separate form choices from the same list, including when they name one case", () => {
	const first = testUuid("first-patient");
	const second = testUuid("second-patient");
	const doc = editDoc(fixture(), (doc) => {
		doc.forms[F].caseSelections = [
			{
				uuid: first,
				name: "First patient",
				caseType: "patient",
				tag: "first",
				source: { kind: "choose", module: M },
			},
			{
				uuid: second,
				name: "Second patient",
				caseType: "patient",
				tag: "second",
				source: { kind: "choose", module: M },
			},
		];
	});
	for (const secondId of ["b", "a"]) {
		const result = launch({
			...args(doc),
			selections: [
				{ moduleUuid: M, selectionUuid: second, caseIds: [secondId] },
				{ moduleUuid: M, selectionUuid: first, caseIds: ["a"] },
			],
		});
		if (result.kind !== "ready") throw new Error(result.message);
		expect(result.launch.formTarget?.entryChoices).toMatchObject([
			{ selectionUuid: first, caseId: "a" },
			{ selectionUuid: second, caseId: secondId },
		]);
		expect(
			result.launch.formTarget?.cases?.map((choice) => choice.caseId),
		).toEqual([secondId]);
	}
});
