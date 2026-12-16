/**
 * Whether the running app opens a module's case list registration form,
 * read from the module's slot (`Module.caseListRegistrationForm`), where it
 * returns after submit, and what a form's `#search/` reads. Pure: both
 * screens and App Tests ask these, so a form admitted another way than the
 * Register action on its module's empty search fails here.
 */

import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import {
	actionRoleIds,
	caseListActionRolesFixture,
} from "@/lib/commcare/__tests__/caseListActionRolesFixture";
import {
	type BlueprintDoc,
	type CaseListRegistrationReturn,
	menuScreenOf,
	moduleIsBareCaseListDestination,
	moduleScreenLanding,
	NEW_APP_SETTINGS,
	type PostSubmitDestination,
	screenChoosesCaseFirst,
	simpleSearchInputDef,
	type Uuid,
} from "@/lib/domain";
import { asMediaAssetId } from "@/lib/domain/multimedia";
import { proseText } from "@/lib/domain/prose";
import type { PreviewSearchState } from "@/lib/session/types";
import {
	caseListActionReturn,
	caseListRegistrationAdmission,
	caseListRegistrationRefusalCopy,
	formSearchAnswers,
	isCaseListRegistrationForm,
	previewRegisterAction,
	selectionsAfterRegistrationReturn,
} from "../caseListRegistration";
import {
	moduleHasChildren,
	previewCaseFirstModuleUuids,
} from "../menuProjection";

const MODULE = testUuid("mod-patients");
const OTHER = testUuid("mod-other");
const REGISTER = testUuid("form-register");
const VISIT = testUuid("form-visit");
const answers = { patient_name: "Zzz" };

function docWith(postSubmit?: "firstMenu") {
	return buildDoc({
		modules: [
			{
				uuid: "mod-patients",
				name: "Patients",
				caseType: "patient",
				caseSearchConfig: { formsReadSearch: true },
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				caseListRegistrationForm: { formUuid: "form-register" },
				forms: [
					{ uuid: "form-visit", name: "Visit", type: "followup" },
					{
						uuid: "form-register",
						name: "Register",
						type: "registration",
						...(postSubmit === undefined ? {} : { postSubmit }),
					},
				],
			},
			{ uuid: "mod-other", name: "Other", forms: [] },
		],
	});
}
const doc = docWith();
const entry = { doc, formUuid: REGISTER };

function completed(
	matchCount: number,
	attempt = 1,
): Extract<PreviewSearchState, { kind: "completed" }> {
	return {
		kind: "completed",
		attempt,
		submission: `search-${attempt}`,
		answers,
		matchCount,
	};
}

