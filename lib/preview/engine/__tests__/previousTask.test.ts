import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import { projectPreviousTask } from "@/lib/commcare";
import {
	followupNestedDoc,
	nestSecondModule,
	registrationNestedDoc,
} from "@/lib/commcare/__tests__/nestedMenuWireFixture";
import {
	type BlueprintDoc,
	simpleSearchInputDef,
	type Uuid,
} from "@/lib/domain";
import { eq, literal, prop } from "@/lib/domain/expression";
import { implicitFormSelectionId } from "@/lib/domain/formEntryCases";
import { afterSubmitRoute } from "@/lib/preview/afterSubmitRouting";
import {
	ANDROID_RULES,
	androidDevice,
	webAppsDevice,
} from "@/lib/preview/engine/__tests__/fixtures/previewDevices";
import { independentChoicesBlueprint } from "@/proof/targeted/documents/independentFormChoices";
import type { CaseRow } from "../caseDataBindingTypes";
import { previewAsMe, previewSessionValues } from "../identity";
import { previewLookupData } from "../lookupEvaluation";
import { formNavigation } from "../navigationProjection";
import {
	previousTaskCaseCarry,
	previousTaskFormChoices,
	previousTaskFormSelectors,
	previousTaskMenuChoice,
	previousTaskRecordChoices,
	resolvePreviousTask,
	selectionsForModuleTask,
	selectionsForStaticModuleTask,
	sharedMenuChoice,
} from "../previousTask";

const MODULE = testUuid("records");
const FORM = testUuid("visit");
/** `doc` with its second menu nested under its first
 *  (`nestedMenuWireFixture.ts::nestSecondModule`), and the two menus. */
function nested(doc: BlueprintDoc) {
	let menus: ReturnType<typeof nestSecondModule> | undefined;
	const blueprint = editDoc(doc, (draft) => {
		menus = nestSecondModule(draft);
	});
	if (menus === undefined) throw new Error("The fixture has no nested menu.");
	return { blueprint, ...menus };
}

function doc(formsFirst: boolean, multiple = false) {
	const config = caseListConfig([{ field: "case_name", header: "Name" }]);
	return buildDoc({
		caseTypes: [{ name: "record", properties: [] }],
		modules: [
			{
				uuid: "records",
				name: "Records",
				caseType: "record",
				caseListConfig: {
					...config,
					...(multiple && {
						selection: { kind: "multiple" as const, maximum: 3 },
					}),
				},
				forms: [
					{
						uuid: "visit",
						name: "Visit",
						type: "followup",
						fields: [f({ kind: "text", id: "note" })],
					},
					...(formsFirst
						? [
								{
									uuid: "register",
									name: "Register",
									type: "registration" as const,
									postSubmit: "previous" as const,
									fields: [
										f({
											kind: "text",
											id: "name",
											caseWrite: { caseType: "record", property: "case_name" },
										}),
									],
								},
							]
						: []),
				],
			},
		],
	});
}
function row(caseId: string, status: "open" | "closed" = "open"): CaseRow {
	return {
		case_id: caseId,
		app_id: "app",
		case_type: "record",
		owner_id: "worker",
		status,
		opened_on: new Date("2026-09-01"),
		modified_on: new Date("2026-10-01"),
		closed_on: status === "closed" ? new Date("2026-10-01") : null,
		case_name: caseId,
		external_id: null,
		parent_case_id: null,
		properties: { note: "Saved" },
	};
}

