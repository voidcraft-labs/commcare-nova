/**
 * Contract: When this menu opens commits exactly each choice's patch, and
 * withholds a choice for exactly one reason: a platform the app runs on
 * that can't run it (that platform's picker line), else the gate's sentence
 * for the choice's own batch. The gate reasons are read from the production
 * commit verdict over a real document, so a planner that stopped producing
 * the refused batch, or a model that dropped the gate's sentence, fails here.
 */

import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig, f } from "@/lib/__tests__/docHelpers";
import { availableLookupContext } from "@/lib/__tests__/lookupFixtures";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import type { Mutation } from "@/lib/doc/types";
import { offeredChoiceRefusal } from "@/lib/doc/userFacingErrors";
import {
	type BlueprintDoc,
	isOrdinaryCaseSearchConfig,
	NEW_APP_SETTINGS,
	type OrdinaryCaseSearchConfig,
	simpleSearchInputDef,
} from "@/lib/domain";
import {
	type Platform,
	platformPickerLine,
	platformRefusal,
} from "@/lib/domain/platforms";
import {
	formsReadSearchMutations,
	formsReadSearchOffered,
	formsReadSearchRefusal,
	keptFormsReadSearchOffered,
	keptFormsReadSearchOffMutations,
	SEARCH_WORKFLOW_CHOICES,
	type SearchWorkflowChoice,
	searchWorkflowCanvasLines,
	searchWorkflowChoiceRefusal,
	searchWorkflowMutations,
	searchWorkflowNoteFeature,
	searchWorkflowPatch,
} from "../searchWorkflowModel";

const MODULE = testUuid("workflow-model-module");
const VISIT = testUuid("workflow-model-visit");
const REGISTER = testUuid("workflow-model-register");
const NAME_INPUT = testUuid("workflow-model-name-input");
const SUBMENU = testUuid("workflow-model-submenu");
const CHECK = testUuid("workflow-model-check");

const LOOKUPS = availableLookupContext([]);

const BOTH: readonly Platform[] = ["web-apps", "android"];
const WEB_APPS: readonly Platform[] = ["web-apps"];
const ANDROID: readonly Platform[] = ["android"];

function choice(workflow: SearchWorkflowChoice["workflow"]) {
	const found = SEARCH_WORKFLOW_CHOICES.find(
		(candidate) => candidate.workflow === workflow,
	);
	if (found === undefined) throw new Error(`No choice ${workflow}.`);
	return found;
}

/** A searchable patient list with a follow-up form and, when asked, a
 *  registration form on its menu. It runs only in
 *  Web Apps unless told otherwise, where forms can read the search. */
function searchableApp(options: {
	readonly registration: boolean;
	readonly formsReadSearch?: true;
	readonly kept?: true;
	readonly runsOnlyOn?: Platform;
	readonly submenu?: true;
}): BlueprintDoc {
	const config = caseListConfig([{ field: "case_name", header: "Name" }]);
	config.searchInputs = [
		simpleSearchInputDef(NAME_INPUT, "name", "Name", "text", "case_name"),
	];
	return buildDoc({
		appName: "Workflow model",
		appSettings: {
			...NEW_APP_SETTINGS,
			runsOnlyOn: options.runsOnlyOn ?? "web-apps",
		},
		caseTypes: [
			{ name: "patient", properties: [{ name: "case_name", label: "Name" }] },
		],
		modules: [
			{
				uuid: MODULE,
				name: "Patients",
				caseType: "patient",
				caseListConfig: config,
				caseSearchConfig:
					options.kept === true
						? { workflow: "listFirst", inactiveFormsReadSearch: true }
						: options.formsReadSearch === undefined
							? {}
							: { formsReadSearch: true },
				forms: [
					{
						uuid: VISIT,
						name: "Visit",
						type: "followup",
						fields: [f({ kind: "text", id: "note", label: "Note" })],
					},
					...(options.registration
						? [
								{
									uuid: REGISTER,
									name: "Register",
									type: "registration" as const,
									fields: [
										f({
											kind: "text",
											id: "case_name",
											label: "Name",
											caseWrite: {
												caseType: "patient",
												property: "case_name",
											},
										}),
									],
								},
							]
						: []),
				],
			},
			...(options.submenu
				? [
						{
							uuid: SUBMENU,
							name: "Follow-ups",
							caseType: "patient",
							caseListConfig: caseListConfig([
								{ field: "case_name", header: "Name" },
							]),
							forms: [
								{
									uuid: CHECK,
									name: "Check",
									type: "followup" as const,
									fields: [f({ kind: "text", id: "check", label: "Check" })],
								},
							],
						},
					]
				: []),
		],
	});
}

