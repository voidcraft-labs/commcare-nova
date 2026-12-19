import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	computeModeAdmission,
	literalShapeAdmission,
} from "@/components/builder/shared/termEditorModel";
import { workbenchExpressionAdmission } from "@/components/builder/shared/workbenchAdmission";
import { buildDoc, caseListConfig, editDoc } from "@/lib/__tests__/docHelpers";
import {
	advancedFixture,
	HOUSEHOLDS,
	MEMBERS,
	UNDER_TEST,
} from "@/lib/commcare/__tests__/advancedPlacementFixture";
import { tileFixture } from "@/lib/commcare/__tests__/tileFixture";
import { columnSnapshotMutations } from "@/lib/doc/caseListColumnMutations";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import {
	calculatedDistanceOffered,
	columnExpressionOptions,
	translatedDistanceBlocked,
} from "@/lib/doc/hooks/predicateVerdicts";
import { columnSearchPlacement } from "@/lib/doc/hooks/useEntity";
import { expressionCandidateDoc } from "@/lib/doc/hooks/useExpressionSlotContext";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import {
	type BlueprintDoc,
	type CaseType,
	type Column,
	calculatedColumn,
	dateColumn,
	idMappingColumn,
	plainColumn,
	shortColumnDisplay,
	simpleSearchInputDef,
	tileCell,
} from "@/lib/domain";
import {
	ANY_CONSTRAINT,
	ancestorPath,
	branchConstraint,
	concat,
	double,
	type Expression,
	eq,
	ifExpr,
	input,
	literal,
	matchNone,
	outputSlotConstraint,
	prop,
	relationStep,
	slotContext,
	term,
} from "@/lib/domain/expression";
import { NAMED_TILE_SLOTS, namedTileSlotsSchema } from "@/lib/domain/modules";
import { proseText } from "@/lib/domain/prose";
import {
	columnAdmittedForContext,
	nextColumnDisplay,
} from "../columnDisplayState";
import { ruleWithComparison } from "../sortPriority";
import { admittedWorkspace, commitWorkspace } from "./admittedWorkspace";