describe("the first menu and the parent module as a form's destination", () => {
	function nestedSurveys(postSubmit: "firstMenu" | "parentMenu" | "app_home") {
		const built = buildDoc({
			modules: [
				{
					uuid: "households",
					name: "Households",
					forms: [
						{
							uuid: "household-survey",
							name: "Household survey",
							type: "survey",
							fields: [f({ kind: "text", id: "note" })],
						},
					],
				},
				{
					uuid: "members",
					name: "Members",
					forms: [
						{
							uuid: "member-survey",
							name: "Member survey",
							type: "survey",
							postSubmit,
							fields: [f({ kind: "text", id: "note" })],
						},
					],
				},
			],
		});
		return editDoc(built, (doc) => {
			doc.modules[testUuid("members")].parentModuleUuid =
				testUuid("households");
		});
	}

	it("resolves firstMenu to the one home screen app_home resolves to", () => {
		for (const destination of ["firstMenu", "app_home"] as const) {
			expect(
				formNavigation(nestedSurveys(destination), testUuid("member-survey"))
					?.afterSubmit.postSubmit,
			).toEqual({ screen: "home" });
		}
	});

	it("resolves parentMenu to the parent module's own screen", () => {
		expect(
			formNavigation(nestedSurveys("parentMenu"), testUuid("member-survey"))
				?.afterSubmit.postSubmit,
		).toEqual({
			screen: "menu",
			moduleUuid: testUuid("households"),
			name: "Households",
		});
	});
});