describe("caseListRegistrationAdmission", () => {
	it("does not apply to a form its module's slot does not name", () => {
		expect(
			caseListRegistrationAdmission({
				doc,
				formUuid: VISIT,
				moduleUuid: MODULE,
				launch: undefined,
				searchState: undefined,
			}),
		).toEqual({ kind: "not-applicable" });
		expect(
			caseListRegistrationAdmission({
				doc,
				formUuid: undefined,
				moduleUuid: MODULE,
				launch: undefined,
				searchState: completed(0),
			}),
		).toEqual({ kind: "not-applicable" });
	});

	it("admits the form the Register action launched on an empty completed search", () => {
		expect(
			caseListRegistrationAdmission({
				...entry,
				moduleUuid: MODULE,
				launch: { moduleUuid: MODULE, attempt: 1 },
				searchState: completed(0),
			}),
		).toEqual({ kind: "admitted", answers });
	});

	it("refuses a direct visit with no launch", () => {
		expect(
			caseListRegistrationAdmission({
				...entry,
				moduleUuid: MODULE,
				launch: undefined,
				searchState: completed(0),
			}),
		).toEqual({ kind: "refused", reason: "no-launch" });
	});

	it("refuses a launch from another module's search", () => {
		expect(
			caseListRegistrationAdmission({
				...entry,
				moduleUuid: MODULE,
				launch: { moduleUuid: OTHER, attempt: 1 },
				searchState: completed(0),
			}),
		).toEqual({ kind: "refused", reason: "foreign-module" });
	});

	it("refuses before a search, while one runs, and after one fails", () => {
		const launch = { moduleUuid: MODULE, attempt: 1 };
		expect(
			caseListRegistrationAdmission({
				...entry,
				moduleUuid: MODULE,
				launch,
				searchState: undefined,
			}),
		).toEqual({ kind: "refused", reason: "not-searched" });
		expect(
			caseListRegistrationAdmission({
				...entry,
				moduleUuid: MODULE,
				launch,
				searchState: { kind: "not-searched" },
			}),
		).toEqual({ kind: "refused", reason: "not-searched" });
		// Search again holds the Search screen asked for again, no search.
		expect(
			caseListRegistrationAdmission({
				...entry,
				moduleUuid: MODULE,
				launch,
				searchState: { kind: "manual", submission: "m1" },
			}),
		).toEqual({ kind: "refused", reason: "not-searched" });
		expect(
			caseListRegistrationAdmission({
				...entry,
				moduleUuid: MODULE,
				launch,
				searchState: {
					kind: "running",
					attempt: 1,
					submission: "search-1",
					answers,
				},
			}),
		).toEqual({ kind: "refused", reason: "search-running" });
		expect(
			caseListRegistrationAdmission({
				...entry,
				moduleUuid: MODULE,
				launch,
				searchState: {
					kind: "failed",
					attempt: 1,
					submission: "search-1",
					answers,
					reason: "error",
				},
			}),
		).toEqual({ kind: "refused", reason: "search-failed" });
	});

	it("refuses when the search found cases, including the case it registered", () => {
		const launch = { moduleUuid: MODULE, attempt: 1 };
		expect(
			caseListRegistrationAdmission({
				...entry,
				moduleUuid: MODULE,
				launch,
				searchState: completed(3),
			}),
		).toEqual({ kind: "refused", reason: "has-matches" });
		expect(
			caseListRegistrationAdmission({
				...entry,
				moduleUuid: MODULE,
				launch,
				searchState: { ...completed(1), registeredCaseId: "case-new" },
			}),
		).toEqual({ kind: "refused", reason: "has-matches" });
	});

	it("refuses a launch a later search superseded", () => {
		expect(
			caseListRegistrationAdmission({
				...entry,
				moduleUuid: MODULE,
				launch: { moduleUuid: MODULE, attempt: 1 },
				searchState: completed(0, 2),
			}),
		).toEqual({ kind: "refused", reason: "stale-launch" });
		// A registration's return keyed the search to a case it did not
		// create: no search found nothing there, so the launch is stale.
		expect(
			caseListRegistrationAdmission({
				...entry,
				moduleUuid: MODULE,
				launch: { moduleUuid: MODULE, attempt: 1 },
				searchState: { ...completed(0), registeredCaseId: "case-new" },
			}),
		).toEqual({ kind: "refused", reason: "stale-launch" });
		// History ran the search again past its list with other answers: the
		// empty result that offered the form was for the answers before.
		expect(
			caseListRegistrationAdmission({
				...entry,
				moduleUuid: MODULE,
				launch: { moduleUuid: MODULE, attempt: 1 },
				searchState: { ...completed(0), rerunPastList: true },
			}),
		).toEqual({ kind: "refused", reason: "stale-launch" });
	});

	it("names the next step in every refusal", () => {
		for (const reason of [
			"no-launch",
			"foreign-module",
			"not-searched",
			"search-running",
			"search-failed",
			"has-matches",
			"stale-launch",
		] as const) {
			const copy = caseListRegistrationRefusalCopy(reason);
			expect(copy.title).toBe(
				"This form opens after a search finds no matches",
			);
			expect(copy.description.length).toBeGreaterThan(0);
			expect(copy.description).not.toMatch(/—|\.\.\./);
		}
	});
});

describe("isCaseListRegistrationForm", () => {
	it("is the form the module's slot names, and no other", () => {
		expect(isCaseListRegistrationForm(doc, REGISTER)).toBe(true);
		expect(isCaseListRegistrationForm(doc, VISIT)).toBe(false);
		expect(isCaseListRegistrationForm(doc, undefined)).toBe(false);
	});
});

