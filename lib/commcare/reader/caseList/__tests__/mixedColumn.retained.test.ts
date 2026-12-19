/** The same expression supplies a column's displayed text and the native
 * value of a filter. Collapsing a quoted number into a numeric literal on
 * either path changes the rows the device shows after the next publish. */
import { expect, it } from "vitest";
import { laneInputOf, retainedBase } from "@/__tests__/helpers/retainedHqApps";
import { expandDoc } from "@/lib/commcare/expander";
import { sameXPathText } from "@/lib/commcare/reader/syntaxCompare";
import {
	readBackInput,
	servedExport,
} from "@/lib/deployment/reading/__tests__/novaReading";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { walkExpressionTerms } from "@/lib/domain/expression/walk";
import { readForLane } from "@/proof/reader/laneReading";
import { readHqApp } from "../../index";
import type { AppJson } from "./listReading";

function readColumns(
	fields: string[],
	filter?: string,
	order?: "int" | "distance",
) {
	const input = laneInputOf(retainedBase("hq-case-lists"));
	const source = JSON.parse(input.source.body ?? "{}") as AppJson;
	const short = source.modules[0].case_details.short;
	const base = short.columns[4];
	for (const [index, field] of fields.entries()) {
		if (order)
			short.sort_elements.push({
				...short.sort_elements[0],
				field: `_cc_calculated_${short.columns.length}`,
				type: order,
			});
		short.columns.push({
			...base,
			field,
			header: { en: `Result ${index + 1}` },
		});
	}
	if (filter) short.filter = filter;
	return readForLane({
		...input,
		source: { ...input.source, body: JSON.stringify(source) },
	});
}

it("retains the row itself as the source of a calculated, sorted and filtered child count", async () => {
	const reading = await readColumns(["count(*)"], "count(*) > 5", "int");
	if (reading.kind !== "read")
		throw new Error(
			JSON.stringify("findings" in reading ? reading.findings : reading.kind),
		);
	const list = reading.doc.modules[reading.doc.moduleOrder[0]].caseListConfig;
	const count = {
		kind: "count",
		via: {
			kind: "term",
			term: { kind: "choice-row-node", detail: "children" },
		},
	};
	expect(list?.filter).toMatchObject({
		kind: "gt",
		left: count,
		right: { term: { kind: "literal", value: 5 } },
	});
	expect(
		list?.columns.find(({ header }) => header === "Result 1"),
	).toMatchObject({
		kind: "calculated",
		sort: { direction: "desc", priority: 4 },
		expression: count,
	});
	const app = expandDoc(reading.doc) as unknown as AppJson;
	const printed = app.modules[0].case_details.short;
	expect(sameXPathText(String(printed.filter), "count(*) > 5")).toBe(true);
	// HQ also stores fields for sorting alone. Bind the order to the
	// displayed calculation's actual position among the exported fields.
	const position = printed.columns.findIndex(
		({ field }) => field === "count(*)",
	);
	expect(printed.columns[position]).toMatchObject({
		header: { en: "Result 1" },
	});
	// The count supplies the default integer comparison, so the document
	// only needs the direction and priority. HQ still needs its type.
	expect(printed.sort_elements).toContainEqual(
		expect.objectContaining({
			field: `_cc_calculated_${position}`,
			type: "int",
		}),
	);
}, 120_000);

it("counts only after predictable reads of missing children", async () => {
	const asked = "string(outcome_note)";
	const field = (other: string) =>
		`concat(if(case_name = 'Ada', ${asked}, ${other}), '/', string(count(*)))`;
	const safe = await readColumns([
		field(asked),
		`concat(string(if(case_name = 'Ada', ${asked}, outcome_note)), '/', string(count(*)))`,
	]);
	if (safe.kind !== "read")
		throw new Error(
			JSON.stringify("findings" in safe ? safe.findings : safe.kind),
		);
	const conditional = await readColumns([field("'known'")]);
	if (conditional.kind !== "account") throw new Error(conditional.kind);
	expect(conditional.findings).toMatchObject([
		{
			code: "menus-and-case-lists/usexpathexpression-field-xpath-outside-valueexpression",
		},
	]);
	const deferred = await readColumns([field("outcome_note")]);
	if (deferred.kind !== "account") throw new Error(deferred.kind);
	expect(deferred.findings).toMatchObject([
		{
			code: "menus-and-case-lists/usexpathexpression-field-xpath-outside-valueexpression",
		},
	]);
}, 120_000);

