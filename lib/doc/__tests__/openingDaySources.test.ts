import { expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, editDoc, f } from "@/lib/__tests__/docHelpers";
import { DESTINATIONS_LOOKUP } from "@/lib/__tests__/lookupFixtures";
import type { BlueprintDoc } from "@/lib/domain/blueprint";
import { openingDayDependsOnTable } from "@/lib/domain/caseWriteMark";
import {
	coalesce,
	formField,
	literal,
	matchAll,
	prop,
	tableLookup,
	term,
} from "@/lib/domain/expression/builders";
import * as walks from "@/lib/domain/expression/walk";
import { proseText } from "@/lib/domain/prose";
import { prepareMutationCandidate } from "../commitVerdicts";
import {
	admitMutationBatch,
	concatAdmittedMutationBatches,
} from "../mutationAdmission";
import {
	openingAssignment,
	openingAssignmentDigest,
} from "../openingDayAssignment";

const { tableId, valueColumnId, labelColumnId } = DESTINATIONS_LOOKUP;
const source = testUuid("stamp-source");
const read = (name: string) => term(prop("visit", name));
const key = { property: "date_opened" };

/** Both sides of the diamond read the same chain. Its last writer
 * also feeds its first, as a later edit to an existing record can. */
function assignments(count: number) {
	const receivers = Array.from({ length: count }, (_, i) => ({
		uuid: testUuid(`follow-${i}`),
		name: `Visit ${i}`,
		type: "followup" as const,
	}));
	const doc = buildDoc(
		{
			caseTypes: [{ name: "visit", properties: [] }],
			modules: [
				{
					name: "Visits",
					caseType: "visit",
					forms: [
						{ uuid: source, name: "Record", type: "followup" },
						...receivers,
					],
				},
			],
		},
		(draft) => {
			const last = read(`saved_${count - 1}`);
			draft.forms[source].caseOperations = [
				{
					uuid: testUuid("record-stamp"),
					id: "record",
					action: "own",
					writes: [
						{
							property: "start",
							value: coalesce(
								tableLookup(tableId, valueColumnId, matchAll()),
								last,
							),
						},
						...receivers.map((_, i) => ({
							property: `saved_${i}`,
							value: read(i ? `saved_${i - 1}` : "start"),
						})),
						{ property: "left_day", value: last },
						{ property: "right_day", value: last },
						{ property: "separate", value: term(literal("other")) },
					],
				},
			];
			for (const { uuid } of receivers) {
				draft.forms[uuid].caseOperations = [
					{
						uuid: testUuid(`choose-${uuid}`),
						id: "choose",
						action: "own",
						writes: [
							{ ...key, value: coalesce(read("left_day"), read("right_day")) },
						],
					},
				];
			}
		},
	);
	return {
		doc,
		inspect: (candidate: BlueprintDoc) =>
			receivers.map(({ uuid }) => {
				const operation = candidate.forms[uuid].caseOperations?.[0];
				const write = operation?.writes?.[0];
				if (!operation || !write) throw new Error("Missing date.");
				expect(openingDayDependsOnTable(candidate, write.value)).toBe(true);
				const binding = openingAssignment(candidate, uuid, operation.uuid, key);
				if (!binding) throw new Error("Missing assignment.");
				return openingAssignmentDigest(binding);
			}),
	};
}

it("follows a changed Project column through a cycle of saved case properties", () => {
	const { doc, inspect } = assignments(3);
	const before = inspect(doc);
	const other = editDoc(doc, (draft) => {
		const write = draft.forms[source].caseOperations?.[0].writes?.find(
			(w) => w.property === "separate",
		);
		if (!write) throw new Error("Missing sibling.");
		write.value = term(literal("different"));
	});
	expect(inspect(other)).toEqual(before);
	const changed = editDoc(doc, (draft) => {
		const first = draft.forms[source].caseOperations?.[0].writes?.[0];
		if (first?.value.kind !== "coalesce") throw new Error("Missing fallback.");
		first.value.values[0] = tableLookup(tableId, labelColumnId, matchAll());
	});
	for (const [index, value] of inspect(changed).entries())
		expect(value).not.toBe(before[index]);
});

it("guards an opening date against a changed declaration on a contributing property", () => {
	const { doc, inspect } = assignments(3);
	const declared = (name: string, data_type?: "date") =>
		editDoc(doc, (draft) => {
			draft.caseTypes?.[0].properties.push({
				name,
				label: proseText("Visit date"),
				...(data_type && { data_type }),
			});
		});
	const before = inspect(doc);
	expect(inspect(declared("start"))).toEqual(before);
	expect(inspect(declared("separate", "date"))).toEqual(before);
	for (const [index, value] of inspect(declared("start", "date")).entries())
		expect(value).not.toBe(before[index]);
});

it("checks a shared chain of case properties once for all opening assignments", () => {
	const measure = (count: number) => {
		const { doc, inspect } = assignments(count);
		const walksOf = vi.spyOn(walks, "walkExpression");
		try {
			inspect(doc);
			return walksOf.mock.calls.length;
		} finally {
			walksOf.mockRestore();
		}
	};
	const small = measure(8);
	expect(small).toBeGreaterThanOrEqual(8);
	expect(measure(64)).toBeLessThanOrEqual(9 * small);
});

