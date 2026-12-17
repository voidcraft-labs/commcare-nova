import { freeze } from "immer";
import { expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	addFixtureField,
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import {
	availableLookupContext,
	DESTINATIONS_LOOKUP,
} from "@/lib/__tests__/lookupFixtures";
import { mistypedAsSettled } from "@/lib/__tests__/mistypedAsSettled";
import {
	LOOKUP_CONTEXT_UNAVAILABLE,
	lookupTypeIndex,
} from "@/lib/doc/lookupReferences";
import { openingDayWriteNeedsMark } from "../../caseWriteMark";
import {
	formField,
	literal,
	matchAll,
	prop,
	tableLookup,
	term,
} from "../builders";
import * as contexts from "../context";
import {
	inferExpressionTypes,
	openingDayAnswerFacts,
	openingDayPropertyWriters,
} from "../inference";
import { EMPTY_LOOKUP_TYPES } from "../lookupTypes";

const { tableId, valueColumnId, definition } = DESTINATIONS_LOOKUP;
const answer = (index: number) => testUuid(`day-copy-${index}`);

function columns(dataType: "date" | "text") {
	return [
		{
			...definition,
			columns: definition.columns.map((column) => ({ ...column, dataType })),
		},
	];
}

function visits(count: number) {
	const forms = Array.from({ length: count }, (_, index) => {
		const source = testUuid(`day-source-${index}`);
		return {
			name: `Visit ${index}`,
			type: "survey" as const,
			fields: [
				f({
					uuid: source,
					id: "source",
					kind: "hidden",
					default_value: tableLookup(tableId, valueColumnId, matchAll()),
				}),
				f({
					uuid: answer(index),
					id: "day",
					kind: "hidden",
					calculate: term(formField(source)),
				}),
			],
		};
	});
	return buildDoc({ modules: [{ name: "Visits", forms }] });
}

it.each([2, 12])(
	"shares one inference per immutable column snapshot across %i forms",
	(count) => {
		const doc = visits(count);
		const ordinary = inferExpressionTypes(doc);
		const dates = freeze(columns("date"), true);
		const texts = freeze(columns("text"), true);
		const unavailable = lookupTypeIndex(LOOKUP_CONTEXT_UNAVAILABLE);
		expect(unavailable).toBe(EMPTY_LOOKUP_TYPES);
		expect(lookupTypeIndex(availableLookupContext([]))).toBe(unavailable);
		const runs = vi.spyOn(contexts, "inferenceFieldContext");
		try {
			for (let index = 0; index < count; index += 1) {
				// Deliberately rebuild the wrappers around the same definitions.
				for (const [definitions, type] of [
					[dates, "date"],
					[texts, "text"],
				] as const) {
					const tables = lookupTypeIndex(availableLookupContext(definitions));
					const facts = openingDayAnswerFacts(doc, tables);
					expect(facts.submittedOutputs?.get(answer(index))).toMatchObject([
						{ type, blank: false },
					]);
				}
				const missing = openingDayAnswerFacts(doc, unavailable);
				expect(missing.submittedOutputs).toBe(ordinary.submittedOutputs);
				expect(ordinary.hiddenTypes.has(answer(index))).toBe(false);
			}
			expect(runs).toHaveBeenCalledTimes(2);
			expect(inferExpressionTypes(doc)).toBe(ordinary);
		} finally {
			runs.mockRestore();
		}
	},
);

it("keeps a snapshot when open definitions or a caller's map change", () => {
	const doc = visits(1);
	const definitions = columns("date");
	const context = availableLookupContext(definitions);
	const dates = lookupTypeIndex(context);
	const caller = Object.freeze(new Map(dates));
	expect(openingDayAnswerFacts(doc, caller).hiddenTypes.get(answer(0))).toBe(
		"date",
	);
	definitions[0].columns[0].dataType = "text";
	const texts = lookupTypeIndex(context).get(tableId);
	if (!texts) throw new Error("Missing table");
	// Freezing a Map leaves its entries writable.
	caller.set(tableId, texts);
	expect(openingDayAnswerFacts(doc, caller).hiddenTypes.get(answer(0))).toBe(
		"text",
	);
	expect(openingDayAnswerFacts(doc, dates).hiddenTypes.get(answer(0))).toBe(
		"date",
	);
});

it("reads the latest source on an open document without replacing a settled answer", () => {
	const doc = visits(1);
	const dates = lookupTypeIndex(availableLookupContext(columns("date")));
	const saved = openingDayAnswerFacts(doc, dates);
	const open = mistypedAsSettled(structuredClone(doc));
	const read = () =>
		openingDayAnswerFacts(open, dates).hiddenTypes.get(answer(0));
	expect(read()).toBe("date");
	const uuid = testUuid("day-source-0");
	open.fields[uuid] = {
		uuid,
		id: "source",
		kind: "hidden",
		default_value: term(literal("Monday")),
	};
	expect(read()).toBe("text");
	expect(openingDayAnswerFacts(doc, dates)).toBe(saved);
	expect(saved.hiddenTypes.get(answer(0))).toBe("date");
});

function visitWithStamp() {
	const save = testUuid("save-visit");
	const follow = testUuid("follow-visit");
	const stamp = testUuid("answer-from-stamp");
	const doc = buildDoc(
		{
			caseTypes: [{ name: "visit", properties: [] }],
			modules: [
				{
					name: "Visits",
					caseType: "visit",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{ uuid: save, name: "Record", type: "followup" },
						{
							uuid: follow,
							name: "Follow up",
							type: "followup",
							fields: [
								f({
									uuid: stamp,
									id: "stamp",
									kind: "hidden",
									calculate: term({
										kind: "form-case",
										caseType: "visit",
										property: "stamp",
									}),
								}),
							],
						},
					],
				},
			],
		},
		(draft) => {
			draft.forms[save].caseOperations = [
				{
					uuid: testUuid("write-stamp"),
					id: "save",
					action: "own",
					writes: [
						{
							property: "stamp",
							value: tableLookup(tableId, valueColumnId, matchAll()),
						},
					],
				},
			];
			draft.forms[follow].caseOperations = [
				{
					uuid: testUuid("copy-stamp"),
					id: "copy",
					action: "own",
					writes: [
						{ property: "copy", value: term(prop("visit", "stamp")) },
						{ property: "date_opened", value: term(formField(stamp)) },
					],
				},
			];
		},
	);
	return { doc, follow, stamp };
}