it("keeps mixed scalar alternatives through bring-in and its publish check", async () => {
	const choice = "if(case_name = 'Bea', '2', 2)";
	const reading = await readColumns(
		[
			choice,
			"cond(case_name = 'Ada', case_name != 'Bea', 'pending')",
			"coalesce(outcome_note, 7)",
		],
		`${choice} = '02'`,
	);
	if (reading.kind !== "read")
		throw new Error(
			JSON.stringify("findings" in reading ? reading.findings : reading.kind),
		);
	const menu = reading.doc.modules[reading.doc.moduleOrder[0]];
	const list = menu.caseListConfig;
	const selected = {
		kind: "if",
		else: { term: { kind: "literal", value: 2 } },
	};
	expect(list?.filter).toMatchObject({
		kind: "eq",
		left: selected,
		right: { term: { kind: "literal", value: "02" } },
	});
	const textBranch = expect.objectContaining({ kind: "literal", value: "2" });
	expect(list?.filter).toHaveProperty("left.then.term", textBranch);
	const code = list?.columns.find((column) => column.header === "Result 1");
	expect(code).toMatchObject({ kind: "calculated", expression: selected });
	expect(code).toHaveProperty("expression.then.term", textBranch);
	const condition = list?.columns.find(
		(column) => column.header === "Result 2",
	);
	expect(condition).toMatchObject({
		kind: "calculated",
		expression: { kind: "if" },
	});
	expect(condition).toHaveProperty("expression.then.kind", "neq");
	// The fallback is a number. It says nothing about the case property's
	// storage type, which still has to hold arbitrary labels.
	const note = reading.doc.caseTypes
		?.find((type) => type.name === menu.caseType)
		?.properties.find((property) => property.name === "outcome_note");
	expect(note).toBeDefined();
	expect(note?.data_type ?? "text").toBe("text");
}, 120_000);

it("keeps an integer order on a calculated result without retyping a property the filter reads as text", async () => {
	const reading = await readColumns(
		[
			"if(case_name = 'Ada', outcome_note, 'pending')",
			"if(case_name = 'Bea', 7, outcome_note)",
		],
		"outcome_note = 'ready'",
		"int",
	);
	if (reading.kind !== "read")
		throw new Error(
			JSON.stringify("findings" in reading ? reading.findings : reading.kind),
		);
	const menu = reading.doc.modules[reading.doc.moduleOrder[0]];
	const list = menu.caseListConfig;
	const note = reading.doc.caseTypes
		?.find((type) => type.name === menu.caseType)
		?.properties.find((property) => property.name === "outcome_note");
	expect(note).toBeDefined();
	expect(note?.data_type ?? "text").toBe("text");
	const property = { term: { kind: "prop", property: "outcome_note" } };
	expect(list?.filter).toMatchObject({
		kind: "eq",
		left: property,
		right: { term: { value: "ready" } },
	});
	for (const [header, person, chosen, other] of [
		["Result 1", "Ada", property, { term: { value: "pending" } }],
		["Result 2", "Bea", { term: { value: 7 } }, property],
	] as const) {
		const column = list?.columns.find(
			(candidate) => candidate.header === header,
		);
		expect(column).toMatchObject({
			kind: "calculated",
			sort: { comparator: "integer" },
			expression: {
				kind: "if",
				cond: {
					kind: "eq",
					left: { term: { property: "case_name" } },
					right: { term: { value: person } },
				},
				else: other,
			},
		});
		if (column?.kind !== "calculated" || column.expression.kind !== "if")
			throw new Error("Expected a conditional calculation");
		expect(column.expression.then).toMatchObject(chosen);
	}
}, 120_000);

