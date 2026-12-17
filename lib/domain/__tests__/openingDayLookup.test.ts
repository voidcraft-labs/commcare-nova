import { expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, editDoc, f } from "@/lib/__tests__/docHelpers";
import {
	applyCaseWriteMarkFlips,
	caseWriteMarkFlips,
	caseWriteMarkPlan,
	openingDayDependsOnTable,
	openingDayHasInvalidSource,
	openingDayInputs,
	openingDayReadsTable,
	openingDayWriteNeedsMark,
} from "../caseWriteMark";
import {
	formField,
	ifExpr,
	isBlank,
	literal,
	matchAll,
	now,
	tableLookup,
	term,
} from "../expression/builders";
import * as context from "../expression/context";
import * as inference from "../expression/inference";
import { lookupTypeSnapshot } from "../expression/lookupTypes";
import * as walk from "../expression/walk";
import { lookupColumnIdSchema, lookupTableIdSchema } from "../lookupIds";
import { proseText } from "../prose";

const table = lookupTableIdSchema.parse("00000000-0000-7000-8000-0000000000c1");
const column = lookupColumnIdSchema.parse(
	"00000000-0000-7000-8000-0000000000c2",
);

function snapshot(dataType: "date" | "text") {
	return lookupTypeSnapshot([
		{
			id: table,
			name: "Visits",
			tag: "visits",
			columns: [{ id: column, wireName: "day", label: "Day", dataType }],
		},
	]);
}

function visits(count: number, depth = 1) {
	const forms = Array.from({ length: count }, (_, i) => {
		const chain = Array.from({ length: depth }, (_, j) =>
			testUuid(`day-${i}-${j}`),
		);
		return {
			uuid: testUuid(`visit-${i}`),
			name: `Visit ${i}`,
			type: "followup" as const,
			chain,
			fields: chain.map((uuid, j) =>
				f({
					kind: "hidden",
					id: `day_${j}`,
					uuid,
					calculate:
						j === 0
							? tableLookup(table, column, matchAll())
							: term(formField(chain[j - 1])),
				}),
			),
		};
	});
	const base = buildDoc({
		caseTypes: [{ name: "patient", properties: [] }],
		modules: [{ name: "Patients", caseType: "patient", forms }],
	});
	const doc = editDoc(base, (draft) => {
		for (const { uuid, chain } of forms) {
			const own = draft.forms[uuid].caseOperations?.[0];
			if (!own) throw new Error("Missing the selected case.");
			own.writes = [
				{
					property: "date_opened",
					value: term(formField(chain[depth - 1])),
					reservedName: true,
				},
			];
		}
	});
	return { doc, forms };
}

it("keeps an intact opening timestamp when only the condition reads the table", () => {
	const { doc, forms } = visits(1);
	const [{ uuid, chain }] = forms;
	const source = editDoc(doc, (draft) => {
		const field = draft.fields[chain[0]];
		if (field.kind !== "hidden") throw new Error("Missing the clock.");
		field.answerType = "datetime";
		field.calculate = ifExpr(
			isBlank(tableLookup(table, column, matchAll())),
			now(),
			now(),
		);
		const write = draft.forms[uuid].caseOperations?.[0].writes?.[0];
		if (!write) throw new Error("Missing the opening date.");
		delete write.reservedName;
	});
	const operation = source.forms[uuid].caseOperations?.[0];
	const write = operation?.writes?.[0];
	if (!operation || !write) throw new Error("Missing the saved clock.");
	expect(openingDayDependsOnTable(source, write.value)).toBe(true);
	for (const types of [undefined, snapshot("text"), snapshot("date")])
		expect(
			openingDayWriteNeedsMark(source, uuid, operation, write, types),
		).toBe(false);
});

const delivery = testUuid("delivery");
const assessment = testUuid("assessment");
function delivered(role: "entity-id" | "entity-name" | "work-area-id") {
	return term({
		kind: "form-node",
		node: { kind: "connect-delivery", activity: delivery, role },
		spelling: "absolute",
	});
}

