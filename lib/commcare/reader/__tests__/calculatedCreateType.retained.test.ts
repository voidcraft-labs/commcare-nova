import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { type LaneReadInput, readForLane } from "@/proof/reader/laneReading";

/* An app made in CommCare HQ whose Save to Case create calculates its type
 * among types the app's menus hold: the reading gives each of those types the
 * block's writes, as the re-read of Nova's export (told the catalog) and the
 * catalog Nova derives (`catalogAsRead`) both do, so the reading is a fixed
 * point and acceptance admits it. */
const FIXTURES = [
	"open-case-typed-answer-link",
	"open-case-typed-authored-id",
	"open-case-typed-branches",
	"open-case-typed-choice-write",
	"open-case-typed-close-then-write",
	"open-case-typed-closed",
	"open-case-typed-later-close",
	"open-case-typed-later-index",
	"open-case-typed-later-write",
	"open-case-typed-linked",
	"open-case-typed-linked-saved-label",
	"open-case-typed-owner-condition",
] as const;

async function read(fixture: string) {
	const input = JSON.parse(
		readFileSync(
			`proof/hq-reads/worker-choice-journeys/${fixture}.json`,
			"utf8",
		),
	) as LaneReadInput;
	return readForLane({ ...input, claims: "counts" });
}

it.each(FIXTURES)(
	"reads a create whose type a calculation chooses among menu types as a fixed point (%s)",
	async (fixture) => {
		const result = await read(fixture);
		if (result.kind !== "read") throw new Error(JSON.stringify(result));
	},
);

it("gives each menu type a calculated create names the create's writes, in the block's order", async () => {
	const result = await read("open-case-typed-branches");
	if (result.kind !== "read") throw new Error(JSON.stringify(result));
	expect(
		(result.doc.caseTypes ?? []).map(({ name, properties }) => [
			name,
			properties.map((property) => property.name),
		]),
	).toEqual([
		["household", ["source_category", "visit_total"]],
		["outreach", ["source_category", "visit_total"]],
		["facility", ["source_category", "visit_total"]],
	]);
});