// The two HQ saves run on both workers in test_mixed_case_columns.py.
// The Due field's cond prints as nested if. Only binding that spelling on
// the first reading as well yields the same switch on the next reading.
it.each([false, true])(
	"publishes the native calculated columns and filters unchanged after a header edit (sorted %s)",
	async (sorted) => {
		const input = laneInputOf(retainedBase("hq-case-lists"));
		const source = JSON.parse(input.source.body ?? "{}") as AppJson;
		source.cloudcare_enabled = true;
		const [patients, numbers, flags] = source.modules.map(
			(menu) => menu.case_details.short,
		);
		const name = patients.columns[0];
		const base = patients.columns[4];
		const order = patients.sort_elements[0];
		const number = sorted
			? "if(case_name = 'Bea', '02', if(case_name = 'Dan', '10', 2))"
			: "if(case_name = 'Bea', '02', 2)";
		const flag = "if(case_name = 'Cora', 'true', case_name = 'Bea')";
		const fields = [
			["Code", number],
			["Flag", flag],
			[
				"Due",
				"cond(case_name = 'Ada', date('1970-01-01'), case_name = 'Bea', 'pending', '')",
			],
			["Contact", "coalesce(phone, 0)"],
			...(sorted ? [["Next visit", "visits + 1"]] : []),
		];
		patients.columns = [
			name,
			...fields.map(([header, field]) => ({
				...base,
				header: { en: header },
				field,
			})),
		];
		// The editor fixture omits the filter on the unfiltered list.
		delete patients.filter;
		patients.sort_elements = sorted
			? [
					{
						...order,
						field: "_cc_calculated_1",
						direction: "ascending",
						blanks: "first",
					},
					{ ...order, field: "_cc_calculated_4", type: "plain" },
					{
						...order,
						field: "_cc_calculated_5",
						direction: "ascending",
						blanks: "first",
					},
				]
			: [];
		Object.assign(numbers, {
			columns: [name],
			sort_elements: [],
			filter: number,
		});
		Object.assign(flags, { columns: [name], sort_elements: [], filter: flag });
		const reading = await readForLane({
			...input,
			source: { ...input.source, body: JSON.stringify(source) },
			declaration: { runsOnlyOn: null, splitDatetime: false },
		});
		if (reading.kind !== "read")
			throw new Error(
				JSON.stringify("findings" in reading ? reading.findings : reading.kind),
			);
		const { doc } = reading;
		expect(
			reading.firstPublishPlaces.flatMap(({ places }) =>
				places.filter(
					(path) =>
						path.includes("/case_details/short/") &&
						(path.endsWith("/field") || path.endsWith("/filter")),
				),
			),
		).toEqual([]);
		const [menu, byCode, byFlag] = doc.moduleOrder.map((id) => doc.modules[id]);
		const column = (header: string) => {
			const found = menu.caseListConfig?.columns.find(
				(entry) => entry.header === header,
			);
			if (found?.kind !== "calculated") throw new Error(`Missing ${header}.`);
			return found;
		};
		const code = column("Code");
		expect(code.expression).toEqual(byCode.caseListConfig?.filter);
		expect(column("Flag").expression).toEqual(byFlag.caseListConfig?.filter);
		if (sorted) expect(code.sort?.comparator).toBe("integer");
		const due = column("Due").expression;
		if (due.kind !== "switch") throw new Error(`Due read as ${due.kind}.`);
		expect(due.cases.map(({ when }) => when)).toMatchObject([
			{ kind: "literal", value: "Ada" },
			{ kind: "literal", value: "Bea" },
		]);
		expect(due.cases[0].then).toMatchObject({
			kind: "date-coerce",
			value: { term: { value: "1970-01-01" } },
		});
		expect(due.cases[1].then).toMatchObject({ term: { value: "pending" } });
		expect(due.fallback).toMatchObject({ term: { value: "" } });
		expect(column("Contact").expression).toMatchObject({
			kind: "coalesce",
			values: [{ term: { property: "phone" } }, { term: { value: 0 } }],
		});
		const edited = mutationCommitVerdict(
			doc,
			[
				{
					kind: "updateColumn",
					moduleUuid: menu.uuid,
					uuid: code.uuid,
					column: {
						kind: "calculated",
						header: "Visit code",
						expression: code.expression,
					},
				},
			],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!edited.ok) throw new Error(JSON.stringify(edited.findings));
		for (const [current, header] of [
			[doc, "Code"],
			[edited.nextDoc, "Visit code"],
		] as const) {
			const app = expandDoc(current) as unknown as AppJson;
			const [list, codes, booleans] = app.modules.map(
				(entry) => entry.case_details.short,
			);
			expect(list.columns[1].header).toMatchObject({ en: header });
			expect(list.columns).toHaveLength(fields.length + 1);
			for (const [index, [, field]] of fields.entries())
				expect(
					sameXPathText(field, String(list.columns[index + 1].field)),
					field,
				).toBe(true);
			expect(sameXPathText(number, String(codes.filter))).toBe(true);
			expect(sameXPathText(flag, String(booleans.filter))).toBe(true);
			expect(
				list.sort_elements.map(({ field, type }) => [field, type]),
			).toEqual(patients.sort_elements.map(({ field, type }) => [field, type]));
		}
	},
	120_000,
);