it("types a lookup saved by an operation and read by another form under each column snapshot", () => {
	const { doc, stamp } = visitWithStamp();
	const ordinary = inferExpressionTypes(doc);
	const writers = openingDayPropertyWriters(doc);
	expect(writers.map((source) => source.property)).toEqual(["stamp", "copy"]);
	for (const type of ["date", "text"] as const) {
		const tables = lookupTypeIndex(availableLookupContext(columns(type)));
		const facts = openingDayAnswerFacts(doc, tables);
		const properties = facts.caseTypes.find(
			({ name }) => name === "visit",
		)?.properties;
		for (const name of ["stamp", "copy"])
			expect(properties?.find((p) => p.name === name)?.data_type).toBe(type);
		expect(facts.submittedOutputs?.get(stamp)).toMatchObject([{ type }]);
		expect(openingDayPropertyWriters(doc)).toBe(writers);
	}
	expect(openingDayAnswerFacts(doc, EMPTY_LOOKUP_TYPES).caseTypes).toBe(
		ordinary.caseTypes,
	);
	expect(
		ordinary.caseTypes[0].properties.find((p) => p.name === "stamp")?.data_type,
	).toBeUndefined();
});

function loadedStamp(answerType?: "untyped" | "datetime") {
	const { doc, follow, stamp } = visitWithStamp();
	const loaded = editDoc(doc, (draft) => {
		draft.fields[stamp] = {
			kind: "hidden",
			uuid: stamp,
			id: "stamp",
			...(answerType && { answerType }),
		};
		draft.forms[follow].openingAssignments = [
			{
				uuid: testUuid("load-stamp"),
				field: stamp,
				source: { kind: "own" },
				property: "stamp",
			},
		];
	});
	const operation = loaded.forms[follow].caseOperations?.[0];
	const write = operation?.writes?.find(
		(row) => row.property === "date_opened",
	);
	if (!operation || !write) throw new Error("Missing the opening date.");
	return { loaded, stamp, follow, operation, write };
}

it.each([undefined, "untyped"] as const)(
	"judges the column loaded into a Hidden Value with a %s bind",
	(bind) => {
		const { loaded, stamp, follow, operation, write } = loadedStamp(bind);
		const ordinary = inferExpressionTypes(loaded);
		for (const type of ["text", "date"] as const) {
			const tables = lookupTypeIndex(availableLookupContext(columns(type)));
			const facts = openingDayAnswerFacts(loaded, tables);
			expect(facts.submittedOutputs?.get(stamp)).toMatchObject([
				{ type, blank: false },
			]);
			expect(
				openingDayWriteNeedsMark(loaded, follow, operation, write, tables),
			).toBe(type === "text");
		}
		expect(inferExpressionTypes(loaded)).toBe(ordinary);
	},
);