function generatedAnswers(depth: number) {
	const { doc, forms } = visits(1, depth);
	const { uuid, chain } = forms[0];
	const read = tableLookup(table, column, matchAll());
	const next = editDoc(doc, (draft) => {
		draft.connectRoles = ["deliver", "learn"];
		draft.fields[delivery] = {
			kind: "connect_activity",
			uuid: delivery,
			id: "delivery",
			activity: {
				kind: "delivery",
				name: "Visit",
				entityId: term(literal("site")),
				entityName: read,
				workAreaId: read,
			},
		};
		draft.fields[assessment] = {
			kind: "connect_activity",
			uuid: assessment,
			id: "assessment",
			activity: {
				kind: "assessment",
				score: { kind: "call", fn: "number", args: [read] },
			},
		};
		draft.fieldParent[delivery] = uuid;
		draft.fieldParent[assessment] = uuid;
		draft.fieldOrder[uuid].unshift(delivery, assessment);
		const field = draft.fields[chain[0]];
		if (field.kind !== "hidden") throw new Error("Missing the Hidden Value.");
		field.calculate = delivered("entity-name");
	});
	return { doc: next, uuid, chain, read };
}

it("follows the selected Connect calculation without including siblings", () => {
	const { doc, uuid, chain, read } = generatedAnswers(1);
	const answer = term(formField(chain[0]));
	const inputs = openingDayInputs(doc, answer, snapshot("text"));
	expect([...inputs.connect.values()]).toEqual([read]);
	expect(inputs.indirect).toBe(true);
	expect(openingDayDependsOnTable(doc, answer)).toBe(true);
	expect(openingDayDependsOnTable(doc, delivered("entity-id"))).toBe(false);
	expect(openingDayDependsOnTable(doc, delivered("work-area-id"))).toBe(true);
	const score = term({
		kind: "form-node",
		node: { kind: "connect-assessment", activity: assessment, role: "score" },
		spelling: "absolute",
	});
	expect(openingDayDependsOnTable(doc, score)).toBe(true);
	const flips = (type: "date" | "text") =>
		caseWriteMarkFlips(doc, uuid, () => false, snapshot(type)).map(
			(flip) => flip.held,
		);
	expect(flips("text")).toEqual(["lookup"]);
	expect(flips("date")).toEqual([false]);
});

for (const count of [4, 24]) {
	it(`shares typed answers across ${count} independent opening dates`, () => {
		const { doc, forms } = visits(count);
		const ids = forms.map(({ uuid }) => uuid);
		const tables = snapshot("text");
		const answers = vi.spyOn(inference, "openingDayAnswerFacts");
		try {
			const plan = caseWriteMarkPlan(doc, ids, () => false, {
				tables,
				include: (form) => form !== ids[0],
			});
			if (!plan) throw new Error("Expected a settled mark plan.");
			expect([...plan.keys()]).toEqual(ids.slice(1));
			// At most two passes, each with the existing and opposite mark.
			expect(answers.mock.calls.length).toBeGreaterThan(0);
			expect(answers.mock.calls.length).toBeLessThanOrEqual(4);
			const next = editDoc(doc, (draft) => {
				for (const [id, flips] of plan)
					applyCaseWriteMarkFlips(draft.forms[id].caseOperations, flips);
			});
			for (const id of ids.slice(1)) {
				const write = next.forms[id].caseOperations?.[0].writes?.[0];
				expect(write?.reservedName).toBe("lookup");
				expect(caseWriteMarkFlips(next, id, () => false)).toEqual([]);
			}
		} finally {
			answers.mockRestore();
		}
	});

	it(`checks a declared date writer once for ${count} consuming forms`, () => {
		const { doc, forms } = visits(count + 1);
		const [source, ...consumers] = forms;
		const app = editDoc(doc, (draft) => {
			draft.caseTypes?.[0].properties.push({
				name: "stamp",
				data_type: "date",
				label: proseText("Visit date"),
			});
			const own = draft.forms[source.uuid].caseOperations?.[0];
			if (!own) throw new Error("Missing the source.");
			own.writes = [
				{ property: "stamp", value: tableLookup(table, column, matchAll()) },
			];
			for (const { chain } of consumers) {
				const field = draft.fields[chain[0]];
				if (field.kind !== "hidden") throw new Error("Missing the consumer.");
				field.calculate = term({
					kind: "form-case",
					caseType: "patient",
					property: "stamp",
				});
			}
		});
		const slots = vi.spyOn(context, "slotContext");
		try {
			for (const type of ["date", "text"] as const) {
				const tables = snapshot(type);
				for (const { uuid } of consumers) {
					const day = app.forms[uuid].caseOperations?.[0].writes?.[0];
					if (!day) throw new Error("Missing the opening date.");
					expect(openingDayHasInvalidSource(app, day.value, tables)).toBe(
						type === "text",
					);
				}
			}
			expect(
				slots.mock.calls.filter(
					([, ref]) =>
						ref.slot === "case_operation_write_value" &&
						ref.uuid === source.uuid,
				),
			).toHaveLength(2);
		} finally {
			slots.mockRestore();
		}
	});

	it(`traces a chain shared by ${count} answers in a single pass`, () => {
		const { doc, forms } = visits(1, count);
		const expressions = vi.spyOn(walk, "walkExpression");
		try {
			for (const uuid of forms[0].chain)
				expect(openingDayDependsOnTable(doc, term(formField(uuid)))).toBe(true);
			// Each root expression and each Hidden Value's calculation once.
			expect(expressions.mock.calls.length).toBeGreaterThanOrEqual(count);
			expect(expressions.mock.calls.length).toBeLessThanOrEqual(2 * count);
		} finally {
			expressions.mockRestore();
		}
	});

	it(`checks the table once through ${count} copies of a delivery value`, () => {
		const { doc, chain } = generatedAnswers(count);
		const expressions = vi.spyOn(walk, "walkExpression");
		try {
			for (const uuid of chain)
				expect(openingDayReadsTable(doc, term(formField(uuid)))).toBe(true);
			// Each root, each copy, three delivery calculations and one score.
			expect(expressions.mock.calls.length).toBeLessThanOrEqual(2 * count + 4);
		} finally {
			expressions.mockRestore();
		}
	});
}

