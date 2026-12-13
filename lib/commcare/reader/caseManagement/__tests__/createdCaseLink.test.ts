import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig } from "@/lib/__tests__/docHelpers";
import { recordDialectRoundTrip } from "@/lib/agent/authoring/recordRoundTrip";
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
	NEW_APP_SETTINGS,
} from "@/lib/domain";
import { appCaseRelationCatalog } from "@/lib/domain/appCaseRelations";
import { CaseRelationCatalog } from "@/lib/domain/caseRelations";
import { concat, formField, literal, term } from "@/lib/domain/expression";
import { exportedBody, inputFor } from "../../__tests__/novaExport";
import { readHqApp } from "./heldReading";

const SOURCE = testUuid("review-form");
const EPISODES = testUuid("episodes-menu");
const FOLLOWUP = testUuid("refer-form");
const CHILD = testUuid("allocated-episode");
const NAME = testUuid("episode-name");
const NOTE = testUuid("note");
const REFERRAL = testUuid("referral-id");
const referral = {
	identifier: "referral",
	targetType: "household",
	relationship: "child",
} as const;

/** The inactive Basic action allocates an episode ID. Save to Case creates
 * that episode and changes its type. HQ matches the first episode ID in the
 * entry, even when another action allocated the ID that Save to Case uses. */
function linkedEpisodes(slot: 0 | 1, separate = false) {
	const list = () => caseListConfig([{ field: "case_name", header: "Name" }]);
	const doc = buildDoc({
		appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "android" },
		caseTypes: [
			{ name: "household", properties: [] },
			{ name: "episode", properties: [{ name: "note", label: "Note" }] },
			{ name: "reviewed", properties: [] },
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
		placement: { kind: "basic", slot: "subcase", index: slot },
	};
	const source = doc.forms[SOURCE].caseOperations;
	if (!source) throw new Error("Expected a household follow-up.");
	if (slot === 1)
		source.push({
			...child,
			uuid: testUuid("first-episode"),
			id: "first_episode",
			placement: { kind: "basic", slot: "subcase", index: 0 },
		});
	const allocated = term({
		kind: "session-datum",
		datum: { kind: "new-child-case", caseType: "episode", operation: CHILD },
	});
	source.push(
		{ ...child, condition: { kind: "match-none" as const } },
		{
			uuid: testUuid("review-episode"),
			id: "review",
			action: "create",
			caseType: "episode",
			target: {
				kind: "new",
				expr: allocated,
			},
			name: term(formField(NAME)),
			...(!separate && { retype: "reviewed" }),
			placement: { kind: "save-to-case", path: ["nova_operations", "review"] },
		},
	);
	if (separate)
		source.push({
			action: "update",
			uuid: testUuid("retype-episode"),
			id: "convert",
			caseType: "episode",
			target: {
				kind: "expression",
				expr: concat(allocated, term(literal(""))),
			},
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
			placement: { kind: "save-to-case", path: ["nova_operations", "episode"] },
		},
	];
	blueprintDocSchema.parse(toPersistableDoc(doc));
	const verdict = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
	if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
	const link = projectAfterSubmit(doc, formLinkProjectionContext(doc), SOURCE);
	expect(link?.links[0]?.children).toContainEqual({
		type: "datum",
		id: "case_id",
		value: sessionDataRef("case_id_new_episode_0"),
	});
	return doc;
}

it("keeps the referral on both the listed episode and the reviewed case Android carries into the form", async () => {
	const doc = linkedEpisodes(0);
	const graph = appCaseRelationCatalog(doc);
	expect(graph.edges("episode", "referral")).toEqual([referral]);
	expect(graph.edges("reviewed", "referral")).toEqual([referral]);

	const outcome = readHqApp(
		await inputFor(exportedBody(doc), {
			recordDialect: recordDialectRoundTrip,
		}),
	);
	if (outcome.kind !== "read")
		throw new Error(JSON.stringify(outcome.findings));
	expect(outcome.defects).toEqual([]);
	const read = outcome.draft.doc;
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

it("follows a raw update of the child ID before passing it to the next form", async () => {
	const doc = linkedEpisodes(0, true);
	const graph = appCaseRelationCatalog(doc);
	expect(graph.edges("reviewed", "referral")).toEqual([referral]);
	const read = readHqApp(
		await inputFor(exportedBody(doc), {
			recordDialect: recordDialectRoundTrip,
		}),
	);
	if (read.kind !== "read") throw new Error(JSON.stringify(read.findings));
	expect(read.defects).toEqual([]);
	const stored = new CaseRelationCatalog(read.draft.doc.caseTypes ?? []);
	expect(stored.edges("reviewed", "referral")).toEqual([referral]);
});

it("leaves the referral off the reviewed case when the link carries its earlier sibling", () => {
	const graph = appCaseRelationCatalog(linkedEpisodes(1));
	expect(graph.edges("episode", "referral")).toEqual([referral]);
	expect(graph.edges("reviewed", "referral")).toEqual([]);
});
