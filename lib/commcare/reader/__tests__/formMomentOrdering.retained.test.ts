/**
 * `now()` ordered in a question's display condition, over the retained
 * `hq-questions` base with its first form's `phone` question given the
 * condition, as HQ's form builder saves it: the `relevant` of its bind, and
 * HQ's own question summary saying the question has one.
 *
 * Contract: a form slot holds `now()` against a number as Core's own numeric
 * ordering (`deviceNumeric`): Core orders a `Date` against a number by its day
 * count (`XPathCmpExpr.evalRaw`, `FunctionUtils.toNumeric`,
 * `DateUtils.daysSinceEpoch`), and the form rule set reads the comparison that
 * way (`typeChecker.ts::usesDeviceNumericOrdering`), so the record slots'
 * placement of the same ordering (`moment-against-number`, under each slot's
 * entry) never reaches it. A moment against a moment is held as Nova's
 * comparison of moments, and the reading names the first publish's
 * `instant-comparison` change at the question. The plausible failure: the
 * record slots' guard placing a form's numeric ordering under an entry, or
 * a form reading that holds another comparison than the one Core runs.
 *
 * HQ's summary is edited with the source because acceptance holds the
 * reading to it (`summaryAgreement.ts`): an edit of the source alone reads
 * `read-back-differs` (`summary`) for any condition, even `/data/age > 5`.
 */
import { describe, expect, it } from "vitest";
import { laneInputOf, retainedBase } from "@/__tests__/helpers/retainedHqApps";
import { readForLane } from "@/proof/reader/laneReading";

const PHONE =
	'<bind vellum:nodeset="#form/phone" nodeset="/data/phone" type="xsd:string" />';

const escaped = (text: string) =>
	text.replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** `hq-questions` read with its `phone` question shown only where `condition` holds. */
async function readWithCondition(condition: string) {
	const base = retainedBase("hq-questions");
	const source = JSON.parse(base.source.body as string) as {
		modules: { forms: { unique_id: string }[] }[];
		_attachments: Record<string, string>;
	};
	const application = JSON.parse(base.application.body as string) as {
		modules: {
			forms: { questions: { value: string; relevant: unknown }[] }[];
		}[];
	};
	const form = source.modules[0]?.forms[0];
	if (form === undefined) throw new Error("hq-questions holds no form.");
	const name = `${form.unique_id}.xml`;
	const xml = source._attachments[name] as string;
	if (xml.split(PHONE).length !== 2)
		throw new Error("The form's source holds the phone bind once.");
	source._attachments[name] = xml.replace(
		PHONE,
		`<bind vellum:nodeset="#form/phone" nodeset="/data/phone" type="xsd:string" vellum:relevant="${escaped(
			condition.replaceAll("/data/", "#form/"),
		)}" relevant="${escaped(condition)}" />`,
	);
	const summarized = application.modules[0]?.forms[0]?.questions.find(
		(question) => question.value === "/data/phone",
	);
	if (summarized === undefined)
		throw new Error("HQ's summary holds the phone question.");
	summarized.relevant = condition;
	const reading = await readForLane(
		laneInputOf({
			...base,
			source: { ...base.source, body: JSON.stringify(source) },
			application: {
				...base.application,
				body: JSON.stringify(application),
			},
		}),
	);
	if (reading.kind !== "read")
		throw new Error(
			`Expected the condition held, the reading was ${reading.kind}: ${JSON.stringify(
				reading.kind === "account"
					? reading.findings.map((one) => [one.code, one.detail])
					: reading,
			)}`,
		);
	const phone = Object.values(reading.doc.fields).find(
		(field) => field.id === "phone",
	);
	return {
		reading,
		relevant: phone && "relevant" in phone ? phone.relevant : undefined,
	};
}

const NOW = { kind: "now" };
const number = (value: number) => ({
	kind: "term",
	term: { kind: "literal", value },
});

describe("now() ordered in a question's display condition", () => {
	it("holds a condition with no moment in it, the control", async () => {
		const { relevant } = await readWithCondition("/data/age > 5");
		expect(relevant).toMatchObject({ kind: "gt", right: number(5) });
	}, 180_000);

	it.each([
		["now() > 20000", { kind: "gt", left: NOW, right: number(20000) }],
		["now() >= 20000.5", { kind: "gte", left: NOW, right: number(20000.5) }],
		["now() > -1", { kind: "gt", left: NOW, right: number(-1) }],
		["0 < now()", { kind: "lt", left: number(0), right: NOW }],
	] as const)(
		"holds %s as Core's own numeric ordering",
		async (condition, tree) => {
			const { reading, relevant } = await readWithCondition(condition);
			expect(relevant).toEqual({ ...tree, deviceNumeric: true });
			expect(
				reading.firstPublishPlaces.find(
					(one) => one.id === "instant-comparison",
				),
			).toBeUndefined();
		},
		180_000,
	);

	// Beside a comparison Nova prints otherwise, the slot is leveled, and the
	// leveling's guard of a number ordered against a moment
	// (`expressions/index.ts::ordersNumberAgainstMoment`) leaves Core's own
	// numeric ordering held.
	it("holds now() > 20000 beside a comparison of moments the first publish changes", async () => {
		const { reading, relevant } = await readWithCondition(
			"now() > 20000 and /data/seen_at > '2020-01-01T00:00:00.000Z'",
		);
		expect(relevant).toMatchObject({
			kind: "and",
			clauses: [
				{ kind: "gt", left: NOW, right: number(20000), deviceNumeric: true },
				{ kind: "gt" },
			],
		});
		expect(
			reading.firstPublishPlaces.find((one) => one.id === "instant-comparison")
				?.places,
		).toEqual(["/form/0.0/xform/data/phone"]);
	}, 180_000);

	it("holds now() against a moment as Nova's comparison of moments", async () => {
		const { reading, relevant } = await readWithCondition(
			"now() > '2020-01-01T00:00:00.000Z'",
		);
		expect(relevant).toMatchObject({
			kind: "gt",
			left: NOW,
			right: {
				kind: "term",
				term: { kind: "literal", value: "2020-01-01T00:00:00.000Z" },
			},
		});
		expect(relevant).not.toHaveProperty("deviceNumeric");
		expect(
			reading.firstPublishPlaces.find((one) => one.id === "instant-comparison")
				?.places,
		).toEqual(["/form/0.0/xform/data/phone"]);
	}, 180_000);
});
