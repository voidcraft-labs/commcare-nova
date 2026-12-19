import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { editDoc } from "@/lib/__tests__/docHelpers";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import {
	type BlueprintDoc,
	calculatedColumn,
	simpleSearchInputDef,
	type Uuid,
} from "@/lib/domain";
import {
	ancestorPath,
	count,
	eq,
	ifExpr,
	input,
	literal,
	prop,
	relationStep,
	term,
} from "@/lib/domain/expression";
import {
	caseListSessionDatums,
	entrySessionDatums,
	formLinkProjectionContext,
} from "../formLinkProjection";
import { hqExpressionField } from "../suite/case-list/orderPlanOptions";
import { emitShortDetail } from "../suite/case-list/shortDetail";
import { runValidation } from "../validator/runner";
import { serializeWire } from "../xpath/wire/serialize";
import { inlineDoc, parentSelectDoc } from "./searchEmissionFixture";
import { onlyXml, readXmlEvidence, xmlChildren } from "./xmlEvidence";

function calculationFindings(doc: BlueprintDoc) {
	return runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)
		.filter((error) => error.code === "CASE_LIST_CALCULATED_COLUMN_TYPE_ERROR")
		.map((error) => error.details?.columnUuid);
}

function withRestoredChoices(doc: BlueprintDoc, menu: Uuid) {
	return editDoc(doc, (draft) => {
		draft.modules[menu].heldKind = "advanced";
	});
}

const size = count({ kind: "cases", source: "search-results", where: [] });

it("requires a query for guarded and search-only results and ordinary answers on restored cases", () => {
	const guarded = calculatedColumn(
		testUuid("guarded"),
		"Found",
		term(literal(0)),
	);
	guarded.searchResultCalculation = { expression: size };
	const direct = calculatedColumn(
		testUuid("direct"),
		"Total",
		term(literal("")),
		{
			notOnList: true,
			visibleInList: false,
		},
	);
	direct.searchResultCalculation = { expression: size, searchOnly: true };
	const row = calculatedColumn(
		testUuid("row"),
		"Patient",
		term(literal("Local")),
	);
	row.searchResultCalculation = {
		expression: ifExpr(
			eq(literal(1), literal(1)),
			term(prop("patient", "case_name")),
			size,
		),
	};
	const answer = testUuid("answer");
	const doc = editDoc(inlineDoc(), (draft) => {
		const list = draft.modules[draft.moduleOrder[0]].caseListConfig;
		if (!list) throw new Error("Expected a patient list.");
		const sorted = calculatedColumn(
			answer,
			"Entered",
			term(input(list.searchInputs[0].uuid)),
			{
				sort: { direction: "asc", priority: 0 },
			},
		);
		list.columns.push(guarded, direct, sorted, row);
		list.listColumnOrder = list.columns.map(({ uuid }) => uuid);
		list.detailColumnOrder = [...list.listColumnOrder];
	});
	const menu = doc.moduleOrder[0];
	const entry = (app: BlueprintDoc) =>
		entrySessionDatums(
			app,
			formLinkProjectionContext(app, { entryMetadataOnly: true }),
			menu,
			app.formOrder[menu][0],
		);
	expect(entry(doc)[0].query?.storageInstance).toBe("results:inline");
	expect(calculationFindings(doc)).toEqual([]);
	const advanced = withRestoredChoices(doc, menu);
	const choices = entry(advanced);
	expect(choices.some((datum) => datum.query)).toBe(false);
	expect(choices[0].detailConfirm).toBe("m0_case_long");
	expect(calculationFindings(advanced).sort()).toEqual(
		[guarded.uuid, direct.uuid, answer].sort(),
	);
});

