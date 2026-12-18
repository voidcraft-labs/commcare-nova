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
import { activeInlineSearch } from "@/lib/domain/platformUses";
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
	const { doc, moduleUuid } = admittedWorkspace(
		[{ name: "patient", properties: [] }],
		{
			columns: [column],
			listColumnOrder: [uuid],
			detailColumnOrder: [uuid],
			searchInputs: [
				simpleSearchInputDef(prompt, "case_name", "Name", "text", "case_name"),
			],
		},
	);
	const context = slotContext(doc, {
		entity: "module",
		uuid: moduleUuid,
		slot: "case_list_column_expression",
		member: { columnUuid: uuid, branch: "search-result" },
	});
	if (!context) throw new Error("Missing Search result calculation.");
	const { candidateEditVerdict } = columnExpressionOptions(column);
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
	const offer = workbenchExpressionAdmission(
		result,
		["if", "cond"],
		condition,
		context,
		columnExpressionOptions(column, activeInlineSearch(doc, menu.uuid))
			.candidateEditVerdict,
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
	});
	expect(activeInlineSearch(dormant, menu.uuid)).toBe(false);
	const restored = slotContext(dormant, context.slot);
	if (!restored) throw new Error("Missing restored list calculation.");
	const edit = workbenchExpressionAdmission(
		result,
		["if", "cond"],
		condition,
		restored,
		columnExpressionOptions(column, activeInlineSearch(dormant, menu.uuid))
			.candidateEditVerdict,
	);
	const change = mutationCommitVerdict(
		dormant,
		columnSnapshotMutations(menu.uuid, column, next),
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	expect(change.ok ? [] : change.findings).toEqual([]);
	expect(edit.admitted).toBe(true);
});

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