/** The gate's sentence for a batch, as the builder's review gives it. */
function gateSentence(
	doc: BlueprintDoc,
	batch: readonly Mutation[],
): string | undefined {
	const verdict = mutationCommitVerdict(doc, [...batch], LOOKUPS);
	return verdict.ok ? undefined : offeredChoiceRefusal(verdict.findings);
}

describe("each choice writes its patch", () => {
	it("Search first clears the stored workflow", () => {
		expect(searchWorkflowPatch("searchFirst")).toEqual({ workflow: null });
	});

	it("Results first stores skipToResults", () => {
		expect(searchWorkflowPatch("skipToResults")).toEqual({
			workflow: "skipToResults",
		});
	});

	it("Case list first clears Forms read the search in the same patch", () => {
		expect(searchWorkflowPatch("listFirst")).toEqual({
			workflow: "listFirst",
			formsReadSearch: null,
		});
		expect(
			searchWorkflowMutations(
				searchableApp({ registration: false }),
				MODULE,
				"listFirst",
			),
		).toEqual([
			{
				kind: "updateModule",
				uuid: MODULE,
				patch: {},
				caseSearchConfigPatch: { workflow: "listFirst", formsReadSearch: null },
			},
		]);
	});

	it("the switch writes formsReadSearch true on and null off", () => {
		const off = searchableApp({ registration: false });
		expect(formsReadSearchMutations(off, MODULE, true)).toEqual([
			{
				kind: "updateModule",
				uuid: MODULE,
				patch: {},
				caseSearchConfigPatch: { formsReadSearch: true },
			},
		]);
		const on = searchableApp({ registration: false, formsReadSearch: true });
		expect(formsReadSearchMutations(on, MODULE, false)).toEqual([
			{
				kind: "updateModule",
				uuid: MODULE,
				patch: {},
				caseSearchConfigPatch: { formsReadSearch: null },
			},
		]);
		expect(formsReadSearchMutations(on, MODULE, true)).toEqual([]);
	});

	it("each patch the model writes is one the gate admits on a menu that can take it", () => {
		const reading = searchableApp({
			registration: false,
			formsReadSearch: true,
		});
		expect(
			mutationCommitVerdict(
				reading,
				searchWorkflowMutations(reading, MODULE, "skipToResults"),
				LOOKUPS,
			).ok,
		).toBe(true);
		const phone = searchableApp({ registration: true, runsOnlyOn: "android" });
		for (const workflow of ["skipToResults", "listFirst"] as const)
			expect(
				mutationCommitVerdict(
					phone,
					searchWorkflowMutations(phone, MODULE, workflow),
					LOOKUPS,
				).ok,
			).toBe(true);
	});

	it("offers the switch under Search first and Results first only", () => {
		expect(formsReadSearchOffered("searchFirst")).toBe(true);
		expect(formsReadSearchOffered("skipToResults")).toBe(true);
		expect(formsReadSearchOffered("listFirst")).toBe(false);
	});

	it("states Search first's and Results first's notes, and none for Case list first", () => {
		expect(searchWorkflowNoteFeature("searchFirst")).toBe("search-first");
		expect(searchWorkflowNoteFeature("skipToResults")).toBe("skip-to-results");
		expect(searchWorkflowNoteFeature("listFirst")).toBeUndefined();
	});
});

