import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	editDoc,
	resolveCaseListConfig,
} from "@/lib/__tests__/docHelpers";
import {
	type BlueprintDoc,
	columnSort,
	localizeTranslationUnit,
	makeTranslationUnitId,
	NO_SEARCH_SCREEN_TITLE,
	plainColumn,
	proseText,
	simpleSearchInputDef,
	translationUnitsById,
} from "@/lib/domain";

const NAME = testUuid("translation-units-name");
const WEIGHT = testUuid("translation-units-weight");

/** A list whose second column, over `weight`, orders the list and is hidden
 *  from Results, shown on Details or not as `visibleInDetail` says. */
function listWithHiddenOrderColumn(
	visibleInDetail: boolean,
	label?: string,
	visibleInList = false,
): BlueprintDoc {
	return buildDoc({
		appName: "Clinic",
		modules: [
			{
				name: "Patients",
				caseType: "patient",
				caseListMenuItem: {},
				caseListConfig: resolveCaseListConfig({
					columns: [
						plainColumn(NAME, "case_name", "Name"),
						plainColumn(WEIGHT, "weight", "Weight", {
							visibleInList,
							visibleInDetail,
							sort: columnSort("asc", 0, undefined, label),
						}),
					],
					searchInputs: [],
				}),
			},
		],
		caseTypes: [
			{
				name: "patient",
				properties: [
					{ name: "case_name", label: proseText("Name") },
					{ name: "weight", label: proseText("Weight") },
				],
			},
		],
	});
}

describe("a case list column's header unit", () => {
	const header = makeTranslationUnitId("column", WEIGHT, "header");

	it("is not listed for a column hidden from both screens, though it orders the list", () => {
		// Its header reaches no screen: HQ's build writes a hidden field's
		// header empty, so there is nothing for a translator to translate.
		expect(
			translationUnitsById(listWithHiddenOrderColumn(false)).has(header),
		).toBe(false);
	});

	it("is listed for the same column shown on Details", () => {
		expect(
			translationUnitsById(listWithHiddenOrderColumn(true)).has(header),
		).toBe(true);
	});
});

describe("a sort rule's name in Sort by", () => {
	const name = makeTranslationUnitId("column", WEIGHT, "sort-label");

	it.each([
		["hidden from both screens", false],
		["shown on Details", true],
	])("is listed for a column hidden from Results and %s", (_case, detail) => {
		const unit = translationUnitsById(
			listWithHiddenOrderColumn(detail, "Lightest first"),
		).get(name);
		expect(unit).toMatchObject({
			role: "case-list-sort-label",
			source: "Lightest first",
			contentPolicy: "require-nonblank",
		});
	});

	it("is not listed where the rule names nothing, or where Results shows the column", () => {
		expect(
			translationUnitsById(listWithHiddenOrderColumn(false)).has(name),
		).toBe(false);
		expect(
			translationUnitsById(
				listWithHiddenOrderColumn(true, "Lightest first", true),
			).has(name),
		).toBe(false);
	});
});

const MENU = testUuid("translation-units-menu");
const REGISTER = testUuid("translation-units-register");

/** A searching menu with a follow-up form and a registration form its case
 *  list offers, with the two labels the module owns as given. */
function menuWithLabels(labels: {
	readonly entry?: string;
	readonly register?: string;
}): BlueprintDoc {
	return buildDoc({
		appName: "Clinic",
		modules: [
			{
				uuid: MENU,
				name: "Patients",
				caseType: "patient",
				caseListMenuItem:
					labels.entry === undefined ? {} : { label: labels.entry },
				caseListRegistrationForm: {
					formUuid: REGISTER,
					...(labels.register !== undefined && { label: labels.register }),
				},
				caseSearchConfig: { formsReadSearch: true },
				forms: [
					{ name: "Visit", type: "followup" },
					{ uuid: REGISTER, name: "Register", type: "registration" },
				],
			},
		],
	});
}

describe("the labels a module's case list owns", () => {
	const entry = makeTranslationUnitId(
		"module",
		MENU,
		"case-list-menu-item-label",
	);
	const register = makeTranslationUnitId(
		"module",
		MENU,
		"case-list-registration-label",
	);

	it("lists each label the module sets, owned by the module", () => {
		const units = translationUnitsById(
			menuWithLabels({ entry: "All patients", register: "Add a patient" }),
		);
		expect(units.get(entry)).toMatchObject({
			role: "case-list-menu-item-label",
			source: "All patients",
			owner: { kind: "module", moduleUuid: MENU },
			breadcrumb: ["Clinic", "Patients", "case list entry"],
		});
		expect(units.get(register)).toMatchObject({
			role: "case-list-registration-label",
			source: "Add a patient",
			owner: { kind: "module", moduleUuid: MENU },
		});
	});

	it("lists neither where the wire falls back to a name", () => {
		// The entry reads the module's name unit, the Register action the
		// form's, so a unit of their own would translate nothing.
		const units = translationUnitsById(menuWithLabels({}));
		expect(units.has(entry)).toBe(false);
		expect(units.has(register)).toBe(false);
	});
});

describe("a search's title unit", () => {
	const SEARCH_MODULE = testUuid("translation-units-search-module");
	const SEARCH_NAME = testUuid("translation-units-search-name");
	const SEARCH_INPUT = testUuid("translation-units-search-input");
	const title = makeTranslationUnitId("module", SEARCH_MODULE, "search-title");
	function searchModule(
		caseSearchConfig: NonNullable<
			BlueprintDoc["modules"][string]
		>["caseSearchConfig"],
	): BlueprintDoc {
		return buildDoc({
			appName: "Clinic",
			modules: [
				{
					uuid: SEARCH_MODULE,
					name: "Patients",
					caseType: "patient",
					caseListMenuItem: {},
					caseListConfig: resolveCaseListConfig({
						columns: [plainColumn(SEARCH_NAME, "case_name", "Name")],
						searchInputs: [
							simpleSearchInputDef(
								SEARCH_INPUT,
								"case_name",
								"Name",
								"text",
								"case_name",
							),
						],
					}),
					...(caseSearchConfig !== undefined && { caseSearchConfig }),
				},
			],
			caseTypes: [
				{
					name: "patient",
					properties: [{ name: "case_name", label: proseText("Name") }],
				},
			],
		});
	}

	it("is listed for an authored title and for the default Search", () => {
		expect(translationUnitsById(searchModule({})).get(title)?.source).toBe(
			"Search",
		);
		expect(
			translationUnitsById(
				searchModule({ searchScreenTitle: "Find a patient" }),
			).get(title)?.source,
		).toBe("Find a patient");
	});

	// Another language may show a title of its own beside a source with none, so the unit stays,
	// blank in the source; a language with no title of its own has nothing to translate.
	it("is listed blank for a search with no title, ready where no language holds its own", () => {
		const doc = searchModule({ searchScreenTitle: NO_SEARCH_SCREEN_TITLE });
		const unit = translationUnitsById(doc).get(title);
		expect(unit?.source).toBe("");
		if (unit === undefined) throw new Error("Expected the title unit.");
		const withSpanish = editDoc(doc, (draft) => {
			draft.localization = {
				sourceLanguage: "eng",
				defaultLanguage: "eng",
				languageOrder: ["eng", "spa"],
				translations: {},
				wireCodes: { eng: "en", spa: "es" },
			};
		});
		expect(localizeTranslationUnit(withSpanish, "spa", unit)).toMatchObject({
			effective: "",
			status: "ready",
		});
	});
});
