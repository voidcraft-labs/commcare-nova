// The form screen's after-submit routing table (`afterSubmitRouting.ts`)
// and the module-entry landing rule it shares with the home screen
// (`moduleLanding.ts`).
//
// Pure `f(state)`: `FormScreen` reads the route and performs the effect, so
// there is no DOM to mount here. The cases are the ones a device distinguishes:
// a built-in destination, a link to a module (case list or form menu), a link to a form
// (with the carried case, or a blank one), and a link whose target is gone.

import { describe, expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc as buildFixtureDoc,
	caseListConfig,
	editDoc,
} from "@/lib/__tests__/docHelpers";
import type { FormLink, ResolvedFormLinkTarget } from "@/lib/domain";
import { moduleLanding } from "@/lib/domain";
import { eq, literal } from "@/lib/domain/expression";
import { assertAdmittedPreviewDoc } from "@/lib/preview/__tests__/fixtures/admittedDoc";
import {
	type AfterSubmitTargetVisibility,
	afterSubmitRoute,
	afterSubmitTargetVisibility,
	carriedCasesFromPatch,
	previewMenuSelectionsAfterTargetCases,
	previewTargetHasSelectedCase,
} from "@/lib/preview/afterSubmitRouting";
import {
	ANDROID_RULES,
	WEB_APPS_RULES,
} from "@/lib/preview/engine/__tests__/fixtures/previewDevices";
import type {
	AfterSubmitFrameChoice,
	TargetCaseSelection,
} from "@/lib/preview/engine/formLinkEvaluation";
import {
	type PreviewMenuSource,
	previewMenuSourceOf,
} from "@/lib/preview/menuProjection";
import { openModuleLanding } from "../screens/moduleLanding";

const CARE = testUuid("mod-care");
const BROWSE = testUuid("mod-browse");
const MENU = testUuid("mod-menu");
const VISIT = testUuid("frm-visit");
const NOTE = testUuid("frm-note");
const MISSING_MODULE = testUuid("mod-missing");
const MISSING_FORM = testUuid("frm-missing");
const SAME_TYPE_ROOT = testUuid("mod-same-type-root");
const SAME_TYPE_CHILD = testUuid("mod-same-type-child");

const buildDoc = (input: Parameters<typeof buildFixtureDoc>[0] = {}) =>
	assertAdmittedPreviewDoc(
		buildFixtureDoc({
			...input,
			modules: input.modules?.map((module) => ({
				...module,
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: module.forms?.map((form) => ({
					...form,
					fields: [{ kind: "text", id: "note", label: "Note" }],
				})),
			})),
		}),
	);
const doc = buildDoc({
	caseTypes: [{ name: "patient", properties: [] }],
	modules: [
		{
			uuid: "mod-care",
			name: "Care",
			caseType: "patient",
			forms: [{ uuid: "frm-visit", name: "Visit", type: "followup" }],
		},
		{
			uuid: "mod-browse",
			name: "Browse",
			caseType: "patient",
			caseListMenuItem: {},
		},
		{
			uuid: "mod-menu",
			name: "Menu",
			caseType: "patient",
			forms: [
				{ uuid: "frm-note", name: "Note", type: "survey" },
				{ uuid: "frm-register", name: "Other survey", type: "survey" },
			],
		},
	],
});
const caseFirstModules = new Set([CARE]);

function fired(target: FormLink["target"]): AfterSubmitFrameChoice {
	return {
		kind: "destination",
		index: 0,
		link: { uuid: testUuid("lnk"), target },
	};
}

/** The fixtures' links name a form or a menu, never this form. */
function resolvedTarget(target: FormLink["target"]): ResolvedFormLinkTarget {
	if (target.type === "this-form")
		throw new Error("The fixture link starts its form again.");
	return target;
}

const neverCarries = () => {
	throw new Error("carriedCase must not be asked for this target");
};
const noCaseSelections = () => [];

