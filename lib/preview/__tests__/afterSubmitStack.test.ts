/**
 * The after-submit stack (`afterSubmitStack.ts`) against Core's session
 * rules: every pushed frame runs, the last pushed first, each when the one
 * above it finishes (`CommCareSession.java::finishAndPop`); the remaining
 * frames drop when the worker leaves the path the frame above them opened
 * (`cleanStack`, `SessionFrame.java::isSnapshotIncompatible`); and Web Apps
 * keeps nothing beneath the frame it opens (`MenuSession.java::resetSession`).
 * What Home and the other session resets empty is the session store's
 * (`lib/session/__tests__/store.test.ts`).
 */

import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import {
	advancedFixture,
	HOUSEHOLDS,
	VISITS,
} from "@/lib/commcare/__tests__/advancedPlacementFixture";
import {
	afterSubmitFrameLanding,
	carriedFormChoices,
} from "../afterSubmitRouting";
import {
	type AfterSubmitPathStep,
	type AfterSubmitStackState,
	afterSubmitPath,
	completeAfterSubmit,
	EMPTY_AFTER_SUBMIT_STACK,
	type PendingAfterSubmitFrame,
	pathBeginsWith,
} from "../afterSubmitStack";
import { androidDevice } from "../engine/__tests__/fixtures/previewDevices";
import { entrySessionData } from "../engine/entrySessionData";
import {
	linkedAllocationEntryKey,
	submittedEntryPath,
} from "../engine/formLinkEvaluation";
import { previewSessionValues } from "../engine/identity";
import { previewPlatformRules } from "../platform";

const SOURCE_MENU = testUuid("menu-source");
const SOURCE_FORM = testUuid("form-source");
const FIRST_MENU = testUuid("menu-first");
const FIRST_FORM = testUuid("form-first");
const SECOND_MENU = testUuid("menu-second");
const SECOND_FORM = testUuid("form-second");

const menu = (moduleUuid: string): AfterSubmitPathStep => ({
	kind: "menu",
	moduleUuid: moduleUuid as never,
});
const form = (moduleUuid: string, formUuid: string): AfterSubmitPathStep => ({
	kind: "form",
	moduleUuid: moduleUuid as never,
	formUuid: formUuid as never,
});
const cases = (
	moduleUuid: string,
	...caseIds: string[]
): AfterSubmitPathStep => ({
	kind: "case",
	moduleUuid: moduleUuid as never,
	caseIds,
});

const SOURCE_PATH = [menu(SOURCE_MENU), form(SOURCE_MENU, SOURCE_FORM)];
const FIRST_LANDING = [
	menu(FIRST_MENU),
	cases(FIRST_MENU, "c1"),
	form(FIRST_MENU, FIRST_FORM),
];
const SECOND_LANDING = [menu(SECOND_MENU), form(SECOND_MENU, SECOND_FORM)];

/** A submission's frames in push order: the second destination, then the
 *  author's first, which is emitted last and so is on top. */
const twoDestinations: readonly PendingAfterSubmitFrame<string>[] = [
	{ route: "second", landing: SECOND_LANDING },
	{ route: "first", landing: FIRST_LANDING },
];

const stackMode = previewPlatformRules("android").afterSubmitFrames;
const topMode = previewPlatformRules("web-apps").afterSubmitFrames;

