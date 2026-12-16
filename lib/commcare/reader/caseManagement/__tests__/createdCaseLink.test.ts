import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	addFixtureField,
	buildDoc,
	caseListConfig,
	editDoc,
} from "@/lib/__tests__/docHelpers";
import { recordDialectRoundTrip } from "@/lib/agent/authoring/recordRoundTrip";
import { planFormCaseWire } from "@/lib/commcare/casePlacementPlan";
import {
	formLinkProjectionContext,
	projectAfterSubmit,
	sessionDataRef,
} from "@/lib/commcare/formLinkProjection";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import {
	blueprintDocSchema,
	type CaseOperation,
	type Field,
	NEW_APP_SETTINGS,
} from "@/lib/domain";
import { appCaseRelationCatalog } from "@/lib/domain/appCaseRelations";
import { automaticCarryInputs } from "@/lib/domain/caseLinkOwners";
import { CaseRelationCatalog } from "@/lib/domain/caseRelations";
import {
	concat,
	type Expression,
	eq,
	formField,
	ifExpr,
	literal,
	term,
} from "@/lib/domain/expression";
import { proseText } from "@/lib/domain/prose";
import { exportedBody, inputFor } from "../../__tests__/novaExport";
import { readHqApp } from "./heldReading";

const SOURCE = testUuid("review-form");
const EPISODES = testUuid("episodes-menu");
const FOLLOWUP = testUuid("refer-form");
const CHILD = testUuid("allocated-episode");
const SECOND = testUuid("second-episode");
const REVIEW = testUuid("review-episode");
const VISITS = testUuid("visits-menu");
const VISIT = testUuid("visit");
const NAME = testUuid("episode-name");
const NOTE = testUuid("note");
const REFERRAL = testUuid("referral-id");
const COPIED = testUuid("copied-episode-id");
const allocated = term({
	kind: "session-datum",
	datum: { kind: "new-child-case", caseType: "episode", operation: CHILD },
});
const referral = {
	identifier: "referral",
	targetType: "household",
	relationship: "child",
} as const;

/** A numbered slot supplies its ID to Save to Case. In the other examples,
 * Case Management and Save to Case each create their own episode. */
