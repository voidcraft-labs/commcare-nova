import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import { sharedWorkerEntry } from "@/lib/__tests__/sharedWorkerEntry";
import { entryOperationCaseType } from "../advancedEntryDatums";
import { ownedSnapshot } from "../answers";
import {
	entryDatumSupplies,
	formLinkTargetSupplies,
	loadedSearchModules,
	rootSelectionAlignment,
} from "../entryDatumSupplies";
import {
	instanceReadsDoc,
	reads,
} from "../expression/__tests__/instanceReadsFixture";
import { term } from "../expression/builders";
import { implicitFormSelectionId } from "../formEntryCases";
import { type CaseOperation, caseOperationSchema } from "../forms";
import type { Uuid } from "../uuid";
import { chosen, chosenCaseDoc } from "./chosenCaseFixture";

const ROOT = testUuid("datum-root");
const CHILD = testUuid("datum-child");
const ROOT_FORM = testUuid("datum-root-form");
const CHILD_FORM = testUuid("datum-child-form");

/** The synthetic choice a form with no explicit list opens with, read in its
 * own logic as the form's opening record. */
const implicitChoice = (form: Uuid, module: Uuid, scalar = true) => ({
	ref: {
		kind: "form-selection",
		selection: implicitFormSelectionId(form, module),
	},
	scalar,
});

function selectionDoc() {
	return buildDoc({
		caseTypes: [{ name: "patient", properties: [] }],
		modules: [
			{
				uuid: ROOT,
				name: "Patients",
				caseType: "patient",
				caseListConfig: caseListConfig([]),
				forms: [{ uuid: ROOT_FORM, name: "Visit", type: "followup" }],
			},
			{
				uuid: CHILD,
				name: "More visits",
				caseType: "patient",
				caseListConfig: caseListConfig([]),
				forms: [{ uuid: CHILD_FORM, name: "Next visit", type: "followup" }],
			},
		],
	});
}

