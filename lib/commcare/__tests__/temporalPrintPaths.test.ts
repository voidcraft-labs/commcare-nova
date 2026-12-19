/**
 * Four prints of a date-and-time case property, each driven through the
 * production emitters and held to the repo's wire oracles
 * (`checkCompilerEvidence`): a `datetime-coerce` and a `format-date` with the
 * short preset in a case list's calculated column, a case menu with no case
 * list, and a form's display condition comparing the property with `now()`,
 * which the reader of CommCare HQ's apps also reads back from both spellings
 * HQ can hold.
 */

import AdmZip from "adm-zip";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig, f } from "@/lib/__tests__/docHelpers";
import { compileCcz } from "@/lib/commcare/compiler";
import { expandDoc } from "@/lib/commcare/expander";
import { moduleExpressionContexts } from "@/lib/commcare/expressionContext";
import { emitNodesetFilter } from "@/lib/commcare/suite/case-list/nodesetFilter";
import { runValidation } from "@/lib/commcare/validator/runner";
import { w } from "@/lib/commcare/xpath/wire/builders";
import { deviceInstantText } from "@/lib/commcare/xpath/wire/instant";
import { serializeWire } from "@/lib/commcare/xpath/wire/serialize";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { type BlueprintDoc, calculatedColumn, proseText } from "@/lib/domain";
import {
	datetimeCoerce,
	type Expression,
	formatDate,
	gt,
	now,
	prop,
	term,
} from "@/lib/domain/expression";
import { checkExpression, typeOf } from "@/lib/domain/expression/typeChecker";
import { readHqApp } from "../reader";
import { exportedBody, inputFor } from "../reader/__tests__/novaExport";
import { sameXPathText } from "../reader/syntaxCompare";
import { checkCompilerEvidence } from "./compilerEvidence";
import {
	instantFilterDoc,
	instantProofFilters,
	nestedClockFilter,
	typedClockFilter,
} from "./instantDraws";
import { TEST_RUNTIME_TARGET } from "./runtimeTargetFixture";
import {
	onlyXml,
	readXmlEvidence,
	type XmlEvidence,
	xmlChildren,
} from "./xmlEvidence";

const SEEN = term(prop("visit", "seen"));
const SEEN_LATER_THAN_NOW = gt(SEEN, now());

/** A follow-up of `visit` cases, `seen` a date and time, in a menu with
 *  `module`'s case list. */
function visitDoc(
	module: { readonly caseListConfig?: ReturnType<typeof caseListConfig> },
	displayCondition?: Expression,
): BlueprintDoc {
	return buildDoc({
		caseTypes: [
			{
				name: "visit",
				properties: [
					{ name: "seen", label: proseText("Seen"), data_type: "datetime" },
				],
			},
		],
		modules: [
			{
				name: "Visits",
				caseType: "visit",
				...module,
				forms: [
					{
						name: "Check",
						type: "followup",
						...(displayCondition === undefined ? {} : { displayCondition }),
						fields: [f({ kind: "text", id: "note" })],
					},
				],
			},
		],
	});
}

/** The case list of `Name` and one calculated column of `expression`. */
function withCalculatedColumn(expression: Expression) {
	const config = caseListConfig([{ field: "case_name", header: "Name" }]);
	const column = calculatedColumn(testUuid("print-seen"), "Seen", expression);
	return {
		...config,
		columns: [...config.columns, column],
		listColumnOrder: [...config.listColumnOrder, column.uuid],
		detailColumnOrder: [...config.detailColumnOrder, column.uuid],
	};
}

function localSuite(doc: BlueprintDoc): XmlEvidence {
	const zip = new AdmZip(
		compileCcz(expandDoc(doc), doc.appName, doc, {
			runtimeTarget: TEST_RUNTIME_TARGET,
		}),
	);
	const suite = zip.getEntry("suite.xml");
	if (suite === null) throw new Error("The archive has no suite.xml.");
	return readXmlEvidence(suite.getData().toString("utf8"));
}

