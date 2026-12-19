/**
 * The secondary-instance reads parse to their typed arms, print back to text
 * that parses to the same tree, and refuse the shapes that have no arm with
 * the sentence the person reads.
 */

import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { editDoc } from "@/lib/__tests__/docHelpers";
import {
	INSTANCE_READS,
	instanceReadFixture,
} from "@/lib/commcare/__tests__/instanceReadFixture";
import { projectFormExpression } from "@/lib/doc/expressionText";
import {
	type BlueprintDoc,
	calculatedColumn,
	proseText,
	type Uuid,
} from "@/lib/domain";
import {
	instanceReadsDoc,
	reads,
} from "@/lib/domain/expression/__tests__/instanceReadsFixture";
import { slotContext } from "@/lib/domain/expression/context";
import { checkExpression } from "@/lib/domain/expression/typeChecker";
import type {
	Expression,
	ExpressionSlotRef,
} from "@/lib/domain/expression/types";
import { expressionSchema } from "@/lib/domain/expression/types";
import { walkExpressionTerms } from "@/lib/domain/expression/walk";
import { projectSearchUses } from "@/lib/domain/projectSearches";
import { parseFormExpression } from "../expressionAst";

const fixture = instanceReadFixture();
const { table } = fixture;
/* A second case type declaring `district`, so a read of it in a query with no
 * row type names no single declaring type. */
const doc = editDoc(fixture.doc, (doc) => {
	doc.caseTypes = [
		...(doc.caseTypes ?? []),
		{
			name: "household",
			properties: [{ name: "district", label: proseText("District") }],
		},
	];
});
const lookup = new Map([[table.id, table]]);

function slotIn(formUuid: Uuid, id: string): ExpressionSlotRef {
	const field = Object.values(doc.fields).find(
		(field) => field.id === id && doc.fieldParent[field.uuid] === formUuid,
	);
	if (field === undefined) throw new Error(`No field ${id}`);
	return { entity: "field", uuid: field.uuid, slot: "calculate" };
}
const VISIT = slotIn(INSTANCE_READS.visitForm, "region_label");
const BATCH = slotIn(INSTANCE_READS.batchForm, "chosen");
const CHECK_IN = slotIn(INSTANCE_READS.searchForm, "found");

function parse(source: string, slot: ExpressionSlotRef) {
	const parsed = parseFormExpression(source, { doc, slot, lookup });
	if (!parsed.ok || parsed.expression === undefined)
		throw new Error(
			`${source}: ${parsed.ok ? "empty" : parsed.issues.map((issue) => issue.message).join("\n")}`,
		);
	return parsed.expression;
}

function roundTrip(source: string, slot: ExpressionSlotRef, printed: string) {
	const first = parse(source, slot);
	expect(expressionSchema.safeParse(first).success, source).toBe(true);
	const text = projectFormExpression(doc, slot, first, lookup);
	expect(text.unresolved, source).toEqual([]);
	expect(text.text).toBe(printed);
	expect(parse(text.text, slot)).toEqual(first);
	return first;
}

function refusal(source: string, slot: ExpressionSlotRef) {
	const parsed = parseFormExpression(source, { doc, slot, lookup });
	if (parsed.ok) throw new Error(`${source} parsed`);
	return parsed.issues.map((issue) => [issue.code, issue.message]);
}

function restoredNames(expression: Expression) {
	const names: string[] = [];
	walkExpressionTerms(expression, (term) => {
		if (term.kind === "restored-property") names.push(term.name);
	});
	return names;
}

