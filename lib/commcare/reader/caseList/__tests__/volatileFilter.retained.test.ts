/**
 * `random()` in a case list's filter, over the retained `hq-case-lists` base
 * (Patients, a list the device filters).
 *
 * Contract: a filter that draws `random()` per case is held as CommCare runs
 * it (the 2026-12-08 ruling on volatile functions): both workers test each
 * case with a fresh draw as the list loads (`XPathRandomFunc.evalBody`; the
 * walks `proof/formplayer/test_case_list_aggregates.py::test_web_apps_draws_a_random_filter_for_each_case_on_each_load`
 * and `proof/android/test_case_lists.py::test_android_draws_a_random_filter_for_each_case_on_each_load`),
 * so the reading holds the call under the held filter entry and no finding
 * stands. The plausible failure: the filter refused as a value outside
 * Nova's predicate (`detail-filter-value-outside-predicate`, `call:random`),
 * which held what Nova checks against what CommCare runs.
 */
import { describe, expect, it } from "vitest";
import { laneInputOf, retainedBase } from "@/__tests__/helpers/retainedHqApps";
import { readForLane } from "@/proof/reader/laneReading";

type Json = Record<string, unknown>;

async function readWithFilter(filter: string) {
	const input = laneInputOf(retainedBase("hq-case-lists"));
	const body = input.source.body;
	if (body === undefined) throw new Error("The base holds its app source.");
	const app = JSON.parse(body) as { modules: Json[] };
	const [patients] = app.modules;
	if (patients === undefined) throw new Error("The base holds a menu.");
	const short = (patients.case_details as Json).short as Json;
	short.filter = filter;
	return readForLane({
		...input,
		source: { ...input.source, body: JSON.stringify(app) },
	});
}

describe("a case list filter that draws random()", () => {
	it("holds random() > 0.5 as the list's filter, with no finding", async () => {
		const reading = await readWithFilter("random() > 0.5");
		if (reading.kind !== "read")
			throw new Error(
				`Expected the filter held, the reading was ${reading.kind}: ${JSON.stringify(
					reading.kind === "account"
						? reading.findings.map((one) => [one.code, one.detail])
						: reading,
				)}`,
			);
		const [menu] = reading.doc.moduleOrder;
		expect(
			menu === undefined
				? undefined
				: reading.doc.modules[menu]?.caseListConfig?.filter,
		).toEqual({
			kind: "gt",
			left: { kind: "call", fn: "random", args: [] },
			right: { kind: "term", term: { kind: "literal", value: 0.5 } },
		});
	}, 180_000);
});