describe("entry datums at their evaluation points", () => {
	it("shares a load decision across writes but checks a different placement under the same ID", () => {
		const { doc, form, shared, selection } = sharedWorkerEntry(
			"shared-load",
			"ordinary answer",
		);
		const writes = doc.forms[form].caseOperations?.[0]?.writes;
		if (!writes?.length) throw new Error("Expected a worker answer.");
		let reads = 0;
		const load = ownedSnapshot<CaseOperation>("shared update", {
			action: "update",
			uuid: testUuid("shared-update"),
			id: "record",
			caseType: "commcare-user",
			target: {
				kind: "expression",
				expr: term({
					kind: "session-datum",
					datum: { kind: "form-selection", selection },
				}),
			},
			get writes() {
				reads++;
				return writes;
			},
		});
		expect(entryOperationCaseType(doc, shared, load)).toBe("patient");
		reads = 0;
		expect(entryOperationCaseType(doc, shared, load)).toBe("patient");
		expect(reads).toBe(0);
		const block: CaseOperation = {
			...load,
			placement: { kind: "save-to-case", path: ["updates", "record"] },
		};
		expect(entryOperationCaseType(doc, shared, block)).toBe("commcare-user");
		block.placement = {
			kind: "save-to-case",
			path: ["updates", "record"],
			directSelectionId: true,
		};
		expect(entryOperationCaseType(doc, shared, block)).toBe("patient");
	});

	it("two searches sharing a name across a non-searching selection expose no unambiguous source", () => {
		const middle = testUuid("datum-middle");
		const built = buildDoc({
			caseTypes: [
				{ name: "town", properties: [] },
				{ name: "home", parent_type: "town", properties: [] },
				{ name: "member", parent_type: "home", properties: [] },
			],
			modules: [
				{
					uuid: ROOT,
					name: "Towns",
					caseType: "town",
					caseSearchConfig: { formsReadSearch: true },
					forms: [{ uuid: ROOT_FORM, name: "Town", type: "followup" }],
				},
				{
					uuid: middle,
					name: "Homes",
					caseType: "home",
					parentCaseModuleUuid: ROOT,
					forms: [{ name: "Home", type: "followup" }],
				},
				{
					uuid: CHILD,
					name: "Members",
					caseType: "member",
					parentCaseModuleUuid: middle,
					caseSearchConfig: { formsReadSearch: true },
					forms: [{ uuid: CHILD_FORM, name: "Visit", type: "followup" }],
				},
			],
		});
		const doc = editDoc(built, (doc) => {
			doc.modules[middle].searchResultsName = "Homes";
		});
		const entry = { kind: "form", module: CHILD, form: CHILD_FORM } as const;
		expect(loadedSearchModules(entryDatumSupplies(doc, entry))).toEqual([]);
		const named = editDoc(doc, (draft) => {
			draft.modules[CHILD].searchResultsName = "Members";
		});
		expect(loadedSearchModules(entryDatumSupplies(named, entry))).toEqual([
			ROOT,
			CHILD,
		]);
	});

	it("supplies a selection to a case-first form menu after selection", () => {
		const doc = selectionDoc();
		const selected = {
			ref: { kind: "selected-case", module: ROOT },
			scalar: true,
		};
		expect(
			entryDatumSupplies(doc, { kind: "form", module: ROOT, form: ROOT_FORM })
				.refs,
		).toEqual([selected, implicitChoice(ROOT_FORM, ROOT)]);
		expect(
			entryDatumSupplies(doc, {
				kind: "form-menu",
				module: ROOT,
				form: ROOT_FORM,
			}).refs,
		).toEqual([selected]);
		for (const kind of ["case-list", "search"] as const)
			expect(entryDatumSupplies(doc, { kind, module: ROOT }).refs).toEqual([]);
	});

	it("keeps a forms-first menu before selection and gives a registration its new identity", () => {
		const doc = editDoc(selectionDoc(), (doc) => {
			doc.forms[ROOT_FORM].type = "registration";
		});
		expect(
			entryDatumSupplies(doc, {
				kind: "form-menu",
				module: ROOT,
				form: ROOT_FORM,
			}).refs,
		).toEqual([]);
		expect(
			entryDatumSupplies(doc, { kind: "form", module: ROOT, form: ROOT_FORM })
				.refs,
		).toEqual([{ ref: { kind: "new-case" }, scalar: true }]);
	});

	it("retains both module identities when a root selection supplies a child entry", () => {
		const doc = editDoc(selectionDoc(), (doc) => {
			doc.modules[CHILD].parentModuleUuid = ROOT;
		});
		const point = { kind: "form" as const, module: CHILD, form: CHILD_FORM };
		expect(rootSelectionAlignment(doc, point)).toMatchObject({
			matches: [{ sourceModuleUuid: ROOT, targetModuleUuid: CHILD }],
			boundMismatches: [],
			parentSelectionConflict: false,
		});
		expect(entryDatumSupplies(doc, point).refs).toEqual([
			{ ref: { kind: "selected-case", module: CHILD }, scalar: true },
			implicitChoice(CHILD_FORM, CHILD),
			{ ref: { kind: "selected-case", module: ROOT }, scalar: true },
		]);
		expect(
			formLinkTargetSupplies(doc, { type: "module", moduleUuid: CHILD }).refs,
		).toEqual([{ ref: { kind: "selected-case", module: ROOT }, scalar: true }]);
	});

	it("refuses a wider parent multi-selection before treating it as a child supply", () => {
		const doc = editDoc(selectionDoc(), (doc) => {
			doc.modules[CHILD].parentModuleUuid = ROOT;
			doc.modules[ROOT].caseListConfig = {
				...caseListConfig([]),
				selection: { kind: "multiple", maximum: 5 },
			};
			doc.modules[CHILD].caseListConfig = {
				...caseListConfig([]),
				selection: { kind: "multiple", maximum: 2 },
			};
		});
		const point = { kind: "form" as const, module: CHILD, form: CHILD_FORM };
		expect(rootSelectionAlignment(doc, point)).toMatchObject({
			matches: [],
			boundMismatches: [
				{
					moduleUuid: CHILD,
					sourceModuleUuid: ROOT,
					targetModuleUuid: CHILD,
					sourceMaximum: 5,
					targetMaximum: 2,
				},
			],
		});
		expect(entryDatumSupplies(doc, point).refs).toEqual([
			{ ref: { kind: "selected-case", module: CHILD }, scalar: false },
			implicitChoice(CHILD_FORM, CHILD, false),
		]);
	});

	it("skips a case list registration form when aligning a parent menu, and counts it once the slot is cleared", () => {
		const noMatches = testUuid("datum-no-matches");
		const doc = editDoc(selectionDoc(), (doc) => {
			doc.forms[noMatches] = {
				...doc.forms[ROOT_FORM],
				uuid: noMatches,
				id: "register_patient",
				type: "registration",
			};
			doc.modules[ROOT].caseListRegistrationForm = {
				kind: "after-empty-search",
				formUuid: noMatches,
			};
			doc.formOrder[ROOT] = [noMatches, ROOT_FORM];
			doc.fieldOrder[noMatches] = [];
			doc.modules[CHILD].parentModuleUuid = ROOT;
		});
		expect(
			rootSelectionAlignment(doc, {
				kind: "form",
				module: CHILD,
				form: CHILD_FORM,
			}),
		).toMatchObject({
			parentEntry: { kind: "form", module: ROOT, form: ROOT_FORM },
			matches: [{ sourceModuleUuid: ROOT, targetModuleUuid: CHILD }],
		});
		expect(
			formLinkTargetSupplies(doc, { type: "module", moduleUuid: CHILD }).refs,
		).toEqual([{ ref: { kind: "selected-case", module: ROOT }, scalar: true }]);
		const point = { kind: "form-menu" as const, module: ROOT, form: ROOT_FORM };
		expect(entryDatumSupplies(doc, point).refs).toEqual([
			{ ref: { kind: "selected-case", module: ROOT }, scalar: true },
		]);
		// Without the slot the registration form is a menu form, so the menu
		// is no longer case first and its entry chooses no case.
		const cleared = editDoc(doc, (draft) => {
			delete draft.modules[ROOT].caseListRegistrationForm;
		});
		expect(entryDatumSupplies(cleared, point).refs).toEqual([]);
	});

	it("supplies a child-case identity for each basic child the form creates outside a repeat", () => {
		const OWN = testUuid("datum-own");
		const VISIT_NAME = testUuid("datum-visit-name");
		const SAMPLES = testUuid("datum-samples");
		const SAMPLE_NAME = testUuid("datum-sample-name");
		const NOTE_NAME = testUuid("datum-note-name");
		const read = (uuid: Uuid) => ({
			kind: "term" as const,
			term: { kind: "field" as const, uuid },
		});
		const toOwnCase = (targetType: string) => [
			{
				identifier: "parent",
				targetType,
				target: { kind: "session" as const },
				relationship: "child" as const,
			},
		];
		const create = (
			id: string,
			caseType: string,
			name: Uuid,
			extra: Partial<CaseOperation> = {},
		): CaseOperation =>
			caseOperationSchema.parse({
				uuid: testUuid(`datum-op-${id}`),
				id,
				action: "create",
				caseType,
				target: { kind: "new" },
				name: read(name),
				links: toOwnCase("patient"),
				...extra,
			}) as CaseOperation;
		const doc = buildDoc(
			{
				caseTypes: [
					{ name: "patient", properties: [] },
					{ name: "visit", parent_type: "patient", properties: [] },
					{ name: "sample", parent_type: "patient", properties: [] },
					{ name: "note", parent_type: "patient", properties: [] },
				],
				modules: [
					{
						uuid: ROOT,
						name: "Patients",
						caseType: "patient",
						forms: [
							{
								uuid: ROOT_FORM,
								name: "Visit",
								type: "followup",
								fields: [
									f({ id: "visit_name", uuid: VISIT_NAME, kind: "text" }),
									f({ id: "note_name", uuid: NOTE_NAME, kind: "text" }),
									f({
										id: "samples",
										uuid: SAMPLES,
										kind: "repeat",
										children: [
											f({ id: "sample_name", uuid: SAMPLE_NAME, kind: "text" }),
										],
									}),
								],
							},
						],
					},
					// A child's case type is one some menu lists, or HQ's Case
					// Management keeps it nowhere.
					{ name: "Visits", caseType: "visit", caseListMenuItem: {} },
					{ name: "Samples", caseType: "sample", caseListMenuItem: {} },
				],
			},
			(built) => {
				const form = built.forms[ROOT_FORM];
				if (form === undefined) throw new Error("The fixture form is missing.");
				form.caseOperations = [
					caseOperationSchema.parse({
						uuid: OWN,
						id: "patient",
						action: "own",
					}) as CaseOperation,
					create("visit", "visit", VISIT_NAME),
					// Per row of a repeat: HQ gives it no session value.
					create("sample", "sample", SAMPLE_NAME, {
						forEach: { repeat: SAMPLES },
					}),
					// A type no menu lists takes a Save to Case block.
					create("note", "note", NOTE_NAME),
					// A computed name takes a Save to Case block too.
					create("computed_visit", "visit", VISIT_NAME, {
						name: {
							kind: "concat",
							parts: [read(VISIT_NAME), read(NOTE_NAME)],
						},
					}),
				] as typeof form.caseOperations;
			},
		);
		expect(
			entryDatumSupplies(doc, { kind: "form", module: ROOT, form: ROOT_FORM })
				.refs,
		).toEqual([
			{ ref: { kind: "selected-case", module: ROOT }, scalar: true },
			implicitChoice(ROOT_FORM, ROOT),
			{ ref: { kind: "new-child-case", caseType: "visit" }, scalar: true },
			{
				ref: {
					kind: "new-child-case",
					caseType: "visit",
					operation: testUuid("datum-op-visit"),
				},
				scalar: true,
			},
		]);
	});

	it("supplies what a search found to its module's menu forms, never to the no-matches form or another module", () => {
		const doc = instanceReadsDoc();
		const at = (module: typeof reads.find, form: typeof reads.find) =>
			entryDatumSupplies(doc, { kind: "form", module, form }).searchResults;
		expect(at(reads.find, reads.checkIn)).toEqual({ module: reads.find });
		expect(at(reads.find, reads.note)).toEqual({ module: reads.find });
		expect(at(reads.find, reads.register)).toBeUndefined();
		expect(at(reads.households, reads.visit)).toBeUndefined();
		const ordinary = editDoc(doc, (doc) => {
			doc.modules[reads.find].caseSearchConfig = {};
		});
		expect(
			entryDatumSupplies(ordinary, {
				kind: "form",
				module: reads.find,
				form: reads.checkIn,
			}).searchResults,
		).toBeUndefined();
	});
});