it("preserves a leading case ID comparison in a mixed inline Search column through publish and re-read", async () => {
	const input = laneInputOf(retainedBase("hq-search"));
	const source = JSON.parse(input.source.body ?? "{}") as AppJson;
	const field =
		"if(count(instance('results:inline')/results/case[@case_id != @case_id]) = 0, 'alone', 2)";
	// Visits has inline Search without prompts. A related-case exclusion
	// before the comparison would change which row supplies its right side.
	source.modules[2].case_details.short.columns.push({
		...source.modules[0].case_details.short.columns[1],
		header: { en: "Other visits" },
		field,
	});
	const reading = await readForLane({
		...input,
		source: { ...input.source, body: JSON.stringify(source) },
	});
	if (reading.kind !== "read")
		throw new Error(
			JSON.stringify("findings" in reading ? reading.findings : reading.kind),
		);
	const { doc, lookup } = reading;
	const calculation = (current: typeof doc) => {
		const visits = current.modules[current.moduleOrder[2]];
		const column = visits.caseListConfig?.columns.find(
			(entry) => entry.header === "Other visits",
		);
		if (column?.kind !== "calculated" || !column.searchResultCalculation)
			throw new Error("Missing inline Search calculation.");
		return column.searchResultCalculation;
	};
	const result = calculation(doc);
	const id = { kind: "term", term: { kind: "prop", property: "case_id" } };
	expect(result.searchOnly).toBe(true);
	expect(result.expression).toMatchObject({
		kind: "if",
		cond: {
			kind: "eq",
			left: {
				kind: "count",
				via: {
					kind: "cases",
					source: "search-results",
					includeRelatedSearchRows: true,
					where: [{ kind: "neq", left: id, right: id }],
				},
			},
			right: { term: { value: 0 } },
		},
		else: { term: { value: 2 } },
	});
	expect(result.expression).toHaveProperty("then.term.value", "alone");
	const published = servedExport(doc, { lookup });
	const list = (published.body as AppJson).modules[2].case_details.short;
	expect(list.columns[1]).toMatchObject({ useXpathExpression: true, field });
	const back = readHqApp(await readBackInput(doc, published, { lookup }));
	expect(back.defects).toEqual([]);
	if (back.kind !== "read") throw new Error(JSON.stringify(back.findings));
	expect(calculation(back.draft.doc)).toEqual(result);
}, 180_000);

