import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
	parseFormExpressionForSlot,
	projectFormExpression,
} from "@/lib/doc/expressionText";
import { type LaneReadInput, readForLane } from "@/proof/reader/laneReading";

it("reads the primary instance from the hashtag and XPath saved together in HQ", async () => {
	const source = JSON.parse(
		readFileSync(
			"proof/hq-reads/worker-choice-journeys/generated-form-metadata-source.json",
			"utf8",
		),
	) as LaneReadInput;
	const result = await readForLane({ ...source, claims: "counts" });
	if (result.kind !== "read") throw new Error(JSON.stringify(result));
	const field = Object.values(result.doc.fields).find(
		({ id }) => id === "form_root",
	);
	expect(field).toMatchObject({
		kind: "hidden",
		calculate: {
			kind: "count",
			via: {
				kind: "term",
				term: { kind: "form-node", node: { kind: "form-root" } },
			},
		},
	});
	if (field?.kind !== "hidden" || field.calculate === undefined)
		throw new Error(
			"Expected the root calculation on the imported Hidden Value.",
		);
	const slot = {
		entity: "field",
		uuid: field.uuid,
		slot: "calculate",
	} as const;
	const projected = projectFormExpression(
		result.doc,
		slot,
		field.calculate,
		"unavailable",
	);
	expect(projected).toMatchObject({ text: "count(/data)", unresolved: [] });
	expect(
		parseFormExpressionForSlot(result.doc, slot, projected.text, "unavailable"),
	).toMatchObject({ ok: true, expression: field.calculate });
});