describe("the case list step of each module (case-list and search points)", () => {
	const village = { kind: "selected-case", module: chosen.villages } as const;
	const household = {
		kind: "selected-case",
		module: chosen.households,
	} as const;
	const atList = (doc: ReturnType<typeof chosenCaseDoc>, module: Uuid) => ({
		caseList: entryDatumSupplies(doc, { kind: "case-list", module }),
		search: entryDatumSupplies(doc, { kind: "search", module }),
	});

	it("supplies the choices before a module's own selection, never its own", () => {
		const { caseList, search } = atList(chosenCaseDoc(), chosen.members);
		for (const point of [caseList, search]) {
			expect(point.refs).toEqual([
				{ ref: village, scalar: true },
				{ ref: household, scalar: true },
			]);
			expect(point.differs).toBeUndefined();
		}
		const villages = atList(chosenCaseDoc(), chosen.villages);
		expect(villages.caseList).toEqual({ refs: [] });
	});

	it("holds a choice in differs where a module that selects through the list keeps it in another place", () => {
		// Households' list runs in its own entries, where the village is one
		// choice back, and as Members' parent choice, where it is two back.
		const { caseList, search } = atList(chosenCaseDoc(), chosen.households);
		for (const point of [caseList, search]) {
			expect(point.refs).toEqual([]);
			expect(point.differs).toEqual([{ ref: village, module: chosen.members }]);
		}
	});

	it("follows a change of parent selection", () => {
		const doc = editDoc(chosenCaseDoc(), (doc) => {
			doc.modules[chosen.members].parentCaseModuleUuid = undefined;
		});
		expect(atList(doc, chosen.members).caseList).toEqual({ refs: [] });
		// Households no longer runs as anyone's parent choice.
		expect(atList(doc, chosen.households).caseList).toEqual({
			refs: [{ ref: village, scalar: true }],
		});
	});

	it("marks a several-case menu's choice as no one case", () => {
		const doc = editDoc(chosenCaseDoc(), (doc) => {
			doc.modules[chosen.villages].caseListConfig = {
				...caseListConfig([]),
				selection: { kind: "multiple", maximum: 3 },
			};
		});
		expect(atList(doc, chosen.members).caseList.refs).toContainEqual({
			ref: village,
			scalar: false,
		});
	});

	it("holds a case list nested under its root's menu at the root's choice", () => {
		// Members nests under Households' menu and picks its household from
		// Households' list: the root's selection is aligned with Members'
		// parent choice, so the household is chosen before Members' own.
		const doc = editDoc(chosenCaseDoc(), (doc) => {
			doc.modules[chosen.members].parentModuleUuid = chosen.households;
		});
		const { caseList } = atList(doc, chosen.members);
		expect(caseList.refs).toContainEqual({ ref: household, scalar: true });
		expect(caseList.differs).toBeUndefined();
	});

	it("gives a case-first form menu its own module's choice and a forms-first one none", () => {
		const doc = chosenCaseDoc();
		const menu = {
			kind: "form-menu",
			module: chosen.members,
			form: chosen.memberForm,
		} as const;
		expect(entryDatumSupplies(doc, menu).refs).toEqual([
			{ ref: village, scalar: true },
			{ ref: household, scalar: true },
			{
				ref: { kind: "selected-case", module: chosen.members },
				scalar: true,
			},
		]);
		const formsFirst = editDoc(chosenCaseDoc(), (doc) => {
			doc.forms[chosen.memberForm].type = "registration";
		});
		expect(entryDatumSupplies(formsFirst, menu).refs).toEqual([]);
	});
});
