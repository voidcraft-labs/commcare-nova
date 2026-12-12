/** Bind the actual source path, discover its catalog entry, and check
 * its editor spelling. HQ checks some suite conditions before Core sees
 * them. The same name can work directly in a question or a list filter. */
import { describe, expect, it } from "vitest";
import { buildDoc, f } from "@/lib/__tests__/docHelpers";
import { recordDialectRoundTrip } from "@/lib/agent/authoring/recordRoundTrip";
import {
	parseFormExpressionForSlot,
	projectFormExpression,
} from "@/lib/doc/expressionText";
import type { Expression, SlotContextRef } from "@/lib/domain/expression/types";
import { nameGrammarEntry } from "../findings";
import { readExpressions } from "../index";
import { fieldNamed, readEnv, registration } from "./expressionReadFixture";

const NAME_ROW =
	"expressions-and-data/case-property-read-by-a-name-outside-nova-s-property-names";
const NO_WORKER =
	"forms-and-case-writes/update-key-holding-a-non-ascii-core-name-character";

const doc = buildDoc({
	caseTypes: [
		{ name: "patient", properties: [{ name: "village", label: "Village" }] },
	],
	modules: [
		{
			name: "Patients",
			caseType: "patient",
			caseListConfig: { columns: [], searchInputs: [] },
			forms: [
				{
					name: "Visit",
					type: "followup",
					fields: [
						f({ kind: "text", id: "q", label: "Q" }),
						f({ kind: "hidden", id: "calc" }),
					],
				},
			],
		},
	],
});
const MENU = doc.moduleOrder[0] as string;
const FORM = (doc.formOrder[MENU as never] ?? [])[0] as string;

function read(ref: SlotContextRef, text: string) {
	return readExpressions(
		doc,
		[registration(doc, ref, text)],
		readEnv({ recordDialect: recordDialectRoundTrip }),
	);
}

const restored = (name: string) =>
	`count(instance('casedb')/casedb/case[@case_type = 'patient'][${name} = 'x']) > 0`;

const SLOTS: ReadonlyArray<
	readonly [string, SlotContextRef, (name: string) => string]
> = [
	[
		"a question's display condition",
		{ entity: "field", uuid: fieldNamed(doc, "q") as never, slot: "relevant" },
		(name) =>
			`instance('casedb')/casedb/case[@case_id = instance('commcaresession')/session/data/case_id]/${name} = 'x'`,
	],
	[
		"a form's display condition",
		{ entity: "form", uuid: FORM as never, slot: "form_display_condition" },
		restored,
	],
	[
		"a menu's display condition",
		{ entity: "module", uuid: MENU as never, slot: "module_display_condition" },
		restored,
	],
	[
		"a case list filter",
		{ entity: "module", uuid: MENU as never, slot: "case_list_filter" },
		(name) => `${name} = 'x'`,
	],
];

describe("a property read by its restored case name", () => {
	it.each(
		SLOTS.flatMap(([slot, ref, text]) =>
			["_probe", "part.1", "Ωprobe"].map(
				(name) => [slot, name, ref, text(name)] as const,
			),
		),
	)(
		"checks %s reading %s at the slot that holds it",
		(_slot, name, ref, text) => {
			const reading = read(ref, text);
			if (
				name === "Ωprobe" &&
				(ref.slot === "form_display_condition" ||
					ref.slot === "module_display_condition")
			) {
				expect(reading.bound[0]).toBeUndefined();
				expect(reading.claims).toContainEqual(
					expect.objectContaining({
						entryId: NAME_ROW,
						detail: expect.objectContaining({ reason: "name:case-property" }),
					}),
				);
				return;
			}
			expect(reading.bound[0], JSON.stringify(reading.claims)).toBeDefined();
			expect(reading.declaredProperties).toEqual([
				{ caseType: "patient", property: name },
			]);
		},
	);

	it.each([
		"Ωprobe",
		"_probe",
		"first.name",
		"aΩprobe",
		"ⅣΩ",
		"__Proto__",
		"__proto__x",
		"constructor",
		"toString",
	])(
		"keeps %s as one property from a calculation through the form editor",
		(property) => {
			const ref = {
				entity: "field",
				uuid: fieldNamed(doc, "calc"),
				slot: "calculate",
			} as const;
			const reading = read(
				ref,
				`instance('casedb')/casedb/case[@case_id = instance('commcaresession')/session/data/case_id]/${property}`,
			);
			const expected: Expression = {
				kind: "term",
				term: { kind: "form-case", caseType: "patient", property },
			};
			expect(reading.bound[0], JSON.stringify(reading.claims)).toEqual(
				expected,
			);
			expect(reading.declaredProperties).toEqual([
				{ caseType: "patient", property },
			]);
			const { text } = projectFormExpression(
				reading.doc,
				ref,
				expected,
				"unavailable",
			);
			expect(text).toBe(
				["constructor", "toString"].includes(property) ||
					property.startsWith("_")
					? `#patient/${property}`
					: `record-property('${property}', 'patient', 'form')`,
			);
			const back = parseFormExpressionForSlot(
				reading.doc,
				ref,
				text,
				"unavailable",
			);
			expect(back.ok && back.expression).toEqual(expected);
		},
	);

	it.each([
		[
			{ entity: "field", uuid: fieldNamed(doc, "calc"), slot: "calculate" },
			"instance('casedb')/casedb/case[@case_id = instance('commcaresession')/session/data/case_id]/__proto__",
		],
		[
			{ entity: "module", uuid: doc.moduleOrder[0], slot: "case_list_filter" },
			"__proto__ = 'own'",
		],
	] as const)(
		"holds the exact property lost in Preview snapshots at %s",
		(ref, text) => {
			const reading = read(ref, text);
			expect(reading.bound[0]).toBeUndefined();
			expect(reading.declaredProperties).toEqual([]);
			expect(reading.claims).toContainEqual(
				expect.objectContaining({
					entryId: NAME_ROW,
					detail: expect.objectContaining({ reason: "name:case-property" }),
				}),
			);
		},
	);

	it.each([
		"record-property('first.name', 'patient')",
		"record-property('first.name', 'patient', 'row')",
		"record-property('first.name', 'patient', 'form', 'extra')",
	])("rejects an ambiguous or malformed form reference %s", (text) => {
		const parsed = parseFormExpressionForSlot(
			doc,
			{ entity: "field", uuid: fieldNamed(doc, "calc"), slot: "calculate" },
			text,
			"unavailable",
		);
		expect(parsed.ok).toBe(false);
	});

	it("keeps a replaced period out of suite conditions and refuses names outside both lexers", () => {
		const prop = (property: string): Expression => ({
			kind: "term",
			term: { kind: "prop", caseType: "patient", property },
		});
		expect(
			nameGrammarEntry(prop("first.name"), "case_list_filter")?.entryId,
		).toBe(NAME_ROW);
		expect(nameGrammarEntry(prop("first.name"), "form_badge")).toBeUndefined();
		expect(nameGrammarEntry(prop("a名字"), "repeat_count")?.entryId).toBe(
			NO_WORKER,
		);
	});
});
