import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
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
});