describe("completeAfterSubmit", () => {
	it("reads Android as a stack and Web Apps as its top frame", () => {
		expect(stackMode).toBe("stack");
		expect(topMode).toBe("top");
	});

	it("runs the frame pushed last first, and the rest after it finishes, on Android", () => {
		const pushed = completeAfterSubmit(
			EMPTY_AFTER_SUBMIT_STACK,
			SOURCE_PATH,
			twoDestinations,
			stackMode,
		);
		expect(pushed.next).toBe("first");
		expect(pushed.state).toEqual({
			pending: [twoDestinations[0]],
			snapshot: FIRST_LANDING,
		});
		// The first destination's form, which pushes nothing, finishes.
		const finished = completeAfterSubmit(
			pushed.state,
			[...FIRST_LANDING],
			[],
			stackMode,
		);
		expect(finished.next).toBe("second");
		expect(finished.state).toBe(EMPTY_AFTER_SUBMIT_STACK);
		// Nothing is left: the app home.
		expect(
			completeAfterSubmit(finished.state, SECOND_LANDING, [], stackMode).next,
		).toBeUndefined();
	});

	it("opens the frame on top alone on Web Apps, and never the next one", () => {
		const pushed = completeAfterSubmit(
			EMPTY_AFTER_SUBMIT_STACK,
			SOURCE_PATH,
			twoDestinations,
			topMode,
		);
		expect(pushed.next).toBe("first");
		expect(pushed.state).toBe(EMPTY_AFTER_SUBMIT_STACK);
		expect(
			completeAfterSubmit(pushed.state, FIRST_LANDING, [], topMode).next,
		).toBeUndefined();
	});

	it("runs the frames a destination's own form pushes before the ones still pending", () => {
		const pushed = completeAfterSubmit(
			EMPTY_AFTER_SUBMIT_STACK,
			SOURCE_PATH,
			twoDestinations,
			stackMode,
		);
		const nested = completeAfterSubmit(
			pushed.state,
			FIRST_LANDING,
			[{ route: "nested", landing: [menu(SOURCE_MENU)] }],
			stackMode,
		);
		expect(nested.next).toBe("nested");
		expect(nested.state.pending.map((frame) => frame.route)).toEqual([
			"second",
		]);
		expect(nested.state.snapshot).toEqual([menu(SOURCE_MENU)]);
	});

	it("drops what is pending when the worker leaves the path the frame opened", () => {
		const pushed = completeAfterSubmit(
			EMPTY_AFTER_SUBMIT_STACK,
			SOURCE_PATH,
			twoDestinations,
			stackMode,
		);
		// The worker went elsewhere and submitted another form.
		const elsewhere = completeAfterSubmit(
			pushed.state,
			[menu(SECOND_MENU), form(SECOND_MENU, SECOND_FORM)],
			[],
			stackMode,
		);
		expect(elsewhere.next).toBeUndefined();
		expect(elsewhere.state).toBe(EMPTY_AFTER_SUBMIT_STACK);
		// The same form on another case is another path too.
		const otherCase = completeAfterSubmit(
			pushed.state,
			[menu(FIRST_MENU), cases(FIRST_MENU, "c2"), form(FIRST_MENU, FIRST_FORM)],
			[],
			stackMode,
		);
		expect(otherCase.next).toBeUndefined();
	});

	it("keeps what is pending while the worker's path goes on from the landing", () => {
		const moduleLanding = [menu(FIRST_MENU)];
		const state: AfterSubmitStackState<string> = {
			pending: [{ route: "later", landing: SECOND_LANDING }],
			snapshot: moduleLanding,
		};
		const deeper = completeAfterSubmit(
			state,
			[menu(FIRST_MENU), cases(FIRST_MENU, "c9"), form(FIRST_MENU, FIRST_FORM)],
			[],
			stackMode,
		);
		expect(deeper.next).toBe("later");
	});

	it("never drops what is pending beneath an empty landing", () => {
		// HQ's `root` frame installs no step, and every path begins with it.
		const state: AfterSubmitStackState<string> = {
			pending: [{ route: "later", landing: SECOND_LANDING }],
			snapshot: [],
		};
		expect(completeAfterSubmit(state, SOURCE_PATH, [], stackMode).next).toBe(
			"later",
		);
	});
});

