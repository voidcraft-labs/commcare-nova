import AdmZip from "adm-zip";
import { describe, expect, it } from "vitest";
import { TEST_RUNTIME_TARGET } from "@/lib/commcare/__tests__/runtimeTargetFixture";
import { compileCcz } from "@/lib/commcare/compiler";
import { expandDoc } from "@/lib/commcare/expander";
import { runValidation } from "@/lib/commcare/validator/runner";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import {
	blueprintDocSchema,
	declaredPlatforms,
	menuFormUuidsOf,
	moduleFormsReadSearch,
	moduleSearchWorkflow,
} from "@/lib/domain";
import { menuWithInheritedCaseSettings } from "@/lib/domain/listedForms";
import { formOpeningSearches } from "@/lib/preview/engine/xpathInstances";
import { searchResultsDocument } from "@/lib/preview/workerModule";
import {
	buildFormsReadSearchBlueprint,
	FORMS_READ_SEARCH_LISTING,
	FORMS_READ_SEARCH_SEED,
	formsReadSearchListingEdit,
	formsReadSearchRoutes,
} from "./formsReadSearchSeed";

const APP_ID = "493ac633-4fcd-4be0-8403-8fa08f6415af";

describe("forms-read-search smoke seed", () => {
	it("is a search-first menu whose forms read the search and whose registration form is off the menu", () => {
		const doc = buildFormsReadSearchBlueprint(APP_ID);
		const persistable = toPersistableDoc(doc);
		expect(blueprintDocSchema.parse(persistable)).toEqual(persistable);
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		// Both platforms run forms that read the search; Preview plays the
		// journey in Web Apps, the platform it opens first.
		expect(declaredPlatforms(doc)).toEqual(["web-apps", "android"]);

		const module = doc.modules[FORMS_READ_SEARCH_SEED.moduleUuid];
		if (module === undefined) throw new Error("module missing");
		expect(moduleSearchWorkflow(module)).toBe("searchFirst");
		expect(moduleFormsReadSearch(module)).toBe(true);
		// Only Visit is on the menu; the registration form opens from Results.
		expect(menuFormUuidsOf(doc, FORMS_READ_SEARCH_SEED.moduleUuid)).toEqual([
			FORMS_READ_SEARCH_SEED.visit.formUuid,
		]);
		expect(module.caseListRegistrationForm).toEqual({
			kind: "after-empty-search",
			formUuid: FORMS_READ_SEARCH_SEED.register.formUuid,
			label: FORMS_READ_SEARCH_SEED.register.actionLabel,
		});
	});

	it("builds the same document twice", () => {
		expect(buildFormsReadSearchBlueprint(APP_ID)).toEqual(
			buildFormsReadSearchBlueprint(APP_ID),
		);
	});

	it("routes to the Search canvas, Results, and the registration form", () => {
		const routes = formsReadSearchRoutes(APP_ID);
		expect(routes.searchConfig).toBe(
			`/build/${APP_ID}/${FORMS_READ_SEARCH_SEED.moduleUuid}/search`,
		);
		expect(routes.results).toBe(
			`/build/${APP_ID}/${FORMS_READ_SEARCH_SEED.moduleUuid}/results`,
		);
		expect(routes.registerForm).toBe(
			`/build/${APP_ID}/${FORMS_READ_SEARCH_SEED.register.formUuid}`,
		);
	});
});

// The listing-menu journey saves an edit to the seeded app and walks Visit
// from the menu it adds. That the commit gate admits the edit, and that
// Visit opened from that menu stands on its own Search, are facts about the
// documents, pinned here so a failure names the fixture instead of
// surfacing as a Playwright timeout.
describe("forms-read-search smoke seed's listing menu", () => {
	const { moduleUuid, visit } = FORMS_READ_SEARCH_SEED;
	const listing = FORMS_READ_SEARCH_LISTING.moduleUuid;

	it("is an edit the commit gate admits, whose Visit stands on each menu's own Search", () => {
		const verdict = mutationCommitVerdict(
			buildFormsReadSearchBlueprint(APP_ID),
			formsReadSearchListingEdit(),
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
		const doc = verdict.nextDoc;
		expect([...formOpeningSearches(doc, visit.formUuid, listing)]).toEqual([
			[listing, { readsResults: false, readsAnswers: true }],
		]);
		expect([...formOpeningSearches(doc, visit.formUuid, moduleUuid)]).toEqual([
			[moduleUuid, { readsResults: false, readsAnswers: true }],
		]);
		// The added menu's Search runs on a document of its own, carrying the
		// Patients menu's case type, which the app's own document leaves out.
		expect(doc.modules[listing].caseType).toBeUndefined();
		const read = searchResultsDocument(doc, listing);
		expect(read.menu?.caseType).toBe(
			menuWithInheritedCaseSettings(doc, moduleUuid)?.caseType,
		);
		expect(read.doc).not.toBe(doc);
	});

	it("compiles, the added menu's entry running its Search over the Patients menu's case type", () => {
		const verdict = mutationCommitVerdict(
			buildFormsReadSearchBlueprint(APP_ID),
			formsReadSearchListingEdit(),
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
		const doc = verdict.nextDoc;
		const suite = new AdmZip(
			compileCcz(expandDoc(doc), doc.appName, doc, {
				runtimeTarget: TEST_RUNTIME_TARGET,
			}),
		).readAsText("suite.xml");
		// Visit's entry from each menu runs that menu's Search, both over
		// patients.
		const entries = suite.split("<entry>").slice(1);
		for (const command of ["m0-f0", "m1-f0"]) {
			const entry = entries.find((text) =>
				text.includes(`<command id="${command}">`),
			);
			expect(entry).toContain('storage-instance="results:inline"');
			expect(entry).toContain(
				`<data key="case_type" ref="&apos;${FORMS_READ_SEARCH_SEED.caseType}&apos;"/>`,
			);
		}
		/* As CommCare HQ builds a shadow menu's own inline Search
		 * (`corehq/apps/app_manager/tests/test_suite_inline_search.py::
		 * InlineSearchShadowModuleTest`, fixture `suite_inline_search/
		 * shadow_module_entry.xml`): the query and its results run over the
		 * listed menu's case type, while the title, prompts and details are
		 * the listing menu's own. */
		const listing = entries.find((text) =>
			text.includes('<command id="m1-f0">'),
		);
		expect(listing).toContain('<locale id="case_search.m1.inputs"/>');
		expect(listing).toContain('<locale id="search_property.m1.patient_name"/>');
		expect(listing).toContain(
			'detail-select="m1_case_short" detail-confirm="m1_case_long"',
		);
		expect(listing).toContain(
			`nodeset="instance(&apos;results:inline&apos;)/results/case[@case_type = &apos;${FORMS_READ_SEARCH_SEED.caseType}&apos;][@status = &apos;open&apos;][not(commcare_is_related_case = true())]"`,
		);
	});
});