it("casts a loaded day through an explicit timestamp bind without trusting arbitrary text", () => {
	const { loaded, stamp, follow, operation, write } = loadedStamp("datetime");
	const tables = lookupTypeIndex(availableLookupContext(columns("date")));
	const facts = openingDayAnswerFacts(loaded, tables);
	expect(facts.submittedOutputs?.get(stamp)).toMatchObject([
		{ type: "datetime", held: "date", clockLost: false },
	]);
	expect(
		openingDayWriteNeedsMark(loaded, follow, operation, write, tables),
	).toBe(false);
	const text = lookupTypeIndex(availableLookupContext(columns("text")));
	expect(openingDayWriteNeedsMark(loaded, follow, operation, write, text)).toBe(
		true,
	);
});

it("keeps the earlier default for a capture and the late case value for a calculation", () => {
	const { loaded, stamp, follow } = loadedStamp("untyped");
	const capture = testUuid("capture-stamp");
	const copy = testUuid("copy-loaded-stamp");
	const doc = editDoc(loaded, (draft) => {
		const field = draft.fields[stamp];
		if (field.kind !== "hidden") throw new Error("Missing Hidden Value.");
		field.default_value = term(literal("earlier"));
		addFixtureField(draft, follow, {
			kind: "hidden",
			uuid: capture,
			id: "earlier",
			default_value: term(formField(stamp)),
		});
		addFixtureField(draft, follow, {
			kind: "hidden",
			uuid: copy,
			id: "later",
			calculate: term(formField(stamp)),
		});
	});
	const tables = lookupTypeIndex(availableLookupContext(columns("date")));
	const before = editDoc(doc, (draft) => {
		draft.fieldOrder[follow] = [capture, stamp, copy];
	});
	for (const candidate of [doc, before]) {
		const { submittedOutputs } = openingDayAnswerFacts(candidate, tables);
		expect(submittedOutputs?.get(capture)).toMatchObject([
			candidate === doc
				? { type: "text", blank: false }
				: { type: undefined, blank: true },
		]);
		expect(submittedOutputs?.get(stamp)).toMatchObject([
			{ type: "date", blank: false },
		]);
		expect(submittedOutputs?.get(copy)).toMatchObject([
			{ type: "date", blank: false },
		]);
	}
});

it("keeps peer writers and linked destinations for each distinct entry without running inference", () => {
	const form = testUuid("stamp-form");
	const shared = testUuid("stamp-shared");
	const selection = testUuid("stamp-selection");
	const operation = testUuid("stamp-operation");
	const value = tableLookup(tableId, valueColumnId, matchAll());
	const doc = buildDoc(
		{
			caseTypes: [
				{ name: "patient", properties: [] },
				{ name: "visit", parent_type: "patient", properties: [] },
				{ name: "review", parent_type: "patient", properties: [] },
			],
			modules: [
				{ caseType: "review", uuid: shared },
				{ caseType: "visit", uuid: form },
			].map(({ caseType, uuid }) => ({
				name: caseType,
				caseType,
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [{ uuid, name: "Save", type: "followup" as const }],
			})),
		},
		(draft) => {
			const [reviews, visits] = draft.moduleOrder;
			draft.modules[visits].heldKind = "advanced";
			draft.modules[reviews].heldKind = "advanced";
			draft.forms[form].caseSelections = [
				{
					uuid: selection,
					name: "Visit",
					tag: "destination",
					caseType: "visit",
					source: { kind: "choose", module: visits },
				},
			];
			draft.forms[form].caseOperations = [
				{
					uuid: operation,
					id: "save",
					action: "own",
					name: term(literal("Visit")),
					writes: [
						{ property: "stamp", value },
						{ property: "stamp", via: [{ identifier: "parent" }], value },
					],
				},
			];
			draft.forms[shared].shadowOf = {
				form,
				selections: [
					{
						kind: "replace",
						selection,
						caseType: "review",
						source: { kind: "choose", module: reviews },
					},
				],
			};
		},
	);
	const runs = vi.spyOn(contexts, "inferenceFieldContext");
	try {
		const writers = openingDayPropertyWriters(doc);
		const base = { form, operation, property: "stamp", value };
		const parent = {
			...base,
			caseType: "patient",
			via: [{ identifier: "parent" }],
		};
		expect(writers).toEqual([
			{ ...base, entry: form, caseType: "visit" },
			{ ...parent, entry: form },
			{ ...base, entry: shared, caseType: "review" },
			{ ...parent, entry: shared },
		]);
		const changed = editDoc(doc, (draft) => {
			delete draft.forms[form].caseOperations;
		});
		expect(openingDayPropertyWriters(changed)).toEqual([]);
		expect(openingDayPropertyWriters(doc)).toBe(writers);
		expect(runs).not.toHaveBeenCalled();
	} finally {
		runs.mockRestore();
	}
});
