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
import { lookupColumnIdSchema } from "@/lib/domain/lookupIds";
import { proseText } from "@/lib/domain/prose";
import {
	openingDayHasInvalidSource,
	openingDayWriteNeedsMark,
} from "../../caseWriteMark";
import {
	dateCoerce,
	eq,
	formatDate,
	formField,
	ifExpr,
	isBlank,
	literal,
	matchAll,
	now,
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
import type { Expression } from "../types";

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

function startedStamp(
	value: Expression,
	answerType: "date" | "datetime" | undefined,
	copied: boolean,
) {
	const { doc, follow, stamp } = visitWithStamp();
	const input = testUuid("earlier-day");
	const started = editDoc(doc, (draft) => {
		if (copied) {
			addFixtureField(draft, follow, {
				uuid: input,
				id: "input",
				kind: "hidden",
				default_value: value,
			});
			draft.fieldOrder[follow] = [input, stamp];
		}
		draft.fields[stamp] = {
			kind: "hidden",
			uuid: stamp,
			id: "stamp",
			...(answerType && { answerType }),
			default_value: copied ? term(formField(input)) : value,
		};
	});
	const operation = started.forms[follow].caseOperations?.[0];
	const write = operation?.writes?.find(
		(row) => row.property === "date_opened",
	);
	if (!operation || !write) throw new Error("Missing the opening date.");
	return (type: "text" | "date") => {
		const tables = lookupTypeIndex(availableLookupContext(columns(type)));
		const facts = openingDayAnswerFacts(started, tables);
		return {
			outputs: facts.submittedOutputs?.get(stamp),
			needsMark: openingDayWriteNeedsMark(
				started,
				follow,
				operation,
				write,
				tables,
			),
		};
	};
}

it.each([false, true])(
	"checks the column before casting a starting value to a day or timestamp (copied %s)",
	(copied) => {
		const value = tableLookup(tableId, valueColumnId, matchAll());
		for (const bind of ["date", "datetime", undefined] as const) {
			const check = startedStamp(value, bind, copied);
			expect(check("text")).toMatchObject({
				needsMark: true,
				outputs: [{ type: "text", held: "string", blank: false }],
			});
			expect(check("date")).toMatchObject({
				needsMark: false,
				outputs: [{ type: bind ?? "date", blank: false, clockLost: false }],
			});
		}
	},
);

it.each([false, true])(
	"checks every result of a temporal start and keeps proven day conversions (copied %s)",
	(copied) => {
		const value = tableLookup(tableId, valueColumnId, matchAll());
		const supplied = eq(value, literal("yes"));
		const day = formatDate(dateCoerce(value), "iso");
		const mixed = ifExpr(supplied, day, value);
		expect(startedStamp(mixed, "date", copied)("text").needsMark).toBe(true);
		const proven = ifExpr(supplied, day, term(literal("2026-01-15")));
		for (const bind of ["date", "datetime"] as const)
			expect(startedStamp(proven, bind, copied)("text").needsMark).toBe(false);
	},
);

it.each(["2026-02-30", "2026-01-15T10:00.5", "2026-01-15 10:00:00"])(
	"checks the calendar and clock of a starting literal (%s)",
	(text) => {
		const supplied = isBlank(tableLookup(tableId, valueColumnId, matchAll()));
		const answer = ifExpr(supplied, term(literal(text)), term(literal("")));
		expect(startedStamp(answer, "datetime", false)("date").needsMark).toBe(
			true,
		);
		expect(startedStamp(answer, "date", true)("date").needsMark).toBe(true);
	},
);

it("distinguishes a native clock from timestamp text and a copy that lost its clock", () => {
	const value = tableLookup(tableId, valueColumnId, matchAll());
	const supplied = eq(value, literal("yes"));
	const instant = term(literal("2026-01-15T10:00:00.000+00:00"));
	const asText = ifExpr(supplied, instant, term(literal("")));
	expect(startedStamp(asText, "date", false)("text").needsMark).toBe(true);
	expect(startedStamp(asText, "datetime", false)("text").needsMark).toBe(false);
	const native = ifExpr(supplied, now(), term(literal("")));
	expect(startedStamp(native, "date", false)("text").needsMark).toBe(false);
	const rounded = startedStamp(native, "datetime", true)("text");
	expect(rounded.outputs).toContainEqual(
		expect.objectContaining({ blank: false, clockLost: true }),
	);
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

it.each(["direct", "earlier copy", "still blank"] as const)(
	"checks a timestamp start before a valid case load replaces it (%s)",
	(source) => {
		const { loaded, stamp, follow } = loadedStamp("datetime");
		const first = testUuid("first-stamp");
		const start = tableLookup(
			tableId,
			DESTINATIONS_LOOKUP.labelColumnId,
			matchAll(),
		);
		const doc = editDoc(loaded, (draft) => {
			const field = draft.fields[stamp];
			if (field.kind !== "hidden") throw new Error("Missing Hidden Value.");
			if (source === "direct") {
				field.default_value = start;
				return;
			}
			addFixtureField(draft, follow, {
				kind: "hidden",
				uuid: first,
				id: "earlier",
				default_value: start,
			});
			if (source === "earlier copy") draft.fieldOrder[follow] = [first, stamp];
			field.default_value = term(formField(first));
		});
		// Only the first lookup changes. The separate column that supplies
		// the case's stamp remains a Date across the hand-back.
		for (const initial of ["date", "text"] as const) {
			const tables = lookupTypeIndex(
				availableLookupContext([
					{
						...definition,
						columns: definition.columns.map((column) => ({
							...column,
							dataType:
								column.id === valueColumnId ? ("date" as const) : initial,
						})),
					},
				]),
			);
			const facts = openingDayAnswerFacts(doc, tables);
			expect([...facts.invalidStartingCasts.values()]).toEqual(
				initial === "text" && source !== "still blank" ? [stamp] : [],
			);
			expect(facts.submittedOutputs?.get(stamp)).toMatchObject([
				{ type: "datetime", held: "date", blank: false, clockLost: false },
			]);
		}
		expect(
			openingDayAnswerFacts(doc, EMPTY_LOOKUP_TYPES).invalidStartingCasts.size,
		).toBe(0);
	},
);

it("checks a load even when the final calculation supplies an intact clock", () => {
	const { loaded, stamp } = loadedStamp("datetime");
	const doc = editDoc(loaded, (draft) => {
		const field = draft.fields[stamp];
		if (field.kind !== "hidden") throw new Error("Missing Hidden Value.");
		field.calculate = now();
	});
	for (const type of ["date", "text"] as const) {
		const tables = lookupTypeIndex(availableLookupContext(columns(type)));
		const facts = openingDayAnswerFacts(doc, tables);
		expect([...facts.invalidStartingCasts.values()]).toEqual(
			type === "text" ? [stamp] : [],
		);
		expect(facts.submittedOutputs?.get(stamp)).toMatchObject([
			{ type: "datetime", held: "date", blank: false, clockLost: false },
		]);
	}
});

it.each([false, true])(
	"keeps an old failed load distinct from a newly invalid start on the same clock (copied %s)",
	(copied) => {
		const { loaded, stamp, follow, write } = loadedStamp("datetime");
		const doc = editDoc(loaded, (draft) => {
			const field = draft.fields[stamp];
			if (field.kind !== "hidden") throw new Error("Missing Hidden Value.");
			field.calculate = now();
			const start = tableLookup(
				tableId,
				DESTINATIONS_LOOKUP.labelColumnId,
				matchAll(),
			);
			if (!copied) {
				field.default_value = start;
				return;
			}
			const input = testUuid("start-before-load");
			addFixtureField(draft, follow, {
				kind: "hidden",
				uuid: input,
				id: "earlier",
				default_value: start,
			});
			draft.fieldOrder[follow] = [input, stamp];
			field.default_value = term(formField(input));
		});
		// The saved case property already supplies Text. Only the column
		// used for the earlier default changes from Date to Text.
		const startingTables = lookupTypeIndex(
			availableLookupContext([
				{
					...definition,
					columns: definition.columns.map((column) => ({
						...column,
						dataType:
							column.id === valueColumnId
								? ("text" as const)
								: ("date" as const),
					})),
				},
			]),
		);
		const changedTables = lookupTypeIndex(
			availableLookupContext(columns("text")),
		);
		const before = openingDayAnswerFacts(doc, startingTables);
		const after = openingDayAnswerFacts(doc, changedTables);
		expect([...before.invalidStartingCasts.values()]).toEqual([stamp]);
		expect([...after.invalidStartingCasts.values()]).toEqual([stamp, stamp]);
		for (const key of before.invalidStartingCasts.keys())
			expect(after.invalidStartingCasts.get(key)).toBe(stamp);
		for (const facts of [before, after])
			expect(facts.submittedOutputs?.get(stamp)).toMatchObject([
				{ type: "datetime", held: "date", blank: false, clockLost: false },
			]);
		expect(
			openingDayHasInvalidSource(
				doc,
				write.value,
				changedTables,
				startingTables,
			),
		).toBe(true);
		expect(
			openingDayHasInvalidSource(
				doc,
				write.value,
				startingTables,
				changedTables,
			),
		).toBe(false);
	},
);

const conditionColumnId = lookupColumnIdSchema.parse(
	"01912d68-783e-7000-8000-00000000c003",
);

function branchTables(
	day: "date" | "time" | "text",
	condition: "date" | "text",
) {
	return lookupTypeIndex(
		availableLookupContext([
			{
				...definition,
				columns: [
					...definition.columns.map((column) =>
						column.id === valueColumnId ? column : { ...column, dataType: day },
					),
					{
						id: conditionColumnId,
						wireName: "check",
						label: "Check",
						dataType: condition,
					},
				],
			},
		]),
	);
}

it.each([
	{ kind: "date", source: "default" },
	{ kind: "datetime", source: "default" },
	{ kind: "date", source: "case load" },
	{ kind: "datetime", source: "case load" },
] as const)(
	"checks a visible $kind question supplying Date opened through a $source",
	({ kind, source }) => {
		const { doc, follow, stamp } = visitWithStamp();
		const started = editDoc(doc, (draft) => {
			draft.fields[stamp] = {
				kind,
				uuid: stamp,
				id: "stamp",
				label: proseText("Visit date"),
				...(source === "default" && {
					default_value: tableLookup(tableId, valueColumnId, matchAll()),
				}),
			};
			if (source === "case load")
				draft.forms[follow].openingAssignments = [
					{
						uuid: testUuid("load-visit-date"),
						field: stamp,
						source: { kind: "own" },
						property: "stamp",
					},
				];
		});
		const write = started.forms[follow].caseOperations?.[0]?.writes?.find(
			(row) => row.property === "date_opened",
		);
		if (!write) throw new Error("Missing the opening date.");
		const dates = lookupTypeIndex(availableLookupContext(columns("date")));
		const texts = lookupTypeIndex(availableLookupContext(columns("text")));
		const unchanged = lookupTypeIndex(availableLookupContext(columns("text")));
		expect(openingDayHasInvalidSource(started, write.value, dates)).toBe(false);
		expect(openingDayHasInvalidSource(started, write.value, texts, dates)).toBe(
			true,
		);
		expect(
			openingDayHasInvalidSource(started, write.value, unchanged, texts),
		).toBe(false);
		expect(openingDayHasInvalidSource(started, write.value, dates, texts)).toBe(
			false,
		);
	},
);

it.each(["later", "none", "earlier"] as const)(
	"reads the visible answer available when the Date question starts (%s default)",
	(order) => {
		const { doc, follow, stamp } = visitWithStamp();
		const input = testUuid("visible-note");
		const started = editDoc(doc, (draft) => {
			const lookup = tableLookup(tableId, valueColumnId, matchAll());
			addFixtureField(draft, follow, {
				kind: "text",
				uuid: input,
				id: "note",
				label: proseText("Visit note"),
				...(order !== "none" && { default_value: lookup }),
			});
			draft.fieldOrder[follow] =
				order === "earlier" ? [input, stamp] : [stamp, input];
			draft.fields[stamp] = {
				kind: "date",
				uuid: stamp,
				id: "stamp",
				label: proseText("Visit date"),
				default_value: ifExpr(
					isBlank(tableLookup(tableId, conditionColumnId, matchAll())),
					term(literal("")),
					term(formField(input)),
				),
			};
		});
		const tables = branchTables("text", "text");
		const value = term(formField(stamp));
		expect(openingDayHasInvalidSource(started, value, tables)).toBe(
			order === "earlier",
		);
		expect(
			openingDayAnswerFacts(started, tables).submittedOutputs?.has(stamp),
		).toBe(false);
	},
);

it.each([
	{ via: "direct", later: false },
	{ via: "text", later: false },
	{ via: "hidden", later: false },
	{ via: "calculate", later: false },
	{ via: "calculate", later: true },
	{ via: "direct", later: true },
	{ via: "text", later: true },
] as const)(
	"checks a Date start copied from visible Text ($via, later source $later)",
	({ via, later }) => {
		const { doc, follow, stamp } = visitWithStamp();
		const input = testUuid("visit-text-input");
		const copy = testUuid("visit-text-copy");
		const started = editDoc(doc, (draft) => {
			addFixtureField(draft, follow, {
				kind: "text",
				uuid: input,
				id: "input",
				label: proseText("Visit note"),
				default_value: tableLookup(tableId, valueColumnId, matchAll()),
			});
			if (via !== "direct")
				addFixtureField(draft, follow, {
					uuid: copy,
					id: "copied_note",
					...(via === "calculate"
						? { calculate: term(formField(input)) }
						: { default_value: term(formField(input)) }),
					...(via === "text"
						? ({ kind: "text", label: proseText("Copied note") } as const)
						: ({ kind: "hidden", answerType: "untyped" } as const)),
				});
			draft.fields[stamp] = {
				kind: "date",
				uuid: stamp,
				id: "stamp",
				label: proseText("Visit date"),
				default_value: term(formField(via === "direct" ? input : copy)),
			};
			// A copy made before the source runs stays blank, even if the
			// source has a value by the time the Date question starts.
			const order = via === "direct" ? [stamp] : [copy, stamp];
			// A calculation, in contrast, runs when its source changes.
			// Give the source a position on either side of the Date start.
			order.splice(
				via === "calculate" ? (later ? 2 : 1) : later ? 1 : 0,
				0,
				input,
			);
			draft.fieldOrder[follow] = order;
		});
		const write = started.forms[follow].caseOperations?.[0]?.writes?.find(
			(row) => row.property === "date_opened",
		);
		if (!write) throw new Error("Missing the opening date.");
		const dates = lookupTypeIndex(availableLookupContext(columns("date")));
		const texts = lookupTypeIndex(availableLookupContext(columns("text")));
		expect(openingDayHasInvalidSource(started, write.value, dates)).toBe(false);
		expect(openingDayHasInvalidSource(started, write.value, texts)).toBe(
			!later,
		);
		expect(openingDayHasInvalidSource(started, write.value, texts, dates)).toBe(
			!later,
		);
		expect(openingDayHasInvalidSource(started, write.value, dates, texts)).toBe(
			false,
		);
		for (const tables of [dates, texts]) {
			const { submittedOutputs } = openingDayAnswerFacts(started, tables);
			expect(submittedOutputs?.has(input)).toBe(false);
			expect(submittedOutputs?.has(stamp)).toBe(false);
			if (via === "calculate")
				expect(
					submittedOutputs?.get(copy)?.map((result) => result.type),
				).toEqual(["text"]);
			else if (via !== "direct")
				expect(submittedOutputs?.has(copy)).toBe(via === "hidden");
		}
	},
);

it("checks the visible Date copied into a Hidden Value while ignoring a changed condition", () => {
	const { doc, follow, stamp } = visitWithStamp();
	const day = testUuid("visible-visit-date");
	const started = editDoc(doc, (draft) => {
		addFixtureField(draft, follow, {
			kind: "date",
			uuid: day,
			id: "visit_day",
			label: proseText("Visit date"),
			default_value: ifExpr(
				isBlank(tableLookup(tableId, conditionColumnId, matchAll())),
				term(literal("")),
				tableLookup(tableId, DESTINATIONS_LOOKUP.labelColumnId, matchAll()),
			),
		});
		draft.fieldOrder[follow] = [day, stamp];
		draft.fields[stamp] = {
			kind: "hidden",
			uuid: stamp,
			id: "stamp",
			calculate: term(formField(day)),
		};
	});
	const write = started.forms[follow].caseOperations?.[0]?.writes?.find(
		(row) => row.property === "date_opened",
	);
	if (!write) throw new Error("Missing the opening date.");
	const before = branchTables("date", "date");
	const changed = branchTables("text", "date");
	const conditionOnly = branchTables("date", "text");
	expect(openingDayHasInvalidSource(started, write.value, before)).toBe(false);
	expect(
		openingDayHasInvalidSource(started, write.value, changed, before),
	).toBe(true);
	expect(
		openingDayHasInvalidSource(started, write.value, conditionOnly, before),
	).toBe(false);
});

it.each([
	{ textFirst: true, relay: false },
	{ textFirst: false, relay: false },
	{ textFirst: true, relay: true },
	{ textFirst: false, relay: true },
	{ textFirst: true, relay: "date" },
	{ textFirst: false, relay: "datetime" },
] as const)(
	"detects a second failed branch of a copied start before a clock replaces it (Text first $textFirst, relay $relay)",
	({ textFirst, relay }) => {
		const { doc, follow, stamp } = visitWithStamp();
		const input = testUuid("conditional-day");
		const copy = testUuid("conditional-copy");
		const condition = isBlank(
			tableLookup(tableId, conditionColumnId, matchAll()),
		);
		const text = tableLookup(tableId, valueColumnId, matchAll());
		const day = tableLookup(
			tableId,
			DESTINATIONS_LOOKUP.labelColumnId,
			matchAll(),
		);
		const started = editDoc(doc, (draft) => {
			addFixtureField(draft, follow, {
				kind: "hidden",
				uuid: input,
				id: "input",
				default_value: textFirst
					? ifExpr(condition, text, day)
					: ifExpr(condition, day, text),
			});
			if (relay)
				addFixtureField(draft, follow, {
					kind: "hidden",
					uuid: copy,
					id: "relay",
					...(relay === true
						? {
								answerType: "untyped" as const,
								default_value: term(formField(input)),
							}
						: { answerType: relay, calculate: term(formField(input)) }),
				});
			draft.fieldOrder[follow] = relay ? [input, copy, stamp] : [input, stamp];
			draft.fields[stamp] = {
				kind: "hidden",
				uuid: stamp,
				id: "stamp",
				answerType: "datetime",
				default_value: term(formField(relay ? copy : input)),
				calculate: now(),
			};
		});
		const write = started.forms[follow].caseOperations?.[0]?.writes?.find(
			(row) => row.property === "date_opened",
		);
		if (!write) throw new Error("Missing the opening date.");
		const starting = branchTables("date", "date");
		const changed = branchTables("text", "date");
		const conditionOnly = branchTables("date", "text");
		const time = branchTables("time", "date");
		expect(
			openingDayHasInvalidSource(started, write.value, changed, time),
		).toBe(false);
		for (const tables of [starting, changed]) {
			const facts = openingDayAnswerFacts(started, tables);
			expect(facts.submittedOutputs?.get(stamp)).toMatchObject([
				{ type: "datetime", held: "date", blank: false, clockLost: false },
			]);
		}
		// One branch already failed. Only changing the other result can
		// introduce a new failure, even when the two now supply identical types.
		expect(openingDayHasInvalidSource(started, write.value, starting)).toBe(
			true,
		);
		expect(
			openingDayHasInvalidSource(started, write.value, changed, starting),
		).toBe(true);
		expect(
			openingDayHasInvalidSource(started, write.value, starting, changed),
		).toBe(false);
		expect(
			openingDayHasInvalidSource(started, write.value, conditionOnly, starting),
		).toBe(false);
	},
);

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