describe("a Forms read the search kept under Case list first", () => {
	const kept = (options: { readonly submenu?: true } = {}) =>
		searchableApp({
			registration: false,
			kept: true,
			runsOnlyOn: "android",
			...options,
		});

	/** The doc after `batch`, which the gate must admit. */
	function admitted(doc: BlueprintDoc, batch: readonly Mutation[]) {
		const verdict = mutationCommitVerdict(doc, [...batch], LOOKUPS);
		if (!verdict.ok) throw new Error(offeredChoiceRefusal(verdict.findings));
		return verdict.nextDoc;
	}

	function searchOf(doc: BlueprintDoc): OrdinaryCaseSearchConfig {
		const config = doc.modules[MODULE]?.caseSearchConfig;
		if (config === undefined || !isOrdinaryCaseSearchConfig(config))
			throw new Error("The menu has no ordinary search.");
		return config;
	}

	it("is turned back on by Search first and Results first", () => {
		const doc = kept();
		for (const workflow of ["searchFirst", "skipToResults"] as const)
			expect(
				admitted(
					doc,
					searchWorkflowMutations(doc, MODULE, workflow, searchOf(doc)),
				).modules[MODULE]?.caseSearchConfig,
				workflow,
			).toMatchObject({ formsReadSearch: true });
	});

	it("gives the menu a fresh search results name where a submenu holds its name", () => {
		const doc = admitted(kept({ submenu: true }), [
			{
				kind: "moveModule",
				uuid: SUBMENU,
				parentModuleUuid: MODULE,
				after: null,
			},
		]);
		const next = admitted(
			doc,
			searchWorkflowMutations(doc, MODULE, "searchFirst", searchOf(doc)),
		);
		expect(next.modules[MODULE]?.searchResultsName).toBeDefined();
		expect(next.modules[MODULE]?.searchResultsName).not.toBe(
			next.modules[SUBMENU]?.searchResultsName ?? "inline",
		);
	});

	it("shows its switch, which frees a choice the kept setting stops", () => {
		// Forms in the menu above is admitted while the setting is kept, and
		// CommCare HQ can't build a menu that does both, so turning it back
		// on is refused with a sentence about Forms read the search.
		const doc = admitted(kept(), [
			{
				kind: "updateModule",
				uuid: MODULE,
				patch: { formsInMenuAbove: true },
			},
		]);
		expect(keptFormsReadSearchOffered("listFirst", searchOf(doc))).toBe(true);
		expect(
			gateSentence(
				doc,
				searchWorkflowMutations(doc, MODULE, "searchFirst", searchOf(doc)),
			),
		).toContain("Forms read the search");
		const freed = admitted(doc, keptFormsReadSearchOffMutations(MODULE));
		expect(searchOf(freed).inactiveFormsReadSearch).toBeUndefined();
		expect(keptFormsReadSearchOffered("listFirst", searchOf(freed))).toBe(
			false,
		);
		expect(
			gateSentence(
				freed,
				searchWorkflowMutations(freed, MODULE, "searchFirst", searchOf(freed)),
			),
		).toBeUndefined();
	});

	it("shows no kept switch where nothing is kept or the menu opens on Search", () => {
		expect(keptFormsReadSearchOffered("listFirst", {})).toBe(false);
		expect(
			keptFormsReadSearchOffered("searchFirst", {
				inactiveFormsReadSearch: true,
			}),
		).toBe(false);
	});
});