it("rechecks a changed column and leaves an unknown column undecided", () => {
	const { doc, forms } = visits(1, 2);
	const id = forms[0].uuid;
	const tables = new Map(snapshot("text"));
	const flips = () =>
		caseWriteMarkFlips(doc, id, () => false, tables).map((flip) => flip.held);
	expect(flips()).toEqual(["lookup"]);
	tables.clear();
	expect(flips()).toEqual([]);
	for (const [key, types] of snapshot("date")) tables.set(key, types);
	expect(flips()).toEqual([false]);
});

it("cannot use a lookup mark for another name or lend it to a new write", () => {
	const { doc, forms } = visits(1);
	const id = forms[0].uuid;
	const changed = editDoc(doc, (draft) => {
		const own = draft.forms[id].caseOperations?.[0];
		const value = own?.writes?.[0].value;
		if (!own || !value) throw new Error("Missing the opening day.");
		own.writes = [
			{ property: "status", value, reservedName: "lookup" },
			{ property: "date_opened", value },
		];
	});
	expect(
		caseWriteMarkFlips(changed, id, () => false, snapshot("text")),
	).toEqual([
		expect.objectContaining({
			key: { property: "status" },
			held: false,
		}),
	]);
});

it("distinguishes a direct read from a table feeding a cycle of starting answers", () => {
	const { doc, forms } = visits(1, 2);
	const [first, last] = forms[0].chain;
	const read = tableLookup(table, column, matchAll());
	expect(openingDayReadsTable(doc, read)).toBe(true);
	expect(openingDayDependsOnTable(doc, read)).toBe(false);
	const cycle = editDoc(doc, (draft) => {
		const field = draft.fields[first];
		if (field.kind !== "hidden") throw new Error("Expected a Hidden Value.");
		field.calculate = term(formField(last));
	});
	const value = term(formField(last));
	expect(openingDayDependsOnTable(cycle, value)).toBe(false);
	const started = editDoc(cycle, (draft) => {
		const field = draft.fields[first];
		if (field.kind !== "hidden") throw new Error("Expected a Hidden Value.");
		field.default_value = read;
	});
	expect(openingDayDependsOnTable(started, value)).toBe(true);
	const inputs = openingDayInputs({ fields: started.fields }, value);
	expect(inputs.indirect).toBe(true);
	expect(inputs.sources.map(({ uuid }) => uuid)).toEqual([last, first]);
});