describe("return from an empty search", () => {
	const launched = { hostModuleUuid: MODULE };
	it("keys Results to the registration and lets First menu override the list return", () => {
		expect(
			caseListActionReturn(doc, REGISTER, launched, "new-id"),
		).toMatchObject({
			screen: { kind: "menu", moduleUuid: MODULE },
			selectingModuleUuids: [],
			newCaseSearchModuleUuids: [MODULE],
		});
		expect(
			caseListActionReturn(docWith("firstMenu"), REGISTER, launched, "new-id"),
		).toBeUndefined();
	});
	// Formplayer rebuilds a frame that ends on a search without the list's rows
	// (`MenuSessionFactory.rebuildSessionFromFrame`, `EntityScreen.initListSubScreen`):
	// Web Apps lands on the empty list, the action hidden, for Nova's publish and for
	// the same journey made on HQ's pages alike (`proof/formplayer/test_search.py`).
	it("ends on the host's search returning to the list, and selects past it going on with the case", () => {
		expect(
			caseListActionReturn(doc, REGISTER, launched, "new-id")?.endsOnSearchOf,
		).toBe(MODULE);
		const continueWithCase = produce(doc, (draft) => {
			const slot = draft.modules[MODULE]?.caseListRegistrationForm;
			if (slot?.kind === "after-empty-search") slot.afterSubmit = "new-case";
		});
		expect(
			caseListActionReturn(continueWithCase, REGISTER, launched, "new-id")
				?.endsOnSearchOf,
		).toBeUndefined();
	});
	it("selects the committed new case, and leaves the menu unselected when the create condition is false", () => {
		const continueWithCase = produce(doc, (draft) => {
			const slot = draft.modules[MODULE]?.caseListRegistrationForm;
			if (slot?.kind === "after-empty-search") slot.afterSubmit = "new-case";
		});
		expect(
			caseListActionReturn(continueWithCase, REGISTER, launched, "new-id")
				?.selectingModuleUuids,
		).toEqual([MODULE]);
		expect(
			caseListActionReturn(continueWithCase, REGISTER, launched, undefined)
				?.selectingModuleUuids,
		).toEqual([]);
		expect(
			caseListActionReturn(continueWithCase, REGISTER, undefined, "new-id"),
		).toBeUndefined();
		expect(
			caseListActionReturn(continueWithCase, VISIT, launched, "new-id"),
		).toBeUndefined();
	});
});

describe("formSearchAnswers", () => {
	const searchInputs = [
		simpleSearchInputDef(
			testUuid("input-patient-name"),
			"patient_name",
			"Patient name",
			"text",
			"case_name",
		),
	];
	const defaults = new Map([["patient_name", "Ama"]]);
	const answersOf = (args: {
		readonly admission: Parameters<typeof formSearchAnswers>[0]["admission"];
		readonly formsReadSearch: boolean;
		readonly searchState: PreviewSearchState | undefined;
		readonly openedByLink?: boolean;
	}) => {
		const found = formSearchAnswers({
			searchInputs,
			defaults,
			openedByLink: false,
			...args,
		});
		return found === undefined ? undefined : Object.fromEntries(found);
	};

	it("gives a form of a menu whose forms read the search its completed search's answers", () => {
		expect(
			answersOf({
				admission: { kind: "not-applicable" },
				formsReadSearch: true,
				searchState: completed(3),
			}),
		).toEqual({ patient_name: "Zzz" });
	});

	it("gives it the Search fields' starting values when a link or an entry point opened it", () => {
		for (const searchState of [
			undefined,
			{ kind: "not-searched" } as const,
			{ kind: "manual", submission: "m1" } as const,
		])
			expect(
				answersOf({
					admission: { kind: "not-applicable" },
					formsReadSearch: true,
					searchState,
				}),
			).toEqual({ patient_name: "Ama" });
	});

	it("gives a form a link opened the starting values, even after a search in its module", () => {
		expect(
			answersOf({
				admission: { kind: "not-applicable" },
				formsReadSearch: true,
				searchState: completed(3),
				openedByLink: true,
			}),
		).toEqual({ patient_name: "Ama" });
	});

	it("gives a case list registration form its admitted launch's answers", () => {
		expect(
			answersOf({
				admission: { kind: "admitted", answers: { patient_name: "Kofi" } },
				formsReadSearch: true,
				searchState: completed(0),
			}),
		).toEqual({ patient_name: "Kofi" });
	});

	it("gives a form of any other module none", () => {
		expect(
			answersOf({
				admission: { kind: "not-applicable" },
				formsReadSearch: false,
				searchState: completed(3),
			}),
		).toBeUndefined();
	});
});

// ── A case list that always offers another menu's registration form ──────

const HOST = testUuid("host");
const OFFERED = testUuid("offered");
const OFFERED_MENU = testUuid("offered-menu");
const ICON = asMediaAssetId(testUuid("register-icon"));

