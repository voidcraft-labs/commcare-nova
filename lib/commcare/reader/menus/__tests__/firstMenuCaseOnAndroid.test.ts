/**
 * A menu that lists its forms on the app's first menu, beside another list
 * that reads the same `case_id` as another kind of record.
 *
 * Contract: Nova's gate admits such an app where it runs on Web Apps alone
 * and refuses it where it runs on Android (`firstMenuCaseOnAndroid.ts`).
 * HQ's app says nothing of where it runs, so a re-read of an app Nova holds
 * on Web Apps alone (`ReaderInput.held.runsOnlyOn`, which `readMenusOf`
 * tells from the document) offers Web Apps alone and reads it, while an app
 * Nova does not hold that way is still refused, as Android needs. The
 * plausible failure: a reading that judges every first-menu route as Android
 * does, refusing an app Nova itself built and published for Web Apps (the
 * fast-check seed 1286937356 of `basicActions.roundTrip.test.ts`).
 *
 * Each document is one route into the shared first-menu case: a deep link to
 * the household form listed on the first menu, a link to it after submit, and
 * a Previous return, after submit or as the otherwise where a link does not
 * run, to the first menu whose case another listed form reads as another
 * type. Where a change made in HQ to an app Nova holds on Web Apps alone
 * leaves the reading no Web Apps choice, each route admitted under the Web
 * Apps view is refused again, so no proposal keeps Android with a route
 * Android cannot run.
 */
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
import { firstMenuCaseOnAndroid } from "../../../validator/rules/firstMenuCaseOnAndroid";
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

const FIRST_MENU_REFUSALS: Record<Route, string> = {
	"entry-point": "ENTRY_POINT_INVALID",
	link: "FORM_LINK_TARGET_SHARES_FIRST_MENU_CASE",
	previous: "POST_SUBMIT_NOT_OFFERED",
	otherwise: "FORM_OTHERWISE_NOT_OFFERED",
};

const FINDINGS: Record<Route, string> = {
	"entry-point":
		"forms-and-case-writes/first-menu-selection-used-for-different-records",
	link: "forms-and-case-writes/first-menu-selection-used-for-different-records",
	previous:
		"forms-and-case-writes/any-other-post-form-workflow-outside-the-offered-set-previous",
	otherwise:
		"forms-and-case-writes/post-form-workflow-fallback-module-parent-module-or-previous",
};

describe.each<Route>(["entry-point", "link", "previous", "otherwise"])(
	"the first menu's case on each platform, through a %s",
	(route) => {
		it("is admitted on Web Apps alone and refused on Android", () => {
			const webApps = sharedFirstMenu(route, "web-apps");
			expect(gate(webApps)).toEqual([]);
			expect(firstMenuCaseOnAndroid(webApps).refused).toBe(true);
			expect(gate(sharedFirstMenu(route))).toEqual([
				FIRST_MENU_REFUSALS[route],
			]);
			expect(gate(sharedFirstMenu(route, "android"))).toEqual([
				FIRST_MENU_REFUSALS[route],
			]);
		});

		it("reads Nova's Web Apps emission back for Web Apps alone, the first menu's case keeping it off Android", async () => {
			const reading = await readMenusOf(sharedFirstMenu(route, "web-apps"));
			expect(codesOf(reading)).toEqual([]);
			const { outcome } = reading;
			if (outcome.kind !== "read")
				throw new Error("The reading is an account.");
			const { declaration } = outcome.draft;
			expect(declaration.kind === "choices" && declaration.choices).toEqual([
				expect.objectContaining({ runsOnlyOn: "web-apps" }),
			]);
			// The proposal is one the gate admits, and acceptance gates each choice.
			expect(gateRefusal(outcome)).toEqual([]);
			expect(firstMenuCaseOnAndroid(outcome.draft.doc).refused).toBe(true);
		});

		it("refuses each route Android cannot run where a change in HQ leaves the app no Web Apps choice", async () => {
			// Nova holds the app on Web Apps alone; a change in HQ then gives the
			// household form an answer only Android takes, so the reading offers
			// no declaration that leaves Android out.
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
			// Where Android refuses the route, the reading proposes no document
			// for a declaration that keeps Android: an after-submit or otherwise
			// Previous the Web Apps view admitted is refused at its form.
			expect(reading.outcome.kind).toBe("account");
			expect(
				reading.findings
					.filter((finding) => finding.code === FINDINGS[route])
					.map(
						(finding) => finding.place.kind === "form" && finding.place.name,
					),
			).toEqual([route === "link" ? "Register household" : "Close household"]);
		});

		it("still refuses where Nova does not hold the app on Web Apps alone", async () => {
			for (const held of [
				sharedFirstMenu(route),
				sharedFirstMenu(route, "android", true),
			]) {
				expect(gate(held)).toEqual([FIRST_MENU_REFUSALS[route]]);
				const reading = await readMenusOf(held);
				expect(codesOf(reading)).toContain(FINDINGS[route]);
			}
		});
	},
);