function savedDayChain(count: number) {
	const receiver = testUuid("follow-up");
	const operation = testUuid("save-opening-day");
	const chain = Array.from({ length: count }, (_, i) => testUuid(`day-${i}`));
	const fields = chain.map((uuid, i) =>
		f({
			kind: "hidden",
			uuid,
			id: `day_${i}`,
			...(i === 0
				? { default_value: tableLookup(tableId, valueColumnId, matchAll()) }
				: i === 1
					? { default_value: term(formField(chain[0])) }
					: { calculate: term(formField(chain[i - 1])) }),
		}),
	);
	const doc = buildDoc(
		{
			caseTypes: [{ name: "visit", properties: [] }],
			modules: [
				{
					name: "Visits",
					caseType: "visit",
					forms: [
						{
							uuid: source,
							name: "Record",
							type: "followup",
							fields: [
								...fields,
								f({
									kind: "text",
									id: "note",
									uuid: testUuid("other-question"),
								}),
							],
						},
						{ uuid: receiver, name: "Follow up", type: "followup" },
					],
				},
			],
		},
		(draft) => {
			draft.forms[source].caseOperations = [
				{
					uuid: testUuid("save-days"),
					id: "record",
					action: "own",
					writes: chain.map((uuid, i) => ({
						property: `saved_${i}`,
						value: term(formField(uuid)),
					})),
				},
			];
			draft.forms[receiver].caseOperations = [
				{
					uuid: operation,
					id: "choose",
					action: "own",
					writes: [{ ...key, value: read(`saved_${count - 1}`) }],
				},
			];
		},
	);
	return { doc, chain, receiver, operation };
}

it("shares the Hidden Value chain across property writers when checking another form's opening day", () => {
	const measure = (count: number) => {
		const { doc, chain, receiver, operation } = savedDayChain(count);
		const changed = editDoc(doc, (draft) => {
			const first = draft.fields[chain[0]];
			if (first.kind !== "hidden") throw new Error("Missing shared lookup.");
			first.default_value = tableLookup(tableId, labelColumnId, matchAll());
		});
		const digest = (candidate: BlueprintDoc) => {
			const binding = openingAssignment(candidate, receiver, operation, key);
			if (!binding) throw new Error("Missing assignment.");
			return openingAssignmentDigest(binding);
		};
		const walksOf = vi.spyOn(walks, "walkExpression");
		try {
			const before = digest(doc);
			const calls = walksOf.mock.calls.length;
			expect(digest(changed)).not.toBe(before);
			const unrelated = editDoc(doc, (draft) => {
				draft.fieldOrder[source] = [testUuid("other-question"), ...chain];
			});
			expect(digest(unrelated)).toBe(before);
			const reordered = editDoc(unrelated, (draft) => {
				const order = draft.fieldOrder[source];
				order[1] = chain[1];
				order[2] = chain[0];
			});
			expect(digest(reordered)).not.toBe(before);

			// A different day depends only on the first Hidden Value.
			// Recording or removing a downstream copy can't change it.
			const firstOnly = editDoc(doc, (draft) => {
				const row = draft.forms[receiver].caseOperations?.[0].writes?.[0];
				if (!row) throw new Error("Missing opening day.");
				row.value = read("saved_0");
			});
			const removed = editDoc(firstOnly, (draft) => {
				draft.forms[source].caseOperations?.[0].writes?.splice(1);
			});
			expect(digest(firstOnly)).toBe(digest(removed));

			// Both inputs precede the capture. The last event on
			// the middle field decides what the third field sees.
			const capture = editDoc(doc, (draft) => {
				const middle = draft.fields[chain[1]];
				const target = draft.fields[chain[2]];
				if (middle.kind !== "hidden" || target.kind !== "hidden")
					throw new Error("Missing capture.");
				middle.default_value = term(literal("old"));
				middle.calculate = term(formField(chain[0]));
				target.default_value = term(formField(chain[1]));
				delete target.calculate;
			});
			const triggered = editDoc(capture, (draft) => {
				const order = draft.fieldOrder[source];
				order[0] = chain[1];
				order[1] = chain[0];
			});
			expect(digest(capture)).not.toBe(digest(triggered));
			return calls;
		} finally {
			walksOf.mockRestore();
		}
	};
	const small = measure(8);
	expect(small).toBeGreaterThanOrEqual(8);
	expect(measure(64)).toBeLessThanOrEqual(9 * small);
});