describe("the native preceding task", () => {
	it.each(["Basic", "Advanced"] as const)(
		"keeps the submitted case on a shortcut to ordinary %s follow-ups",
		(kind) => {
			const shortcut = testUuid("record-shortcut");
			const sibling = testUuid("inspect-record");
			const list = () =>
				caseListConfig([{ field: "case_name", header: "Name" }]);
			const built = buildDoc({
				caseTypes: [{ name: "record", properties: [] }],
				modules: [
					{
						uuid: MODULE,
						name: "Records",
						caseType: "record",
						caseListConfig: list(),
						forms: [
							{
								uuid: FORM,
								type: "followup",
								name: "Visit",
								postSubmit: "previous",
								fields: [f({ kind: "text", id: "note" })],
							},
							{
								uuid: sibling,
								type: "followup",
								name: "Inspect",
								displayCondition: eq(prop("record", "case_name"), literal("a")),
								fields: [f({ kind: "text", id: "inspection" })],
							},
						],
					},
				],
			});
			const blueprint = editDoc(built, (doc) => {
				if (kind === "Advanced") doc.modules[MODULE].heldKind = "advanced";
				doc.modules[shortcut] = {
					uuid: shortcut,
					id: "shortcut",
					name: "Shortcut",
					formsFromMenu: { menuUuid: MODULE },
					caseListConfig: list(),
				};
				doc.formOrder[shortcut] = [];
				doc.moduleOrder.push(shortcut);
			});
			const picker = kind === "Basic" ? shortcut : MODULE;
			expect(projectPreviousTask(blueprint, FORM, shortcut)).toMatchObject({
				retainedSelections: [
					{
						moduleUuid: picker,
						selectionUuids: [implicitFormSelectionId(FORM, picker)],
					},
				],
			});
			const caseDatabase = { rows: [row("a"), row("b")], indices: [] };
			for (const device of [androidDevice(), webAppsDevice()]) {
				const task = resolvePreviousTask({
					doc: blueprint,
					formUuid: FORM,
					routeModuleUuid: shortcut,
					platform: device.platform,
					submittedCaseIds: ["a"],
					selections: {},
					caseDatabase,
				});
				expect(task.destination).toEqual({
					kind: "menu",
					moduleUuid: shortcut,
				});
				expect(Object.keys(task.selections)).toEqual([shortcut]);
				expect(task.selections[shortcut].cases).toMatchObject([
					{ caseId: "a" },
				]);
				const session = previewSessionValues(
					previewAsMe({ id: "worker" }),
					device,
				);
				const check = previousTaskMenuChoice(blueprint, task, session);
				if (device.platform === "web-apps") {
					expect(check).toMatchObject({
						kind: "implicit",
						moduleUuid: shortcut,
						selectionUuid: implicitFormSelectionId(FORM, MODULE),
						caseId: "a",
					});
					expect(check?.listModuleUuid ?? check?.moduleUuid).toBe(picker);
				} else {
					expect(check).toBeUndefined();
					const data = {
						session,
						caseDatabase,
						lookupData: previewLookupData({
							projectRevision: "records",
							definitions: [],
							rowsByTable: new Map(),
						}),
					};
					const carry = (id: string) =>
						previousTaskCaseCarry(blueprint, FORM, shortcut, sibling, id, data);
					expect(carry("a")).toMatchObject({ bound: "a" });
					expect(carry("b")).toBeUndefined();
				}
			}
		},
	);

	it("retires a module's leaf selection without discarding its owner-retained parent", () => {
		const { blueprint, root, child } = nested(
			followupNestedDoc({ parentSelect: true }),
		);
		const parent = { caseType: "gold-fish", cases: [{ caseId: "parent" }] };
		const selections = {
			[root]: parent,
			[child]: { caseType: "guppy", cases: [{ caseId: "child" }] },
		};
		const next = selectionsForModuleTask(blueprint, child, selections);
		expect(next).toEqual({ [root]: parent });
		expect(next[root]).toBe(parent);
		expect(selections[child].cases).toEqual([{ caseId: "child" }]);
	});
	it("reopens the exact forms-first selector and drops even a deep-linked own record", () => {
		const blueprint = doc(true);
		const result = resolvePreviousTask({
			platform: "web-apps",
			doc: blueprint,
			formUuid: FORM,
			submittedCaseIds: ["a"],
			selections: {
				[MODULE]: { caseType: "record", cases: [{ caseId: "a" }] },
			},
			caseDatabase: { rows: [row("a")], indices: [] },
		});
		expect(result).toMatchObject({
			destination: {
				kind: "record-selection",
				moduleUuid: MODULE,
				formUuid: FORM,
				selectingModuleUuids: [MODULE],
			},
			selections: {},
		});
		expect(formNavigation(blueprint, FORM)?.afterSubmit.postSubmit).toEqual({
			screen: "record-selection",
			moduleUuid: MODULE,
			formUuid: FORM,
			selectingModuleUuids: [MODULE],
			name: "Visit",
		});
	});
	it.each([false, true])(
		"returns to the case-first menu with exact saved records (multiple %s)",
		(multiple) => {
			const blueprint = doc(false, multiple);
			const ids = multiple ? ["b", "a"] : ["a"];
			const result = resolvePreviousTask({
				platform: "web-apps",
				doc: blueprint,
				formUuid: FORM,
				submittedCaseIds: ids,
				selections: {
					[testUuid("unrelated")]: {
						caseType: "record",
						cases: [{ caseId: "stale" }],
					},
				},
				caseDatabase: { rows: [row("a", "closed"), row("b")], indices: [] },
			});
			expect(result.destination).toEqual({ kind: "menu", moduleUuid: MODULE });
			expect(Object.keys(result.selections)).toEqual([MODULE]);
			expect(
				result.selections[MODULE].cases.map((choice) => choice.caseId),
			).toEqual(ids);
			expect(
				result.selections[MODULE].cases.find((choice) => choice.caseId === "a")
					?.caseProperties,
			).toMatchObject({ note: "Saved", status: "closed" });
		},
	);
	it.each([false, true])(
		"does not turn computed registration values into selected records (mixed %s)",
		(mixed) => {
			const blueprint = mixed
				? doc(true)
				: editDoc(doc(true), (doc) => {
						doc.formOrder[MODULE] = [testUuid("register")];
					});
			const result = resolvePreviousTask({
				platform: "web-apps",
				doc: blueprint,
				formUuid: testUuid("register"),
				submittedCaseIds: ["created"],
				selections: {},
				caseDatabase: { rows: [row("created")], indices: [] },
			});
			expect(result).toMatchObject({
				destination: { kind: "menu", moduleUuid: MODULE },
				selections: {},
			});
		},
	);
	it("keeps stable target identity through module and form reorder", () => {
		const blueprint = editDoc(doc(true), (doc) => {
			doc.moduleOrder.unshift(testUuid("extra"));
			doc.modules[testUuid("extra")] = {
				uuid: testUuid("extra"),
				id: "other",
				name: "Other",
			};
			doc.formOrder[MODULE].reverse();
		});
		expect(projectPreviousTask(blueprint, FORM).destination).toEqual({
			kind: "record-selection",
			moduleUuid: MODULE,
			formUuid: FORM,
			selectingModuleUuids: [MODULE],
		});
	});
	it("refuses a retained record missing from the receipt world", () => {
		expect(() =>
			resolvePreviousTask({
				platform: "web-apps",
				doc: doc(false),
				formUuid: FORM,
				submittedCaseIds: ["missing"],
				selections: {},
				caseDatabase: { rows: [], indices: [] },
			}),
		).toThrow("absent from the saved device state");
	});
	it("keeps an explicit parent selection and computed root prefix without inventing a new child selection", () => {
		// This fixture's raw frame is independently pinned to HQ's child-module
		// previous-frame oracle in nestedMenus.test.ts.
		const { blueprint, root, child, childForm } = nested(
			followupNestedDoc({
				parentSelect: true,
				parentCreatesChild: true,
				childPostSubmitPrevious: true,
				childFilter: false,
			}),
		);
		if (!childForm) throw new Error("Missing child form");
		const result = resolvePreviousTask({
			platform: "web-apps",
			doc: blueprint,
			formUuid: childForm,
			submittedCaseIds: ["child"],
			selections: {
				[root]: { caseType: "gold-fish", cases: [{ caseId: "parent" }] },
				[child]: { caseType: "guppy", cases: [{ caseId: "child" }] },
			},
			caseDatabase: {
				rows: [
					{ ...row("parent"), case_type: "gold-fish" },
					{ ...row("child", "closed"), case_type: "guppy" },
				],
				indices: [],
			},
		});
		expect(result.destination).toEqual({
			kind: "record-selection",
			moduleUuid: child,
			formUuid: childForm,
			selectingModuleUuids: [child],
		});
		expect(Object.keys(result.selections)).toEqual([root]);
		expect(
			result.selections[root].cases.map((choice) => choice.caseId),
		).toEqual(["parent"]);
	});
	it("starts a newly chosen form with its actual missing selectors while respecting a defined blank ancestor", () => {
		const { blueprint, root, child, childForm } = nested(
			followupNestedDoc({ parentSelect: true }),
		);
		if (!childForm) throw new Error("Missing child form");
		expect(previousTaskFormSelectors(blueprint, childForm, {})).toEqual([
			root,
			child,
		]);
		expect(
			previousTaskFormSelectors(blueprint, childForm, {
				[root]: { caseType: "gold-fish", cases: [] },
			}),
		).toEqual([child]);
	});
	it.each([false, true])(
		"returns nested registration to its child menu without a parent selection the entry never loaded (parent %s)",
		(explicitParent) => {
			const { blueprint, root, child, childForm } = nested(
				registrationNestedDoc(true),
			);
			if (!childForm) throw new Error("Missing child form");
			const result = resolvePreviousTask({
				platform: "web-apps",
				doc: explicitParent
					? editDoc(blueprint, (doc) => {
							doc.modules[child].parentCaseModuleUuid = root;
						})
					: blueprint,
				formUuid: childForm,
				submittedCaseIds: ["created-service"],
				selections: {
					[root]: { caseType: "plan", cases: [{ caseId: "plan" }] },
				},
				caseDatabase: {
					rows: [{ ...row("plan"), case_type: "plan" }],
					indices: [],
				},
			});
			expect(result.destination).toEqual({ kind: "menu", moduleUuid: child });
			expect(Object.keys(result.selections)).toEqual([]);
			// An externally targeted frame prepends the structural parent's
			// selection; choosing this command on its current menu does not.
			expect(previousTaskFormSelectors(blueprint, childForm, {})).toEqual([]);
		},
	);
	it("preserves a defined blank ancestor selection", () => {
		const { blueprint, root, childForm } = nested(
			followupNestedDoc({
				parentSelect: true,
				childPostSubmitPrevious: true,
			}),
		);
		if (!childForm) throw new Error("Missing child form");
		const result = resolvePreviousTask({
			platform: "web-apps",
			doc: blueprint,
			formUuid: childForm,
			submittedCaseIds: ["child"],
			selections: { [root]: { caseType: "gold-fish", cases: [] } },
			caseDatabase: { rows: [], indices: [] },
		});
		expect(result.selections).toEqual({
			[root]: { caseType: "gold-fish", cases: [] },
		});
	});
	it("uses the same preceding task for a false link fallback and leaves a true link authoritative", () => {
		const blueprint = doc(true);
		const task = resolvePreviousTask({
			platform: "web-apps",
			doc: blueprint,
			formUuid: FORM,
			submittedCaseIds: ["a"],
			selections: {},
			caseDatabase: { rows: [row("a")], indices: [] },
		});
		const common = {
			doc: blueprint,
			sourceFormUuid: FORM,
			caseFirstModules: new Set<typeof MODULE>(),
			caseSelections: () => [],
			carriedCase: () => ({ kind: "none" as const }),
		};
		expect(
			afterSubmitRoute({
				rules: ANDROID_RULES,
				targetVisibility: () => "shown",
				...common,
				choice: { kind: "otherwise", destination: "previous" },
				previousTask: () => task,
			}),
		).toEqual({ kind: "previous-task", task });
		expect(
			afterSubmitRoute({
				rules: ANDROID_RULES,
				targetVisibility: () => "shown",
				...common,
				choice: {
					kind: "destination",
					index: 0,
					link: {
						uuid: testUuid("link"),
						target: { type: "module", moduleUuid: MODULE },
					},
				},
				previousTask: () => {
					throw new Error("must not evaluate fallback");
				},
			}),
		).toMatchObject({ kind: "module", moduleUuid: MODULE });
	});
});

