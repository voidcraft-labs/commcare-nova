/**
 * A moment ordered against a moment, `now() > '2020-01-01T00:00:00.000Z'`,
 * in the other record slots that take a condition or a value, over the
 * retained bases that hold each: a child-record tab's row filter
 * (`hq-case-management`), a list action's display condition
 * (`hq-empty-search`), a menu's and a form's badge and a form's display
 * condition (`hq-menus`), and the line above a case's forms and a calculated
 * lookup value (`hq-case-lists`).
 *
 * Contract: each slot holds the comparison as the case list's own slots do
 * (`momentComparison.retained.test.ts`): as Nova's comparison of moments,
 * with the first publish's `instant-comparison` change named at the slot,
 * alone and beside a condition with no moment in it, and the same slot
 * reads clean with that neutral condition alone. A calculated lookup value
 * keeps the text Nova's publish leaves in CommCare HQ as its saved spelling,
 * which is what a reading of the published app saves.
 *
 * The plausible failures: a slot whose print takes no rewrite control, so
 * the reading compares Nova's printed moments with HQ's text and stops
 * (`unrecognized` at the slot's key: the row filter, the badge, the line
 * above the forms, the list action's condition, which the menus' settle
 * compares with the app's expansion); and a lookup value whose saved
 * spelling is HQ's text while a re-read of Nova's publish saves Nova's
 * print (`read-back-differs`, fixed-point).
 */
import { describe, expect, it } from "vitest";
import { laneInputOf, retainedBase } from "@/__tests__/helpers/retainedHqApps";
import type { BlueprintDoc } from "@/lib/domain";
import { readForLane } from "@/proof/reader/laneReading";
import { expandDoc } from "../../../expander";

type Json = Record<string, unknown>;
type App = { modules: Json[] };

const MOMENT = "now() > '2020-01-01T00:00:00.000Z'";

/** The comparison every slot holds for `MOMENT`. */
const HELD = {
	kind: "gt",
	left: { kind: "now" },
	right: {
		kind: "term",
		term: {
			kind: "literal",
			value: "2020-01-01T00:00:00.000Z",
			data_type: "datetime",
		},
	},
};

/** The value at `path` inside `value`, or undefined where a step is missing. */
function pick(value: unknown, ...path: readonly (string | number)[]): unknown {
	return path.reduce<unknown>(
		(at, key) =>
			at === null || typeof at !== "object"
				? undefined
				: (at as Record<string | number, unknown>)[key],
		value,
	);
}

function menu(app: App, index: number): Json {
	const found = app.modules[index];
	if (found === undefined) throw new Error(`The base holds menu ${index}.`);
	return found;
}

function details(app: App, index: number): { short: Json; long: Json } {
	return menu(app, index).case_details as { short: Json; long: Json };
}

async function readWith(base: string, change: (app: App) => void) {
	const input = laneInputOf(retainedBase(base));
	const body = input.source.body;
	if (body === undefined) throw new Error("The base holds its app source.");
	const app = JSON.parse(body) as App;
	change(app);
	return readForLane({
		...input,
		source: { ...input.source, body: JSON.stringify(app) },
	});
}

function moduleAt(doc: BlueprintDoc, index: number) {
	const uuid = doc.moduleOrder[index];
	return uuid === undefined ? undefined : doc.modules[uuid];
}

function firstFormOf(doc: BlueprintDoc, index: number) {
	const uuid = doc.moduleOrder[index];
	const form = uuid === undefined ? undefined : doc.formOrder[uuid]?.[0];
	return form === undefined ? undefined : doc.forms[form];
}

interface Slot {
	readonly name: string;
	readonly base: string;
	/** A condition with no moment in it, which the slot reads clean. */
	readonly neutral: string;
	readonly save: (condition: string) => (app: App) => void;
	/** Where the first publish changes the slot. */
	readonly place: string;
	/** The comparison the reading holds for the slot's condition, or the
	 *  condition itself where the slot holds a value built over it. */
	readonly held: (doc: BlueprintDoc) => unknown;
	/** The tree held where it is not `HELD`. */
	readonly tree?: unknown;
}