function episodeDoc(
	scenario:
		| 0
		| 1
		| "repeat"
		| "block"
		| "interleaved"
		| "closed-visit"
		| "extension",
	conversionId?: Expression,
) {
	const copyId = typeof scenario === "number";
	const repeated = scenario === "repeat" || scenario === "interleaved";
	const withVisit = scenario === "closed-visit" || scenario === "extension";
	const list = () => caseListConfig([{ field: "case_name", header: "Name" }]);
	const built = buildDoc({
		appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "android" },
		caseTypes: [
			{ name: "household", properties: [] },
			{ name: "episode", properties: [{ name: "note", label: "Note" }] },
			{ name: "reviewed", properties: [] },
			...(withVisit ? [{ name: "visit", properties: [] }] : []),
		],
		modules: [
			{
				name: "Households",
				caseType: "household",
				caseListConfig: list(),
				forms: [
					{
						uuid: SOURCE,
						name: "Review",
						type: "followup",
						fields: [{ kind: "text", id: "episode_name", uuid: NAME }],
						formLinks: [
							{
								target: {
									type: "form",
									moduleUuid: EPISODES,
									formUuid: FOLLOWUP,
								},
							},
						],
					},
				],
			},
			{
				uuid: EPISODES,
				name: "Episodes",
				caseType: "episode",
				caseListConfig: list(),
				forms: [
					{
						uuid: FOLLOWUP,
						name: "Refer",
						type: "followup",
						fields: [
							{ kind: "text", id: "note", uuid: NOTE },
							{ kind: "text", id: "referral_id", uuid: REFERRAL },
						],
					},
				],
			},
			...(withVisit
				? [
						{
							uuid: VISITS,
							name: "Visits",
							caseType: "visit",
							caseListMenuItem: {},
							caseListConfig: list(),
							forms: [],
						},
					]
				: []),
		],
	});
	const child: CaseOperation = {
		uuid: CHILD,
		id: "episode",
		action: "create",
		caseType: "episode",
		target: { kind: "new" },
		name: term(formField(NAME)),
		links: [
			{
				identifier: "parent",
				relationship: "child",
				targetType: "household",
				target: { kind: "session" },
			},
		],
	};
	return editDoc(built, (doc) => {
		const source = doc.forms[SOURCE].caseOperations;
		if (!source) throw new Error("Expected a household follow-up.");
		if (withVisit) {
			// Both this visit and the following episode need fresh placement.
			source.push({
				...child,
				uuid: VISIT,
				id: "visit",
				caseType: "visit",
				...(scenario === "closed-visit" && { closeAfter: true as const }),
				links: [
					{
						identifier: "parent",
						relationship: scenario === "extension" ? "extension" : "child",
						targetType: "household",
						target: { kind: "session" },
					},
				],
			});
		} else {
			child.placement = {
				kind: "basic",
				slot: "subcase",
				index: scenario === 1 || repeated ? 1 : 0,
			};
		}
		if (scenario === "block")
			source.push({
				uuid: testUuid("another-household"),
				id: "another_household",
				action: "create",
				caseType: "household",
				target: { kind: "new" },
				name: term(formField(NAME)),
				placement: {
					kind: "save-to-case",
					path: ["nova_operations", "another_household"],
				},
			});
		if (scenario === 1)
			source.push({
				...child,
				uuid: testUuid("first-episode"),
				id: "first_episode",
				placement: { kind: "basic", slot: "subcase", index: 0 },
			});
		source.push(
			copyId ? { ...child, condition: { kind: "match-none" as const } } : child,
			{
				uuid: REVIEW,
				id: "review",
				action: "create",
				caseType: "episode",
				target: copyId ? { kind: "new", expr: allocated } : { kind: "new" },
				name: term(formField(NAME)),
				...(!conversionId && { retype: "reviewed" }),
				placement: {
					kind: "save-to-case",
					path: ["nova_operations", "review"],
				},
			},
		);
		if (scenario === "interleaved")
			source.push({
				...child,
				uuid: SECOND,
				id: "second_episode",
				placement: { kind: "basic", slot: "subcase", index: 2 },
			});
		if (repeated) {
			const repeat = testUuid("past-episodes");
			const name = testUuid("past-episode-name");
			addFixtureField(doc, SOURCE, {
				uuid: repeat,
				id: "past_episodes",
				kind: "repeat",
				repeat_mode: "user_controlled",
				label: proseText("Past episodes"),
			});
			addFixtureField(doc, repeat, {
				uuid: name,
				id: "past_name",
				kind: "text",
				label: proseText("Past episode name"),
			});
			// The root child holds index 1. This row takes index 0 even though
			// the repeat's operations follow the root operations in the form.
			source.push({
				...child,
				uuid: testUuid("past-episode"),
				id: "past_episode",
				forEach: { repeat },
				name: term(formField(name)),
				placement: { kind: "basic", slot: "subcase-row" },
			});
		}
		if (conversionId)
			source.push({
				action: "update",
				uuid: testUuid("retype-episode"),
				id: "convert",
				caseType: "episode",
				target: { kind: "expression", expr: conversionId },
				retype: "reviewed",
				placement: {
					kind: "save-to-case",
					path: ["nova_operations", "convert"],
					keepTargetId: true,
				},
			});
		// A populated update and an unguarded lookup leave the incoming type alone.
		doc.forms[FOLLOWUP].caseOperations = [
			{
				uuid: testUuid("refer-episode"),
				id: "episode",
				action: "own",
				writes: [{ property: "note", value: term(formField(NOTE)) }],
				links: [
					{
						...referral,
						target: { kind: "expression", expr: term(formField(REFERRAL)) },
						nativeIndex: "lookup",
					},
				],
				placement: {
					kind: "save-to-case",
					path: ["nova_operations", "episode"],
				},
			},
		];
	});
}

