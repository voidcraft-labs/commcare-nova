/**
 * A menu that lists its forms on the app's first menu, beside another list
 * that reads the same datum ID.
 *
 * Contract: under the user's ruling of 2026-12-08, the first menu's kept case
 * is held on both platforms and matched on Android too: Android keeps the
 * chosen case across Back to Home and the next list takes it by its datum ID,
 * whatever type that list offers (`previousTaskProjection.ts::
 * homeSelectionConsumers`). So Nova's gate admits each route below wherever
 * the app runs, and a re-read offers every declaration, Android included.
 * The plausible failure: a reading or gate that still treats another type as
 * a case Android cannot carry, refusing an app Nova built and published or
 * offering Web Apps alone where Android runs it (the fast-check seed
 * 1286937356 of `basicActions.roundTrip.test.ts`).
 *
 * What still differs is a count: a list that chooses several cases under
 * the first menu's datum ID while the route's destination asks for another
 * number. Only a list that chooses several cases sets a count, and Android
 * runs none (`platforms.ts`'s `several-cases`), so the gate refuses such an
 * app on Android and on both platforms before any first-menu rule, admits it
 * on Web Apps alone, and judges every route one way. A reading offers Web
 * Apps alone, whether it is a first reading or a re-read of an app Nova holds
 * for both platforms or for Web Apps alone, and keeps the route.
 *
 * Each document is one route into the shared first-menu case: a deep link to
 * the household form listed on the first menu, a link to it after submit, and
 * a Previous return, after submit or as the otherwise where a link does not
 * run, to the first menu whose case another listed form reads as another
 * type. A change made in HQ that gives the app an answer only Android takes
 * reads as an app for Android, each route still held.
 */
import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig, f } from "@/lib/__tests__/docHelpers";
import { runValidation } from "@/lib/commcare/validator/runner";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import {
	type BlueprintDoc,
	type Platform,
	plainColumn,
	proseText,
} from "@/lib/domain";
import { expandDoc } from "../../../expander";
import { gateRefusal } from "../../caseManagement/__tests__/heldReading";
import { codesOf, readMenusOf } from "./menuReading";

const REGISTER = testUuid("fmc-register");
const HOUSEHOLDS = testUuid("fmc-households");
const CLOSE = testUuid("fmc-close-household");
const HOST = testUuid("fmc-register-host");
const VISITS = testUuid("fmc-visits");
const PATIENTS = testUuid("fmc-patients");

type Route = "entry-point" | "link" | "previous" | "otherwise";

/** A route whose return Previous reaches the first menu, through the Visits
 *  form listed there too. */
const returnsPrevious = (route: Route) =>
	route === "previous" || route === "otherwise";

/**
 * Patients registers patients; Households lists its one close form on the
 * first menu, so the first menu chooses a household first; a bare patient
 * list always offers Register patient and returns to its list, so its list
 * reads `case_id` as a patient. `route` is how a worker reaches the
 * household form: its deep link (the fuzz counterexample), a link from a
 * household's registration in a menu of its own, or, with Visits listing a
 * visit follow-up on the first menu too, the household form's Previous after
 * submit, or its otherwise Previous where its one link does not run.
 * `needsAndroid` gives the household form an answer only Android takes.
 */