describe("a queued Android link after a linked form", () => {
	it.each(["registration", "survey"] as const)(
		"checks the allocated ID only when the linked %s allocates one",
		(formType) => {
			const moduleUuid = FIRST_MENU;
			const formUuid = FIRST_FORM;
			const doc = buildDoc({
				caseTypes: [{ name: "report", properties: [] }],
				modules: [
					{
						uuid: moduleUuid,
						name: "Reports",
						caseType: "report",
						caseListConfig: caseListConfig([
							{ field: "case_name", header: "Name" },
						]),
						forms: [
							{
								uuid: formUuid,
								name: "Report",
								type: formType,
								fields: [
									f({
										kind: "text",
										id: "name",
										...(formType === "registration" && {
											caseWrite: { caseType: "report", property: "case_name" },
										}),
									}),
								],
							},
						],
					},
				],
			});
			const link = testUuid("go-to-review");
			const entryKey = linkedAllocationEntryKey(doc, "closed", link, formUuid);
			const landing = afterSubmitFrameLanding({
				doc,
				entryKey,
				sourceModuleUuid: SOURCE_MENU,
				selections: {},
				route: {
					kind: "form",
					moduleUuid,
					formUuid,
					carried: { kind: "none" },
					caseSelections: [],
				},
			});
			const { state } = completeAfterSubmit(
				EMPTY_AFTER_SUBMIT_STACK,
				SOURCE_PATH,
				[twoDestinations[0], { route: "review", landing }],
				stackMode,
			);
			const finish = (key: string) =>
				completeAfterSubmit(
					state,
					submittedEntryPath({
						doc,
						moduleUuid,
						formUuid,
						entryKey: key,
						reachedCaseIds: undefined,
						caseIdsOf: () => [],
					}),
					[],
					stackMode,
				).next;
			expect(entryKey !== undefined).toBe(formType === "registration");
			expect(finish(entryKey ?? "opened")).toBe("second");
			expect(finish("reopened")).toBe(
				formType === "registration" ? undefined : "second",
			);
			if (formType === "registration") {
				expect(
					finish(linkedAllocationEntryKey(doc, "other", link, formUuid) ?? ""),
				).toBeUndefined();
				expect(
					finish(
						linkedAllocationEntryKey(
							doc,
							"closed",
							testUuid("other-link"),
							formUuid,
						) ?? "",
					),
				).toBeUndefined();
			}
		},
	);

	it.each([
		{ formType: "survey", lists: [VISITS] },
		{ formType: "followup", lists: [VISITS, HOUSEHOLDS] },
		{ formType: "followup", lists: [HOUSEHOLDS, HOUSEHOLDS] },
	] as const)(
		"compares every choice on a $formType with lists $lists",
		({ formType, lists }) => {
			const {
				doc: fixture,
				moduleUuid,
				formUuid,
			} = advancedFixture({ formType });
			const selections = lists.map((list, index) => ({
				moduleUuid: list,
				selectionUuid: testUuid(`choice-${index}`),
				datumId: `case_id_choice_${index}`,
				caseType: list === VISITS ? "visit" : "household",
				caseId: `record-${index}`,
			}));
			const doc = editDoc(fixture, (doc) => {
				doc.forms[formUuid].caseSelections = selections.map((row, index) => ({
					uuid: row.selectionUuid,
					tag: `choice_${index}`,
					name: `Choice ${index}`,
					caseType: row.caseType,
					source: { kind: "choose", module: row.moduleUuid },
				}));
			});
			const landing = afterSubmitFrameLanding({
				doc,
				route: {
					kind: "form",
					moduleUuid,
					formUuid,
					carried:
						formType === "survey"
							? { kind: "none" }
							: { kind: "carried", caseId: "record-1" },
					caseSelections: selections,
				},
				sourceModuleUuid: SOURCE_MENU,
				selections: {},
			});
			const { state } = completeAfterSubmit(
				EMPTY_AFTER_SUBMIT_STACK,
				SOURCE_PATH,
				[twoDestinations[0], { route: "review", landing }],
				stackMode,
			);
			const finish = (replace?: number) => {
				const entryChoices = carriedFormChoices(selections).entryChoices?.map(
					(row, index) =>
						index === replace ? { ...row, caseId: "replacement" } : row,
				);
				const entry = entrySessionData(doc, formUuid, {
					appId: doc.appId,
					entryKey: "review",
					entryChoices,
					boundCases: [],
					menuSelections: {},
					caseDatabase: null,
					session: previewSessionValues(null, androidDevice()),
				});
				const submitted = submittedEntryPath({
					doc,
					moduleUuid,
					formUuid,
					reachedCaseIds: entry.reachedCaseIds,
					// Only the last picker can be the primary. A survey has none.
					caseIdsOf: (menu) =>
						menu === moduleUuid && formType === "followup"
							? [entryChoices?.[1]?.caseId ?? ""]
							: [],
				});
				return completeAfterSubmit(state, submitted, [], stackMode).next;
			};
			expect(finish()).toBe("second");
			for (const index of lists.keys()) expect(finish(index)).toBeUndefined();
		},
	);

	it("matches a shared menu prefix before the form asks on that list again", () => {
		const { doc, moduleUuid, formUuid } = advancedFixture({
			menu: "members",
			formType: "followup",
			nested: true,
		});
		const parent = { moduleUuid: HOUSEHOLDS, caseIds: ["h1"] };
		const prefix = afterSubmitPath(doc, { moduleUuid }, [parent]);
		const path = afterSubmitPath(doc, { moduleUuid, formUuid }, [
			{ ...parent, selectionUuid: testUuid("first-parent") },
			{ moduleUuid, selectionUuid: testUuid("member"), caseIds: ["m1"] },
			{
				moduleUuid: HOUSEHOLDS,
				selectionUuid: testUuid("second-parent"),
				caseIds: ["h2"],
			},
		]);
		expect(pathBeginsWith(path, prefix)).toBe(true);
		expect(
			path.filter((step) => step.kind === "case").map((step) => step.caseIds),
		).toEqual([["h1"], ["m1"], ["h2"]]);
	});

	it("keeps a several-case selection as one ordered step", () => {
		const { doc, moduleUuid, formUuid } = advancedFixture({
			formType: "followup",
		});
		const landing = afterSubmitFrameLanding({
			doc,
			sourceModuleUuid: SOURCE_MENU,
			selections: {},
			collection: {
				moduleUuid,
				caseType: "household",
				cases: [{ caseId: "a" }, { caseId: "b" }],
			},
			route: {
				kind: "form",
				moduleUuid,
				formUuid,
				carried: { kind: "carried", caseId: "a" },
				caseSelections: [
					{
						datumId: "selected_cases",
						moduleUuid,
						caseType: "household",
						caseId: "a",
					},
				],
			},
		});
		expect(landing).toEqual([
			menu(moduleUuid),
			cases(moduleUuid, "a", "b"),
			form(moduleUuid, formUuid),
		]);
	});
});