function projectedDatums(doc: ReturnType<typeof episodeDoc>) {
	blueprintDocSchema.parse(toPersistableDoc(doc));
	const verdict = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
	if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
	const link = projectAfterSubmit(doc, formLinkProjectionContext(doc), SOURCE);
	return link?.links[0]?.children.filter((child) => child.type === "datum");
}

function expectFirstEpisode(doc: ReturnType<typeof episodeDoc>) {
	expect(projectedDatums(doc)).toContainEqual({
		type: "datum",
		id: "case_id",
		value: sessionDataRef("case_id_new_episode_0"),
	});
}

function linkedEpisodes(
	slot: 0 | 1,
	conversionId?: Expression,
	...fields: Field[]
) {
	const doc = editDoc(episodeDoc(slot, conversionId), (doc) => {
		for (const field of fields) addFixtureField(doc, SOURCE, field);
	});
	expectFirstEpisode(doc);
	return doc;
}

async function readEpisodes(doc: ReturnType<typeof episodeDoc>) {
	const outcome = readHqApp(
		await inputFor(exportedBody(doc), {
			recordDialect: recordDialectRoundTrip,
		}),
	);
	if (outcome.kind !== "read")
		throw new Error(JSON.stringify(outcome.findings));
	expect(outcome.defects).toEqual([]);
	return outcome.draft.doc;
}

it("keeps the referral on both the listed episode and the reviewed case Android carries into the form", async () => {
	const doc = linkedEpisodes(0);
	const graph = appCaseRelationCatalog(doc);
	expect(graph.edges("episode", "referral")).toEqual([referral]);
	expect(graph.edges("reviewed", "referral")).toEqual([referral]);

	const read = await readEpisodes(doc);
	const source = read.forms[read.formOrder[read.moduleOrder[0]][0]];
	const creates = source.caseOperations?.filter((op) => op.action === "create");
	expect(creates).toMatchObject([
		{
			condition: { kind: "match-none" },
			placement: { kind: "basic", slot: "subcase", index: 0 },
		},
		{
			retype: "reviewed",
			target: {
				kind: "new",
				expr: term({
					kind: "session-datum",
					datum: {
						kind: "new-child-case",
						caseType: "episode",
						operation: creates?.[0]?.uuid,
					},
				}),
			},
		},
	]);
	const stored = new CaseRelationCatalog(read.caseTypes ?? []);
	expect(stored.edges("episode", "referral")).toEqual([referral]);
	expect(stored.edges("reviewed", "referral")).toEqual([referral]);
});

function carriedEpisodeTypes(doc: ReturnType<typeof episodeDoc>) {
	return automaticCarryInputs(doc, SOURCE)
		?.choices.find((choice) => choice.uuid === CHILD)
		?.types.sort();
}

const copiedId = {
	kind: "hidden",
	uuid: COPIED,
	id: "copied_episode_id",
	calculate: allocated,
} as const;

it.each([
	{ via: "concat", id: concat(allocated, term(literal(""))), fields: [] },
	{ via: "a Hidden Value", id: term(formField(COPIED)), fields: [copiedId] },
])(
	"follows a raw update that reads the child ID through $via",
	async ({ id, fields }) => {
		const doc = linkedEpisodes(0, id, ...fields);
		expect(carriedEpisodeTypes(doc)).toEqual(["reviewed"]);
		const graph = appCaseRelationCatalog(doc);
		expect(graph.edges("reviewed", "referral")).toEqual([referral]);
		const read = await readEpisodes(doc);
		const stored = new CaseRelationCatalog(read.caseTypes ?? []);
		expect(stored.edges("reviewed", "referral")).toEqual([referral]);
	},
);

it("keeps both episode types when a second Hidden Value can choose another ID", async () => {
	const choice = testUuid("episode-choice");
	const doc = linkedEpisodes(0, term(formField(choice)), copiedId, {
		kind: "hidden",
		uuid: choice,
		id: "episode_choice",
		calculate: ifExpr(
			eq(formField(NAME), literal("new")),
			term(formField(COPIED)),
			term(formField(NAME)),
		),
	});
	expect(carriedEpisodeTypes(doc)).toEqual(["episode", "reviewed"]);
	const read = await readEpisodes(doc);
	const stored = new CaseRelationCatalog(read.caseTypes ?? []);
	expect(stored.edges("reviewed", "referral")).toEqual([referral]);
});