function sharedFirstMenu(
	route: Route,
	runsOnlyOn?: Platform,
	needsAndroid = false,
	others = false,
): BlueprintDoc {
	return buildDoc(
		{
			appSettings: {
				showSavedForms: false,
				showIncompleteForms: false,
				...(runsOnlyOn !== undefined && { runsOnlyOn }),
			},
			caseTypes: ["patient", "household", "visit"].map((name) => ({
				name,
				properties: [{ name: "case_name", label: proseText("Name") }],
			})),
			modules: [
				{
					uuid: "fmc-patients",
					name: "Patients",
					caseType: "patient",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							uuid: "fmc-register",
							name: "Register patient",
							type: "registration",
							fields: [
								f({
									id: "name",
									kind: "text",
									caseWrite: { caseType: "patient", property: "case_name" },
								}),
							],
						},
					],
				},
				...(route === "link"
					? [
							{
								name: "Registry",
								caseType: "household",
								caseListConfig: caseListConfig([
									{ field: "case_name", header: "Name" },
								]),
								forms: [
									{
										name: "Register household",
										type: "registration" as const,
										fields: [
											f({
												id: "name",
												kind: "text",
												caseWrite: {
													caseType: "household",
													property: "case_name",
												},
											}),
										],
										formLinks: [
											{
												target: {
													type: "form" as const,
													moduleUuid: HOUSEHOLDS,
													formUuid: CLOSE,
												},
											},
										],
									},
								],
							},
						]
					: []),
				{
					uuid: "fmc-households",
					name: "Households",
					caseType: "household",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							uuid: "fmc-close-household",
							name: "Close household",
							type: "close",
							fields: [
								f({ kind: "text", id: "note" }),
								// A submitted answer named `registration`, which Web
								// Apps can't take (`answer-name-requires-android`).
								...(needsAndroid
									? [f({ kind: "text", id: "registration" })]
									: []),
							],
							...(route === "previous" && { postSubmit: "previous" }),
							...(route === "otherwise" && {
								formLinks: [
									{
										condition: "1 = 1",
										target: {
											type: "form" as const,
											moduleUuid: PATIENTS,
											formUuid: REGISTER,
										},
									},
								],
								otherwise: {
									kind: "destination" as const,
									destination: "previous" as const,
								},
							}),
						},
					],
				},
				...(returnsPrevious(route)
					? [
							{
								uuid: "fmc-visits",
								name: "Visits",
								caseType: "visit",
								caseListConfig: caseListConfig([
									{ field: "case_name", header: "Name" },
								]),
								forms: [
									{
										uuid: "fmc-visit",
										name: "Visit",
										type: "followup" as const,
										fields: [f({ kind: "text", id: "note" })],
									},
								],
							},
						]
					: []),
				...(others
					? [
							{
								uuid: "fmc-other",
								name: "Others",
								caseType: "visit",
								caseListConfig: caseListConfig([
									{ field: "case_name", header: "Name" },
								]),
								forms: [
									{
										name: "Other visit",
										type: "followup" as const,
										fields: [f({ kind: "text", id: "note" })],
									},
								],
							},
						]
					: []),
			],
		},
		(draft) => {
			draft.modules[HOUSEHOLDS].formsInMenuAbove = true;
			if (route === "entry-point")
				draft.forms[CLOSE].entryPoint = {
					uuid: testUuid("fmc-close-link"),
					id: "close-household",
				};
			if (returnsPrevious(route)) draft.modules[VISITS].formsInMenuAbove = true;
			else {
				const column = plainColumn(
					testUuid("fmc-host-column"),
					"case_name",
					"Name",
				);
				draft.modules[HOST] = {
					uuid: HOST,
					id: "register_host",
					name: "Register host",
					caseType: "patient",
					caseListConfig: {
						columns: [column],
						listColumnOrder: [column.uuid],
						detailColumnOrder: [column.uuid],
						searchInputs: [],
					},
					caseListMenuItem: {},
					caseListRegistrationForm: {
						kind: "always",
						formUuid: REGISTER,
						afterSubmit: "case-list",
					},
				};
				draft.formOrder[HOST] = [];
				draft.moduleOrder.push(HOST);
			}
		},
	);
}

const gate = (doc: BlueprintDoc) =>
	runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE).map((error) => error.code);

const FINDINGS: Record<Route, string> = {
	"entry-point":
		"forms-and-case-writes/first-menu-selection-used-for-different-records",
	link: "forms-and-case-writes/first-menu-selection-used-for-different-records",
	previous:
		"forms-and-case-writes/any-other-post-form-workflow-outside-the-offered-set-previous",
	otherwise:
		"forms-and-case-writes/post-form-workflow-fallback-module-parent-module-or-previous",
};

const PLATFORMS: readonly (Platform | undefined)[] = [
	undefined,
	"android",
	"web-apps",
];

describe.each<Route>(["entry-point", "link", "previous", "otherwise"])(
	"the first menu's case on each platform, through a %s",
	(route) => {
		it("is admitted wherever the app runs, with no refusal of Android's alone", () => {
			for (const runsOnlyOn of PLATFORMS) {
				const doc = sharedFirstMenu(route, runsOnlyOn);
				expect(gate(doc)).toEqual([]);
			}
		});

		it("reads Nova's Web Apps emission back offering every declaration, Android included", async () => {
			const reading = await readMenusOf(sharedFirstMenu(route, "web-apps"));
			expect(codesOf(reading)).toEqual([]);
			const { outcome } = reading;
			if (outcome.kind !== "read")
				throw new Error("The reading is an account.");
			const { declaration } = outcome.draft;
			expect(
				declaration.kind === "choices" &&
					declaration.choices.map((choice) => choice.runsOnlyOn),
			).toEqual([undefined, "android", "web-apps"]);
			// The proposal is one the gate admits, and acceptance gates each choice.
			expect(gateRefusal(outcome)).toEqual([]);
		});

		it("reads a change in HQ that leaves the app no Web Apps choice, each route held on Android", async () => {
			// Nova holds the app on Web Apps alone; a change in HQ then gives the
			// household form an answer only Android takes, so the reading offers
			// Android alone, and Android carries the first menu's case.
			const held = sharedFirstMenu(route, "web-apps");
			expect(gate(held)).toEqual([]);
			const changed = expandDoc(sharedFirstMenu(route, "android", true));
			const reading = await readMenusOf(held, (app) => {
				Object.assign(
					app,
					JSON.parse(
						JSON.stringify({
							modules: changed.modules,
							_attachments: changed._attachments,
						}),
					),
				);
			});
			expect(codesOf(reading)).not.toContain(FINDINGS[route]);
			const { outcome } = reading;
			if (outcome.kind !== "read")
				throw new Error("The reading is an account.");
			const { declaration } = outcome.draft;
			expect(
				declaration.kind === "choices" &&
					declaration.choices.map((choice) => choice.runsOnlyOn),
			).toEqual(["android"]);
			expect(gateRefusal(outcome)).toEqual([]);
		});

		it("reads an app Nova does not hold on Web Apps alone, the route held", async () => {
			for (const held of [
				sharedFirstMenu(route),
				sharedFirstMenu(route, "android", true),
			]) {
				expect(gate(held)).toEqual([]);
				const reading = await readMenusOf(held);
				expect(codesOf(reading)).not.toContain(FINDINGS[route]);
				expect(reading.outcome.kind).toBe("read");
			}
		});
	},
);

