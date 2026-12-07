/**
 * A case list filter HQ's page stored with one of HQ's shortcuts reads as
 * the typed read Nova prints for it. HQ's build interpolates the filter into
 * the list's nodeset (`entries.py::EntriesHelper.get_filter_xpath`,
 * `interpolate_xpath` with `current()` as the case), so `#user/district` and
 * Nova's print of the worker's record are one filter on the device. The
 * plausible failure: the list's own round trip compares the stored shortcut
 * with Nova's print as text and stops the reading at the filter.
 */
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { laneInputOf, retainedBase } from "@/__tests__/helpers/retainedHqApps";
import { type LaneReadInput, readForLane } from "@/proof/reader/laneReading";

it("reads a list filter stored as #user/<field> as the worker's record", async () => {
	const input = laneInputOf(retainedBase("hq-case-management"));
	const source = JSON.parse(input.source.body ?? "{}");
	source.modules[1].case_details.short.filter = "#user/district";
	const reading = await readForLane({
		...input,
		source: { ...input.source, body: JSON.stringify(source) },
	});
	if (reading.kind !== "read") throw new Error(JSON.stringify(reading));
	const members = reading.doc.modules[reading.doc.moduleOrder[1] ?? ""];
	expect(members?.caseListConfig?.filter).toMatchObject({
		kind: "term",
		term: { kind: "session-user-property", source: "worker-record" },
	});
}, 120_000);

it.each([
	["2.9", "term"],
	["'2'", "term"],
	["position()", "call"],
	["if(case_name = 'Ada', true(), 2)", "if"],
	["cond(case_name = 'Ada', true(), 2)", "if"],
	["2 and true()", "and"],
] as const)(
	"keeps the stored XPath node test %s",
	async (filter, kind) => {
		const input = laneInputOf(retainedBase("hq-case-management"));
		const source = JSON.parse(input.source.body ?? "{}");
		source.modules[1].case_details.short.filter = filter;
		const reading = await readForLane({
			...input,
			source: { ...input.source, body: JSON.stringify(source) },
		});
		if (reading.kind !== "read")
			throw new Error(
				JSON.stringify("findings" in reading ? reading.findings : reading.kind),
			);
		const members = reading.doc.modules[reading.doc.moduleOrder[1] ?? ""];
		expect(members?.caseListConfig?.filter).toMatchObject({ kind });
	},
	120_000,
);

it("keeps the separate position inside a collection in the list's filter", async () => {
	const input = JSON.parse(
		readFileSync(
			"proof/hq-reads/worker-choice-journeys/mixed-case-list-filter-source.json",
			"utf8",
		),
	) as LaneReadInput;
	const source = JSON.parse(input.source.body ?? "{}");
	source.modules[0].case_details.short.filter =
		"count(instance('casedb')/casedb/case[@case_type='visit'][position() = 2][case_name = 'Baraka'])";
	const reading = await readForLane({
		...input,
		source: { ...input.source, body: JSON.stringify(source) },
	});
	if (reading.kind !== "read")
		throw new Error(
			JSON.stringify("findings" in reading ? reading.findings : reading.kind),
		);
	const list = reading.doc.modules[reading.doc.moduleOrder[0]].caseListConfig;
	const filter = list?.filter;
	if (filter?.kind !== "count" || filter.via.kind !== "cases")
		throw new Error(JSON.stringify(filter));
	expect(filter.via.where).toHaveLength(3);
	expect(filter.via.where[1]).toMatchObject({
		kind: "eq",
		left: { kind: "call", fn: "position", args: [] },
	});
}, 120_000);
