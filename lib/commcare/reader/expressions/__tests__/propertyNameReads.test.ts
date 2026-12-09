/**
 * A read of a case property by a name a worker's XPath lexer reads and Nova's
 * case property names leave out (`Ωprobe`, whose Greek initial both pinned
 * lexer tables hold; `_probe`, which Core's lexer starts a name with), read
 * by the whole expression stage in the slots that hold one. CommCare runs the
 * read, so it waits for Nova's property names in every slot. The failure this
 * catches: the read sent to a slot's own refused row, which for a display
 * condition, a badge or a repeat count is a permanent refusal whose reason
 * (the worker's menu cannot use the value, the count is not a whole number)
 * is false for it.
 */
import { describe, expect, it } from "vitest";
import { buildDoc, f } from "@/lib/__tests__/docHelpers";
import type { Expression, SlotContextRef } from "@/lib/domain/expression/types";
import { inventoryIndex } from "../../../surface/inventory";
import { nameGrammarEntry, type SlotName } from "../findings";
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
					fields: [f({ kind: "text", id: "q", label: "Q" })],
				},
			],
		},
	],
});
const MENU = doc.moduleOrder[0] as string;
const FORM = (doc.formOrder[MENU as never] ?? [])[0] as string;

/** The claims the stage makes of a slot's own text for a property's name. */
function nameClaims(ref: SlotContextRef, text: string) {
	const reading = readExpressions(
		doc,
		[registration(doc, ref, text)],
		readEnv(),
	);
	expect(reading.bound[0]).toBeUndefined();
	return reading.claims
		.filter(
			(claim) =>
				claim.source === 0 && claim.detail.reason === "name:case-property",
		)
		.map((claim) => claim.entryId);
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

describe("a read of a case property by a name a worker reads and Nova's names leave out", () => {
	it("is a not-yet row of its own", () => {
		expect(inventoryIndex().entry(NAME_ROW)?.standing).toBe("not-yet");
	});

	it.each(
		SLOTS.flatMap(([slot, ref, text]) =>
			["Ωprobe", "_probe"].map(
				(name) => [slot, name, ref, text(name)] as const,
			),
		),
	)(
		"waits in %s reading %s, not under the slot's refused row",
		(_slot, _name, ref, text) => {
			expect(nameClaims(ref, text)).toEqual([NAME_ROW]);
		},
	);

	it("waits in a question's display condition reading a name with a period", () => {
		const [, ref, text] = SLOTS[0];
		expect(nameClaims(ref, text("first.name"))).toEqual([NAME_ROW]);
	});

	const slots: readonly SlotName[] = [
		"form_badge",
		"module_badge",
		"repeat_count",
		"form_display_condition",
		"module_display_condition",
		"case_list_filter",
		"relevant",
	];
	it.each(slots)(
		"claims the name's own entry whatever the slot: %s",
		(slot) => {
			const prop = (property: string): Expression => ({
				kind: "term",
				term: { kind: "prop", caseType: "patient", property },
			});
			for (const name of ["Ωprobe", "_probe", "first.name", "ⅣΩ"])
				expect(nameGrammarEntry(prop(name), slot)?.entryId).toBe(NAME_ROW);
			expect(nameGrammarEntry(prop("a名字"), slot)?.entryId).toBe(NO_WORKER);
			expect(nameGrammarEntry(prop("prénom!"), slot)?.entryId).toBe(NO_WORKER);
		},
	);
});