describe("secondary-instance reads in form logic", () => {
	it("round-trip a data table read by either instance id", () => {
		for (const [source, printed] of [
			[
				"instance('regions')/regions_list/regions[value = 'north'][1]/label",
				"instance('regions')/regions_list/regions[value = 'north'][1]/label",
			],
			[
				"instance('item-list:regions')/regions_list/regions[value = 'north'][1]/label",
				"instance('regions')/regions_list/regions[value = 'north'][1]/label",
			],
			[
				"count(instance('regions')/regions_list/regions)",
				"count(instance('regions')/regions_list/regions)",
			],
			[
				"join(' ', instance('regions')/regions_list/regions[value != 'south']/label)",
				"join(' ', instance('regions')/regions_list/regions[value != 'south']/label)",
			],
		])
			roundTrip(source, VISIT, printed);
		expect(
			roundTrip(
				"instance('regions')/regions_list/regions[value = 'north'][1]/label",
				VISIT,
				"instance('regions')/regions_list/regions[value = 'north'][1]/label",
			),
		).toMatchObject({ kind: "table-lookup", tableId: table.id });
	});

	it("keeps a table named locations distinct from the worker’s places in editable form logic", () => {
		const definitions = new Map([[table.id, { ...table, tag: "locations" }]]);
		const source =
			"count(instance('item-list:locations')/locations_list/locations)";
		const parsed = parseFormExpression(source, {
			doc,
			slot: VISIT,
			lookup: definitions,
		});
		if (!parsed.ok || parsed.expression === undefined)
			throw new Error("expected a lookup read");
		expect(parsed.expression).toMatchObject({
			kind: "count",
			via: { kind: "table-rows", tableId: table.id },
		});
		expect(
			projectFormExpression(doc, VISIT, parsed.expression, definitions).text,
		).toBe(source);
	});

	it("round-trip a read of places, a level code and a lineage attribute", () => {
		for (const source of [
			"instance('locations')/locations/location[@type = 'clinic']/name",
			"instance('locations')/locations/location/@district_id",
			"count(instance('locations')/locations/location[@type = 'district'])",
		])
			roundTrip(source, VISIT, source);
	});

	it("round-trip a question's own text and a choice's label", () => {
		expect(
			roundTrip("jr:itext('color-label')", VISIT, "jr:itext('color-label')"),
		).toEqual({
			kind: "itext",
			unit: { field: INSTANCE_READS.color, role: "field-label" },
		});
		expect(
			roundTrip(
				"jr:choice-name(#form/color, '#form/color')",
				VISIT,
				"jr:choice-name(#form/color, '#form/color')",
			),
		).toMatchObject({ kind: "choice-name", field: INSTANCE_READS.color });
	});

	it("round-trip the cases chosen in a several-case module", () => {
		expect(
			roundTrip(
				"count(instance('selected_cases')/results/value)",
				BATCH,
				"count(instance('selected_cases')/results/value)",
			),
		).toEqual({
			kind: "count",
			via: { kind: "selected-cases", module: INSTANCE_READS.batchModule },
		});
	});

	it("keeps the chosen case position on the supplied results instance", () => {
		const path = "instance('selected_cases')/results/value[2]";
		expect(roundTrip(path, BATCH, path)).toMatchObject({
			kind: "filtered-nodes",
			of: { kind: "selected-cases", module: INSTANCE_READS.batchModule },
			where: [{ kind: "term", term: { kind: "literal", value: 2 } }],
		});
	});

	it("binds the same row across grouped operands, conjunctions and consecutive case predicates", () => {
		const cases = "instance('casedb')/casedb/case";
		const plain = `${cases}['household' = @case_type][district = 'north']/case_name`;
		const grouped = `${cases}[('household') = (@case_type)][district = 'north']/case_name`;
		expect(parse(grouped, VISIT)).toEqual(parse(plain, VISIT));
		expect(
			parse(
				`${cases}[district = 'north' and ((@case_type) = ('household'))]/case_name`,
				VISIT,
			),
		).toEqual(
			parse(
				`${cases}[district = 'north' and @case_type = 'household']/case_name`,
				VISIT,
			),
		);
		// A disjunction doesn't guarantee that every matching row is a
		// household. Both types' districts participate in this query.
		const either = `${cases}[@case_type = 'household' or district = 'north']/case_name`;
		expect(restoredNames(parse(either, VISIT))).toEqual(["district"]);
		expect(restoredNames(parse(plain, VISIT))).toEqual([]);
	});

	it("never takes an inner candidate's own ID as evidence of the outer type", () => {
		const cases = "instance('casedb')/casedb/case";
		const inner = `${cases}[(@case_id) = @case_id][district = 'north']`;
		const source = `count(${cases}[@case_type = 'patient'][count(${inner}) > 0])`;
		expect(restoredNames(parse(source, VISIT))).toEqual(["district"]);
	});

	it("retains the literal child of an unqualified case even if a later declaration uses that name", () => {
		const source =
			"count(instance('casedb')/casedb/case[travel_zone = 'north'])";
		const current = roundTrip(source, VISIT, source);
		expect(current).toMatchObject({
			kind: "count",
			via: {
				kind: "cases",
				source: "casedb",
				where: [
					{
						left: { term: { kind: "restored-property", name: "travel_zone" } },
					},
				],
			},
		});
		const expanded = editDoc(doc, (draft) => {
			draft.caseTypes
				?.find((type) => type.name === "household")
				?.properties.push({
					name: "travel_zone",
					label: proseText("Travel zone"),
				});
		});
		const edit = source.replace("north", "south");
		const scope = { doc: expanded, slot: VISIT, lookup };
		const kept = parseFormExpression(edit, { ...scope, current });
		expect(
			kept.ok && kept.expression && restoredNames(kept.expression),
		).toEqual(["travel_zone"]);
		// A new expression still resolves its unique declaration.
		expect(parseFormExpression(edit, scope)).toMatchObject({
			ok: true,
			expression: {
				via: {
					where: [
						{
							left: {
								term: {
									kind: "prop",
									property: "travel_zone",
									caseType: "household",
								},
							},
						},
					],
				},
			},
		});
	});

	it.each(["external_id", "category", "state"])(
		"round-trips the optional @%s metadata on restored records only",
		(name) => {
			const attribute = { kind: "restored-property", name, attribute: true };
			const cases = "instance('casedb')/casedb/case";
			const filter = `count(${cases}[@${name} = 'north'])`;
			expect(roundTrip(filter, VISIT, filter)).toMatchObject({
				via: { where: [{ left: { term: attribute } }] },
			});
			const projection = `count(${cases}[@case_type = 'patient']/@${name})`;
			expect(roundTrip(projection, VISIT, projection)).toMatchObject({
				via: { kind: "project", value: attribute },
			});
			const results =
				"instance('results:inline')/results/case[not(commcare_is_related_case = true())]";
			expect(
				refusal(`count(${results}[@${name} = 'north'])`, CHECK_IN).map(
					([code]) => code,
				),
			).toEqual(["case-row-attribute"]);
		},
	);

	it("counts only the immediate children of the selected restored cases", () => {
		const cases = "instance('casedb')/casedb/case";
		const byId = `${cases}[@case_id = 'selected']`;
		const children = { kind: "choice-row-node", detail: "children" };
		const selected = `count(${byId}/*)`;
		expect(roundTrip(selected, VISIT, selected)).toMatchObject({
			kind: "count",
			via: {
				kind: "project",
				of: { kind: "cases", source: "casedb" },
				value: children,
			},
		});
		const enough = `count(${cases}[count(*) > 5])`;
		expect(roundTrip(enough, VISIT, enough)).toMatchObject({
			kind: "count",
			via: {
				where: [
					{
						kind: "gt",
						left: { kind: "count", via: { kind: "term", term: children } },
					},
				],
			},
		});
		const context = slotContext(doc, VISIT);
		if (!context) throw new Error("Missing form calculation");
		for (const value of [selected, enough])
			expect(
				checkExpression(parse(value, VISIT), context).errors,
				value,
			).toEqual([]);
		expect(
			checkExpression(parse(`${byId}/*`, VISIT), context).errors,
		).toContainEqual(expect.objectContaining({ code: "row-scope" }));
		expect(
			refusal(`count(${cases}[* = 'ready'])`, VISIT).map(([code]) => code),
		).toEqual(["wildcard"]);
		const results =
			"instance('results:inline')/results/case[not(commcare_is_related_case = true())]";
		expect(refusal(`count(${results}/*)`, CHECK_IN)).toHaveLength(1);
	});

	it("keeps unavailable attributes and the index container out of literal property comparisons", () => {
		const cases = "instance('casedb')/casedb/case";
		for (const [path, reason] of [
			["@travel_zone", "case-row-attribute"],
			["index", "case-query-untyped"],
			["attachment", "case-query-untyped"],
		]) {
			const issues = refusal(`count(${cases}[${path} = 'north'])`, VISIT);
			expect(
				issues.map(([code]) => code),
				path,
			).toEqual([reason]);
		}
	});

	it("round-trip what the search found, typed as the searched case type", () => {
		const excluded =
			"instance('results:inline')/results/case[not(commcare_is_related_case = true())]";
		roundTrip(`count(${excluded})`, CHECK_IN, `count(${excluded})`);
		expect(
			roundTrip(
				`${excluded}[district = 'north']/case_name`,
				CHECK_IN,
				`${excluded}[district = 'north']/case_name`,
			),
		).toMatchObject({
			kind: "project",
			of: {
				kind: "cases",
				source: "search-results",
				where: [
					{
						kind: "eq",
						left: { term: { property: "district", caseType: "patient" } },
					},
				],
			},
		});
		/* The same read of every case on the device names no row type, and two
		 * case types declare `district`. */
		const all = "instance('casedb')/casedb/case[district = 'north']/case_name";
		expect(restoredNames(roundTrip(all, CHECK_IN, all))).toEqual(["district"]);
	});

	it("keeps project-space result children even when their names are unknown or also name case attributes", () => {
		const searchUuid = testUuid("worker-supplied-regional-results");
		let sourceDoc = editDoc(doc, (doc) => {
			const module = doc.modules[INSTANCE_READS.searchModule];
			doc.appSettings.projectSearches = {
				[searchUuid]: { name: "Regional results" },
			};
			module.caseSearchConfig = {
				...module.caseSearchConfig,
				projectSearch: {
					searchUuid,
					defaults: [
						{
							uuid: testUuid("district argument"),
							name: "district",
							value: {
								kind: "term",
								term: { kind: "literal", value: "north" },
							},
						},
					],
				},
			};
		});
		/** The document with the hidden result calculating `expression`. */
		const calculating = (expression: Expression, from: BlueprintDoc) =>
			editDoc(from, (doc) => {
				const field = doc.fields[CHECK_IN.uuid];
				if (field.kind !== "hidden")
					throw new Error("Expected a hidden result.");
				field.calculate = expression;
			});
		for (const name of [
			"risk_band",
			"case_id",
			"index",
			"name",
			"commcare_is_related_case",
		]) {
			const text = `instance('results:inline')/results/case[commcare_is_related_case = 'returned']/${name}`;
			const parsed = parseFormExpression(text, {
				doc: sourceDoc,
				slot: CHECK_IN,
				lookup,
			});
			expect(parsed).toMatchObject({
				ok: true,
				expression: {
					kind: "project",
					value: { kind: "search-result-field", name },
				},
			});
			if (!parsed.ok || !parsed.expression)
				throw new Error("The returned field was refused.");
			expect(expressionSchema.safeParse(parsed.expression).success).toBe(true);
			expect(
				projectFormExpression(sourceDoc, CHECK_IN, parsed.expression, lookup)
					.text,
			).toBe(text);
			sourceDoc = calculating(parsed.expression, sourceDoc);
			expect(projectSearchUses(sourceDoc)[0]?.results).toContainEqual({
				name,
				type: "text",
			});
		}
		const source =
			"instance('results:inline')/results/case[@case_type = 'patient'][count(instance('casedb')/casedb/case[@case_type = 'patient'][district = 'north']) > 0]/risk_band";
		const parsed = parseFormExpression(source, {
			doc: sourceDoc,
			slot: CHECK_IN,
			lookup,
		});
		if (!parsed.ok || !parsed.expression)
			throw new Error(JSON.stringify(parsed));
		const { expression } = parsed;
		sourceDoc = editDoc(calculating(expression, sourceDoc), (doc) => {
			const list = doc.modules[INSTANCE_READS.searchModule].caseListConfig;
			if (!list) throw new Error("Expected a searchable menu.");
			// The result and local case have the same type. Its local district
			// is read both from the form and an expression on the results screen.
			list.columns = [
				calculatedColumn(testUuid("local count"), "Nearby", {
					kind: "count",
					via: {
						kind: "cases",
						source: "casedb",
						where: [
							{
								kind: "eq",
								left: {
									kind: "term",
									term: {
										kind: "prop",
										caseType: "patient",
										property: "district",
									},
								},
								right: {
									kind: "term",
									term: { kind: "literal", value: "north" },
								},
							},
						],
					},
				}),
			];
		});
		const names = projectSearchUses(sourceDoc)[0]?.results.map(
			(field) => field.name,
		);
		expect(names).toContain("risk_band");
		expect(names).not.toContain("district");
	});
	it("round-trips all inline Search cases, including related cases", () => {
		const source = "count(instance('results:inline')/results/case)";
		expect(roundTrip(source, CHECK_IN, source)).toMatchObject({
			kind: "count",
			via: {
				kind: "cases",
				source: "search-results",
				includeRelatedSearchRows: true,
			},
		});
	});

	it("refuses results from a separate Search screen after the worker has left it", () => {
		expect(
			refusal("count(instance('results')/results/case)", CHECK_IN),
		).toEqual([
			[
				"search-results-remote",
				"This form opens after the worker leaves the search, so its results are gone by then. You can read the case the worker chose with #patient/ instead.",
			],
		]);
	});

	it("round-trip a Search answer in Core's shape, and refuse any other path", () => {
		const searchDoc = instanceReadsDoc();
		const slot: ExpressionSlotRef = {
			entity: "field",
			uuid: reads.registerProbe,
			slot: "calculate",
		};
		const parseIn = (source: string) =>
			parseFormExpression(source, { doc: searchDoc, slot, lookup });
		/* What the XForm printer writes for a Search answer
		 * (`caseListRegistrationEmission.test.ts` pins those bytes). */
		const wire =
			"instance('search-input:results:inline')/input/field[@name = 'district']";
		const read = parseIn(wire);
		expect(read).toMatchObject({
			ok: true,
			expression: {
				kind: "term",
				term: { kind: "input", searchInputUuid: reads.district },
			},
		});
		if (!read.ok || read.expression === undefined) return;
		const text = projectFormExpression(
			searchDoc,
			slot,
			read.expression,
			lookup,
		);
		expect(text.unresolved).toEqual([]);
		const reparsed = parseIn(text.text);
		expect(reparsed.ok && reparsed.expression).toEqual(read.expression);
		for (const source of [
			"instance('search-input:results:inline')/results/inputs/district",
			"instance('search-input:results:inline')/input/field[@name = 'county']",
			"instance('search-input:results:inline')/input/field[@key = 'district']",
			"instance('search-input:results:inline')/input/field",
		]) {
			const refused = parseIn(source);
			expect(
				refused.ok ? [] : refused.issues.map((issue) => issue.code),
				source,
			).toEqual(["unknown-search-input"]);
		}
	});

	it.each([
		"ward/name",
		"ward.name",
		"ward code",
		"ward\tcode",
		"ward\u007fcode",
	])(
		"reopens a form expression that reads the opaque Search key %j",
		(name) => {
			const doc = editDoc(instanceReadsDoc(), (doc) => {
				const list = doc.modules[reads.find].caseListConfig;
				const input = list?.searchInputs.find(
					({ uuid }) => uuid === reads.district,
				);
				if (!input) throw Error("Expected the District Search field");
				input.name = name;
			});
			const slot: ExpressionSlotRef = {
				entity: "field",
				uuid: reads.registerProbe,
				slot: "calculate",
			};
			const wire = `instance('search-input:results:inline')/input/field[@name = '${name}']`;
			const parsed = parseFormExpression(wire, { doc, slot, lookup });
			if (!parsed.ok || parsed.expression === undefined)
				throw Error(JSON.stringify(parsed));
			const projected = projectFormExpression(
				doc,
				slot,
				parsed.expression,
				lookup,
			);
			expect(projected).toMatchObject({
				text: `search('${reads.district}')`,
				unresolved: [],
			});
			const edited = parseFormExpression(projected.text, { doc, slot, lookup });
			expect(edited.ok && edited.expression).toEqual(parsed.expression);
		},
	);

	it("finds no Search answer in a menu's own slot outside a reading of CommCare HQ's app", () => {
		const searchDoc = instanceReadsDoc();
		const filter: ExpressionSlotRef = {
			entity: "module",
			uuid: reads.find,
			slot: "case_list_filter",
		};
		const parsed = parseFormExpression(
			"instance('search-input:results')/input/field[@name = 'district'] = 'north'",
			{ doc: searchDoc, slot: filter, lookup },
		);
		expect(parsed.ok ? [] : parsed.issues.map((issue) => issue.code)).toEqual([
			"unknown-search-input",
		]);
	});
});