describe("afterSubmitRoute", () => {
	it("requires the entry projection for a previous fallback", () => {
		expect(
			afterSubmitRoute({
				sourceFormUuid: NOTE,
				rules: ANDROID_RULES,
				targetVisibility: () => "shown",
				choice: { kind: "otherwise", destination: "previous" },
				doc,
				caseFirstModules,
				caseSelections: noCaseSelections,
				carriedCase: neverCarries,
			}),
		).toEqual({
			kind: "unresolvable",
			reason: "The preceding task was not resolved from the submitted entry.",
		});
	});

	it("enters a case-first module on its case list", () => {
		expect(
			afterSubmitRoute({
				sourceFormUuid: NOTE,
				rules: ANDROID_RULES,
				targetVisibility: () => "shown",
				choice: fired({ type: "module", moduleUuid: CARE }),
				doc,
				caseFirstModules,
				caseSelections: noCaseSelections,
				carriedCase: neverCarries,
			}),
		).toEqual({
			kind: "module",
			moduleUuid: CARE,
			landing: "case-list",
			caseSelections: [],
		});
	});

	it("enters a case-first module with a retained case on its form menu", () => {
		expect(
			afterSubmitRoute({
				sourceFormUuid: NOTE,
				rules: ANDROID_RULES,
				targetVisibility: () => "shown",
				choice: fired({ type: "module", moduleUuid: CARE }),
				doc,
				caseFirstModules,
				caseSelections: noCaseSelections,
				hasSelectedCase: (moduleUuid) => moduleUuid === CARE,
				carriedCase: neverCarries,
			}),
		).toEqual({
			kind: "module",
			moduleUuid: CARE,
			landing: "form-menu",
			caseSelections: [],
		});
	});

	it("lets a projected inherited selection choose a case-first module's form menu", () => {
		const inheritedSelection = {
			datumId: "case_id",
			moduleUuid: MENU,
			caseType: "patient",
			caseId: "p-inherited",
		} as const;
		const hasSelectedCase = vi.fn(
			(_moduleUuid: string, selections: readonly TargetCaseSelection[]) =>
				selections.some((selection) => selection.caseId !== ""),
		);
		const route = afterSubmitRoute({
			sourceFormUuid: NOTE,
			rules: ANDROID_RULES,
			targetVisibility: () => "shown",
			choice: fired({ type: "module", moduleUuid: CARE }),
			doc,
			caseFirstModules,
			caseSelections: () => [inheritedSelection],
			hasSelectedCase,
			carriedCase: neverCarries,
		});

		expect(route).toMatchObject({ kind: "module", landing: "form-menu" });
		expect(hasSelectedCase).toHaveBeenCalledWith(CARE, [inheritedSelection]);
	});

	it("does not treat a projected blank selection as a selected case", () => {
		const blankSelection = {
			datumId: "case_id",
			moduleUuid: CARE,
			caseType: "patient",
			caseId: "",
		} as const;
		const route = afterSubmitRoute({
			sourceFormUuid: NOTE,
			rules: ANDROID_RULES,
			targetVisibility: () => "shown",
			choice: fired({ type: "module", moduleUuid: CARE }),
			doc,
			caseFirstModules,
			caseSelections: () => [blankSelection],
			hasSelectedCase: (_moduleUuid, selections) =>
				selections.some((selection) => selection.caseId !== ""),
			carriedCase: neverCarries,
		});

		expect(route).toMatchObject({ kind: "module", landing: "case-list" });
	});

	it("enters a bare case list on its case list", () => {
		expect(
			afterSubmitRoute({
				sourceFormUuid: NOTE,
				rules: ANDROID_RULES,
				targetVisibility: () => "shown",
				choice: fired({ type: "module", moduleUuid: BROWSE }),
				doc,
				caseFirstModules,
				caseSelections: noCaseSelections,
				carriedCase: neverCarries,
			}),
		).toEqual({
			kind: "module",
			moduleUuid: BROWSE,
			landing: "case-list",
			caseSelections: [],
		});
	});

	it("enters any other module on its form menu", () => {
		expect(
			afterSubmitRoute({
				sourceFormUuid: NOTE,
				rules: ANDROID_RULES,
				targetVisibility: () => "shown",
				choice: fired({ type: "module", moduleUuid: MENU }),
				doc,
				caseFirstModules,
				caseSelections: noCaseSelections,
				carriedCase: neverCarries,
			}),
		).toEqual({
			kind: "module",
			moduleUuid: MENU,
			landing: "form-menu",
			caseSelections: [],
		});
	});

	it("opens a form target with the case the link carries", () => {
		const carriedCase = vi.fn(() => ({
			kind: "carried" as const,
			caseId: "p1",
			caseName: "Pat",
		}));
		const route = afterSubmitRoute({
			sourceFormUuid: NOTE,
			rules: ANDROID_RULES,
			targetVisibility: () => "shown",
			choice: fired({ type: "form", moduleUuid: CARE, formUuid: VISIT }),
			doc,
			caseFirstModules,
			caseSelections: noCaseSelections,
			carriedCase,
		});
		expect(route).toEqual({
			kind: "form",
			moduleUuid: CARE,
			formUuid: VISIT,
			carried: { kind: "carried", caseId: "p1", caseName: "Pat" },
			caseSelections: [],
		});
		expect(carriedCase).toHaveBeenCalledTimes(1);
	});

	it("forwards supplied target selections alongside a form route", () => {
		const caseSelections = [
			{
				datumId: "case_id",
				moduleUuid: MENU,
				caseType: "patient",
				caseId: "p2",
				caseName: "Patient two",
			},
			{
				datumId: "case_id_patient",
				moduleUuid: CARE,
				caseType: "patient",
				caseId: "p1",
				caseName: "Patient one",
			},
		] as const;
		const route = afterSubmitRoute({
			sourceFormUuid: NOTE,
			rules: ANDROID_RULES,
			targetVisibility: () => "shown",
			choice: fired({ type: "form", moduleUuid: CARE, formUuid: VISIT }),
			doc,
			caseFirstModules,
			caseSelections: () => caseSelections,
			carriedCase: () => ({
				kind: "carried",
				caseId: "p1",
				caseName: "Patient one",
			}),
		});

		expect(route).toMatchObject({
			kind: "form",
			moduleUuid: CARE,
			formUuid: VISIT,
			caseSelections,
		});
	});

	it("opens a form target that selects no case with nothing carried", () => {
		expect(
			afterSubmitRoute({
				sourceFormUuid: NOTE,
				rules: ANDROID_RULES,
				targetVisibility: () => "shown",
				choice: fired({ type: "form", moduleUuid: MENU, formUuid: NOTE }),
				doc,
				caseFirstModules,
				caseSelections: noCaseSelections,
				carriedCase: () => ({ kind: "none" }),
			}),
		).toEqual({
			kind: "form",
			moduleUuid: MENU,
			formUuid: NOTE,
			carried: { kind: "none" },
			caseSelections: [],
		});
	});

	it.each(["firstMenu", "parentMenu"] as const)(
		"hands a %s fallback to the screen as its own destination",
		(destination) => {
			expect(
				afterSubmitRoute({
					sourceFormUuid: NOTE,
					rules: ANDROID_RULES,
					targetVisibility: () => "shown",
					choice: { kind: "otherwise", destination },
					doc,
					caseFirstModules,
					caseSelections: noCaseSelections,
					carriedCase: neverCarries,
				}),
			).toEqual({ kind: "post-submit", destination });
		},
	);

	it("opens a form target that is off the menu, as Android does", () => {
		const hidden = editDoc(doc, (draft) => {
			draft.forms[NOTE].hiddenFromMenu = true;
			draft.modules[MENU].hiddenFromMenu = true;
		});
		expect(
			afterSubmitRoute({
				sourceFormUuid: NOTE,
				rules: ANDROID_RULES,
				targetVisibility: () => "shown",
				choice: fired({ type: "form", moduleUuid: MENU, formUuid: NOTE }),
				doc: hidden,
				caseFirstModules,
				caseSelections: noCaseSelections,
				carriedCase: () => ({ kind: "none" }),
			}),
		).toMatchObject({ kind: "form", moduleUuid: MENU, formUuid: NOTE });
	});

	it("reports a target module that is not in the document", () => {
		const route = afterSubmitRoute({
			sourceFormUuid: NOTE,
			rules: ANDROID_RULES,
			targetVisibility: () => "shown",
			choice: fired({ type: "module", moduleUuid: MISSING_MODULE }),
			doc,
			caseFirstModules,
			caseSelections: noCaseSelections,
			carriedCase: neverCarries,
		});
		expect(route.kind).toBe("unresolvable");
		expect(route.kind === "unresolvable" && route.reason).toContain(
			MISSING_MODULE,
		);
	});

	it("reports a target form that is not in its module", () => {
		const gone = afterSubmitRoute({
			sourceFormUuid: NOTE,
			rules: ANDROID_RULES,
			targetVisibility: () => "shown",
			choice: fired({ type: "form", moduleUuid: CARE, formUuid: MISSING_FORM }),
			doc,
			caseFirstModules,
			caseSelections: noCaseSelections,
			carriedCase: neverCarries,
		});
		expect(gone.kind).toBe("unresolvable");
		// A form that exists, but in another module, is not the named target.
		const elsewhere = afterSubmitRoute({
			sourceFormUuid: NOTE,
			rules: ANDROID_RULES,
			targetVisibility: () => "shown",
			choice: fired({ type: "form", moduleUuid: CARE, formUuid: NOTE }),
			doc,
			caseFirstModules,
			caseSelections: noCaseSelections,
			carriedCase: neverCarries,
		});
		expect(elsewhere.kind).toBe("unresolvable");
	});
});

