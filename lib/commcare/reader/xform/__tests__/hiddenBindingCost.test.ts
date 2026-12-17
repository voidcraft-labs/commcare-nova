import { expect, it } from "vitest";
import { buildDoc, editDoc, f } from "@/lib/__tests__/docHelpers";
import { INSTANT_TEXT_PATTERN } from "@/lib/domain/expression/datePattern";
import type { Expression } from "@/lib/domain/expression/types";
import { underMeter, WorkMeter } from "../../../workMeter";
import { exportedBody, inputFor } from "../../__tests__/novaExport";
import { readContext } from "../../__tests__/readerInput";
import { boundDoc } from "../../context";
import { STAGES } from "../../index";
import {
	clockBindingTrial,
	finishForms,
	settleIntermediateClocks,
} from "../afterBinding";

function keepsTime(): Expression {
	return {
		kind: "date-coerce",
		value: {
			kind: "format-date",
			date: { kind: "now" },
			pattern: INSTANT_TEXT_PATTERN,
		},
	};
}

it.each([2, 8])(
	"checks source clocks once per candidate and sets text binds together across %i forms",
	async (size) => {
		const doc = buildDoc({
			modules: [
				{
					name: "Visits",
					forms: Array.from({ length: size }, (_, index) => ({
						name: `Visit ${index + 1}`,
						type: "survey" as const,
						fields: [
							f({ kind: "text", id: "notes" }),
							f({
								kind: "hidden",
								id: "stamp",
								calculate: { kind: "now" },
								answerType: "datetime",
							}),
							f({
								kind: "hidden",
								id: "day",
								calculate: keepsTime(),
								answerType: "text",
							}),
							f({ kind: "hidden", id: "automatic", calculate: keepsTime() }),
						],
					})),
				},
			],
		});
		const ctx = readContext(await inputFor(exportedBody(doc)));
		const start = STAGES.indexOf(settleIntermediateClocks);
		const finish = STAGES.indexOf(finishForms);
		for (const stage of STAGES.slice(0, start)) stage(ctx);
		const candidate = boundDoc(ctx);
		const withClocks = clockBindingTrial(ctx, candidate);
		const typed = withClocks(candidate);
		const stamp = Object.values(candidate.fields).find(
			({ id }) => id === "stamp",
		);
		if (!stamp) throw new Error("Expected the first visit's timestamp.");
		expect(typed.fields[stamp.uuid]).toMatchObject({ answerType: "datetime" });
		const repeat = new WorkMeter({ limit: Infinity });
		expect(underMeter(repeat, () => withClocks(candidate))).toBe(typed);
		expect(repeat.units).toBe(0);

		// The changed calculation now supplies the clock without an explicit bind.
		const changed = editDoc(candidate, (draft) => {
			const field = draft.fields[stamp.uuid];
			if (field.kind === "hidden") field.calculate = keepsTime();
		});
		expect(withClocks(changed).fields[stamp.uuid]).not.toHaveProperty(
			"answerType",
		);

		for (const stage of STAGES.slice(start, finish)) stage(ctx);
		const meter = new WorkMeter({ limit: Infinity });
		underMeter(meter, () => finishForms(ctx));
		// One proposal, one document, one fields record and one day per form.
		expect(meter.byKind.propose).toBe(3 + size);
		const fields = Object.values(boundDoc(ctx).fields);
		expect(fields).toHaveLength(4 * size);
		for (const field of fields) {
			if (field.id === "stamp")
				expect(field).toMatchObject({ answerType: "datetime" });
			if (field.id === "day")
				expect(field).toMatchObject({ answerType: "text" });
			if (field.id === "automatic")
				expect(field).not.toHaveProperty("answerType");
		}
	},
);
