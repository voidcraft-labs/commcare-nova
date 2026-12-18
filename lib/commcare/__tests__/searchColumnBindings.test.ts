import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { editDoc } from "@/lib/__tests__/docHelpers";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { searchInputUpdateMutation } from "@/lib/doc/searchInputMutations";
import {
	type BlueprintDoc,
	calculatedColumn,
	proseText,
	simpleSearchInputDef,
} from "@/lib/domain";
import {
	ancestorPath,
	concat,
	input,
	literal,
	relationStep,
	term,
} from "@/lib/domain/expression";
import { settledCopyOf } from "@/lib/domain/settled";
import { compileCczParts } from "../compileParts";
import { expandDoc } from "../expander";
import { identityLookupWireNaming } from "../lookup/naming";
import { printSlotUnder } from "../reader/expressions/readExpression";
import { TEST_RUNTIME_TARGET } from "./runtimeTargetFixture";
import { inlineDoc } from "./searchEmissionFixture";
import { onlyXml, readXmlEvidence, xmlChildren } from "./xmlEvidence";

/** The ordinary formula reads the prompt by its name. Only the Results
 * branch can read the parent prompt, by its physical request key. */
function directory(size: number) {
	return editDoc(inlineDoc(), (draft) => {
		const list = draft.modules[draft.moduleOrder[0]].caseListConfig;
		const patient = draft.caseTypes?.[0];
		if (!list || !patient) throw new Error("Expected a patient list.");
		const parent = simpleSearchInputDef(
			testUuid("family"),
			"family_name",
			"Family name",
			"text",
			"first_name",
			{
				matching: "project-space",
				via: ancestorPath(relationStep("parent", "patient")),
			},
		);
		list.searchInputs = [parent];
		list.columns = Array.from({ length: size }, (_, index) => {
			const property = `code_${index}`;
			const label = `Code ${index}`;
			patient.properties.push({
				name: property,
				label: proseText(label),
				data_type: "text",
			});
			const prompt = simpleSearchInputDef(
				testUuid(`prompt-${index}`),
				`entered_${index}`,
				label,
				"text",
				property,
			);
			list.searchInputs.push(prompt);
			return {
				...calculatedColumn(
					testUuid(`column-${index}`),
					label,
					term(input(prompt.uuid)),
				),
				searchResultCalculation: {
					expression: concat(term(literal(label)), term(input(parent.uuid))),
				},
			};
		});
		list.listColumnOrder = list.columns.map(({ uuid }) => uuid);
		list.detailColumnOrder = [...list.listColumnOrder];
	});
}

function configuration(doc: BlueprintDoc) {
	const menu = doc.modules[doc.moduleOrder[0]];
	const list = menu.caseListConfig;
	if (!list) throw new Error("Missing patient list.");
	return { menu, list };
}

function reprinted(doc: BlueprintDoc) {
	const { menu, list } = configuration(doc);
	const naming = identityLookupWireNaming();
	return list.columns.map((column) => {
		if (column.kind !== "calculated" || !column.searchResultCalculation)
			throw new Error("Expected two calculations.");
		const slot = {
			entity: "module",
			uuid: menu.uuid,
			slot: "case_list_column_expression",
			member: { columnUuid: column.uuid },
		} as const;
		return {
			ordinary: printSlotUnder(doc, slot, column.expression, naming),
			result: printSlotUnder(
				doc,
				{ ...slot, member: { ...slot.member, branch: "search-result" } },
				column.searchResultCalculation.expression,
				naming,
			),
		};
	});
}

const field = (name: string) =>
	`instance('search-input:results:inline')/input/field[@name = '${name}']`;

function checkExports(doc: BlueprintDoc, firstName: string) {
	const options = { runtimeTarget: TEST_RUNTIME_TARGET };
	const hq = expandDoc(doc, options);
	const { files } = compileCczParts(hq, doc.appName, doc, options);
	const suite = readXmlEvidence(files["suite.xml"]);
	const printed = reprinted(doc);
	for (const screen of ["short", "long"] as const) {
		const detail = onlyXml(
			xmlChildren(suite, "detail").filter(
				(node) => node.attributes.id === `m0_case_${screen}`,
			),
		);
		const fields = xmlChildren(detail, "field");
		const columns = hq.modules[0].case_details[screen].columns;
		expect(fields).toHaveLength(printed.length);
		expect(columns).toHaveLength(printed.length);
		for (const [index, { ordinary, result }] of printed.entries()) {
			const name = index === 0 ? firstName : `entered_${index}`;
			expect(ordinary).toContain(field(name));
			expect(result).toContain(field("parent/first_name"));
			const formula = ["template", "text", "xpath", "variable", "xpath"].reduce(
				(node, key) => onlyXml(xmlChildren(node, key)),
				fields[index],
			).attributes.function;
			for (const text of [formula, columns[index].field]) {
				expect(text).toContain(ordinary);
				expect(text).toContain(result);
			}
		}
	}
}

it("keeps inline column and prompt identities when the ordinary and parent Search fields are renamed", () => {
	const doc = directory(8);
	const { menu, list } = configuration(doc);
	const [parent, first] = list.searchInputs;
	checkExports(doc, "entered_0");
	// A parent path has a request key but remains unavailable to an
	// ordinary formula. Looking it up in the Results catalog would admit it.
	expect(
		printSlotUnder(
			doc,
			{
				entity: "module",
				uuid: menu.uuid,
				slot: "case_list_column_expression",
				member: { columnUuid: list.columns[0].uuid },
			},
			term(input(parent.uuid)),
			identityLookupWireNaming(),
		),
	).toBeUndefined();
	const renamed = mutationCommitVerdict(
		doc,
		[
			searchInputUpdateMutation(menu.uuid, parent, {
				...parent,
				name: "guardian",
			}),
			searchInputUpdateMutation(menu.uuid, first, {
				...first,
				name: "reference",
			}),
		],
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (!renamed.ok) throw new Error(JSON.stringify(renamed.findings));
	const updated = configuration(renamed.nextDoc).list;
	expect(updated.columns).toEqual(list.columns);
	expect(updated.searchInputs.slice(0, 2).map(({ name }) => name)).toEqual([
		"guardian",
		"reference",
	]);
	expect(updated.searchInputs.map(({ uuid }) => uuid)).toEqual(
		list.searchInputs.map(({ uuid }) => uuid),
	);
	checkExports(renamed.nextDoc, "reference");
});

it("reprints both branches without rescanning all fields for every column", () => {
	function visits(size: number) {
		const doc = directory(size);
		const { menu, list } = configuration(doc);
		let reads = 0;
		// Keep the settled arrays and count visits to their actual elements.
		function count<T>(rows: T[]) {
			return new Proxy(rows, {
				get(target, key, receiver) {
					if (typeof key === "string" && /^\d+$/.test(key)) reads++;
					return Reflect.get(target, key, receiver);
				},
			});
		}
		const measured = settledCopyOf({
			...doc,
			modules: {
				...doc.modules,
				[menu.uuid]: {
					...menu,
					caseListConfig: {
						...list,
						columns: count(list.columns),
						searchInputs: count(list.searchInputs),
					},
				},
			},
		});
		reads = 0;
		const printed = reprinted(measured);
		expect(printed).toHaveLength(size);
		for (const [index, { ordinary, result }] of printed.entries()) {
			expect(ordinary).toContain(field(`entered_${index}`));
			expect(result).toContain(field("parent/first_name"));
		}
		expect(reads).toBeGreaterThan(0);
		return reads;
	}
	expect(visits(32)).toBeLessThanOrEqual(5 * visits(8));
});