it("checks a borrowed Basic list but leaves its Details available when the next choice skips confirmation", () => {
	const base = parentSelectDoc();
	const [child, parent] = base.moduleOrder;
	const listField = calculatedColumn(
		testUuid("family-list"),
		"Found",
		term(literal(0)),
		{
			visibleInDetail: false,
		},
	);
	const detailField = calculatedColumn(
		testUuid("family-detail"),
		"Found",
		term(literal(0)),
		{
			visibleInList: false,
			notOnList: true,
		},
	);
	for (const field of [listField, detailField])
		field.searchResultCalculation = { expression: size };
	const doc = editDoc(base, (draft) => {
		const menu = draft.modules[parent];
		const list = menu.caseListConfig;
		if (!list) throw new Error("Expected a parent list.");
		menu.caseSearchConfig = { formsReadSearch: true };
		menu.searchResultsName = "FamilyLookup";
		list.searchInputs = [
			simpleSearchInputDef(
				testUuid("parent-name"),
				"name",
				"Name",
				"text",
				"case_name",
			),
		];
		list.columns.push(listField, detailField);
		list.listColumnOrder.push(listField.uuid, detailField.uuid);
		list.detailColumnOrder.push(listField.uuid, detailField.uuid);
	});
	expect(calculationFindings(doc)).toEqual([]);
	const advanced = withRestoredChoices(doc, child);
	const ctx = formLinkProjectionContext(advanced, { entryMetadataOnly: true });
	const childEntry = entrySessionDatums(
		advanced,
		ctx,
		child,
		doc.formOrder[child][0],
	);
	const parentEntry = entrySessionDatums(
		advanced,
		ctx,
		parent,
		doc.formOrder[parent][0],
	);
	expect(parentEntry[0].query?.storageInstance).toBe("results:FamilyLookup");
	expect(parentEntry[1].detailConfirm).toBe("m1_case_long");
	expect(childEntry[0].detailSelect).toBe("m1_case_short");
	expect(childEntry[0].detailConfirm).toBeUndefined();
	expect(calculationFindings(advanced)).toEqual([listField.uuid]);
});

it("checks a case list command even without any forms", () => {
	const field = calculatedColumn(testUuid("found"), "Found", term(literal(0)));
	field.searchResultCalculation = { expression: size };
	const doc = editDoc(inlineDoc({ bareCaseList: true }), (draft) => {
		const list = draft.modules[draft.moduleOrder[0]].caseListConfig;
		if (!list) throw new Error("Expected a patient list.");
		list.columns.push(field);
		list.listColumnOrder.push(field.uuid);
		list.detailColumnOrder.push(field.uuid);
	});
	const menu = doc.moduleOrder[0];
	const command = (app: BlueprintDoc) =>
		caseListSessionDatums(
			app,
			formLinkProjectionContext(app, { entryMetadataOnly: true }),
			menu,
		);
	expect(command(doc)[0].query?.storageInstance).toBe("results:inline");
	expect(calculationFindings(doc)).toEqual([]);
	const advanced = withRestoredChoices(doc, menu);
	expect(command(advanced)[0].detailSelect).toBe("m0_case_short");
	expect(calculationFindings(advanced)).toEqual([field.uuid]);
});

it("keeps ordinary restored relations but requires a launch action for guarded standalone results", () => {
	const guarded = calculatedColumn(
		testUuid("results"),
		"Found",
		term(literal(0)),
	);
	guarded.searchResultCalculation = { expression: size };
	const relative = calculatedColumn(
		testUuid("relative"),
		"Parent",
		term(
			prop(
				"patient",
				"first_name",
				ancestorPath(relationStep("parent", "patient")),
			),
		),
	);
	const doc = editDoc(inlineDoc(), (draft) => {
		const menu = draft.modules[draft.moduleOrder[0]];
		menu.heldKind = "advanced";
		menu.caseSearchConfig = {};
		const list = menu.caseListConfig;
		if (!list) throw new Error("Expected a patient list.");
		list.columns.push(guarded, relative);
		list.listColumnOrder.push(guarded.uuid, relative.uuid);
		list.detailColumnOrder.push(guarded.uuid, relative.uuid);
	});
	const above = editDoc(doc, (draft) => {
		draft.modules[draft.moduleOrder[0]].formsInMenuAbove = true;
	});
	const detail = (app: BlueprintDoc) =>
		readXmlEvidence(
			emitShortDetail({
				doc: app,
				module: app.modules[app.moduleOrder[0]],
				moduleIndex: 0,
				searchAction: { autoLaunch: true, multiSelect: false },
			}).xml,
		);
	expect(
		onlyXml(xmlChildren(detail(doc), "action")).attributes.auto_launch,
	).toContain("$next_input");
	expect(calculationFindings(doc)).toEqual([]);
	const local = detail(above);
	expect(xmlChildren(local, "action")).toEqual([]);
	const [, resultField, parentField] = xmlChildren(local, "field");
	const formula = (field: typeof local) =>
		["template", "text", "xpath", "variable", "xpath"].reduce(
			(node, key) => onlyXml(xmlChildren(node, key)),
			field,
		).attributes.function;
	expect(formula(resultField)).toContain("instance('results')");
	expect(formula(parentField)).toContain("instance('casedb')");
	const menu = above.modules[above.moduleOrder[0]];
	const hqParent = hqExpressionField(relative, menu, above, "results");
	expect(
		serializeWire(hqParent, { target: "hq-json", interpolation: "none" }).text,
	).toContain("current()/../case");
	expect(calculationFindings(above)).toEqual([guarded.uuid]);
});
