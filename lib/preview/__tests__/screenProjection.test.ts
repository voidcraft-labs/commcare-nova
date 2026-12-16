import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import type { Uuid } from "@/lib/domain";
import type { NavigationItemVisibility } from "@/lib/preview/engine/displayConditionEvaluation";
import type { Location } from "@/lib/routing/types";
import { admittedControllerDoc } from "../engine/__tests__/fixtures/controllerDoc";
import { inheritedModuleVisibility } from "../menuProjection";
import {
	locationToPreviewScreen,
	parentCaseSelectorLocation,
	previewRunningScreenForLocation,
} from "../screenProjection";

const parent = testUuid("screen-parent");
const child = testUuid("screen-child");
const parentForm = testUuid("screen-parent-form");
const childForm = testUuid("screen-child-form");
const built = buildDoc({
	caseTypes: [
		{ name: "household", properties: [] },
		{ name: "person", parent_type: "household", properties: [] },
	],
	modules: (
		[
			[parent, parentForm, "household"],
			[child, childForm, "person"],
		] as const
	).map(([uuid, formUuid, caseType]) => ({
		uuid,
		name: caseType,
		caseType,
		caseListConfig: caseListConfig([{ field: "case_name", header: "Name" }]),
		forms: [
			{
				uuid: formUuid,
				name: "Visit",
				type: "followup",
				fields: [f({ kind: "text", id: "note" })],
			},
		],
	})),
});
const doc = admittedControllerDoc(
	editDoc(built, (doc) => {
		doc.modules[child].parentModuleUuid = parent;
	}),
);
function project(
	location: Location,
	parentState: NavigationItemVisibility = "shown",
	childState: NavigationItemVisibility = "shown",
	requiresParent = false,
) {
	const visibility = inheritedModuleVisibility(
		doc,
		new Map([
			[parent, parentState],
			[child, childState],
		]),
	);
	return locationToPreviewScreen(
		location,
		doc.moduleOrder,
		doc.modules,
		doc.formOrder,
		visibility,
		requiresParent ? child : undefined,
	);
}

describe("Running screen route admission", () => {
	it("accepts a form only under its own admitted module and refuses unknown module identity", () => {
		expect(
			project({ kind: "form", moduleUuid: child, formUuid: childForm }),
		).toEqual({ type: "form", moduleUuid: child, formUuid: childForm });
		expect(
			project({ kind: "form", moduleUuid: child, formUuid: parentForm }),
		).toEqual({ type: "module", moduleUuid: child });
		expect(
			project({ kind: "module", moduleUuid: testUuid("unknown-module") }),
		).toEqual({ type: "home" });
	});
	it("keeps the listing menu and source form together when the route offers that form", () => {
		const listing = testUuid("screen-listed-forms");
		const displayed = {
			...doc.modules[child],
			uuid: listing,
			name: "Today's visits",
			formsFromMenu: { menuUuid: child },
		};
		const location = {
			kind: "form",
			moduleUuid: listing,
			formUuid: childForm,
		} as const;
		const route = (excludedFormUuids?: Uuid[]) =>
			locationToPreviewScreen(
				location,
				[...doc.moduleOrder, listing],
				{
					...doc.modules,
					[listing]: {
						...displayed,
						formsFromMenu: { ...displayed.formsFromMenu, excludedFormUuids },
					},
				},
				doc.formOrder,
				new Map([[listing, "shown"]]),
			);
		expect(route()).toEqual({
			type: "form",
			moduleUuid: listing,
			formUuid: childForm,
		});
		expect(route([childForm])).toEqual({ type: "module", moduleUuid: listing });
	});
	it("direct child module, case and form routes cannot bypass a hidden or pending structural ancestor", () => {
		const routes: Location[] = [
			{ kind: "module", moduleUuid: child },
			{ kind: "cases", moduleUuid: child },
			{ kind: "form", moduleUuid: child, formUuid: childForm },
		];
		for (const route of routes) {
			expect(project(route)).not.toEqual({ type: "home" });
			expect(project(route, "hidden")).toEqual({ type: "home" });
			expect(project(route, "pending")).toEqual({ type: "home" });
			expect(project(route, "shown", "hidden")).toEqual({
				type: "module",
				moduleUuid: parent,
			});
		}
	});
	it("direct child cases and forms enter their module until required parent selection is available", () => {
		const cases: Location = { kind: "cases", moduleUuid: child };
		const form: Location = {
			kind: "form",
			moduleUuid: child,
			formUuid: childForm,
		};
		expect(project(cases, "shown", "shown", true)).toEqual({
			type: "module",
			moduleUuid: child,
		});
		expect(project(form, "shown", "shown", true)).toEqual({
			type: "module",
			moduleUuid: child,
		});
		expect(project(cases)).toEqual({ type: "caseList", moduleUuid: child });
		expect(project(form)).toEqual({
			type: "form",
			moduleUuid: child,
			formUuid: childForm,
		});
	});
	it("condition Preview names the menu where the root or child is offered", () => {
		expect(project({ kind: "module-condition", moduleUuid: parent })).toEqual({
			type: "home",
		});
		expect(project({ kind: "module-condition", moduleUuid: child })).toEqual({
			type: "module",
			moduleUuid: parent,
		});
		expect(project({ kind: "module", moduleUuid: child })).toEqual({
			type: "module",
			moduleUuid: child,
		});
	});
});