/** Every element named `name` under `node`, at any depth. */
function descendants(node: XmlEvidence, name: string): XmlEvidence[] {
	return node.children.flatMap((child) => [
		...(child.name === name ? [child] : []),
		...descendants(child, name),
	]);
}

/** The XPath the local short detail's last field computes. */
function lastShortFieldXPath(doc: BlueprintDoc): string | undefined {
	const detail = xmlChildren(localSuite(doc), "detail").find(
		(one) => one.attributes.id === "m0_case_short",
	);
	if (detail === undefined) throw new Error("No short detail for m0.");
	const field = xmlChildren(detail, "field").at(-1);
	if (field === undefined) throw new Error("The short detail has no field.");
	return onlyXml(descendants(field, "variable")).children[0]?.attributes
		.function;
}

/** The short detail column HQ JSON writes last for the first menu. */
function lastHqShortColumn(doc: BlueprintDoc) {
	return expandDoc(doc).modules[0]?.case_details.short.columns.at(-1);
}

/** The case property `seen` as a case list column reads it. */
const SEEN_WIRE = w.context([w.step("seen")]);

// These are the producer's exact documents, including the filters Core
// should reject only at evaluation. Report the individual input and zone
// here if a gate or printer change would prevent the native run starting.
const nativeFilters: { clock: string; filter: Expression }[] = [
	...instantProofFilters.draws,
	...instantProofFilters.failingFallbacks,
	...instantProofFilters.passedClocks.map(({ reader, clock, filter }) => ({
		clock: `${reader} ${clock}`,
		filter,
	})),
	...Object.entries(instantProofFilters.single).map(([clock, filter]) => ({
		clock,
		filter,
	})),
];
it.each([
	...nativeFilters,
	// The replay limit belongs to Preview and App Tests only.
	{ clock: "three nested comparisons", filter: nestedClockFilter() },
])("admits and emits the date filter $clock", ({ filter }) => {
	const doc = instantFilterDoc(filter);
	expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	const context = moduleExpressionContexts(
		doc,
		doc.moduleOrder[0],
	)({ slot: "case_list_filter" });
	const wire = emitNodesetFilter(filter, context);
	if (!wire) throw new Error("The date and time filter emitted no condition.");
	expect(serializeWire(wire, { target: "suite" }).text.length).toBeGreaterThan(
		0,
	);
});

it("refuses a row draw directly in the scalar test of cond", () => {
	const filter = gt(
		{
			kind: "call",
			fn: "cond",
			args: [{ kind: "call", fn: "random", args: [] }, now(), now()],
		},
		typedClockFilter.right,
	);
	const doc = instantFilterDoc(filter);
	const context = moduleExpressionContexts(
		doc,
		doc.moduleOrder[0],
	)({ slot: "case_list_filter" });
	expect(checkExpression(filter, context).errors).toContainEqual(
		expect.objectContaining({
			code: "arm-unavailable",
			reason: "call",
			path: ["left", "call", "args", 0],
		}),
	);
});

it("keeps a conditional clock's Date type from device row admission through both exports", () => {
	const doc = visitDoc({
		caseListConfig: {
			...caseListConfig([{ field: "case_name", header: "Name" }]),
			filter: typedClockFilter,
		},
	});
	const context = moduleExpressionContexts(doc, doc.moduleOrder[0]);
	const filter = context({ slot: "case_list_filter" });
	expect(typeOf(typedClockFilter.left, filter)).toMatchObject({
		data: "datetime",
		held: "date",
	});
	checkCompilerEvidence(doc);
	// A menu condition has no row to test.
	const menu = context({ slot: "module_display_condition" });
	expect(checkExpression(typedClockFilter, menu).errors).toContainEqual(
		expect.objectContaining({ code: "arm-unavailable", reason: "call" }),
	);
});