const answer =
	"string(instance('search-input:results')/input/field[@name = 'village'])";
const byName = `if(case_name = 'Ada', ${answer}, 2)`;
const byAnswer = `if(${answer} = 'North', case_name, 2)`;

it.each([
	[
		"a row-dependent answer with a local value",
		byName,
		"short",
		true,
		"web-apps",
	],
	[
		"a row-dependent answer in Details with a local value",
		byName,
		"long",
		true,
		"web-apps",
	],
	[
		"a folded range containing the test value",
		`if(2 >= 1 and 2 <= 3, ${answer}, 2)`,
		"short",
		true,
		"web-apps",
	],
	[
		"a folded range excluding the test value",
		`if(2 >= 1 and 2 < 2, ${answer}, 2)`,
		"short",
		true,
		null,
	],
	[
		"a folded choice with a match",
		`if(2 = 1 or 2 = 2, ${answer}, 2)`,
		"short",
		true,
		"web-apps",
	],
	[
		"a folded choice without a match",
		`if(2 = 1 or 2 = 3, ${answer}, 2)`,
		"short",
		true,
		null,
	],
	[
		"a folded blank test on empty text",
		`if(string('') = '', ${answer}, 2)`,
		"short",
		true,
		"web-apps",
	],
	[
		"a folded blank test on nonempty text",
		`if(string('a') = '', ${answer}, 2)`,
		"short",
		true,
		null,
	],
	[
		"a guard that needs an answer on every row",
		byAnswer,
		"short",
		true,
		"web-apps",
	],
	[
		"a fixed guard that always picks the answer",
		`if(1 = 1, ${answer}, 2)`,
		"short",
		true,
		"web-apps",
	],
	["Results without a local value", byName, "short", false, "web-apps"],
	["Details without a local value", byName, "long", false, "web-apps"],
] as const)(
	"offers only platforms that can show a standalone Search column for %s",
	async (_, result, screen, hasLocal, runsOnlyOn) => {
		const base = retainedBase("hq-search");
		const input = laneInputOf(base);
		if (!base.source.body || !base.application.body)
			throw new Error("Missing retained Search responses.");
		const source = JSON.parse(base.source.body) as AppJson;
		const resource = JSON.parse(base.application.body) as {
			modules: unknown[];
		};
		// The full base has single-date prompts that require Web Apps on
		// their own. Keep only Clients and Village in every control.
		const attachments = source._attachments as Record<string, unknown>;
		for (const menu of source.modules.splice(1))
			for (const form of menu.forms as { unique_id: string }[])
				delete attachments[`${form.unique_id}.xml`];
		resource.modules.splice(1);
		const clients = source.modules[0];
		const fields = clients.search_config.properties as { name: string }[];
		clients.search_config.properties = fields.filter(
			(prompt) => prompt.name === "village",
		);
		clients.search_config.default_properties = [];
		delete clients.case_details.short.filter;
		source.cloudcare_enabled = true;
		const [stored] = clients.case_details.short.columns.splice(1, 1);
		clients.case_details[screen].columns.push({
			...stored,
			field: hasLocal
				? `if(count(current()/../../results) > 0, ${result}, case_name)`
				: result,
		});
		const reading = await readForLane({
			...input,
			source: { ...input.source, body: JSON.stringify(source) },
			application: { ...base.application, body: JSON.stringify(resource) },
			declaration: { runsOnlyOn, splitDatetime: false },
		});
		if (reading.kind !== "read")
			throw new Error(
				JSON.stringify(
					"findings" in reading
						? reading.findings
						: "offered" in reading
							? reading.offered
							: reading.kind,
				),
			);
		if (runsOnlyOn)
			expect(new Set(reading.offered.map((one) => one.runsOnlyOn))).toEqual(
				new Set(["web-apps"]),
			);
		const { doc } = reading;
		const list = doc.modules[doc.moduleOrder[0]].caseListConfig;
		const column = list?.columns.find((one) => one.kind === "calculated");
		const village = list?.searchInputs.find(
			(field) => field.name === "village",
		);
		if (column?.kind !== "calculated" || !village)
			throw new Error("Missing Search field or calculated column.");
		expect(column.notOnList === true).toBe(screen === "long");
		expect(column.searchResultCalculation?.searchOnly === true).toBe(!hasLocal);
		expect(column.expression).toMatchObject({
			kind: "term",
			term: hasLocal
				? { kind: "prop", property: "case_name" }
				: { kind: "literal", value: "" },
		});
		const expression = column.searchResultCalculation?.expression;
		if (expression?.kind !== "if") throw new Error("Missing Results choice.");
		expect(expression.else).toMatchObject({ term: { value: 2 } });
		const prompts: string[] = [];
		const read = result === byAnswer ? expression.cond : expression.then;
		walkExpressionTerms(read, (term) => {
			if (term.kind === "input") prompts.push(term.searchInputUuid);
		});
		expect(prompts).toEqual([village.uuid]);
	},
	180_000,
);