it("returns a submenu with the submitted record even when another menu last selected a different record of the same type", () => {
	const root = testUuid("static-root");
	const leaf = testUuid("static-leaf");
	const app = buildDoc(
		{
			caseTypes: [{ name: "record", properties: [] }],
			modules: [root, leaf].map((uuid) => ({
				uuid,
				name: uuid === root ? "Visits" : "Checks",
				caseType: "record",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						name: "Follow up",
						type: "followup",
						fields: [f({ kind: "text", id: "note" })],
					},
				],
			})),
		},
		(draft) => {
			draft.modules[root].formsInMenuAbove = true;
			draft.modules[leaf].parentModuleUuid = root;
		},
	);
	const picked = selectionsForStaticModuleTask(
		app,
		leaf,
		{
			[root]: { caseType: "record", cases: [{ caseId: "earlier" }] },
			[leaf]: { caseType: "record", cases: [{ caseId: "another" }] },
		},
		new Map([["case_id", { value: "submitted" }]]),
		{ rows: [row("submitted")], indices: [] },
	);
	expect(picked[root]?.cases).toMatchObject([
		{ caseId: "submitted", caseProperties: { note: "Saved" } },
	]);
	expect(picked[leaf]?.cases).toMatchObject([{ caseId: "submitted" }]);
});

