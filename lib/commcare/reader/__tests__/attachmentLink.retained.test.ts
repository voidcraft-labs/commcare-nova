import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { type LaneReadInput, readForLane } from "@/proof/reader/laneReading";

it("replays an HQ Hidden Value and its independent attachment-link read through import", async () => {
	const source = JSON.parse(
		readFileSync(
			"proof/hq-reads/worker-choice-journeys/authored-hidden-attachment-link-source.json",
			"utf8",
		),
	) as LaneReadInput;
	const result = await readForLane({ ...source, claims: "counts" });
	if (result.kind !== "read") throw new Error(JSON.stringify(result));
	const fields = Object.values(result.doc.fields);
	const photo = fields.find((field) => field.id === "photo");
	const address = fields.find((field) => field.id === "photo_address");
	const copy = fields.find((field) => field.id === "address_copy");
	expect(photo).toMatchObject({ kind: "image" });
	expect(address).toMatchObject({
		kind: "hidden",
		calculate: {
			kind: "term",
			term: { kind: "capture-link", field: photo?.uuid },
		},
	});
	expect(copy).toMatchObject({
		kind: "hidden",
		calculate: {
			kind: "call",
			args: [{ kind: "term", term: { kind: "field", uuid: address?.uuid } }],
		},
	});
});
