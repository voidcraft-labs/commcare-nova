/**
 * A held model iteration at the commit gate. A published app sets a query
 * repeat's rows once, when the form opens, and keeps each row's record id
 * where model iteration writes it; a document that holds that placement over
 * a repeat model iteration can no longer run is refused, naming the first
 * failure its opening capture can be shown to have: rows that take the
 * wrong records, a query that needs a record ID no answer holds yet, or a
 * group an earlier starting value hides. A query, a row condition or a group
 * condition that can change after opening is ordinary input to the capture.
 */
import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, editDoc, type FieldSpec } from "@/lib/__tests__/docHelpers";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { userFacingError } from "@/lib/doc/userFacingErrors";
import type { BlueprintDoc } from "@/lib/domain";
import {
	eq,
	formField,
	literal,
	prop,
	term,
} from "@/lib/domain/expression/builders";
import type { Expression } from "@/lib/domain/expression/types";
import type { ValidationError } from "../errors";
import { runValidation } from "../runner";

const REPEAT = testUuid("held-iteration-repeat");
const OUTER = testUuid("held-iteration-outer");
const GROUP = testUuid("held-iteration-group");
const ANSWER = testUuid("held-iteration-answer");

const openCases: Expression = {
	kind: "project",
	of: {
		kind: "cases",
		source: "casedb",
		where: [eq(prop("visit", "status"), literal("open"))],
	},
	value: { kind: "literal", value: "@case_id" },
};
const readsAnswer = eq(term(formField(ANSWER)), literal(1));

function queryRepeat(extra: Record<string, unknown> = {}): FieldSpec {
	return {
		kind: "repeat",
		id: "visits",
		uuid: REPEAT,
		label: "Visits to review",
		repeat_mode: "query_bound",
		data_source: { ids_query: openCases },
		placement: "model-iteration",
		children: [{ kind: "text", id: "note" }],
		...extra,
	};
}

function docWith(fields: FieldSpec[]): BlueprintDoc {
	return buildDoc({
		modules: [
			{
				name: "Visits",
				caseType: "visit",
				forms: [
					{
						name: "Review",
						type: "followup",
						fields: [{ kind: "int", id: "size", uuid: ANSWER }, ...fields],
					},
				],
			},
		],
	});
}

function finding(doc: BlueprintDoc): ValidationError | undefined {
	const found = runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE).filter(
		(error) => error.code === "QUERY_REPEAT_MODEL_ITERATION_SHAPE",
	);
	expect(found.length).toBeLessThanOrEqual(1);
	return found[0];
}

const FOLLOW =
	"You can let its rows follow its query as the form is filled in, which moves where CommCare HQ keeps each row's record id";