describe("prospective after-submit menu selections", () => {
	function sameTypeNestedDoc(): PreviewMenuSource {
		const built = buildDoc({
			caseTypes: [{ name: "patient", properties: [] }],
			modules: [
				{
					uuid: "mod-same-type-root",
					name: "Root patients",
					caseType: "patient",
					forms: [
						{ uuid: "frm-root", name: "Root follow-up", type: "followup" },
					],
				},
				{
					uuid: "mod-same-type-child",
					name: "Child patients",
					caseType: "patient",
					forms: [
						{ uuid: "frm-child", name: "Child follow-up", type: "followup" },
					],
				},
			],
		});
		const nested = editDoc(built, (doc) => {
			doc.modules[SAME_TYPE_CHILD].parentModuleUuid = SAME_TYPE_ROOT;
		});
		assertAdmittedPreviewDoc(nested);
		return previewMenuSourceOf(nested);
	}

	it("lets a same-type child inherit the frame's projected root selection", () => {
		const menuSource = sameTypeNestedDoc();
		const projected = [
			{
				datumId: "case_id",
				moduleUuid: SAME_TYPE_ROOT,
				caseType: "patient",
				caseId: "p-new",
				caseName: "New patient",
			},
		] as const;

		expect(
			previewTargetHasSelectedCase({
				menuSource,
				current: {
					[SAME_TYPE_CHILD]: {
						caseType: "patient",
						cases: [{ caseId: "p-stale", caseName: "Stale patient" }],
					},
				},
				targetModuleUuid: SAME_TYPE_CHILD,
				projected,
			}),
		).toBe(true);
		const next = previewMenuSelectionsAfterTargetCases(
			menuSource,
			{},
			projected,
		);
		expect(next[SAME_TYPE_ROOT]?.cases[0]?.caseId).toBe("p-new");
		expect(next[SAME_TYPE_CHILD]).toBeUndefined();
	});

	it("keeps a defined blank owning datum and clears its stale same-type child", () => {
		const menuSource = sameTypeNestedDoc();
		const current = {
			[SAME_TYPE_ROOT]: {
				caseType: "patient",
				cases: [{ caseId: "p-old", caseName: "Old patient" }],
			},
			[SAME_TYPE_CHILD]: {
				caseType: "patient",
				cases: [{ caseId: "p-stale", caseName: "Stale patient" }],
			},
		};
		const projected = [
			{
				datumId: "case_id",
				moduleUuid: SAME_TYPE_ROOT,
				caseType: "patient",
				caseId: "",
			},
		] as const;

		const next = previewMenuSelectionsAfterTargetCases(
			menuSource,
			current,
			projected,
		);
		expect(next[SAME_TYPE_ROOT]).toEqual({
			caseType: "patient",
			cases: [],
		});
		expect(next[SAME_TYPE_CHILD]).toBeUndefined();
		expect(
			previewTargetHasSelectedCase({
				menuSource,
				current,
				targetModuleUuid: SAME_TYPE_CHILD,
				projected,
			}),
		).toBe(true);
	});

	it("hydrates a link-carried selection from the exact post-submit case", () => {
		const menuSource = sameTypeNestedDoc();
		const next = previewMenuSelectionsAfterTargetCases(
			menuSource,
			{},
			[
				{
					datumId: "case_id",
					moduleUuid: SAME_TYPE_ROOT,
					caseType: "patient",
					caseId: "p-new",
				},
			],
			new Map([
				[
					"patient",
					new Map([
						["case_id", "p-new"],
						["case_name", "New patient"],
						["risk", "high"],
					]),
				],
			]),
		);

		expect(next[SAME_TYPE_ROOT]).toEqual({
			caseType: "patient",
			cases: [
				{
					caseId: "p-new",
					caseName: "New patient",
					caseProperties: {
						case_id: "p-new",
						case_name: "New patient",
						risk: "high",
					},
				},
			],
		});
	});

	it("preserves current metadata when read-back belongs to another case and leaves its source snapshot intact", () => {
		const menuSource = sameTypeNestedDoc();
		const current = {
			[SAME_TYPE_ROOT]: {
				caseType: "patient",
				cases: [
					{
						caseId: "p-current",
						caseName: "Current patient",
						caseProperties: { case_id: "p-current", risk: "low" },
					},
				],
			},
		};
		const before = structuredClone(current);
		const next = previewMenuSelectionsAfterTargetCases(
			menuSource,
			current,
			[
				{
					datumId: "case_id",
					moduleUuid: SAME_TYPE_ROOT,
					caseType: "patient",
					caseId: "p-current",
				},
			],
			new Map([
				[
					"patient",
					new Map([
						["case_id", "p-other"],
						["case_name", "Other patient"],
						["risk", "high"],
					]),
				],
			]),
		);
		expect(next[SAME_TYPE_ROOT]).toEqual(current[SAME_TYPE_ROOT]);
		expect(current).toEqual(before);
		expect(next).not.toBe(current);
	});

	it("installs an exact ordered carried collection after scalar frame projection", () => {
		const menuSource = sameTypeNestedDoc();
		const carriedCases = [
			{
				caseId: "p-closed",
				caseName: "Closed patient",
				caseProperties: { case_id: "p-closed", status: "closed" },
			},
			{
				caseId: "p-open",
				caseName: "Open patient",
				caseProperties: { case_id: "p-open", status: "open" },
			},
		] as const;
		const next = previewMenuSelectionsAfterTargetCases(
			menuSource,
			{
				[SAME_TYPE_CHILD]: {
					caseType: "patient",
					cases: [{ caseId: "p-stale", caseName: "Stale patient" }],
				},
			},
			[
				{
					datumId: "case_id",
					moduleUuid: SAME_TYPE_ROOT,
					caseType: "patient",
					caseId: "",
				},
			],
			undefined,
			[
				{
					moduleUuid: SAME_TYPE_ROOT,
					caseType: "patient",
					cases: carriedCases,
				},
			],
		);

		expect(next[SAME_TYPE_ROOT]).toEqual({
			caseType: "patient",
			cases: carriedCases,
		});
		expect(next[SAME_TYPE_CHILD]).toBeUndefined();
		expect(
			previewTargetHasSelectedCase({
				menuSource,
				current: {},
				targetModuleUuid: SAME_TYPE_ROOT,
				projected: [],
				collections: [
					{
						moduleUuid: SAME_TYPE_ROOT,
						caseType: "patient",
						cases: carriedCases,
					},
				],
			}),
		).toBe(true);
	});
});