const SLOTS: readonly Slot[] = [
	{
		name: "a child-record tab's row filter",
		base: "hq-case-management",
		neutral: "name = 'x'",
		save: (condition) => (app) => {
			// Households' detail as HQ's Case Detail page saves a Members tab over
			// the household's member children, which its registration adds.
			const long = details(app, 0).long;
			long.columns = [
				{
					doc_type: "DetailColumn",
					model: "case",
					field: "name",
					format: "plain",
					header: { en: "Household" },
				},
				{
					doc_type: "DetailColumn",
					model: "case",
					field: "name",
					format: "plain",
					header: { en: "Member" },
				},
			];
			long.tabs = [
				{
					doc_type: "DetailTab",
					starting_index: 0,
					header: { en: "Household" },
				},
				{
					doc_type: "DetailTab",
					starting_index: 1,
					header: { en: "Members" },
					has_nodeset: true,
					nodeset_case_type: "member",
					nodeset_filter: condition,
				},
			];
		},
		place: "/menu/0/case_details/long/tabs/1/nodeset_filter",
		held: (doc) =>
			pick(
				moduleAt(doc, 0)?.caseListConfig,
				"detailTabs",
				1,
				"rowSource",
				"condition",
			),
	},
	{
		name: "a list action's display condition",
		base: "hq-empty-search",
		neutral: "1 = 1",
		save: (condition) => (app) => {
			(menu(app, 0).case_list_form as Json).relevancy_expression = condition;
		},
		place: "/menu/0/case_list_form/relevancy_expression",
		held: (doc) =>
			pick(moduleAt(doc, 0)?.caseListRegistrationForm, "showWhen", "condition"),
	},
	{
		name: "a menu's badge",
		base: "hq-menus",
		neutral: "1 = 1",
		save: (condition) => (app) => {
			menu(app, 1).custom_icons = [
				{
					doc_type: "CustomIcon",
					form: "badge",
					text: {},
					xpath: `if(${condition}, 1, 0)`,
				},
			];
		},
		place: "/menu/1/custom_icons/0/xpath",
		held: (doc) => pick(moduleAt(doc, 1)?.badge, "expression", "cond"),
	},
	{
		name: "a form's badge",
		base: "hq-menus",
		neutral: "1 = 1",
		save: (condition) => (app) => {
			((menu(app, 1).forms as Json[])[0] as Json).custom_icons = [
				{
					doc_type: "CustomIcon",
					form: "badge",
					text: {},
					xpath: `if(${condition}, 1, 0)`,
				},
			];
		},
		place: "/form/1.0/custom_icons/0/xpath",
		held: (doc) => pick(firstFormOf(doc, 1)?.badge, "expression", "cond"),
	},
	{
		name: "a form's display condition",
		base: "hq-menus",
		neutral: "#case/name = 'x'",
		save: (condition) => (app) => {
			((menu(app, 1).forms as Json[])[0] as Json).form_filter = condition;
		},
		place: "/form/1.0/form_filter",
		held: (doc) => firstFormOf(doc, 1)?.displayCondition,
	},
	{
		name: "the line above a case's forms",
		base: "hq-case-lists",
		neutral: "village = 'north'",
		save: (condition) => (app) => {
			Object.assign(details(app, 0).short, {
				persist_case_context: true,
				persistent_case_context_xml: `if(${condition}, 'a', 'b')`,
			});
		},
		place: "/menu/0/case_details/short/persistent_case_context_xml",
		held: (doc) =>
			pick(
				moduleAt(doc, 0)?.caseListConfig,
				"contextAboveForm",
				"expression",
				"cond",
			),
	},
	{
		name: "a calculated lookup value",
		base: "hq-case-lists",
		neutral: "1 = 1",
		save: (condition) => (app) => {
			Object.assign(details(app, 0).short, {
				lookup_enabled: true,
				lookup_action: "org.nova.proof.CASE_LOOKUP",
				lookup_name: "Find a patient",
				lookup_extras: [
					{ key: "mode", value: `if(${condition}, 'a', 'b')` },
					{ key: "force_xpath_parsing", value: "yes" },
				],
				lookup_responses: [{ key: "first" }],
			});
		},
		place: "/menu/0/case_details/short/lookup_extras/0/value",
		held: (doc) =>
			pick(
				moduleAt(doc, 0)?.caseListConfig,
				"deviceLookup",
				"extras",
				0,
				"formula",
				"cond",
			),
		// The lookup value's rule set types no literal (`temporalLiterals.ts::typedWhereRequired`
		// types a record slot's), so the moment stays a literal spelled as one, which the
		// comparison reads as a moment by its shape (`instantOperand.ts::comparisonOperands`).
		tree: {
			...HELD,
			right: {
				kind: "term",
				term: { kind: "literal", value: "2020-01-01T00:00:00.000Z" },
			},
		},
	},
];

