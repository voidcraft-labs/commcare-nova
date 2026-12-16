import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	editDoc,
	f,
	parseFixtureExpression,
} from "@/lib/__tests__/docHelpers";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { type BlueprintDoc, mutationSchema } from "@/lib/doc/types";
import { proseText } from "@/lib/domain";
import { literal, term } from "@/lib/domain/expression/builders";
import type { Expression } from "@/lib/domain/expression/types";
import { assertAdmittedDoc } from "./admittedDoc";

// A form ordering's meaning (Core's own numeric ordering or Nova's typed
// comparison) follows its operands' types. These are retypes of an operand
// under an ordering another question holds: the ordering means what its
// text means after the retype, and the gate judges the retype by that.

const HELD = testUuid("ordering-retype-held");
const PROBE = testUuid("ordering-retype-probe");
const STARTED = testUuid("ordering-retype-started");
const DAY = testUuid("ordering-retype-day");

function surveyWith(
	held: Expression,
	probe: string,
	extra: Parameters<typeof f>[0][] = [],
): BlueprintDoc {
	const built = buildDoc({
		modules: [
			{
				name: "Survey",
				forms: [
					{
						name: "Collect",
						type: "survey",
						fields: [
							f({ uuid: HELD, id: "held", kind: "hidden", calculate: held }),
							...extra.map((field) => f(field)),
							f({ uuid: PROBE, id: "probe", kind: "hidden" }),
						],
					},
				],
			},
		],
	});
	const slot = { entity: "field", uuid: PROBE, slot: "calculate" } as const;
	const probeField = built.fields[PROBE];
	if (probeField?.kind !== "hidden") throw new Error("The probe is hidden.");
	const calculate = parseFixtureExpression(built, slot, probe);
	const doc = editDoc(built, (doc) => {
		doc.fields[PROBE] = { ...probeField, calculate };
	});
	assertAdmittedDoc(doc);
	return doc;
}

function commit(doc: BlueprintDoc, mutations: readonly unknown[]) {
	return mutationCommitVerdict(
		doc,
		mutations.map((mutation) =>
			mutationSchema.parse(JSON.parse(JSON.stringify(mutation))),
		),
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
}

describe("a form ordering whose operand is retyped", () => {
	it("stores one tree for an author's ordering whatever its operands' types", () => {
		// The same text bound while `held` is text and while it is a number:
		// nothing the operands' types decide is stored beside them.
		const text = surveyWith(term(literal("7")), "if(#form/held > 5, 'a', 'b')");
		const number = surveyWith(term(literal(7)), "if(#form/held > 5, 'a', 'b')");
		expect(text.fields[PROBE]).toEqual(number.fields[PROBE]);
	});

	it("admits a text value becoming a number under Core's own ordering of it", () => {
		// While `held` is text, `#form/held > 5` is Core's own numeric
		// ordering; once it is a number, Nova's typed ordering, which prints
		// the same bare operator.
		const doc = surveyWith(
			term(literal("7")),
			"if(#form/held > 5, 'big', 'small')",
		);
		const verdict = commit(doc, [
			{
				kind: "updateField",
				uuid: HELD,
				targetKind: "hidden",
				patch: { calculate: term(literal(7)) },
			},
		]);
		expect(verdict.ok ? [] : verdict.findings).toEqual([]);
	});

	it("admits a date becoming a date and time under Core's own ordering of the two by day", () => {
		// `#form/day > #form/started` orders a date against a date and time
		// answer, which Core orders by day. With both dates and times it is
		// Nova's comparison of moments.
		const doc = surveyWith(
			term(literal("")),
			"if(#form/day > #form/started, 'later', 'not later')",
			[
				{
					uuid: STARTED,
					id: "started",
					kind: "datetime",
					label: proseText("Started"),
				},
				{ uuid: DAY, id: "day", kind: "date", label: proseText("Day") },
			],
		);
		const verdict = commit(doc, [
			{ kind: "convertField", uuid: DAY, toKind: "datetime" },
		]);
		expect(verdict.ok ? [] : verdict.findings).toEqual([]);
	});
});
