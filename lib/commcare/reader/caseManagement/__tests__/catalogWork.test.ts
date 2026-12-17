/**
 * A team can have many different follow-up forms recording the same day.
 * Reading each question kind again for every other writer of the property
 * turns a count of the writers into a comparison of all pairs.
 */
import { expect, it } from "vitest";
import { buildDoc, f } from "@/lib/__tests__/docHelpers";
import { basicCaseReading, projectLoadedClockDays } from "../basicActions";
import { readCaseCatalog } from "../catalog";
import { readCases } from "./caseReading";

async function work(forms: number) {
	const doc = buildDoc({
		modules: [
			{
				name: "Patients",
				caseType: "patient",
				forms: Array.from({ length: forms }, (_, i) => ({
					name: `Visit ${i + 1}`,
					type: "followup" as const,
					fields: [
						f({
							kind: "date",
							id: "visited",
							label: "Visit date",
							caseWrite: { caseType: "patient", property: "visited_on" },
						}),
					],
				})),
			},
		],
	});
	const read = await readCases(doc);
	expect(read.whole?.kind).toBe("read");
	expect(read.forms).toHaveLength(forms);
	// Repeat just the catalog stage over the questions read from the
	// published forms. Count real access to their kinds, independent of
	// clock speed, including repeated visits to the same object.
	let reads = 0;
	for (const form of read.forms) {
		const field = basicCaseReading(form)?.operations[0]?.writes[0]?.value.field;
		if (field?.kind !== "date")
			throw new Error("Expected a direct date answer");
		const kind = field.kind;
		Object.defineProperty(field, "kind", {
			get() {
				reads++;
				return kind;
			},
		});
	}
	const { ctx } = read;
	readCaseCatalog(ctx, ctx.draft);
	expect(ctx.draft.caseTypes?.[0]?.properties.map(({ name }) => name)).toEqual([
		"visited_on",
	]);
	expect(reads).toBeGreaterThanOrEqual(forms);
	return reads;
}

it("checks all writers of a shared calendar day in proportion to the number of forms", async () => {
	const small = await work(5);
	const large = await work(25);
	expect(large).toBeLessThanOrEqual(6 * small);
});

it.each([4, 20])(
	"looks up the starting answers for %i calculated clocks in a single pass",
	async (size) => {
		const numbers = Array.from({ length: size }, (_, i) => i);
		const doc = buildDoc({
			caseTypes: [
				{
					name: "patient",
					properties: numbers.map((i) => ({
						name: `day_${i}`,
						label: `Day ${i}`,
						data_type: "date" as const,
					})),
				},
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					forms: [
						{
							name: "Visit",
							type: "followup",
							fields: numbers.flatMap((i) => [
								f({
									kind: "datetime",
									id: `start_${i}`,
									label: `Arrival ${i}`,
									default_value: { kind: "now" },
								}),
								f({
									kind: "hidden",
									id: `stamp_${i}`,
									answerType: "datetime",
									calculate: { kind: "now" },
									caseWrite: { caseType: "patient", property: `day_${i}` },
								}),
							]),
						},
					],
				},
			],
		});
		const read = await readCases(doc);
		expect(read.whole?.kind).toBe("read");
		const [form] = read.forms;
		const xform = form.xform;
		if (!xform) throw new Error("Expected the visit form");
		const rows = basicCaseReading(form)?.operations[0]?.writes;
		expect(rows).toHaveLength(size);
		expect(rows?.every((row) => row.value.day && !row.dayProjection)).toBe(
			true,
		);
		expect(xform.setvalues.length).toBeGreaterThanOrEqual(size);
		// A fresh source with the same starting answers. Each target is
		// unrelated to every saved clock, so a linear search always misses.
		let visits = 0;
		form.xform = {
			...xform,
			setvalues: xform.setvalues.map((row) => ({
				...row,
				get event() {
					visits++;
					return row.event;
				},
			})),
		};
		projectLoadedClockDays(form, () => false);
		expect(visits).toBeGreaterThan(0);
		expect(visits).toBeLessThanOrEqual(3 * xform.setvalues.length);
		expect(basicCaseReading(form)?.operations[0]?.writes).toEqual(rows);
	},
);