describe("A parent case selector whose forms show in the menu above", () => {
	/* The household menu shows its forms on the first menu, so it has no
	 * screen of its own; the member menu keeps its screen and chooses its
	 * household case through the household menu. */
	const aboveDoc = admittedControllerDoc(
		(() => {
			const built = buildDoc({
				caseTypes: [
					{ name: "household", properties: [] },
					{ name: "person", parent_type: "household", properties: [] },
				],
				modules: (
					[
						[parent, parentForm, "household"],
						[child, childForm, "person"],
					] as const
				).map(([uuid, formUuid, caseType]) => ({
					uuid,
					name: caseType,
					caseType,
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							uuid: formUuid,
							name: "Visit",
							type: "followup",
							fields: [f({ kind: "text", id: "note" })],
						},
					],
				})),
			});
			return editDoc(built, (doc) => {
				doc.modules[parent].formsInMenuAbove = true;
				doc.modules[child].parentCaseModuleUuid = parent;
			});
		})(),
	);
	const shown = new Map<Uuid, NavigationItemVisibility>([
		[parent, "shown"],
		[child, "shown"],
	]);
	function running(
		loc: Location,
		mode: "edit" | "preview" = "preview",
		requiredCaseAdmissionModuleUuid?: Uuid,
	) {
		return previewRunningScreenForLocation({
			loc,
			mode,
			doc: aboveDoc,
			moduleOrder: aboveDoc.moduleOrder,
			modules: aboveDoc.modules,
			formOrder: aboveDoc.formOrder,
			moduleVisibility: shown,
			...(requiredCaseAdmissionModuleUuid !== undefined && {
				requiredCaseAdmissionModuleUuid,
			}),
		});
	}

	it("enters the selection at the selector's case list, which a menu with no screen still has", () => {
		expect(running(parentCaseSelectorLocation(parent))).toEqual({
			type: "caseList",
			moduleUuid: parent,
		});
	});

	it("resolves a route naming the menu itself to the screen that lists its forms", () => {
		expect(running({ kind: "module", moduleUuid: parent })).toEqual({
			type: "home",
		});
		expect(running({ kind: "module", moduleUuid: parent }, "edit")).toEqual({
			type: "module",
			moduleUuid: parent,
		});
	});

	it("keeps the selector's own screen while the selector still needs a parent case, so that screen starts the next selection", () => {
		expect(
			running(parentCaseSelectorLocation(parent), "preview", parent),
		).toEqual({ type: "module", moduleUuid: parent });
	});
});