it("bounds the bytes hashed for trigger order along a Hidden Value chain", () => {
	const bytesHashed = (count: number) => {
		const { doc, chain, receiver, operation } = savedDayChain(count);
		const captures = editDoc(doc, (draft) => {
			// Each copy captures its predecessor and can also be triggered by
			// any earlier starting answer. Only the last copy supplies the day.
			for (let i = 1; i < chain.length; i++) {
				const field = draft.fields[chain[i]];
				if (field.kind !== "hidden") throw new Error("Missing copy.");
				field.default_value = term(formField(chain[i - 1]));
				field.calculate = term(formField(chain[i - 1]));
			}
		});
		const encoded = vi.spyOn(TextEncoder.prototype, "encode");
		try {
			const binding = openingAssignment(captures, receiver, operation, key);
			if (!binding) throw new Error("Missing assignment.");
			openingAssignmentDigest(binding);
			let bytes = 0;
			for (const result of encoded.mock.results)
				if (result.type === "return") bytes += result.value.byteLength;
			return bytes;
		} finally {
			encoded.mockRestore();
		}
	};
	// The measurement must include at least one UUID per field. Doubling
	// the budget per copy allows logarithmic growth over eight times as
	// many fields and catches hashing a fresh prefix for each copy.
	const small = bytesHashed(32);
	expect(small).toBeGreaterThan(32 * source.length);
	expect(bytesHashed(256)).toBeLessThanOrEqual(16 * small);
});

function questionLabelEdit(held: boolean) {
	const question = testUuid("visit-label");
	const today = testUuid("visit-date");
	const stamp = testUuid("visit-stamp");
	const doc = buildDoc(
		{
			caseTypes: [{ name: "visit", properties: [] }],
			modules: [
				{
					name: "Visits",
					caseType: "visit",
					forms: [
						{
							uuid: source,
							name: "Record",
							type: "followup",
							fields: [
								f({ kind: "date", id: "opened", uuid: today }),
								f({ kind: "text", id: "note", uuid: question }),
								f({
									kind: "hidden",
									id: "stamp",
									uuid: stamp,
									calculate: tableLookup(tableId, valueColumnId, matchAll()),
								}),
							],
						},
						{
							name: "Schedule",
							type: "followup",
							fields: Array.from({ length: 64 }, (_, i) =>
								f({
									kind: "hidden",
									id: `entry_${i}`,
									calculate: term(literal(`item_${i}`)),
								}),
							),
						},
					],
				},
			],
		},
		(draft) => {
			draft.forms[source].caseOperations = [
				{
					uuid: testUuid("save-date"),
					id: "record",
					action: "own",
					writes: held
						? [
								{
									...key,
									value: term(formField(stamp)),
									reservedName: "lookup",
								},
								{
									property: "closed",
									value: term(formField(question)),
									reservedName: true,
								},
							]
						: [{ ...key, value: term(formField(today)) }],
				},
			];
		},
	);
	const label = proseText("Visit notes");
	const batch = admitMutationBatch([
		{
			kind: "updateField",
			uuid: question,
			targetKind: "text",
			patch: { label },
		},
	]);
	return { doc, batch, label, question, today, stamp };
}

it.each([false, true])(
	"does not walk a different form's calculations while editing a question label (held lookup %s)",
	(held) => {
		const { doc, batch, question, label } = questionLabelEdit(held);
		const walksOf = vi.spyOn(walks, "walkExpression");
		try {
			const prepared = prepareMutationCandidate(doc, batch);
			const walked = walksOf.mock.calls.length;
			expect(prepared.nextDoc.fields[question]).toMatchObject({ label });
			expect(prepared.nextDoc.forms[source].caseOperations).toEqual(
				doc.forms[source].caseOperations,
			);
			expect(prepared.pendingCaseWrites).toBeUndefined();
			expect(walked).toBeLessThan(64);
		} finally {
			walksOf.mockRestore();
		}
	},
);

it("keeps a historical implicit drop pending beside a held lookup on a label edit", () => {
	const { doc, batch, today } = questionLabelEdit(true);
	const operation = testUuid("create-visit");
	const historical = editDoc(doc, (draft) => {
		draft.forms[source].caseOperations?.push({
			uuid: operation,
			id: "create_visit",
			action: "create",
			caseType: "visit",
			name: term(literal("Visit")),
			target: { kind: "new" },
			writes: [{ ...key, value: term(formField(today)), reservedName: true }],
		});
	});
	const prepared = prepareMutationCandidate(historical, batch);
	const operations = prepared.nextDoc.forms[source].caseOperations;
	expect(operations?.[0]).toEqual(doc.forms[source].caseOperations?.[0]);
	expect(operations?.[1].writes).toEqual([
		{ ...key, value: term(formField(today)) },
	]);
	expect(prepared.pendingCaseWrites?.implicit.get(source)).toEqual([
		{ operation, key, held: true },
	]);
});

it("drops a lookup mark when a label edit also replaces the source with a Date", () => {
	const { doc, batch, stamp, today } = questionLabelEdit(true);
	const prepared = prepareMutationCandidate(
		doc,
		concatAdmittedMutationBatches(
			batch,
			admitMutationBatch([
				{
					kind: "updateField",
					uuid: stamp,
					targetKind: "hidden",
					patch: { calculate: term(formField(today)) },
				},
			]),
		),
	);
	expect(prepared.nextDoc.forms[source].caseOperations?.[0].writes).toEqual([
		{ ...key, value: term(formField(stamp)) },
		doc.forms[source].caseOperations?.[0].writes?.[1],
	]);
});