describe("moduleLanding", () => {
	it("lands case-first and bare-case-list modules on the case list", () => {
		expect(moduleLanding({ isCaseFirst: true, isBareCaseList: false })).toBe(
			"case-list",
		);
		expect(moduleLanding({ isCaseFirst: false, isBareCaseList: true })).toBe(
			"case-list",
		);
		expect(moduleLanding({ isCaseFirst: false, isBareCaseList: false })).toBe(
			"form-menu",
		);
	});

	it("lands a case-first parent on its case list until its case is chosen", () => {
		expect(
			moduleLanding({
				isCaseFirst: true,
				isBareCaseList: false,
				hasChildren: true,
			}),
		).toBe("case-list");
		expect(
			moduleLanding({
				isCaseFirst: true,
				isBareCaseList: false,
				hasChildren: true,
				hasSelectedCase: true,
			}),
		).toBe("form-menu");
	});

	it("pushes the matching screen", () => {
		const navigate = { openCaseList: vi.fn(), openModule: vi.fn() };
		openModuleLanding(navigate, CARE, "case-list");
		openModuleLanding(navigate, MENU, "form-menu");
		expect(navigate.openCaseList).toHaveBeenCalledWith(CARE);
		expect(navigate.openModule).toHaveBeenCalledWith(MENU);
	});
});