it.each([
	"if(case_name = 'Ada', 2, case_name = 'Bo')",
	"if(case_name = 'Ada', '1 2', 'pending')",
])(
	"keeps a typed refusal when the chosen value cannot supply a distance in %s",
	async (field) => {
		const reading = await readColumns([field], undefined, "distance");
		if (reading.kind !== "account") throw new Error(reading.kind);
		expect(reading.findings).toMatchObject([
			{
				code: "menus-and-case-lists/distance-on-a-calculation-without-coordinates",
				standing: "fix-in-hq",
				detail: { reason: "validator:CASE_LIST_DISTANCE_NEEDS_LOCATION" },
			},
		]);
	},
	120_000,
);

it("keeps a distance order when the calculation can give only coordinates or a blank", async () => {
	const field = "if(case_name = 'Ada', '1 2', '')";
	const reading = await readColumns([field], undefined, "distance");
	if (reading.kind !== "read")
		throw new Error(
			JSON.stringify("findings" in reading ? reading.findings : reading.kind),
		);
	expect(reading.declaration.runsOnlyOn).toBe("android");
	const list = reading.doc.modules[reading.doc.moduleOrder[0]].caseListConfig;
	expect(
		list?.columns.find(({ header }) => header === "Result 1"),
	).toMatchObject({
		kind: "calculated",
		sort: { comparator: "distance" },
	});
	const app = expandDoc(reading.doc) as unknown as AppJson;
	const printed = app.modules[0].case_details.short;
	const position = printed.columns.findIndex((column) =>
		sameXPathText(String(column.field), field),
	);
	expect(printed.columns[position]).toMatchObject({
		header: { en: "Result 1" },
	});
	expect(printed.sort_elements).toContainEqual(
		expect.objectContaining({
			field: `_cc_calculated_${position}`,
			type: "distance",
		}),
	);
}, 120_000);

it("converts the actual selection to a number in a displayed calculation", async () => {
	const reading = await readColumns([
		"if(case_name = 'Ada', 2, 'pending') + 1",
		"coalesce(outcome_note, 7) * 2",
	]);
	if (reading.kind !== "read")
		throw new Error(
			JSON.stringify("findings" in reading ? reading.findings : reading.kind),
		);
	const menu = reading.doc.modules[reading.doc.moduleOrder[0]];
	const columns = menu.caseListConfig?.columns;
	const result = columns?.find((column) => column.header === "Result 1");
	expect(result).toHaveProperty("expression.left.then.term.value", 2);
	expect(result).toMatchObject({
		kind: "calculated",
		expression: {
			kind: "arith",
			op: "+",
			left: {
				kind: "if",
				else: { term: { value: "pending" } },
			},
			right: { term: { value: 1 } },
		},
	});
	expect(columns?.find((column) => column.header === "Result 2")).toMatchObject(
		{
			expression: { kind: "arith", op: "*", left: { kind: "coalesce" } },
		},
	);
}, 120_000);