/** The condition alone, and beside a condition with no moment in it. */
const SHAPES = [
	["alone", (_neutral: string) => MOMENT, (held: unknown) => held],
	[
		"beside a neutral condition",
		(neutral: string) => `${MOMENT} and ${neutral}`,
		(held: unknown) => (held as { clauses: unknown[] }).clauses[0],
	],
] as const;

function expectRead(reading: Awaited<ReturnType<typeof readForLane>>) {
	if (reading.kind !== "read")
		throw new Error(
			`Expected the slot held, the reading was ${reading.kind}: ${JSON.stringify(
				reading.kind === "account"
					? reading.findings.map((one) => [one.code, one.detail])
					: reading,
			)}`,
		);
	return reading;
}

describe("a moment ordered against a moment in the other record slots", () => {
	for (const slot of SLOTS) {
		it(`reads ${slot.name} clean with a neutral condition alone`, async () => {
			const reading = expectRead(
				await readWith(slot.base, slot.save(slot.neutral)),
			);
			expect(
				reading.firstPublishPlaces.find(
					(one) => one.id === "instant-comparison",
				)?.places ?? [],
			).not.toContain(slot.place);
		}, 180_000);
		for (const [shape, condition, moment] of SHAPES)
			it(`holds it ${shape} in ${slot.name}, naming the first publish's change there`, async () => {
				const reading = expectRead(
					await readWith(slot.base, slot.save(condition(slot.neutral))),
				);
				expect(moment(slot.held(reading.doc))).toEqual(slot.tree ?? HELD);
				expect(
					reading.firstPublishPlaces.find(
						(one) => one.id === "instant-comparison",
					)?.places,
				).toContain(slot.place);
			}, 180_000);
	}

	it("holds a calculated lookup value the publish writes in Nova's print with no saved spelling", async () => {
		const value = `if(${MOMENT}, 'a', 'b')`;
		const reading = expectRead(
			await readWith("hq-case-lists", (app) => {
				Object.assign(details(app, 0).short, {
					lookup_enabled: true,
					lookup_action: "org.nova.proof.CASE_LOOKUP",
					lookup_name: "Find a patient",
					lookup_extras: [
						{ key: "mode", value },
						{ key: "force_xpath_parsing", value: "yes" },
					],
					lookup_responses: [{ key: "first" }],
				});
			}),
		);
		const extra = pick(
			moduleAt(reading.doc, 0)?.caseListConfig,
			"deviceLookup",
			"extras",
			0,
		);
		// Nova's publish writes its own print there, which a saved spelling
		// equal to it would only repeat.
		expect(extra).toMatchObject({ name: "mode" });
		expect(extra).not.toHaveProperty("savedSpelling");
		// That print writes the two moments in microseconds.
		const written = pick(
			expandDoc(reading.doc).modules[0],
			"case_details",
			"short",
			"lookup_extras",
			0,
			"value",
		);
		expect(typeof written).toBe("string");
		expect(written).not.toBe(value);
		expect(written as string).toContain("format-date(coalesce(now(), '')");
	}, 180_000);
});