describe("a datetime-coerce of a date-and-time property", () => {
	it("prints the stored text itself, which already names the moment, in both exports", () => {
		const doc = visitDoc({
			caseListConfig: withCalculatedColumn(datetimeCoerce(SEEN)),
		});
		checkCompilerEvidence(doc);
		expect(lastHqShortColumn(doc)).toMatchObject({
			field: "seen",
			useXpathExpression: true,
		});
		expect(lastShortFieldXPath(doc)).toBe("seen");
	});
});

describe("a format-date of a date-and-time property with the short preset", () => {
	it("formats the device's own date for the moment with Core's %m/%d/%Y", () => {
		const doc = visitDoc({
			caseListConfig: withCalculatedColumn(formatDate(SEEN, "short")),
		});
		checkCompilerEvidence(doc);
		// Core's `DateUtils.format` reads `%m`, `%d` and `%Y`; the stored UTC
		// text is first respelled in the device's zone, since Core's parse keeps
		// the written date (`instant.ts::deviceInstantText`).
		const expected = serializeWire(
			w.call("format-date", [deviceInstantText(SEEN_WIRE), w.str("%m/%d/%Y")]),
			{ target: "suite" },
		).text;
		expect(lastShortFieldXPath(doc)).toBe(expected);
		expect(lastHqShortColumn(doc)?.field).toBe(expected);
	});
});

describe("a case menu with no case list", () => {
	it("is refused at the gate, so no export writes a detail with no field to choose its case from", () => {
		const errors = runValidation(visitDoc({}), LOOKUP_CONTEXT_UNAVAILABLE);
		expect(errors.map((error) => error.code)).toEqual([
			"MISSING_CASE_LIST_COLUMNS",
		]);
	});
});

describe("a form's display condition comparing a date-and-time property with now()", () => {
	const doc = visitDoc(
		{
			caseListConfig: caseListConfig([{ field: "case_name", header: "Name" }]),
		},
		SEEN_LATER_THAN_NOW,
	);

	it("prints in both exports, each held by its oracle", () => {
		checkCompilerEvidence(doc);
		expect(expandDoc(doc).modules[0]?.forms[0]?.form_filter).toBeTruthy();
		const menu = xmlChildren(localSuite(doc), "menu").find(
			(one) => one.attributes.id === "m0",
		);
		const command = menu?.children.find((one) => one.attributes.id === "m0-f0");
		expect(command?.attributes.relevant).toBeTruthy();
	});

	/** Both the condition Nova keeps and the one a publish sends to HQ. */
	async function readCondition(body: Record<string, unknown>) {
		const outcome = readHqApp(await inputFor(body));
		if (outcome.kind !== "read")
			throw new Error(
				`The reading is an account: ${JSON.stringify(outcome.findings.map((one) => one.code))}`,
			);
		const held = Object.values(outcome.draft.doc.forms).find(
			(form) => form.name === "Check",
		)?.displayCondition;
		const printed = expandDoc(outcome.draft.doc).modules[0]?.forms[0]
			?.form_filter;
		if (!printed)
			throw new Error("The publish lost Check’s display condition.");
		return { held, printed };
	}

	it("reads back from Nova's own lowered print", async () => {
		const { held, printed } = await readCondition(exportedBody(doc));
		expect(held).toEqual(SEEN_LATER_THAN_NOW);
		expect(printed).toBe(expandDoc(doc).modules[0]?.forms[0]?.form_filter);
	});

	it("reads back from the bare comparison a person writes in CommCare HQ", async () => {
		const body = exportedBody(doc, {
			modules: (modules) =>
				modules.map((module) => ({
					...module,
					forms: (module.forms as Record<string, unknown>[]).map((form) => ({
						...form,
						form_filter: "#case/seen > now()",
					})),
				})),
		});
		const { held, printed } = await readCondition(body);
		expect(held).toEqual({ ...SEEN_LATER_THAN_NOW, heldCoreComparison: true });
		expect(sameXPathText(printed, "#case/seen > now()")).toBe(true);
	});
});