describe("the preceding task of a form that walks its own choices", () => {
	it("maps a choice before the commands by its datum across different source forms", () => {
		const parent = testUuid("source");
		const other = testUuid("other-source");
		const sibling = testUuid("sibling");
		const unrelated = testUuid("unrelated");
		const selection = testUuid("chosen");
		const list = () => caseListConfig([{ field: "case_name", header: "Name" }]);
		const blueprint = buildDoc(
			{
				caseTypes: ["record", "clinic"].map((name) => ({
					name,
					properties: [],
				})),
				modules: [
					{
						name: "Clinics",
						caseType: "clinic",
						caseListConfig: list(),
						forms: [parent, other].map((uuid, i) => ({
							uuid,
							name: `Review ${i}`,
							type: "followup" as const,
							fields: [f({ kind: "text", id: "note" })],
						})),
					},
					{
						uuid: MODULE,
						name: "Records",
						caseType: "record",
						caseListConfig: list(),
						forms: [
							{
								uuid: FORM,
								name: "Visit",
								type: "followup",
								postSubmit: "previous",
							},
							{ uuid: sibling, name: "Check", type: "followup" },
							{ uuid: unrelated, name: "Other", type: "followup" },
						],
					},
				],
			},
			(draft) => {
				// Only shared entries appear here. Their menu must already
				// be Advanced for the replacement choice to exist.
				draft.modules[MODULE].heldKind = "advanced";
				for (const source of [parent, other]) {
					const uuid = source === parent ? selection : testUuid("other-choice");
					draft.forms[source].caseSelections = [
						{
							uuid,
							name: "Clinic",
							tag: "destination",
							caseType: "clinic",
							source: { kind: "choose", module: draft.moduleOrder[0] },
						},
					];
					for (const entry of source === parent ? [FORM, sibling] : [unrelated])
						draft.forms[entry].shadowOf = {
							form: source,
							selections: [
								{
									kind: "replace",
									selection: uuid,
									caseType: "record",
									source: { kind: "choose", module: MODULE },
								},
							],
						};
				}
			},
		);
		expect(projectPreviousTask(blueprint, FORM)).toMatchObject({
			destination: { kind: "menu", moduleUuid: MODULE },
			retainedSelections: [{ moduleUuid: MODULE, selectionUuids: [selection] }],
		});
		const opened = {
			doc: blueprint,
			formUuid: FORM,
			platform: "android" as const,
			submittedCaseIds: ["clinic-1"],
			selections: {},
			entryChoices: [{ selectionUuid: selection, caseId: "clinic-1" }],
			caseDatabase: {
				rows: [{ ...row("clinic-1"), case_type: "clinic" }],
				indices: [],
			},
		};
		const task = resolvePreviousTask(opened);
		expect(task.selections[MODULE]).toMatchObject({
			caseType: "record",
			cases: [
				{
					caseId: "clinic-1",
					caseType: "clinic",
					caseProperties: { note: "Saved" },
				},
			],
		});
		const resume = (form: Uuid, current = blueprint) =>
			previousTaskFormChoices(
				current,
				form,
				task.selections,
				task.sourceFormUuid,
			);
		expect(resume(sibling)).toEqual(opened.entryChoices);
		const otherChoice = [
			{ selectionUuid: testUuid("other-choice"), caseId: "clinic-1" },
		];
		expect(resume(unrelated)).toEqual(otherChoice);
		// An ordinary form can ask for a second record after the command.
		// That later choice is its primary. It has no value on this menu.
		const ordinary = editDoc(blueprint, (doc) => {
			delete doc.forms[unrelated].shadowOf;
			doc.forms[unrelated].caseSelections = ["destination", "next"].map(
				(tag) => ({
					uuid: testUuid(tag),
					name: tag,
					tag,
					caseType: "record",
					source: { kind: "choose", module: MODULE },
				}),
			);
		});
		expect(resume(unrelated, ordinary)).toEqual([
			{ selectionUuid: testUuid("destination"), caseId: "clinic-1" },
		]);
		expect(
			previousTaskCaseCarry(ordinary, FORM, MODULE, unrelated, "clinic-1"),
		).toEqual({
			choices: new Map([[testUuid("destination"), "clinic-1"]]),
		});
		expect(
			previousTaskFormChoices(blueprint, sibling, task.selections),
		).toEqual([]);
		expect(() =>
			resolvePreviousTask({ ...opened, submittedCaseIds: ["clinic-2"] }),
		).toThrow("absent from the saved device state");
		// The receiving list, before either command, decides whether Web
		// Apps can still use the case that the worker submitted.
		expect(
			resolvePreviousTask({ ...opened, platform: "web-apps" }),
		).toMatchObject({
			sourceFormUuid: FORM,
			entryChoices: opened.entryChoices,
			destination: { kind: "menu", moduleUuid: MODULE },
			selections: {
				[MODULE]: {
					sharedChoice: { formUuid: FORM, selectionUuid: selection },
				},
			},
		});

		// The extra choice follows the first command. A link to either
		// command meets the same visit first, in either display order.
		const extra = testUuid("other-record");
		const longer = editDoc(blueprint, (doc) => {
			doc.forms[FORM].shadowOf?.selections.push({
				kind: "add",
				uuid: extra,
				name: "Other record",
				tag: "other_record",
				caseType: "record",
				source: { kind: "choose", module: MODULE },
			});
		});
		for (const order of [
			[FORM, sibling, unrelated],
			[sibling, FORM, unrelated],
		]) {
			const ordered = editDoc(longer, (doc) => {
				doc.formOrder[MODULE] = order;
			});
			expect(projectPreviousTask(ordered, FORM).destination).toMatchObject({
				kind: "record-selection",
				formUuid: FORM,
			});
			for (const form of [FORM, sibling])
				expect(sharedMenuChoice(ordered, form)).toEqual({
					menu: MODULE,
					datumId: "case_id_destination",
					selection,
				});
			expect(resume(sibling, ordered)).toEqual(opened.entryChoices);
			expect(resume(unrelated, ordered)).toEqual(otherChoice);
			expect(
				previousTaskFormChoices(ordered, FORM, task.selections, sibling),
			).toEqual(opened.entryChoices);
			// The source form's actual Previous ends on a picker. A link
			// replacement there cannot authorize an automatic sibling carry.
			expect(
				previousTaskCaseCarry(ordered, FORM, MODULE, sibling, "clinic-1"),
			).toBeUndefined();
		}
		const saved = {
			...opened,
			doc: longer,
			platform: "web-apps" as const,
			entryChoices: [
				...opened.entryChoices,
				{ selectionUuid: extra, caseId: "second" },
			],
		};
		expect(resolvePreviousTask(saved)).toMatchObject({
			destination: {
				kind: "record-selection",
				formUuid: FORM,
				selectingModuleUuids: [MODULE],
			},
			entryChoices: opened.entryChoices,
			selections: {},
		});
		// Move the additional choice ahead of the common visit. The form
		// command is now the first point of divergence.
		const reversed = editDoc(longer, (doc) => {
			doc.forms[FORM].shadowOf?.selections.reverse();
		});
		expect(sharedMenuChoice(reversed, FORM)).toBeUndefined();
		expect(resume(sibling, reversed)).toEqual([]);
		const different = editDoc(blueprint, (doc) => {
			const choice = doc.forms[other].caseSelections?.[0];
			if (!choice) throw new Error("Expected the other form to choose a case");
			choice.tag = "separate";
		});
		expect(resume(unrelated, different)).toEqual([]);
		expect(
			previousTaskCaseCarry(different, FORM, MODULE, unrelated, "clinic-1"),
		).toBeUndefined();
	});

	it("keeps the earlier choice the frame retains by its identity, not as a menu's", () => {
		const blueprint = independentChoicesBlueprint("practice");
		const form = Object.values(blueprint.forms).find(
			(one) => one.name === "Visit two people",
		);
		const [first, second] =
			form?.caseSelections?.filter((row) => row.source.kind === "choose") ?? [];
		if (!form || !first || !second)
			throw new Error("The independent choices fixture lacks its visit");
		const person = (caseId: string) => ({
			...row(caseId),
			case_type: "person",
		});
		const task = resolvePreviousTask({
			doc: blueprint,
			formUuid: form.uuid,
			platform: "android",
			submittedCaseIds: ["ada", "bea"],
			selections: {},
			entryChoices: [
				{ selectionUuid: first.uuid, caseId: "ada" },
				{ selectionUuid: second.uuid, caseId: "bea" },
			],
			caseDatabase: { rows: [person("ada"), person("bea")], indices: [] },
		});
		expect(task.destination).toMatchObject({
			kind: "record-selection",
			formUuid: form.uuid,
		});
		expect(task.entryChoices).toEqual([
			{ selectionUuid: first.uuid, caseId: "ada", caseName: "ada" },
		]);
		expect(task.selections).toEqual({});
	});

	it("binds only the exact ordered prefix retained by a direct Previous", () => {
		const built = independentChoicesBlueprint("practice");
		const form = built.forms[built.formOrder[built.moduleOrder[0]][0]];
		const [first, second] =
			form.caseSelections?.filter(
				(choice) => choice.source.kind === "choose",
			) ?? [];
		if (!first || !second) throw new Error("Expected a pair of manual choices");
		const earlier = {
			...first,
			uuid: testUuid("earlier-person"),
			name: "Earlier person",
			tag: "earlier",
		};
		let doc = editDoc(built, (doc) => {
			doc.forms[form.uuid].caseSelections = [earlier, first, second];
			doc.forms[form.uuid].postSubmit = "previous";
		});
		const a = { selection: earlier.uuid, caseId: "a" };
		const b = { selection: first.uuid, caseId: "b" };
		const c = { selection: second.uuid, caseId: "c" };
		const retained = (choices: (typeof a)[]) =>
			previousTaskRecordChoices(doc, form.uuid, choices);
		expect(retained([a, b, c])).toEqual([a, b]);
		expect(retained([b, a, c])).toBeUndefined();
		expect(retained([a, c, b])).toBeUndefined();
		expect(retained([a, b])).toBeUndefined();
		doc = editDoc(doc, (doc) => {
			doc.forms[form.uuid].postSubmit = "firstMenu";
		});
		expect(retained([a, b, c])).toBeUndefined();
	});

	it("returns to the second choice after Android Search supplied a clinic for the first", () => {
		const built = independentChoicesBlueprint("practice");
		const menu = built.modules[built.moduleOrder[0]];
		const form = built.forms[built.formOrder[menu.uuid][0]];
		const [first, second] =
			form.caseSelections?.filter(
				(choice) => choice.source.kind === "choose",
			) ?? [];
		if (!menu.caseListConfig || !first || !second)
			throw new Error("Expected two independent choices on the people list");
		const doc = editDoc(built, (doc) => {
			const menuDraft = doc.modules[menu.uuid];
			const formDraft = doc.forms[form.uuid];
			if (!menuDraft.caseListConfig)
				throw new Error("Expected the people list");
			doc.appSettings.runsOnlyOn = "android";
			doc.caseTypes?.push({ name: "clinic", properties: [] });
			menuDraft.caseListConfig.additionalCaseTypes = ["clinic"];
			menuDraft.caseListConfig.searchInputs = [
				simpleSearchInputDef(
					testUuid("id"),
					"case_id",
					"ID",
					"text",
					"case_id",
				),
			];
			menuDraft.caseSearchConfig = { workflow: "listFirst" };
			formDraft.postSubmit = "previous";
			formDraft.caseOperations = formDraft.caseOperations?.filter(
				(op) => op.action === "own",
			);
		});
		const saved = {
			doc,
			formUuid: form.uuid,
			platform: "android" as const,
			submittedCaseIds: ["person-2"],
			selections: {},
			entryChoices: [
				{ selectionUuid: first.uuid, caseId: "clinic-1" },
				{ selectionUuid: second.uuid, caseId: "person-2" },
			],
			caseDatabase: {
				rows: [
					{ ...row("clinic-1"), case_type: "clinic" },
					{ ...row("person-2"), case_type: "person" },
				],
				indices: [],
			},
		};
		const task = resolvePreviousTask(saved);
		expect(task.destination).toMatchObject({
			kind: "record-selection",
			formUuid: form.uuid,
			selectingModuleUuids: [menu.uuid],
		});
		expect(task.entryChoices).toEqual([
			{ selectionUuid: first.uuid, caseId: "clinic-1", caseName: "clinic-1" },
		]);
		expect(task.selections).toEqual({});
		expect(() =>
			resolvePreviousTask({ ...saved, platform: "web-apps" }),
		).toThrow("absent from the saved device state");
		const primaryOnly = editDoc(doc, (doc) => {
			doc.modules[menu.uuid].caseSearchConfig = {
				workflow: "listFirst",
				resultRecordTypes: "primary-only",
			};
		});
		expect(() => resolvePreviousTask({ ...saved, doc: primaryOnly })).toThrow(
			"absent from the saved device state",
		);
	});
});