describe("QUERY_REPEAT_MODEL_ITERATION_SHAPE", () => {
	it("admits a held model iteration its repeat still fits", () => {
		expect(finding(docWith([queryRepeat()]))).toBeUndefined();
	});

	it("admits a held count placement in any shape", () => {
		const doc = docWith([
			queryRepeat({ placement: "count", relevant: readsAnswer }),
		]);
		expect(finding(doc)).toBeUndefined();
	});

	describe("row visibility during insertion", () => {
		const firstRead = "#form/first = 'yes'";
		const laterRead = "#form/later = 'yes'";
		const gated = (
			ids: string,
			placement: "model-iteration" | "count",
			later: string,
			laterField: Partial<FieldSpec> = {},
		) =>
			docWith([
				{ kind: "text", id: "first", default_value: "'yes'" },
				{ kind: "text", id: "later", ...laterField },
				queryRepeat({
					placement,
					data_source: { ids_query: ids },
					relevant: `if(position() = 0, ${firstRead}, ${later})`,
				}),
			]);

		it("refuses model iteration when a later row can take the hidden first row's ID", () => {
			const found = finding(gated("'a b c'", "model-iteration", laterRead));
			expect(found?.details).toMatchObject({ reason: "row-condition" });
			expect(found?.location.fieldUuid).toBe(REPEAT);
		});

		it("refuses when one edited answer hides the first row and shows the later rows", () => {
			const doc = gated("'a b c'", "model-iteration", "#form/first = 'no'");
			expect(finding(doc)?.details).toMatchObject({ reason: "row-condition" });
		});

		const relocated = (
			sameAnswer: boolean,
			earlier = true,
			groupRelevant?: string,
		) => {
			const group = testUuid("query-answer-storage-group");
			const first = testUuid("placed-first-answer");
			const later = testUuid("placed-later-answer");
			const repeat = queryRepeat({
				data_source: { ids_query: "'a b c'" },
				relevant: `if(position() = 0, #form/first = 'yes', ${sameAnswer ? "#form/first = 'no'" : laterRead})`,
			});
			const controls: FieldSpec[] = [
				{ kind: "text", id: "first", uuid: first, default_value: "'yes'" },
				...(sameAnswer
					? []
					: [{ kind: "text" as const, id: "later", uuid: later }]),
			];
			const doc = docWith([
				...(earlier ? [...controls, repeat] : [repeat, ...controls]),
				{
					kind: "group",
					id: "receiving",
					uuid: group,
					label: "Receiving",
					relevant: groupRelevant,
					children: [{ kind: "text", id: "place" }],
				},
			]);
			return editDoc(doc, (doc) => {
				doc.fields[first].submissionPlacement = { parent: group };
				if (!sameAnswer)
					doc.fields[later].submissionPlacement = { parent: group };
			});
		};

		it.each([false, true])(
			"refuses earlier editable controls whose answers save under a group (same answer %s)",
			(sameAnswer) => {
				const found = finding(relocated(sameAnswer));
				expect(found?.location.fieldUuid).toBe(REPEAT);
				expect(found?.details).toMatchObject({ reason: "row-condition" });
			},
		);

		it("keeps later controls and a hidden data parent outside the refusal", () => {
			expect(finding(relocated(true, false))).toBeUndefined();
			expect(finding(relocated(true, true, "false()"))).toBeUndefined();
		});

		it("admits when the later answer cannot enter the text that would show its rows", () => {
			expect(
				finding(
					gated("'a b c'", "model-iteration", laterRead, { keypad: "numbers" }),
				),
			).toBeUndefined();
		});

		it.each([
			["count uses the physical position", "'a b c'", "count", laterRead],
			[
				"one row cannot take another's place",
				"'a'",
				"model-iteration",
				laterRead,
			],
			[
				"no rows cannot take another's place",
				"''",
				"model-iteration",
				laterRead,
			],
			[
				"the same question shows every row",
				"'a b c'",
				"model-iteration",
				firstRead,
			],
		] as const)("admits a repeat when %s", (_, ids, placement, later) => {
			expect(finding(gated(ids, placement, later))).toBeUndefined();
		});
	});

	it("refuses one inside another repeat, naming it", () => {
		const doc = docWith([
			{
				kind: "repeat",
				id: "households",
				uuid: OUTER,
				label: "Households",
				repeat_mode: "user_controlled",
				children: [queryRepeat()],
			},
		]);
		const found = finding(doc);
		expect(found?.details).toMatchObject({
			reason: "nested",
			repeatUuid: OUTER,
		});
		expect(found?.location.fieldUuid).toBe(REPEAT);
		expect(found?.message).toBe(
			`"Visits to review" takes its rows once, when the form opens, as your published app does, and inside "Households" that would give its rows the wrong records. ${FOLLOW}, or keep it outside "Households".`,
		);
		expect(found && userFacingError(found)).toBe(found?.message);
	});

	it("words a requested opening over a held count as the unpublished choice it is", () => {
		const doc = docWith([
			{
				kind: "repeat",
				id: "households",
				uuid: OUTER,
				label: "Households",
				repeat_mode: "user_controlled",
				children: [queryRepeat({ placement: "count", rowTiming: "on-open" })],
			},
		]);
		const found = finding(doc);
		expect(found?.details).toMatchObject({
			reason: "nested",
			published: "false",
		});
		expect(found?.message).toBe(
			`"Visits to review" takes its rows once, when the form opens, and inside "Households" that would give its rows the wrong records. You can choose As answers change, or keep it outside "Households".`,
		);
		expect(found && userFacingError(found)).toBe(found?.message);
	});

	it("admits one whose query reads an answer, captured as the answer stands at opening", () => {
		expect(
			finding(
				docWith([queryRepeat({ data_source: { ids_query: readsAnswer } })]),
			),
		).toBeUndefined();
	});

	it("refuses one whose query needs a record ID no answer holds yet", () => {
		const byEnteredId: Expression = {
			kind: "project",
			of: {
				kind: "cases",
				source: "casedb",
				where: [eq(prop("visit", "case_id"), term(formField(ANSWER)))],
			},
			value: { kind: "literal", value: "@case_id" },
		};
		const found = finding(
			docWith([queryRepeat({ data_source: { ids_query: byEnteredId } })]),
		);
		expect(found?.details?.reason).toBe("query-reads-answers");
		expect(found?.message).toBe(
			`"Visits to review" takes its rows once, when the form opens, as your published app does, before the answer its query matches a record ID against is given, so it would find no records. ${FOLLOW}, or give that answer a starting value.`,
		);
		expect(found && userFacingError(found)).toBe(found?.message);
	});

	it("admits one with a condition of its own: each row holds its condition", () => {
		expect(
			finding(docWith([queryRepeat({ label: "", relevant: readsAnswer })])),
		).toBeUndefined();
	});

	it("admits one under a group whose condition can change after opening", () => {
		expect(
			finding(
				docWith([
					{
						kind: "group",
						id: "follow_up",
						uuid: GROUP,
						label: "Follow-up",
						relevant: readsAnswer,
						children: [queryRepeat()],
					},
				]),
			),
		).toBeUndefined();
	});

	it("refuses one under a group an earlier starting value hides at opening, naming the group", () => {
		const doc = docWith([
			{
				kind: "group",
				id: "follow_up",
				uuid: GROUP,
				label: "Follow-up",
				relevant: readsAnswer,
				children: [queryRepeat()],
			},
		]);
		const size = doc.fields[ANSWER];
		if (size?.kind !== "int") throw new Error("The form holds its size.");
		const hidden = produce(doc, (draft) => {
			draft.fields[ANSWER] = { ...size, default_value: term(literal(0)) };
		});
		const found = finding(hidden);
		expect(found?.details).toMatchObject({
			reason: "ancestor-condition-changes",
			groupUuid: GROUP,
			groupId: "follow_up",
		});
		expect(found?.message).toBe(
			`"Visits to review" takes its rows once, when the form opens, as your published app does, while a starting value hides "Follow-up" around it, so its rows would stay empty. ${FOLLOW}, or show "Follow-up" when the form opens.`,
		);
		expect(found && userFacingError(found)).toBe(found?.message);
	});
});