describe("each disabled reason comes from the platform or the gate", () => {
	it("Case list first takes the list-first picker line where Web Apps is declared", () => {
		for (const platforms of [BOTH, WEB_APPS]) {
			const refusal = platformRefusal("list-first", platforms);
			if (refusal === undefined) throw new Error("list-first runs here.");
			expect(
				searchWorkflowChoiceRefusal(
					choice("listFirst"),
					"searchFirst",
					platforms,
					"a gate sentence",
				),
			).toBe(platformPickerLine(refusal));
		}
		expect(
			searchWorkflowChoiceRefusal(
				choice("listFirst"),
				"searchFirst",
				ANDROID,
				undefined,
			),
		).toBeUndefined();
	});

	it("Search first and Results first are offered on every declaration", () => {
		for (const platforms of [BOTH, WEB_APPS, ANDROID])
			for (const workflow of ["searchFirst", "skipToResults"] as const)
				expect(
					searchWorkflowChoiceRefusal(
						choice(workflow),
						"listFirst",
						platforms,
						undefined,
					),
				).toBeUndefined();
	});

	it("a stored choice shows as it is", () => {
		expect(
			searchWorkflowChoiceRefusal(
				choice("listFirst"),
				"listFirst",
				WEB_APPS,
				"a gate sentence",
			),
		).toBeUndefined();
	});

	it("a choice the platforms run takes the gate's sentence for its batch", () => {
		expect(
			searchWorkflowChoiceRefusal(
				choice("skipToResults"),
				"searchFirst",
				BOTH,
				"a gate sentence",
			),
		).toBe("a gate sentence");
	});

	it("turning the switch on is withheld by the gate alone wherever the app runs", () => {
		// Android opens a form for a case the phone already holds
		// (`platforms.ts`, 8f35eec3), so no platform refuses the switch.
		for (const platforms of [BOTH, ANDROID, WEB_APPS]) {
			expect(platformRefusal("forms-read-search", platforms)).toBeUndefined();
			expect(formsReadSearchRefusal(false, platforms, undefined)).toBe(
				undefined,
			);
			expect(formsReadSearchRefusal(false, platforms, "a gate sentence")).toBe(
				"a gate sentence",
			);
		}
	});

	it("offers inline Search with and without a registration entry", () => {
		for (const registration of [true, false]) {
			const doc = searchableApp({ registration });
			expect(
				gateSentence(doc, formsReadSearchMutations(doc, MODULE, true)),
			).toBeUndefined();
		}
	});

	it("turning the switch off is withheld by the gate alone", () => {
		expect(formsReadSearchRefusal(true, ANDROID, undefined)).toBeUndefined();
		expect(formsReadSearchRefusal(true, ANDROID, "a gate sentence")).toBe(
			"a gate sentence",
		);
	});
});

describe("the Search canvas says what the menu does with its search", () => {
	it("names the Search screen that holds only its button under Search first", () => {
		expect(
			searchWorkflowCanvasLines({
				workflow: "searchFirst",
				hasVisibleField: false,
				hasButtonCondition: false,
				formsReadSearch: false,
			}),
		).toEqual([
			"Workers see a Search screen with only its Search button. Choose Results first to show the cases as the menu opens.",
		]);
	});

	it("says the menu opens on the cases under Results first", () => {
		expect(
			searchWorkflowCanvasLines({
				workflow: "skipToResults",
				hasVisibleField: false,
				hasButtonCondition: false,
				formsReadSearch: false,
			}),
		).toEqual([
			"There's nothing to fill in. The menu opens on the cases the search finds, and Cases available decides what workers see.",
		]);
	});

	it("says what a saved Search button condition does while the forms don't read the search", () => {
		expect(
			searchWorkflowCanvasLines({
				workflow: "skipToResults",
				hasVisibleField: true,
				hasButtonCondition: true,
				formsReadSearch: false,
			}),
		).toEqual([
			"While this condition is false, the menu opens on its case list.",
		]);
		expect(
			searchWorkflowCanvasLines({
				workflow: "searchFirst",
				hasVisibleField: true,
				hasButtonCondition: true,
				formsReadSearch: true,
			}),
		).toEqual([]);
	});

	it("says nothing for Case list first", () => {
		expect(
			searchWorkflowCanvasLines({
				workflow: "listFirst",
				hasVisibleField: false,
				hasButtonCondition: true,
				formsReadSearch: false,
			}),
		).toEqual([]);
	});
});