describe("cases a submission changed, read from its patch", () => {
	const row = (caseId: string, caseType: string, caseName: string) => ({
		case_id: caseId,
		app_id: "app-1",
		case_type: caseType,
		owner_id: "worker-1",
		status: "open",
		opened_on: new Date("2026-08-01T00:00:00.000Z"),
		modified_on: new Date("2026-08-02T00:00:00.000Z"),
		closed_on: null,
		case_name: caseName,
		external_id: null,
		parent_case_id: null,
		properties: {},
	});

	it("names every changed case but the ones the form was opened for or registered", () => {
		// A created case's datum reads its name from here once it exists; the
		// form's own case is named by its own read-back.
		expect(
			carriedCasesFromPatch({
				caseDatabasePatch: {
					rows: [
						row("patient-1", "patient", "Amina"),
						row("visit-1", "visit", "First visit"),
						row("worker-1", "commcare-user", ""),
					],
				},
				primaryCaseIds: ["patient-1"],
			}),
		).toEqual([
			{ caseType: "visit", caseId: "visit-1", caseName: "First visit" },
			{ caseType: "commcare-user", caseId: "worker-1" },
		]);
	});

	it("names none for a historical receipt that saved no patch", () => {
		expect(
			carriedCasesFromPatch({
				caseDatabasePatch: undefined,
				primaryCaseIds: ["patient-1"],
			}),
		).toEqual([]);
	});
});