it.each([
	"conditional group",
	"conditional repeat",
	"possibly empty repeat",
	"required group",
])("follows a calculated ID suffix inside a %s", (container) => {
	const suffix = testUuid("episode-suffix");
	const outer = testUuid("episode-details");
	const inner = testUuid("episode-codes");
	const optional = container !== "required group";
	const show = eq(formField(NAME), literal("other"));
	const mayHaveNoRow = container === "possibly empty repeat";
	const built = episodeDoc(0, concat(allocated, term(formField(suffix))));
	const doc = editDoc(built, (doc) => {
		addFixtureField(doc, SOURCE, {
			uuid: outer,
			id: "details",
			label: proseText("Details"),
			...(optional && !mayHaveNoRow && { relevant: show }),
			...(container === "conditional repeat" || mayHaveNoRow
				? {
						kind: "repeat" as const,
						repeat_mode: "count_bound" as const,
						repeat_count: mayHaveNoRow
							? ifExpr(show, term(literal(1)), term(literal(0)))
							: term(literal(1)),
					}
				: { kind: "group" as const }),
		});
		addFixtureField(doc, outer, { uuid: inner, id: "codes", kind: "group" });
		addFixtureField(doc, inner, {
			uuid: suffix,
			id: "suffix",
			kind: "hidden",
			calculate: term(literal("-other")),
		});
	});
	expectFirstEpisode(doc);
	// The suffix is blank when Details is skipped. Only then can the
	// raw update reach the original episode passed to Refer.
	expect(carriedEpisodeTypes(doc)).toEqual(
		optional ? ["episode", "reviewed"] : ["episode"],
	);
	const graph = appCaseRelationCatalog(doc);
	expect(graph.edges("reviewed", "referral")).toEqual(
		optional ? [referral] : [],
	);
});

it("allows the worker to replace a Text question’s starting episode ID", () => {
	const doc = linkedEpisodes(0, term(formField(COPIED)), {
		kind: "text",
		uuid: COPIED,
		id: "episode_id",
		label: proseText("Episode ID"),
		default_value: allocated,
	});
	expect(carriedEpisodeTypes(doc)).toEqual(["episode", "reviewed"]);
});