/* ── A count that differs ─────────────────────────────────────────────── */

const OTHER = testUuid("fmc-other");

type CountRoute = "entry-point" | "link" | "register";

/**
 * The first menu chooses up to five households at once, and Others chooses
 * up to ten visits under the same datum ID (`selected_cases`): a count that
 * differs. `route` reaches the household form by its deep link, by a link
 * after a household's registration, or by Register patient's return to its
 * list. `several` false keeps each list to one case.
 */
function countResidual(
	route: CountRoute,
	runsOnlyOn: Platform | undefined,
	several = true,
): BlueprintDoc {
	const shared = sharedFirstMenu(
		route === "register" ? "entry-point" : route,
		runsOnlyOn,
		false,
		true,
	);
	return produce(shared, (doc) => {
		if (route === "register") delete doc.forms[CLOSE].entryPoint;
		if (several)
			for (const [menu, maximum] of [
				[HOUSEHOLDS, 5],
				[OTHER, 10],
			] as const) {
				const config = doc.modules[menu].caseListConfig;
				if (config) config.selection = { kind: "multiple", maximum };
			}
	});
}

/** Whether the route survives in `doc`, found by its names as a reading
 *  keeps them. */
function routeHeld(route: CountRoute, doc: BlueprintDoc): boolean {
	const form = (name: string) =>
		Object.values(doc.forms).find((one) => one.name === name);
	const close = form("Close household");
	if (close === undefined) return false;
	if (route === "entry-point") return close.entryPoint !== undefined;
	if (route === "link")
		return (
			form("Register household")?.formLinks?.some(
				(link) =>
					link.target.type === "form" && link.target.formUuid === close.uuid,
			) === true
		);
	const host = Object.values(doc.modules).find(
		(menu) => menu.name === "Register host",
	);
	return (
		host?.caseListRegistrationForm?.kind === "always" &&
		host.caseListRegistrationForm.afterSubmit === "case-list"
	);
}

const SEVERAL_CASES_ON_ANDROID = "PLATFORM_FEATURE_UNAVAILABLE";

describe.each<CountRoute>(["entry-point", "link", "register"])(
	"a count that differs under the first menu's case, through a %s",
	(route) => {
		it("is refused on Android before any first-menu rule, and admitted on Web Apps alone", () => {
			for (const runsOnlyOn of [undefined, "android"] as const) {
				const doc = countResidual(route, runsOnlyOn);
				const codes = gate(doc);
				expect(codes).toContain(SEVERAL_CASES_ON_ANDROID);
				expect(
					runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)
						.filter((error) => error.code === SEVERAL_CASES_ON_ANDROID)
						.map((error) => error.details?.feature),
				).toContain("several-cases");
				expect(codes).not.toContain("FORM_LINK_TARGET_SHARES_FIRST_MENU_CASE");
				// One case at a time sets no count, and the app runs anywhere.
				expect(gate(countResidual(route, runsOnlyOn, false))).toEqual([]);
			}
			expect(gate(countResidual(route, "web-apps"))).toEqual([]);
		});

		it.each(["first", "held on both platforms", "held on Web Apps alone"])(
			"is read offering Web Apps alone, the route kept (%s)",
			async (reading) => {
				const emitted = expandDoc(countResidual(route, "web-apps"));
				const held =
					reading === "held on both platforms"
						? countResidual(route, undefined, false)
						: countResidual(route, "web-apps");
				const result = await readMenusOf(
					held,
					(app) => {
						Object.assign(
							app,
							JSON.parse(
								JSON.stringify({
									modules: emitted.modules,
									_attachments: emitted._attachments,
								}),
							),
						);
					},
					true,
					reading === "first" ? "first" : "held",
				);
				expect(codesOf(result)).toEqual([]);
				const { outcome } = result;
				if (outcome.kind !== "read")
					throw new Error("The reading is an account.");
				const { declaration, doc } = outcome.draft;
				expect(
					declaration.kind === "choices" &&
						declaration.choices.map((choice) => choice.runsOnlyOn),
				).toEqual(["web-apps"]);
				expect(gateRefusal(outcome)).toEqual([]);
				expect(routeHeld(route, doc)).toBe(true);
			},
		);
	},
);