describe("registration return frames", () => {
	it("keeps an earlier registration return only along the top frame's path", () => {
		const pushed = completeAfterSubmit(
			EMPTY_AFTER_SUBMIT_STACK,
			SOURCE_PATH,
			twoDestinations,
			stackMode,
		);
		const registration = { route: "registration", landing: [menu(FIRST_MENU)] };
		const returned = completeAfterSubmit(
			pushed.state,
			FIRST_LANDING,
			[registration],
			stackMode,
		);
		expect(returned).toEqual({
			next: "registration",
			state: { pending: [twoDestinations[0]], snapshot: [menu(FIRST_MENU)] },
		});
		expect(
			completeAfterSubmit(
				pushed.state,
				SECOND_LANDING,
				[registration],
				stackMode,
			),
		).toEqual({ next: "registration", state: EMPTY_AFTER_SUBMIT_STACK });
	});
});

describe("pathBeginsWith", () => {
	it("compares step by step, case ids as ordered lists", () => {
		const path = [
			menu(FIRST_MENU),
			cases(FIRST_MENU, "a", "b"),
			form(FIRST_MENU, FIRST_FORM),
		];
		expect(pathBeginsWith(path, [])).toBe(true);
		expect(pathBeginsWith(path, path)).toBe(true);
		expect(pathBeginsWith(path, path.slice(0, 2))).toBe(true);
		expect(
			pathBeginsWith(path, [menu(FIRST_MENU), cases(FIRST_MENU, "b", "a")]),
		).toBe(false);
		expect(pathBeginsWith(path.slice(0, 1), path)).toBe(false);
		expect(pathBeginsWith(path, [form(FIRST_MENU, FIRST_FORM)])).toBe(false);
	});
});