it("refuses a date property that Refer can reach with a text answer after conversion", () => {
	const doc = linkedEpisodes(0, term(formField(COPIED)), copiedId);
	const verdict = mutationCommitVerdict(
		doc,
		[
			{
				kind: "setCaseProperty",
				caseType: "reviewed",
				property: { name: "note", label: proseText("Note"), data_type: "date" },
			},
		],
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	expect(verdict).toMatchObject({
		ok: false,
		findings: [
			{
				code: "CASE_OPERATION_TARGET_TYPE_MISMATCH",
				location: { formUuid: FOLLOWUP },
				details: { reason: "type-change" },
			},
		],
	});
});

it("ignores an overwritten starting ID and an ID used only in a test", () => {
	const doc = linkedEpisodes(0, term(formField(COPIED)), {
		...copiedId,
		default_value: allocated,
		calculate: ifExpr(
			eq(allocated, literal("other")),
			term(literal("another")),
			term(formField(NAME)),
		),
	});
	expect(carriedEpisodeTypes(doc)).toEqual(["episode"]);
	expect(appCaseRelationCatalog(doc).edges("reviewed", "referral")).toEqual([]);
});

it("keeps the starting ID that a root create captures before the Hidden Value recalculates", () => {
	const doc = editDoc(episodeDoc(0), (doc) => {
		addFixtureField(doc, SOURCE, {
			...copiedId,
			default_value: allocated,
			calculate: term(formField(NAME)),
		});
		const form = doc.forms[SOURCE];
		const create = form.caseOperations?.find((op) => op.uuid === REVIEW);
		if (create?.target?.kind !== "new") throw new Error("Expected Review.");
		create.target.expr = term(formField(COPIED));
		// Core runs the Hidden Value's starting answer before Review captures
		// the ID. The worker then enters the name and the calculation changes.
		form.caseChangeGroups = [
			{
				group: "nova_operations",
				defaultPosition: "first",
				beforeDataField: "end",
			},
		];
	});
	expectFirstEpisode(doc);
	expect(appCaseRelationCatalog(doc).edges("reviewed", "referral")).toEqual([
		referral,
	]);
});

it("leaves the referral off the reviewed case when the link carries its earlier sibling", () => {
	const graph = appCaseRelationCatalog(linkedEpisodes(1));
	expect(graph.edges("episode", "referral")).toEqual([referral]);
	expect(graph.edges("reviewed", "referral")).toEqual([]);
});

function chooseTwoEpisodes(
	doc: ReturnType<typeof episodeDoc>,
	firstTag: string,
) {
	return editDoc(doc, (doc) => {
		doc.forms[FOLLOWUP].caseSelections = [firstTag, "current"].map(
			(tag, index) => ({
				uuid: testUuid(`episode-choice-${index}`),
				name: index === 0 ? "Earlier episode" : "Current episode",
				tag,
				caseType: "episode",
				source: { kind: "choose", module: EPISODES },
			}),
		);
	});
}

// HQ removes the first generated ID only when the first choice has that
// same tag. The second choice supplies the record that saves the referral.
it.each([
	{ firstTag: "new_episode_0", current: 1, reviewed: [referral] },
	{ firstTag: "earlier", current: 0, reviewed: [] },
])(
	"carries episode $current into the second choice when the first tag is $firstTag",
	async ({ firstTag, current, reviewed }) => {
		const doc = chooseTwoEpisodes(episodeDoc(1), firstTag);
		expect(projectedDatums(doc)).toEqual([
			{
				type: "datum",
				id: `case_id_${firstTag}`,
				value: sessionDataRef("case_id_new_episode_0"),
			},
			{
				type: "datum",
				id: "case_id_current",
				value: sessionDataRef(`case_id_new_episode_${current}`),
			},
		]);
		const graph = appCaseRelationCatalog(doc);
		expect(graph.edges("episode", "referral")).toEqual([referral]);
		expect(graph.edges("reviewed", "referral")).toEqual(reviewed);

		const read = await readEpisodes(doc);
		const stored = new CaseRelationCatalog(read.caseTypes ?? []);
		expect(stored.edges("episode", "referral")).toEqual([referral]);
		expect(stored.edges("reviewed", "referral")).toEqual(reviewed);
	},
);

// A repeated Basic child occupies a slot without supplying a session ID.
// A create held in Save to Case takes no slot at all.
it.each([
	{ before: "repeat", firstTag: "new_episode_0", slot: 1 },
	{ before: "block", firstTag: "new_episode_1", slot: 0 },
] as const)(
	"carries the same root episode into both choices with a preceding $before",
	async ({ before, firstTag, slot }) => {
		const doc = chooseTwoEpisodes(episodeDoc(before), firstTag);
		expect(projectedDatums(doc)).toEqual([
			{
				type: "datum",
				id: `case_id_${firstTag}`,
				value: sessionDataRef(`case_id_new_episode_${slot}`),
			},
			{
				type: "datum",
				id: "case_id_current",
				value: sessionDataRef(`case_id_new_episode_${slot}`),
			},
		]);
		const graph = appCaseRelationCatalog(doc);
		expect(graph.edges("episode", "referral")).toEqual([referral]);
		expect(graph.edges("reviewed", "referral")).toEqual([]);

		const read = await readEpisodes(doc);
		const source = read.forms[read.formOrder[read.moduleOrder[0]][0]];
		const creates = source.caseOperations?.filter(
			(op) => op.action === "create",
		);
		expect(creates).toHaveLength(3);
		expect(creates).toContainEqual(
			expect.objectContaining({
				caseType: "episode",
				placement: { kind: "basic", slot: "subcase", index: slot },
			}),
		);
		expect(creates).toContainEqual(
			expect.objectContaining(
				before === "repeat"
					? { placement: { kind: "basic", slot: "subcase-row" } }
					: {
							caseType: "household",
							placement: expect.objectContaining({ kind: "save-to-case" }),
						},
			),
		);
		const review = creates?.find((op) => op.retype === "reviewed");
		expect(review?.placement?.kind).toBe("save-to-case");
		expect(review?.target).toEqual({ kind: "new" });
		const stored = new CaseRelationCatalog(read.caseTypes ?? []);
		expect(stored.edges("episode", "referral")).toEqual([referral]);
		expect(stored.edges("reviewed", "referral")).toEqual([]);
	},
);

describe("episode link placement", () => {
	function datum(tag: string, from: string) {
		return {
			type: "datum",
			id: `case_id_${tag}`,
			value: sessionDataRef(`case_id_new_${from}`),
		};
	}

	it("skips the retyped block between two Basic children after a repeat", () => {
		const doc = chooseTwoEpisodes(episodeDoc("interleaved"), "new_episode_1");
		expect(projectedDatums(doc)).toEqual([
			datum("new_episode_1", "episode_1"),
			datum("current", "episode_2"),
		]);
		expect(planFormCaseWire(doc, SOURCE)).toMatchObject({
			kind: "basic",
			datums: [{ operationUuid: CHILD }, { operationUuid: SECOND }],
			saveToCase: [{ subject: { operationUuid: REVIEW }, held: true }],
		});
	});

	it("reuses the first Basic child after a visit created and closed in a block", () => {
		const doc = chooseTwoEpisodes(episodeDoc("closed-visit"), "new_episode_1");
		expect(projectedDatums(doc)).toEqual([
			datum("new_episode_1", "episode_0"),
			datum("current", "episode_0"),
		]);
		expect(planFormCaseWire(doc, SOURCE)).toMatchObject({
			kind: "basic",
			datums: [{ operationUuid: CHILD }],
			saveToCase: [
				{ subject: { operationUuid: VISIT }, held: false },
				{ subject: { operationUuid: REVIEW }, held: true },
			],
		});
	});

	it("reuses the second Advanced open when a visit extension is carried first", () => {
		const chosen = chooseTwoEpisodes(episodeDoc("extension"), "new_episode_0");
		const doc = editDoc(chosen, (doc) => {
			doc.forms[FOLLOWUP].caseSelections?.unshift({
				uuid: testUuid("visit-choice"),
				name: "Visit",
				tag: "visit",
				caseType: "visit",
				source: { kind: "choose", module: VISITS },
			});
		});
		expect(projectedDatums(doc)).toEqual([
			datum("visit", "visit_0"),
			datum("new_episode_0", "episode_1"),
			datum("current", "episode_1"),
		]);
		expect(planFormCaseWire(doc, SOURCE)).toMatchObject({
			kind: "advanced",
			datums: [{ operationUuid: VISIT }, { operationUuid: CHILD }],
			saveToCase: [{ subject: { operationUuid: REVIEW }, held: true }],
		});
	});

	it("opens an episode extension when the first choice consumes the ordinary child", () => {
		const extended = episodeDoc("extension");
		const source = extended.forms[SOURCE].caseOperations;
		const child = source?.find((operation) => operation.uuid === CHILD);
		const extension = source?.find((operation) => operation.uuid === VISIT);
		if (!source || child?.action !== "create" || extension?.action !== "create")
			throw new Error("Expected the child and its sibling extension.");
		const reordered = editDoc(extended, (doc) => {
			doc.forms[SOURCE].caseOperations = [
				...source.filter((operation) => operation.action !== "create"),
				child,
				{ ...extension, caseType: "episode" },
			];
		});
		const doc = chooseTwoEpisodes(reordered, "new_episode_0");
		expect(projectedDatums(doc)).toEqual([
			datum("new_episode_0", "episode_0"),
			datum("current", "episode_1"),
		]);
		expect(planFormCaseWire(doc, SOURCE)).toMatchObject({
			kind: "advanced",
			datums: [{ operationUuid: CHILD }, { operationUuid: VISIT }],
		});
	});
});
