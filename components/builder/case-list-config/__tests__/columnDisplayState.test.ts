import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { literalShapeAdmission } from "@/components/builder/shared/termEditorModel";
import { workbenchExpressionAdmission } from "@/components/builder/shared/workbenchAdmission";
import { buildDoc, caseListConfig, editDoc } from "@/lib/__tests__/docHelpers";
import { columnSnapshotMutations } from "@/lib/doc/caseListColumnMutations";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import {
	calculatedDistanceOffered,
	columnExpressionOptions,
} from "@/lib/doc/hooks/predicateVerdicts";
import { columnSearchPlacement } from "@/lib/doc/hooks/useEntity";
import { expressionCandidateDoc } from "@/lib/doc/hooks/useExpressionSlotContext";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import {
	type BlueprintDoc,
	type CaseType,
	type Column,
	calculatedColumn,
	idMappingColumn,
	plainColumn,
	simpleSearchInputDef,
} from "@/lib/domain";
import {
	ancestorPath,
	branchConstraint,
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

		// A retained Search-only draft still needs automatic launch, even
		// when its expression reads only the selected case.
		const plain = plainColumn(uuid, "case_name", "Status");
		const after = commitWorkspace(
			doc,
			columnSnapshotMutations(moduleUuid, column, plain),
		);
		const original = {
			...column,
			searchResultCalculation: {
				expression: term(name),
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
		expect(restore.ok).toBe(allowed);
		expect(
			restored?.kind === "calculated" && !!restored.searchResultCalculation,
		).toBe(allowed);
	},
);

it("keeps distance ordering and the calculated column's replacement choices in agreement", () => {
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
	});
	const { doc, moduleUuid } = admittedWorkspace(caseTypes, {
		columns: [column],
		listColumnOrder: [uuid],
		detailColumnOrder: [uuid],
		searchInputs: [],
	});
	const context = slotContext(doc, {
		entity: "module",
		uuid: moduleUuid,
		slot: "case_list_column_expression",
		member: { columnUuid: uuid },
	});
	if (!context) throw new Error("Missing calculated column");
	const number = term(literal(2));
	const display = {
		caseTypes,
		currentCaseType: "patient",
		expressionContextForColumn: () => context,
	};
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
	const automatic = ruleWithComparison(sort, "text", "text");
	for (const [value, admitted] of [
		[coordinates, true],
		[term(literal("")), true],
		[number, false],
		[guard, false],
		[term(literal("pending")), false],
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