/** `Patients` lists patients for a follow-up (or, with `bare`, is its case
 *  list alone) and always offers `Registration`'s form. */
function offeringDoc(
	afterSubmit: CaseListRegistrationReturn,
	options: {
		readonly bare?: boolean;
		readonly formPostSubmit?: PostSubmitDestination;
		/** A submenu of the host shows a survey in the host's screen, so the
		 *  host's screen lists forms first. */
		readonly formsFirst?: boolean;
		/** Another menu chooses its visit's parent patient from the host's
		 *  list. */
		readonly parentChoice?: boolean;
		/** The host's forms read its search, which runs as each opens. */
		readonly formsReadSearch?: boolean;
	} = {},
): BlueprintDoc {
	const columns = caseListConfig([{ field: "case_name", header: "Name" }]);
	const list =
		options.formsReadSearch === true
			? {
					...columns,
					searchInputs: [
						simpleSearchInputDef(
							testUuid("host-search-name"),
							"name",
							"Name",
							"text",
							"case_name",
						),
					],
				}
			: columns;
	const doc = buildDoc({
		...(options.formsReadSearch === true && {
			appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "web-apps" as const },
		}),
		caseTypes: [
			{ name: "patient", properties: [] },
			...(options.parentChoice === true
				? [{ name: "visit", parent_type: "patient", properties: [] }]
				: []),
		],
		modules: [
			{
				uuid: "host",
				name: "Patients",
				caseType: "patient",
				caseListConfig: list,
				...(options.formsReadSearch === true && {
					caseSearchConfig: { formsReadSearch: true },
				}),
				...(options.bare === true
					? { caseListMenuItem: {} }
					: {
							forms: [
								{
									uuid: "host-visit",
									name: "Visit",
									type: "followup" as const,
									fields: [
										f({ kind: "text", id: "note", label: proseText("Note") }),
									],
								},
							],
						}),
			},
			...(options.formsFirst === true
				? [
						{
							uuid: "host-surveys",
							name: "Surveys",
							forms: [
								{
									uuid: "host-survey",
									name: "Survey",
									type: "survey" as const,
									fields: [f({ kind: "text", id: "q", label: proseText("Q") })],
								},
							],
						},
					]
				: []),
			...(options.parentChoice === true
				? [
						{
							uuid: "visits",
							name: "Visits",
							caseType: "visit",
							parentCaseModuleUuid: "host",
							caseListConfig: caseListConfig([
								{ field: "case_name", header: "Name" },
							]),
							forms: [
								{
									uuid: "visit-followup",
									name: "Follow up visit",
									type: "followup" as const,
									fields: [
										f({ kind: "text", id: "note", label: proseText("Note") }),
									],
								},
							],
						},
					]
				: []),
			{
				uuid: "offered-menu",
				name: "Registration",
				caseType: "patient",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						uuid: "offered",
						name: "Register patient",
						type: "registration" as const,
						...(options.formPostSubmit !== undefined && {
							postSubmit: options.formPostSubmit,
						}),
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
	return editDoc(doc, (doc) => {
		doc.modules[HOST].caseListRegistrationForm = {
			kind: "always",
			formUuid: OFFERED,
			label: "New patient",
			icon: ICON,
			afterSubmit,
		};
		if (options.formsFirst === true) {
			const surveys = testUuid("host-surveys");
			doc.modules[surveys].parentModuleUuid = HOST;
			doc.modules[surveys].formsInMenuAbove = true;
		}
	});
}

/** Where a module route opens in the running app, as `ModuleScreen` asks
 *  it of the domain's landing rule, with no case chosen in the module. */
function runningModuleLanding(doc: BlueprintDoc, moduleUuid: Uuid) {
	return moduleScreenLanding({
		hasModule: true,
		hasChildren: moduleHasChildren(doc, moduleUuid),
		hasSelectedCase: false,
		isBareCaseList: moduleIsBareCaseListDestination(doc, moduleUuid),
		isCaseFirst: previewCaseFirstModuleUuids(doc).has(moduleUuid),
		mode: "preview",
	}).kind;
}

const launch = { hostModuleUuid: HOST };

describe("previewRegisterAction", () => {
	it("offers the form where it stands, under the slot's label, its icon on Android alone", () => {
		const doc = offeringDoc("case-list");
		expect(previewRegisterAction(doc, HOST, "android")).toMatchObject({
			arm: "always",
			formUuid: OFFERED,
			formModuleUuid: OFFERED_MENU,
			label: "New patient",
			icon: ICON,
		});
		expect(previewRegisterAction(doc, HOST, "web-apps")).toMatchObject({
			arm: "always",
			label: "New patient",
			icon: undefined,
			audioLabel: undefined,
		});
	});

	it("offers a module's own form after an empty search from the host itself", () => {
		expect(previewRegisterAction(doc, MODULE, "web-apps")).toMatchObject({
			arm: "after-empty-search",
			formUuid: REGISTER,
			formModuleUuid: MODULE,
			label: "Register",
		});
		expect(previewRegisterAction(doc, OTHER, "web-apps")).toBeUndefined();
	});

	it("offers the action on the host's list where another menu chooses its parent case there", () => {
		const doc = offeringDoc("case-list", { parentChoice: true });
		const selecting = doc.modules[testUuid("visits")]?.parentCaseModuleUuid;
		expect(selecting).toBe(HOST);
		if (selecting === undefined) throw new Error("the menu chooses a parent");
		for (const platform of ["web-apps", "android"] as const)
			expect(previewRegisterAction(doc, selecting, platform)).toMatchObject({
				arm: "always",
				formUuid: OFFERED,
				formModuleUuid: OFFERED_MENU,
				label: "New patient",
			});
	});
});

describe("caseListActionReturn", () => {
	it("goes on to the host's forms with the new case chosen", () => {
		expect(
			caseListActionReturn(
				offeringDoc("new-case"),
				OFFERED,
				launch,
				"new-case-id",
			),
		).toEqual({
			screen: { kind: "menu", moduleUuid: HOST },
			selectingModuleUuids: [HOST],
			newCaseSearchModuleUuids: [],
			registeredSelectionModules: [HOST],
		});
	});

	it("returns to the host's screen with no case chosen where the form created none", () => {
		expect(
			caseListActionReturn(offeringDoc("new-case"), OFFERED, launch, undefined),
		).toEqual({
			screen: { kind: "menu", moduleUuid: HOST },
			selectingModuleUuids: [],
			newCaseSearchModuleUuids: [],
		});
	});

	it("returns Back to this list with no case chosen, a created case or not", () => {
		for (const created of ["new-case-id", undefined])
			expect(
				caseListActionReturn(
					offeringDoc("case-list"),
					OFFERED,
					launch,
					created,
				),
			).toEqual({
				screen: { kind: "menu", moduleUuid: HOST },
				selectingModuleUuids: [],
				newCaseSearchModuleUuids: [],
			});
	});

	it("returns Back to this list on the host's forms where its screen lists forms first", () => {
		const doc = offeringDoc("case-list", { formsFirst: true });
		expect(screenChoosesCaseFirst(doc, menuScreenOf(doc, HOST))).toBe(false);
		const landing = caseListActionReturn(doc, OFFERED, launch, "new-case-id");
		expect(landing).toEqual({
			screen: { kind: "menu", moduleUuid: HOST },
			selectingModuleUuids: [],
			newCaseSearchModuleUuids: [],
		});
		if (landing === undefined || landing.screen.kind !== "menu")
			throw new Error("the return lands on the host");
		// The host's forms, never its case list.
		expect(runningModuleLanding(doc, landing.screen.moduleUuid)).toBe(
			"form-menu",
		);
		// Where the host's screen chooses a case first, the same return opens
		// its case list.
		expect(runningModuleLanding(offeringDoc("case-list"), HOST)).toBe(
			"open-case-list",
		);
	});

	it("carries no selection onto a bare case list, whose frame is its command alone", () => {
		expect(
			caseListActionReturn(
				offeringDoc("new-case", { bare: true }),
				OFFERED,
				launch,
				"new-case-id",
			),
		).toEqual({
			screen: { kind: "menu", moduleUuid: HOST },
			selectingModuleUuids: [],
			newCaseSearchModuleUuids: [],
		});
	});

	it("keys the host's search to the registered case where its forms read the search", () => {
		const doc = offeringDoc("new-case", { formsReadSearch: true });
		for (const created of ["new-case-id", undefined])
			expect(caseListActionReturn(doc, OFFERED, launch, created)).toMatchObject(
				{
					screen: { kind: "menu", moduleUuid: HOST },
					newCaseSearchModuleUuids: [HOST],
				},
			);
		expect(
			caseListActionReturn(
				offeringDoc("case-list", { formsReadSearch: true }),
				OFFERED,
				launch,
				"new-case-id",
			),
		).toEqual({
			screen: { kind: "menu", moduleUuid: HOST },
			selectingModuleUuids: [],
			newCaseSearchModuleUuids: [HOST],
			// The frame ends on the host's search: Web Apps lists no row there.
			endsOnSearchOf: HOST,
		});
	});

	it("is ordinary routing for a form opened another way, or with its own after-submit", () => {
		const doc = offeringDoc("new-case");
		expect(caseListActionReturn(doc, OFFERED, undefined, "id")).toBeUndefined();
		expect(
			caseListActionReturn(
				doc,
				OFFERED,
				{ hostModuleUuid: OFFERED_MENU },
				"id",
			),
		).toBeUndefined();
		expect(
			caseListActionReturn(
				offeringDoc("new-case", { formPostSubmit: "firstMenu" }),
				OFFERED,
				launch,
				"id",
			),
		).toBeUndefined();
	});
});

describe("selectionsAfterRegistrationReturn", () => {
	const elsewhere = { caseType: "household", cases: [{ caseId: "h1" }] };
	it("chooses the new case in the host and clears every menu the frame does not select in", () => {
		expect(
			selectionsAfterRegistrationReturn(
				{ [HOST]: { caseType: "patient", cases: [] }, [OTHER]: elsewhere },
				{
					screen: { kind: "menu", moduleUuid: HOST },
					selectingModuleUuids: [HOST],
				},
				HOST,
				"patient",
				{ caseId: "new-case-id", caseName: "Ada" },
			),
		).toEqual({
			[HOST]: {
				caseType: "patient",
				cases: [{ caseId: "new-case-id", caseName: "Ada" }],
			},
		});
	});

	it("chooses a new case with no name by its id alone, naming it nothing", () => {
		expect(
			selectionsAfterRegistrationReturn(
				{},
				{
					screen: { kind: "menu", moduleUuid: HOST },
					selectingModuleUuids: [HOST],
				},
				HOST,
				"patient",
				{ caseId: "new-case-id", caseName: "" },
			),
		).toEqual({
			[HOST]: { caseType: "patient", cases: [{ caseId: "new-case-id" }] },
		});
	});

	it("keeps the selection of a menu the frame selects in that is not the host", () => {
		expect(
			selectionsAfterRegistrationReturn(
				{ [OTHER]: elsewhere },
				{
					screen: { kind: "menu", moduleUuid: HOST },
					selectingModuleUuids: [OTHER],
				},
				HOST,
				"patient",
				undefined,
			),
		).toEqual({ [OTHER]: elsewhere });
	});
});

describe("a Register return that also registers the list's parent", () => {
	it("chooses the household the form created, as HQ's frame keys the parent to it", () => {
		// HQ matches the members list's household datum to the form's new
		// household (`_find_best_match`), not to the household chosen before.
		const doc = caseListActionRolesFixture();
		const landing = caseListActionReturn(
			doc,
			actionRoleIds.register,
			{ hostModuleUuid: actionRoleIds.registerList },
			"new-member",
		);
		const ownHousehold = doc.forms[actionRoleIds.register].caseOperations?.find(
			(operation) => operation.action === "own",
		)?.uuid;
		expect(landing?.createdSelections).toEqual([
			{
				moduleUuid: actionRoleIds.households,
				operationUuid: ownHousehold,
				datumId: "case_id_new_household_0",
				caseType: "household",
			},
		]);
		if (!landing) throw new Error("The list returns to the new member.");
		const chosen = { caseType: "household", cases: [{ caseId: "chosen" }] };
		const next = selectionsAfterRegistrationReturn(
			{ [actionRoleIds.households]: chosen },
			landing,
			actionRoleIds.registerList,
			"person",
			{ caseId: "new-member", caseName: "Ada" },
			undefined,
			(operationUuid, caseType) =>
				operationUuid === ownHousehold && caseType === "household"
					? { caseId: "new-household", caseName: "Banda" }
					: undefined,
		);
		expect(next[actionRoleIds.households]).toEqual({
			caseType: "household",
			cases: [{ caseId: "new-household", caseName: "Banda" }],
		});
		expect(next[actionRoleIds.registerList]?.cases[0]?.caseId).toBe(
			"new-member",
		);
	});
});