describe("afterSubmitRoute per platform", () => {
	const linkTo = (target: FormLink["target"]) => fired(target);
	const routeOn = (
		rules: typeof WEB_APPS_RULES,
		target: FormLink["target"],
		visibility: AfterSubmitTargetVisibility,
	) =>
		afterSubmitRoute({
			sourceFormUuid: NOTE,
			rules,
			targetVisibility: () => visibility,
			choice: linkTo(target),
			doc,
			caseFirstModules,
			caseSelections: noCaseSelections,
			carriedCase: () => ({ kind: "none" }),
		});

	it("sends app_home to the app's first screen on Web Apps and the phone's home on Android", () => {
		for (const rules of [WEB_APPS_RULES, ANDROID_RULES]) {
			expect(
				afterSubmitRoute({
					sourceFormUuid: NOTE,
					rules,
					targetVisibility: () => "shown",
					choice: { kind: "post-submit", destination: "app_home" },
					doc,
					caseFirstModules,
					caseSelections: noCaseSelections,
					carriedCase: neverCarries,
				}),
			).toEqual({ kind: "post-submit", destination: "app_home" });
		}
		expect(WEB_APPS_RULES.postSubmitAppHome).toBe("root-menu");
		expect(ANDROID_RULES.postSubmitAppHome).toBe("device-home");
	});

	it("lands a link to a form the menu hides on its module on Web Apps", () => {
		expect(
			routeOn(
				WEB_APPS_RULES,
				{ type: "form", moduleUuid: MENU, formUuid: NOTE },
				{ kind: "form-hidden", shownModuleUuid: MENU },
			),
		).toEqual({
			kind: "module",
			moduleUuid: MENU,
			caseSelections: [],
			landing: "form-menu",
		});
	});

	it.each([
		["a form in a hidden module", "form-in-hidden-module", "form"],
		["a hidden module", "module-hidden", "module"],
	] as const)(
		"stops a link to %s on the app's first screen on Web Apps",
		(_name, kind, targetKind) => {
			const target: FormLink["target"] =
				targetKind === "form"
					? { type: "form", moduleUuid: MENU, formUuid: NOTE }
					: { type: "module", moduleUuid: MENU };
			expect(
				routeOn(WEB_APPS_RULES, target, { kind, shownModuleUuid: null }),
			).toEqual({
				kind: "post-submit",
				destination: "firstMenu",
			});
		},
	);

	it.each([
		["a form in a hidden child module", "form"],
		["a hidden child module", "module"],
	] as const)(
		"stops a link to %s on its shown parent's menu on Web Apps",
		(_name, targetKind) => {
			const nested = editDoc(doc, (draft) => {
				draft.modules[MENU].parentModuleUuid = CARE;
				draft.modules[MENU].displayCondition = eq(literal("a"), literal("b"));
			});
			const link: FormLink = {
				uuid: testUuid("lnk"),
				target:
					targetKind === "form"
						? { type: "form", moduleUuid: MENU, formUuid: NOTE }
						: { type: "module", moduleUuid: MENU },
			};
			const visibility = afterSubmitTargetVisibility({
				doc: nested,
				target: resolvedTarget(link.target),
				session: { context: {}, user: {}, userPropertySlugs: {} },
				lookup: { kind: "idle" },
				deviceCases: { snapshot: null, caseTypes: nested.caseTypes ?? [] },
				caseSelections: [],
			});
			expect(visibility).toEqual({
				kind: targetKind === "form" ? "form-in-hidden-module" : "module-hidden",
				shownModuleUuid: CARE,
			});
			expect(
				afterSubmitRoute({
					sourceFormUuid: NOTE,
					rules: WEB_APPS_RULES,
					targetVisibility: () => visibility,
					choice: { kind: "destination", index: 0, link },
					doc: nested,
					caseFirstModules,
					caseSelections: noCaseSelections,
					carriedCase: () => ({ kind: "none" }),
				}),
			).toEqual({
				kind: "module",
				moduleUuid: CARE,
				caseSelections: [],
				landing: moduleLanding({
					isCaseFirst: true,
					isBareCaseList: false,
					hasSelectedCase: false,
					hasChildren: true,
				}),
			});
		},
	);

	it("stops a link under a hidden parent on the app's first screen on Web Apps", () => {
		const nested = editDoc(doc, (draft) => {
			draft.modules[MENU].parentModuleUuid = CARE;
			draft.modules[CARE].displayCondition = eq(literal("a"), literal("b"));
		});
		const visibility = afterSubmitTargetVisibility({
			doc: nested,
			target: { type: "form", moduleUuid: MENU, formUuid: NOTE },
			session: { context: {}, user: {}, userPropertySlugs: {} },
			lookup: { kind: "idle" },
			deviceCases: { snapshot: null, caseTypes: nested.caseTypes ?? [] },
			caseSelections: [],
		});
		expect(visibility).toEqual({
			kind: "form-in-hidden-module",
			shownModuleUuid: null,
		});
	});

	it("waits on a target whose visibility is still loading on Web Apps", () => {
		expect(
			routeOn(
				WEB_APPS_RULES,
				{ type: "form", moduleUuid: MENU, formUuid: NOTE },
				"pending",
			),
		).toEqual({ kind: "pending" });
	});

	it("reads a module whose display condition is false as hiding its form", () => {
		const hidden = editDoc(doc, (draft) => {
			draft.modules[MENU].displayCondition = eq(literal("a"), literal("b"));
		});
		const link: FormLink = {
			uuid: testUuid("lnk"),
			target: { type: "form", moduleUuid: MENU, formUuid: NOTE },
		};
		const visibility = afterSubmitTargetVisibility({
			doc: hidden,
			target: resolvedTarget(link.target),
			session: { context: {}, user: {}, userPropertySlugs: {} },
			lookup: { kind: "idle" },
			deviceCases: { snapshot: null, caseTypes: hidden.caseTypes ?? [] },
			caseSelections: [],
		});
		expect(visibility).toEqual({
			kind: "form-in-hidden-module",
			shownModuleUuid: null,
		});
		expect(routeOn(WEB_APPS_RULES, link.target, visibility)).toEqual({
			kind: "post-submit",
			destination: "firstMenu",
		});
	});

	it("opens the hidden target on Android, which reads the frame as it stands", () => {
		const route = routeOn(
			ANDROID_RULES,
			{ type: "form", moduleUuid: MENU, formUuid: NOTE },
			{ kind: "form-hidden", shownModuleUuid: MENU },
		);
		expect(route).toMatchObject({
			kind: "form",
			moduleUuid: MENU,
			formUuid: NOTE,
		});
	});
});