it("checks a nested edit against every reachable Search result before offering it on Android", () => {
	const uuid = testUuid("search-answer-column");
	const prompt = testUuid("name-prompt");
	const name = prop("patient", "case_name");
	const answer = term(input(prompt));
	const result = ifExpr(eq(name, literal("Ada")), answer, term(literal(2)));
	const column = {
		...calculatedColumn(uuid, "Status", term(name)),
		searchResultCalculation: { expression: result },
	};
	const doc = buildDoc({
		caseTypes: [{ name: "patient", properties: [] }],
		modules: [
			{
				name: "People",
				caseType: "patient",
				caseSearchConfig: { formsReadSearch: true },
				caseListConfig: {
					columns: [column],
					listColumnOrder: [uuid],
					detailColumnOrder: [uuid],
					searchInputs: [
						simpleSearchInputDef(
							prompt,
							"case_name",
							"Name",
							"text",
							"case_name",
						),
					],
				},
				forms: [
					{
						name: "Visit",
						type: "followup",
						fields: [{ id: "note", kind: "text" }],
					},
				],
			},
		],
	});
	const moduleUuid = doc.moduleOrder[0];
	const initial = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
	if (!initial.ok) throw new Error(JSON.stringify(initial.findings));
	const context = slotContext(doc, {
		entity: "module",
		uuid: moduleUuid,
		slot: "case_list_column_expression",
		member: { columnUuid: uuid, branch: "search-result" },
	});
	if (!context) throw new Error("Missing Search result calculation.");
	const { candidateEditVerdict } = columnExpressionOptions(
		column,
		columnSearchPlacement(doc, moduleUuid, column),
	);
	// An edit to the local value never changes which answer the separate
	// Results expression reads.
	const local = slotContext(doc, {
		entity: "module",
		uuid: moduleUuid,
		slot: "case_list_column_expression",
		member: { columnUuid: uuid },
	});
	if (!local || !candidateEditVerdict)
		throw new Error("Missing local calculation.");
	expect(candidateEditVerdict(answer, local, undefined)).toEqual({ ok: true });
	for (const [condition, admitted] of [
		[eq(name, literal("Bea")), true],
		[eq(literal(1), literal(1)), false],
	] as const) {
		const offer = workbenchExpressionAdmission(
			result,
			["if", "cond"],
			condition,
			context,
			candidateEditVerdict,
		);
		const next = {
			...column,
			searchResultCalculation: { expression: { ...result, cond: condition } },
		};
		const verdict = mutationCommitVerdict(
			doc,
			columnSnapshotMutations(moduleUuid, column, next),
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(verdict.ok).toBe(admitted);
		expect(offer.admitted).toBe(admitted);
		if (!admitted) {
			const platform = {
				feature: "search-result-detail-text",
				platform: "android",
			};
			expect(offer).toMatchObject({ platform });
			expect(verdict).toMatchObject({
				findings: [{ code: "PLATFORM_FEATURE_UNAVAILABLE", details: platform }],
			});
		}
	}
});

it("keeps Android's answer check when a sorted inline Search column uses the ordinary slot", () => {
	const uuid = testUuid("inline-status");
	const prompt = testUuid("inline-query");
	const answer = term(input(prompt));
	const result = ifExpr(
		eq(prop("patient", "case_name"), literal("Ada")),
		answer,
		term(literal(2)),
	);
	const column = calculatedColumn(uuid, "Status", result, {
		sort: { direction: "asc", priority: 0 },
	});
	const doc = buildDoc({
		caseTypes: [{ name: "patient", properties: [] }],
		modules: [
			{
				name: "People",
				caseType: "patient",
				caseSearchConfig: { formsReadSearch: true },
				caseListConfig: {
					columns: [column],
					listColumnOrder: [uuid],
					detailColumnOrder: [uuid],
					searchInputs: [
						simpleSearchInputDef(prompt, "query", "Name", "text", "case_name"),
					],
				},
				forms: [
					{
						name: "Visit",
						type: "followup",
						fields: [{ id: "note", kind: "text" }],
					},
				],
			},
		],
	});
	const menu = doc.modules[doc.moduleOrder[0]];
	const current = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
	if (!current.ok) throw new Error(JSON.stringify(current.findings));
	const context = slotContext(doc, {
		entity: "module",
		uuid: menu.uuid,
		slot: "case_list_column_expression",
		member: { columnUuid: uuid },
	});
	if (!context) throw new Error("Missing sorted inline calculation.");
	const condition = eq(literal(1), literal(1));
	const active = columnSearchPlacement(doc, menu.uuid, column);
	expect(active).toMatchObject({
		activeInlineSearch: true,
		opensWithoutInlineSearch: false,
	});
	// A retained Search-only draft with a new sort is saved as this
	// ordinary calculation. Judging the old slot would lose the draft.
	const retained = {
		...column,
		expression: term(literal("")),
		searchResultCalculation: { expression: result, searchOnly: true as const },
	};
	const restoredSort = mutationCommitVerdict(
		doc,
		columnSnapshotMutations(menu.uuid, column, retained),
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (!restoredSort.ok) throw new Error(JSON.stringify(restoredSort.findings));
	expect(
		restoredSort.nextDoc.modules[menu.uuid].caseListConfig?.columns,
	).toEqual([column]);
	expect(
		columnAdmittedForContext(retained, {
			caseTypes: doc.caseTypes ?? [],
			currentCaseType: "patient",
			moduleUuid: menu.uuid,
			searchPlacement: active,
			expressionContextForColumn: (_, branch) => (branch ? undefined : context),
		}),
	).toBe(true);
	const offer = workbenchExpressionAdmission(
		result,
		["if", "cond"],
		condition,
		context,
		columnExpressionOptions(column, active).candidateEditVerdict,
	);
	const next = { ...column, expression: { ...result, cond: condition } };
	const verdict = mutationCommitVerdict(
		doc,
		columnSnapshotMutations(menu.uuid, column, next),
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	const platform = {
		feature: "search-result-detail-text",
		platform: "android",
	};
	expect(offer).toMatchObject({ admitted: false, platform });
	expect(verdict).toMatchObject({
		ok: false,
		findings: [{ code: "PLATFORM_FEATURE_UNAVAILABLE", details: platform }],
	});
	const dormant = editDoc(doc, (draft) => {
		draft.modules[menu.uuid].heldKind = "advanced";
		// The setting remains, but this form never opens the list.
		const visit = draft.forms[draft.formOrder[menu.uuid][0]];
		delete visit.caseOperations;
		visit.type = "survey";
	});
	const unused = columnSearchPlacement(dormant, menu.uuid, column);
	expect(unused).toMatchObject({
		activeInlineSearch: false,
		opensWithoutInlineSearch: false,
	});
	const restored = slotContext(dormant, context.slot);
	if (!restored) throw new Error("Missing restored list calculation.");
	const edit = workbenchExpressionAdmission(
		result,
		["if", "cond"],
		condition,
		restored,
		columnExpressionOptions(column, unused).candidateEditVerdict,
	);
	const change = mutationCommitVerdict(
		dormant,
		columnSnapshotMutations(menu.uuid, column, next),
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	expect(change.ok ? [] : change.findings).toEqual([]);
	expect(edit.admitted).toBe(true);
});

it.each([false, true])(
	"checks the named tile sort after each proposed Search answer edit (borrowed %s)",
	(borrowed) => {
		const caseType = borrowed ? "visit" : "household";
		const parent = testUuid("chosen-household");
		const prompt = testUuid("village-prompt");
		const list = caseListConfig(
			NAMED_TILE_SLOTS.map((header) => ({ field: "case_name", header })),
		);
		list.tile = {
			namedSlots: namedTileSlotsSchema.parse(
				Object.fromEntries(
					NAMED_TILE_SLOTS.map((slot, index) => [
						slot,
						list.columns[index].uuid,
					]),
				),
			),
		};
		list.searchInputs.push(
			simpleSearchInputDef(prompt, "village", "Village", "text", "village"),
		);
		const value = term(prop(caseType, "village"));
		const first = calculatedColumn(testUuid("first-village"), "Village", value);
		const second = calculatedColumn(
			testUuid("second-village"),
			"Village again",
			value,
			{
				sort: { direction: "desc", priority: 0 },
			},
		);
		list.columns.unshift(first, second);
		list.listColumnOrder.unshift(first.uuid, second.uuid);
		list.detailColumnOrder.unshift(first.uuid, second.uuid);
		const date = {
			name: "next_visit",
			label: proseText("Next visit"),
			data_type: "date" as const,
		};
		const doc = borrowed
			? editDoc(tileFixture("persistent-external"), (draft) => {
					draft.appSettings.runsOnlyOn = "web-apps";
					const owner = draft.modules[draft.moduleOrder[1]];
					owner.caseListConfig = list;
					owner.caseSearchConfig = { formsReadSearch: true };
					const visit = draft.caseTypes?.find((type) => type.name === caseType);
					if (!visit) throw new Error("Missing visit type.");
					visit.properties.push(date);
					visit.parent_type = "household";
					draft.caseTypes?.push({
						name: "household",
						properties: [
							{
								name: "case_name",
								label: proseText("Name"),
								data_type: "text",
							},
						],
					});
					// A separate named slot reads a parent property from the
					// borrower's own rows. It needs no submitted answer.
					list.columns[2] = calculatedColumn(
						list.columns[2].uuid,
						"Household",
						term(
							prop("visit", "case_name", ancestorPath(relationStep("parent"))),
						),
					);
					const chooser = draft.modules[draft.moduleOrder[0]];
					chooser.caseSearchConfig = { formsReadSearch: true };
					chooser.caseListConfig?.searchInputs.push(
						simpleSearchInputDef(
							testUuid("visits-prompt"),
							"visits",
							"Visits",
							"text",
							"case_name",
						),
					);
					const context = chooser.caseListConfig?.contextAboveForm;
					if (context?.kind === "menu-tile") delete context.expandDetails;
				})
			: advancedFixture({
					menu: "members",
					formType: "followup",
					operations: () => [
						{ uuid: testUuid("member-change"), id: "own_case", action: "own" },
					],
					configure(draft) {
						draft.appSettings.runsOnlyOn = "web-apps";
						draft.modules[HOUSEHOLDS].caseListConfig = list;
						draft.modules[HOUSEHOLDS].caseSearchConfig = {
							formsReadSearch: true,
						};
						draft.caseTypes
							?.find((type) => type.name === "household")
							?.properties.push(
								{
									name: "village",
									label: proseText("Village"),
									data_type: "text",
								},
								date,
							);
						draft.forms[UNDER_TEST].caseSelections = [
							{
								uuid: parent,
								name: "Household",
								tag: "household",
								caseType: "household",
								source: { kind: "choose", module: HOUSEHOLDS },
							},
							{
								uuid: testUuid("chosen-member"),
								name: "Member",
								tag: "member",
								caseType: "member",
								source: {
									kind: "choose",
									module: MEMBERS,
									under: { selection: parent, identifier: "parent" },
								},
							},
						];
					},
				}).doc;
		const owner = borrowed ? doc.moduleOrder[1] : HOUSEHOLDS;
		const current = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
		if (!current.ok) throw new Error(JSON.stringify(current.findings));
		// Both columns appear in Details. Neither the Advanced entry nor
		// the borrowing form opens that screen. The tile runs the first.
		for (const column of [first, second]) {
			const placement = columnSearchPlacement(doc, owner, column);
			expect(placement.opensWithoutInlineSearch).toBe(column === first);
			const context = slotContext(doc, {
				entity: "module",
				uuid: owner,
				slot: "case_list_column_expression",
				member: { columnUuid: column.uuid },
			});
			if (!context) throw new Error("Missing village calculation.");
			const { candidateEditVerdict } = columnExpressionOptions(
				column,
				placement,
			);
			const offered = computeModeAdmission(
				{
					expressionContext: context,
					caseTypes: doc.caseTypes ?? [],
					currentCaseType: caseType,
					knownInputs: [{ uuid: prompt, name: "village", data_type: "text" }],
					userProperties: [],
					admitExpressionChange: (path, next) =>
						workbenchExpressionAdmission(
							value,
							path,
							next,
							context,
							candidateEditVerdict,
						),
				},
				ANY_CONSTRAINT,
				[],
			).input;
			const answer = { ...column, expression: term(input(prompt)) };
			const change = mutationCommitVerdict(
				doc,
				columnSnapshotMutations(owner, column, answer),
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			// Splitting the pair moves the sort to its author. The answer
			// can be offered on the first field and must stop on the second.
			if (column === first) {
				if (!change.ok) throw new Error(JSON.stringify(change.findings));
				// A retained answer comes back after changing the display.
				// Date carries its own order key. Plain does not.
				for (const display of [
					dateColumn(first.uuid, "next_visit", first.header, "%Y-%m-%d"),
					plainColumn(first.uuid, "case_name", first.header),
				]) {
					const swap = mutationCommitVerdict(
						change.nextDoc,
						columnSnapshotMutations(owner, answer, display),
						LOOKUP_CONTEXT_UNAVAILABLE,
					);
					if (!swap.ok) throw new Error(JSON.stringify(swap.findings));
					const after = swap.nextDoc;
					const restore = mutationCommitVerdict(
						after,
						columnSnapshotMutations(owner, display, answer),
						LOOKUP_CONTEXT_UNAVAILABLE,
					);
					if (!restore.ok) throw new Error(JSON.stringify(restore.findings));
					const searchPlacement = columnSearchPlacement(after, owner, display);
					expect(searchPlacement.opensWithoutInlineSearch).toBe(
						display.kind === "date",
					);
					const restored = nextColumnDisplay(
						display,
						"calculated",
						{
							moduleUuid: owner,
							caseTypes: after.caseTypes ?? [],
							currentCaseType: caseType,
							searchPlacement,
							expressionContextForColumn: (proposed) => {
								const slot = context.slot;
								const candidate = expressionCandidateDoc(after, slot, {
									entity: "column",
									value: proposed,
								});
								return candidate && slotContext(candidate, slot);
							},
						},
						new Map([["calculated", answer]]),
					);
					expect(restored).toMatchObject(answer);
				}
			} else {
				expect(change).toMatchObject({
					ok: false,
					findings: expect.arrayContaining([
						expect.objectContaining(
							borrowed
								? {
										code: "CASE_FORM_CONTEXT_INVALID",
										message: expect.stringContaining("Search answer"),
									}
								: {
										code: "CASE_LIST_CALCULATED_COLUMN_TYPE_ERROR",
										details: expect.objectContaining({
											columnUuid: second.uuid,
										}),
									},
						),
					]),
				});
			}
			expect(offered.admitted).toBe(change.ok);
		}
	},
);

it.each([true, false])(
	"offers and restores submitted labels on expanded Details only when supplied (expanded %s)",
	(expanded) => {
		const uuid = testUuid("submitted-label");
		const prompt = testUuid("submitted-village");
		const column = calculatedColumn(uuid, "Found in", term(literal("Local")), {
			notOnList: true,
			visibleInList: false,
		});
		const doc = editDoc(
			tileFixture(expanded ? "persistent-inline" : "persistent"),
			(draft) => {
				draft.appSettings.runsOnlyOn = "web-apps";
				const menu = draft.modules[draft.moduleOrder[0]];
				menu.caseSearchConfig = {};
				const list = menu.caseListConfig;
				if (!list) throw new Error("Missing persistent tile.");
				list.searchInputs.push(
					simpleSearchInputDef(
						prompt,
						"village",
						"Entered village",
						"text",
						"village",
					),
				);
				list.columns.push(column);
				list.listColumnOrder.push(uuid);
				list.detailColumnOrder.push(uuid);
			},
		);
		const baseline = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
		if (!baseline.ok) throw new Error(JSON.stringify(baseline.findings));
		const moduleUuid = doc.moduleOrder[0];
		const ctx = {
			moduleUuid,
			currentCaseType: "visit",
			caseTypes: doc.caseTypes ?? [],
			searchPlacement: columnSearchPlacement(doc, moduleUuid, column),
			expressionContextForColumn: (proposed: Column) => {
				const slot = {
					entity: "module",
					uuid: moduleUuid,
					slot: "case_list_column_expression",
					member: { columnUuid: uuid },
				} as const;
				const candidate = expressionCandidateDoc(doc, slot, {
					entity: "column",
					value: proposed,
				});
				return candidate && slotContext(candidate, slot);
			},
		};
		for (const searchResultDetail of [
			{ text: "Found" },
			{ inputUuid: prompt, prefix: "", suffix: "" },
		]) {
			const next = { ...column, searchResultDetail };
			const change = mutationCommitVerdict(
				doc,
				columnSnapshotMutations(moduleUuid, column, next),
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			expect(change.ok).toBe(!expanded || "text" in searchResultDetail);
			expect(ctx.searchPlacement.resultTextAvailable?.(next)).toBe(change.ok);
			const restored = nextColumnDisplay(
				column,
				"calculated",
				ctx,
				new Map([["calculated", next]]),
			);
			expect(
				restored?.kind === "calculated" && restored.searchResultDetail,
			).toEqual(change.ok ? searchResultDetail : undefined);
		}
	},
);

it("checks a separate Search answer against expanded Details above the form", () => {
	const uuid = testUuid("expanded-answer");
	const prompt = testUuid("expanded-query");
	const column = {
		...calculatedColumn(uuid, "Found in", term(prop("visit", "case_name")), {
			visibleInList: false,
			notOnList: true,
		}),
		searchResultCalculation: { expression: term(literal("Found")) },
	};
	const doc = editDoc(tileFixture("persistent-inline"), (draft) => {
		draft.appSettings.runsOnlyOn = "web-apps";
		const menu = draft.modules[draft.moduleOrder[0]];
		menu.caseSearchConfig = {};
		const list = menu.caseListConfig;
		if (!list) throw new Error("Missing persistent tile.");
		list.searchInputs.push(
			simpleSearchInputDef(prompt, "village", "Village", "text", "village"),
		);
		list.columns.push(column);
		list.listColumnOrder.push(uuid);
		list.detailColumnOrder.push(uuid);
	});
	const current = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
	if (!current.ok) throw new Error(JSON.stringify(current.findings));
	const owner = doc.moduleOrder[0];
	const context = slotContext(doc, {
		entity: "module",
		uuid: owner,
		slot: "case_list_column_expression",
		member: { columnUuid: uuid, branch: "search-result" },
	});
	if (!context) throw new Error("Missing Search result calculation.");
	const { candidateEditVerdict } = columnExpressionOptions(
		column,
		columnSearchPlacement(doc, owner, column),
	);
	for (const expression of [
		term(input(prompt)),
		ifExpr(matchNone(), term(input(prompt)), term(literal("Local"))),
	]) {
		const offer = workbenchExpressionAdmission(
			column.searchResultCalculation.expression,
			[],
			expression,
			context,
			candidateEditVerdict,
		);
		const verdict = mutationCommitVerdict(
			doc,
			columnSnapshotMutations(owner, column, {
				...column,
				searchResultCalculation: { expression },
			}),
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (expression.kind === "term") {
			expect(verdict).toMatchObject({
				ok: false,
				findings: expect.arrayContaining([
					expect.objectContaining({
						code: "CASE_FORM_CONTEXT_INVALID",
						message: expect.stringContaining("Details"),
					}),
				]),
			});
		} else if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
		expect(offer.admitted).toBe(verdict.ok);
	}
});

it.each(["sorted", "Results"] as const)(
	"checks a %s calculation against an Advanced choice that opens without Search",
	(source) => {
		const uuid = testUuid("advanced-status");
		const prompt = testUuid("advanced-query");
		const name = prop("patient", "case_name");
		const answer = term(input(prompt));
		const formula = ifExpr(
			eq(name, literal("Ada")),
			term(name),
			term(literal("Waiting")),
		);
		const result = source === "Results";
		const column = result
			? {
					...calculatedColumn(uuid, "Status", term(name)),
					searchResultCalculation: { expression: formula },
				}
			: calculatedColumn(uuid, "Status", formula, {
					sort: { direction: "asc", priority: 0 },
				});
		const base = buildDoc({
			caseTypes: [{ name: "patient", properties: [] }],
			modules: [
				{
					name: "People",
					caseType: "patient",
					caseSearchConfig: { formsReadSearch: true },
					caseListConfig: {
						columns: [column],
						listColumnOrder: [uuid],
						detailColumnOrder: [uuid],
						searchInputs: [
							simpleSearchInputDef(
								prompt,
								"query",
								"Name",
								"text",
								"case_name",
							),
						],
					},
					forms: [
						{
							name: "Visit",
							type: "followup",
							fields: [{ id: "note", kind: "text" }],
						},
					],
				},
			],
		});
		const moduleUuid = base.moduleOrder[0];
		const doc = editDoc(base, (draft) => {
			draft.modules[moduleUuid].heldKind = "advanced";
			draft.appSettings.runsOnlyOn = "web-apps";
		});
		const current = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
		if (!current.ok) throw new Error(JSON.stringify(current.findings));
		const placement = columnSearchPlacement(doc, moduleUuid, column);
		expect(placement).toMatchObject({
			activeInlineSearch: false,
			opensWithoutInlineSearch: true,
		});
		const contextForColumn = (_: Column, branch?: "search-result") =>
			slotContext(doc, {
				entity: "module",
				uuid: moduleUuid,
				slot: "case_list_column_expression",
				member: { columnUuid: uuid, ...(branch && { branch }) },
			});
		const context = contextForColumn(
			column,
			result ? "search-result" : undefined,
		);
		if (!context) throw new Error("Missing Advanced calculation");
		const display = {
			caseTypes: doc.caseTypes ?? [],
			currentCaseType: "patient",
			moduleUuid,
			expressionContextForColumn: contextForColumn,
			searchPlacement: placement,
		};
		const change = (next: Column) =>
			mutationCommitVerdict(
				doc,
				columnSnapshotMutations(moduleUuid, column, next),
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
		const { candidateEditVerdict } = columnExpressionOptions(column, placement);
		const offered = workbenchExpressionAdmission(
			formula,
			["if", "then"],
			answer,
			context,
			candidateEditVerdict,
		);
		const replacement = ifExpr(formula.cond, answer, formula.else);
		const next = result
			? { ...column, searchResultCalculation: { expression: replacement } }
			: { ...column, expression: replacement };
		expect(change(next)).toMatchObject({
			ok: false,
			findings: expect.arrayContaining([
				expect.objectContaining({
					code: "CASE_LIST_CALCULATED_COLUMN_TYPE_ERROR",
					message: expect.stringContaining("without running its Search"),
				}),
			]),
		});
		expect(offered).toMatchObject({
			admitted: false,
			reason: expect.stringContaining("without running its Search"),
		});
		expect(columnAdmittedForContext(next, display)).toBe(false);
		expect(columnAdmittedForContext(column, display)).toBe(true);
		if (result) {
			// Editing the saved alternative does not activate that formula.
			const local = { ...column, expression: answer };
			expect(change(local).ok).toBe(true);
			expect(columnAdmittedForContext(local, display)).toBe(true);
		}
	},
);

it.each([
	"visible",
	"visible on Android",
	"hidden",
	"forms above",
	"local first",
] as const)(
	"checks standalone Results edits and restored calculations when Search is %s",
	(route) => {
		const uuid = testUuid("standalone-status");
		const prompt = testUuid("standalone-query");
		const name = prop("patient", "case_name");
		const answer = term(input(prompt));
		const localFirst = route === "local first";
		const result = ifExpr(
			matchNone(),
			localFirst ? term(name) : answer,
			term(name),
		);
		const column = {
			...calculatedColumn(uuid, "Status", term(name)),
			searchResultCalculation: { expression: result },
		};
		const doc = buildDoc(
			{
				caseTypes: [{ name: "patient", properties: [] }],
				modules: [
					{
						name: "People",
						caseType: "patient",
						caseSearchConfig: {
							...(localFirst && { workflow: "listFirst" as const }),
							...(route === "hidden" && {
								searchButtonDisplayCondition: matchNone(),
							}),
						},
						caseListConfig: {
							columns: [column],
							listColumnOrder: [uuid],
							detailColumnOrder: [uuid],
							searchInputs: [
								simpleSearchInputDef(
									prompt,
									"query",
									"Name",
									"text",
									"case_name",
								),
							],
						},
						forms: [
							{
								name: "Visit",
								type: "followup",
								fields: [{ id: "note", kind: "text" }],
							},
						],
					},
				],
			},
			(draft) => {
				draft.appSettings.runsOnlyOn =
					route === "visible on Android" ? "android" : "web-apps";
				if (route === "forms above")
					draft.modules[draft.moduleOrder[0]].formsInMenuAbove = true;
			},
		);
		const moduleUuid = doc.moduleOrder[0];
		const display = (current: BlueprintDoc, active: Column) => ({
			caseTypes: current.caseTypes ?? [],
			currentCaseType: "patient",
			moduleUuid,
			searchPlacement: columnSearchPlacement(current, moduleUuid, active),
			expressionContextForColumn: (
				proposed: Column,
				branch?: "search-result",
			) => {
				const slot = {
					entity: "module",
					uuid: moduleUuid,
					slot: "case_list_column_expression",
					member: { columnUuid: uuid, ...(branch && { branch }) },
				} as const;
				const candidate = expressionCandidateDoc(current, slot, {
					entity: "column",
					value: proposed,
				});
				return candidate && slotContext(candidate, slot);
			},
		});
		const editor = display(doc, column);
		const context = editor.expressionContextForColumn(column, "search-result");
		if (!context) throw new Error("Missing standalone Results calculation");
		// HQ checks even unreachable paths on a list that opens first. When
		// Search opens first, a hidden action blocks only a reachable read.
		const condition = eq(name, literal("Ada"));
		const expression = localFirst
			? ifExpr(result.cond, answer, result.else)
			: { ...result, cond: condition };
		const next = { ...column, searchResultCalculation: { expression } };
		const offer = workbenchExpressionAdmission(
			result,
			["if", localFirst ? "then" : "cond"],
			localFirst ? answer : condition,
			context,
			columnExpressionOptions(column, editor.searchPlacement)
				.candidateEditVerdict,
		);
		const allowed = route === "visible";
		const verdict = mutationCommitVerdict(
			doc,
			columnSnapshotMutations(moduleUuid, column, next),
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(verdict.ok).toBe(allowed);
		expect(offer.admitted).toBe(allowed);
		expect(columnAdmittedForContext(next, editor)).toBe(allowed);
		expect(columnAdmittedForContext(column, editor)).toBe(true);

		// When automatic launch can be skipped, Web Apps can still show
		// the selected case's name. It cannot read a submitted answer.
		const plain = plainColumn(uuid, "case_name", "Status");
		const after = commitWorkspace(
			doc,
			columnSnapshotMutations(moduleUuid, column, plain),
		);
		for (const [formula, canRestore] of [
			[term(name), allowed || route === "hidden" || route === "forms above"],
			[answer, allowed],
		] as const) {
			const original = {
				...column,
				expression: term(literal("")),
				searchResultCalculation: {
					expression: formula,
					searchOnly: true as const,
				},
			};
			const restored = nextColumnDisplay(
				plain,
				"calculated",
				display(after, plain),
				new Map([["calculated", original]]),
			);
			const restore = mutationCommitVerdict(
				after,
				columnSnapshotMutations(moduleUuid, plain, original),
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			expect(restore.ok).toBe(canRestore);
			if (restored?.kind !== "calculated") throw new Error("Missing draft.");
			expect(restored.searchResultCalculation).toEqual(
				canRestore ? original.searchResultCalculation : undefined,
			);
		}
	},
);

function distanceWorkspace(tiled = false) {
	const uuid = testUuid("distance-column");
	const caseTypes: CaseType[] = [
		{
			name: "patient",
			properties: [
				{ name: "point", label: proseText("Home"), data_type: "geopoint" },
				{
					name: "other_point",
					label: proseText("Work"),
					data_type: "geopoint",
				},
			],
		},
	];
	const guard = eq(prop("patient", "case_name"), literal("Ada"));
	const home = term(prop("patient", "point"));
	const work = term(prop("patient", "other_point"));
	const sort = {
		direction: "asc",
		priority: 0,
		comparator: "distance",
	} as const;
	const column = calculatedColumn(uuid, "Where", ifExpr(guard, home, work), {
		sort,
		// A stored Search Only cell still shows the translation in Rows.
		tile: tileCell(0, 0, 6, 1, { androidOnly: true }),
	});
	const name = plainColumn(testUuid("distance-name"), "case_name", "Name", {
		tile: tileCell(6, 0, 6, 1),
	});
	const { doc, moduleUuid, config } = admittedWorkspace(caseTypes, {
		...(tiled && { tile: {} }),
		columns: [column, name],
		listColumnOrder: [uuid, name.uuid],
		detailColumnOrder: [uuid, name.uuid],
		searchInputs: [],
	});
	const context = slotContext(doc, {
		entity: "module",
		uuid: moduleUuid,
		slot: "case_list_column_expression",
		member: { columnUuid: uuid },
	});
	if (!context) throw new Error("Missing calculated column");
	const display = {
		caseTypes,
		currentCaseType: "patient",
		expressionContextForColumn: () => context,
	};
	return {
		column,
		config,
		context,
		display,
		doc,
		guard,
		home,
		moduleUuid,
		sort,
		work,
	};
}

it("keeps distance ordering and the calculated column's replacement choices in agreement", () => {
	const { column, context, display, doc, guard, home, moduleUuid, sort } =
		distanceWorkspace();
	const number = term(literal(2));
	const replacingWork = (value: Expression) => ({
		...column,
		expression: ifExpr(guard, home, value),
	});
	expect(columnAdmittedForContext(replacingWork(number), display)).toBe(false);

	const { constraint, candidateEditVerdict } = columnExpressionOptions(column);
	const offer = (value: Expression) =>
		workbenchExpressionAdmission(
			column.expression,
			["if", "else"],
			value,
			context,
			candidateEditVerdict,
		);
	const branch = branchConstraint(
		outputSlotConstraint(context, constraint),
		"geopoint",
	);
	for (const shape of ["text", "null", "number", "boolean"] as const) {
		expect(literalShapeAdmission(shape, branch, offer).admitted, shape).toBe(
			shape === "text" || shape === "null",
		);
	}
	const coordinates = term(literal("1 2"));
	const otherName = eq(prop("patient", "case_name"), literal("Bea"));
	const printed = ifExpr(otherName, coordinates, number);
	const converted: Expression = { kind: "call", fn: "string", args: [printed] };
	const automatic = ruleWithComparison(sort, "text", "text");
	for (const [value, admitted] of [
		[coordinates, true],
		[term(literal("")), true],
		[number, false],
		[guard, false],
		[term(literal("pending")), false],
		[concat(term(literal("")), printed), false],
		[converted, false],
		[concat(printed, term(literal(" 3"))), true],
	] as const) {
		const replacement = replacingWork(value);
		const verdict = mutationCommitVerdict(
			doc,
			columnSnapshotMutations(moduleUuid, column, replacement),
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(
			verdict.ok ? [] : verdict.findings.map((finding) => finding.code),
		).toEqual(admitted ? [] : ["CASE_LIST_DISTANCE_NEEDS_LOCATION"]);
		expect(offer(value).admitted).toBe(admitted);
		expect(
			calculatedDistanceOffered({ ...replacement, sort: automatic }, context),
		).toBe(admitted);
	}
	expect(
		columnAdmittedForContext(
			{ ...replacingWork(number), sort: automatic },
			display,
		),
	).toBe(true);
	for (const expression of [
		term(prop("patient", "case_name")),
		ifExpr(matchNone(), home, term(prop("patient", "case_name"))),
	]) {
		expect(
			calculatedDistanceOffered(
				{ ...column, expression, sort: automatic },
				context,
			),
		).toBe(false);
	}
});

it("offers translations and distance in either order only when the list can still compare locations", () => {
	const rows = distanceWorkspace();
	const { guard, home, sort, work } = rows;
	const mixed = ifExpr(guard, home, term(literal("1 2")));
	const automatic = ruleWithComparison(sort, "text", "text");
	for (const [list, expression, visibleInList, admitted] of [
		[rows, work, undefined, true],
		[rows, rows.column.expression, undefined, false],
		[rows, mixed, undefined, false],
		[rows, mixed, false, true],
		[distanceWorkspace(true), mixed, undefined, true],
	] as const) {
		const { column, config, context, display, doc, moduleUuid } = list;
		const translated = { ...column, expression, visibleInList, texts: [] };
		const verdict = mutationCommitVerdict(
			doc,
			columnSnapshotMutations(moduleUuid, column, translated),
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(
			verdict.ok ? [] : verdict.findings.map((finding) => finding.code),
		).toEqual(admitted ? [] : ["CASE_LIST_DISTANCE_NEEDS_LOCATION"]);

		const draft = { ...translated, sort: automatic };
		const raw = shortColumnDisplay(config, translated) === "hidden";
		expect(translatedDistanceBlocked(draft, raw)).toBe(false);
		expect(translatedDistanceBlocked(translated, raw)).toBe(!admitted);
		expect(calculatedDistanceOffered(draft, context, raw)).toBe(admitted);
		const current = plainColumn(column.uuid, "point", "Where", {
			sort,
			tile: column.tile,
			visibleInList,
		});
		const restored = nextColumnDisplay(
			current,
			"calculated",
			{ ...display, needsRawField: raw },
			new Map([["calculated", draft]]),
		);
		expect(
			restored?.kind === "calculated" && restored.texts !== undefined,
		).toBe(admitted);
		const fromProperty = { ...translated, expression: home };
		const options = columnExpressionOptions(fromProperty, undefined, raw);
		expect(
			workbenchExpressionAdmission(
				home,
				[],
				expression,
				context,
				options.candidateEditVerdict,
			).admitted,
		).toBe(admitted);
	}
});

it("does not restore a related calculation after a peer enables Search", () => {
	const caseTypes: CaseType[] = [
		{
			name: "patient",
			parent_type: "household",
			properties: [
				{ name: "case_name", label: proseText("Name"), data_type: "text" },
			],
		},
		{
			name: "household",
			properties: [
				{ name: "score", label: proseText("Score"), data_type: "int" },
			],
		},
	];
	const uuid = testUuid("retained-calculation");
	const original = calculatedColumn(
		uuid,
		"Score",
		double(
			term(prop("patient", "score", ancestorPath(relationStep("parent")))),
		),
	);
	const config = caseListConfig([{ field: "case_name", header: "Name" }]);
	config.columns = [original];
	config.listColumnOrder = [uuid];
	config.detailColumnOrder = [uuid];
	const { doc, moduleUuid } = admittedWorkspace(caseTypes, config, "patient");
	const plain = plainColumn(uuid, "case_name", "Score");
	const displayContext = (current: BlueprintDoc) => ({
		caseTypes,
		currentCaseType: "patient",
		moduleUuid,
		expressionContextForColumn: (column: Column) => {
			const slot = {
				entity: "module",
				uuid: moduleUuid,
				slot: "case_list_column_expression",
				member: { columnUuid: uuid },
			} as const;
			const candidate = expressionCandidateDoc(current, slot, {
				entity: "column",
				value: column,
			});
			return candidate === undefined
				? undefined
				: slotContext(candidate, slot, new Map());
		},
	});
	expect(
		nextColumnDisplay(
			plain,
			"calculated",
			displayContext(doc),
			new Map([["calculated", original]]),
		),
	).toEqual(original);
	const after = commitWorkspace(doc, [
		{
			kind: "updateColumn",
			moduleUuid,
			uuid,
			column: { kind: "plain", field: "case_name", header: "Score" },
		},
		{
			kind: "addSearchInput",
			moduleUuid,
			searchInput: simpleSearchInputDef(
				testUuid("enable-search"),
				"case_name",
				"Name",
				"text",
				"case_name",
			),
		},
	]);
	const next = nextColumnDisplay(
		plain,
		"calculated",
		displayContext(after),
		new Map([["calculated", original]]),
	);
	expect(next).toMatchObject({
		kind: "calculated",
		expression: { kind: "term", term: { kind: "literal", value: "" } },
	});
	if (next?.kind !== "calculated")
		throw new Error("missing calculation choice");
	const committed = commitWorkspace(after, [
		{
			kind: "updateColumn",
			moduleUuid,
			uuid,
			column: {
				kind: "calculated",
				header: next.header,
				expression: next.expression,
			},
		},
	]);
	expect(committed.modules[moduleUuid].caseListConfig?.columns[0]).toEqual(
		next,
	);
});

it("keeps a first-match label and its rule identity when rebuilding the active display", () => {
	const column = {
		...idMappingColumn(testUuid("rule-display"), "status", "Visit status", [
			{
				uuid: testUuid("status-rule"),
				when: eq(term(prop("patient", "status")), term(literal("held"))),
				label: "Hold",
			},
		]),
		behavior: "first-match" as const,
	};
	const context = {
		currentCaseType: "patient",
		caseTypes: [
			{
				name: "patient",
				properties: [
					{
						name: "status",
						label: proseText("Status"),
						data_type: "text" as const,
					},
				],
			},
		],
	};
	expect(nextColumnDisplay(column, "id-mapping", context, new Map())).toEqual(
		column,
	);
});
