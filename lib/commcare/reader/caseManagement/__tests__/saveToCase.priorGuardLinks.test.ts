import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	addFixtureField,
	buildDoc,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import { runValidation } from "@/lib/commcare/validator/runner";
import {
	readBackInput,
	servedExport,
} from "@/lib/deployment/reading/__tests__/novaReading";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { CaseRelationCatalog } from "@/lib/domain/caseRelations";
import { eq, formField, literal, term } from "@/lib/domain/expression";
import { proseText } from "@/lib/domain/prose";
import { allocatedChildDoc } from "@/lib/preview/app-tests/__tests__/allocatedChild";
import { withCandidate } from "../../candidate";
import { knownCaseTypesOf } from "../knownCaseTypes";
import { readHqApp } from "./heldReading";

const form = testUuid("photo-visit");
const note = testUuid("photo-note");
const selected = {
	identifier: "selected",
	targetType: "patient",
	relationship: "child",
} as const;
const independent = [
	{ ...selected, identifier: "other" },
	{ ...selected, targetType: "archive" },
	{ ...selected, relationship: "extension" as const },
];

/** An older reading stored selected on photo alone. When a current
 * reading has already recorded archive, the same declaration on photo
 * can exist independently of this writer. */
function savedPhoto(current: boolean) {
	const doc = buildDoc({
		caseTypes: [
			{ name: "patient", properties: [] },
			{
				name: "photo",
				properties: [],
				relations: [...independent, selected],
			},
			{
				name: "archive",
				properties: [],
				...(current && { relations: [selected] }),
			},
		],
		modules: [
			{
				name: "Patients",
				caseType: "patient",
				forms: [
					{
						uuid: form,
						name: "Visit",
						type: "followup",
						fields: [f({ kind: "text", id: "note", uuid: note })],
					},
				],
			},
		],
	});
	return editDoc(doc, (doc) => {
		doc.forms[form].caseOperations = [
			{
				uuid: testUuid("photo-create"),
				id: "photo",
				action: "create",
				caseType: "photo",
				name: term(formField(note)),
				target: { kind: "new" },
				placement: {
					kind: "save-to-case",
					path: ["nova_operations", "photo"],
					fixedGuardTypes: { text: "archive" },
				},
				links: [
					{
						...selected,
						target: { kind: "expression", expr: term(formField(note)) },
					},
				],
			},
		];
	});
}

it("keeps a declaration beside a lookup the older reader could never adopt", () => {
	const lookup = withCandidate(savedPhoto(false), (draft) => {
		const link = draft.forms[form].caseOperations?.[0]?.links?.[0];
		if (!link) throw new Error("Expected the photo connection.");
		link.nativeIndex = "lookup";
	});
	expect(knownCaseTypesOf(lookup).relationsOf?.("photo")).toContainEqual(
		selected,
	);
});

it.each([false, true])(
	"keeps independent connections after HQ changes a guarded writer (final type already recorded %s)",
	async (current) => {
		const saved = savedPhoto(current);
		const expected = current
			? [independent[0], independent[1], selected, independent[2]]
			: independent;
		const known = knownCaseTypesOf(saved);
		expect(known.relationsOf?.("photo")).toEqual(expected);
		expect(known.relationsOf?.("archive")).toEqual([]);

		const removed = withCandidate(saved, (draft) => {
			const create = draft.forms[form].caseOperations?.[0];
			if (!create) throw new Error("Expected the saved photo creation.");
			delete create.links;
		});
		for (const source of [saved, removed]) {
			const result = readHqApp(
				await readBackInput(saved, servedExport(source)),
			);
			if (result.kind !== "read")
				throw new Error(JSON.stringify(result.findings));
			expect(result.defects).toEqual([]);
			const graph = new CaseRelationCatalog(result.draft.doc.caseTypes ?? []);
			expect(graph.edges("photo")).toEqual(expected);
			expect(graph.edges("archive")).toEqual(
				source === saved ? [selected] : [],
			);
		}
	},
);

it.each([false, true])(
	"checks the carried episode before the connection guard restores its type (conditional review %s)",
	async (conditional) => {
		const {
			doc: base,
			start,
			finish,
			inspect,
			name,
			note,
		} = allocatedChildDoc(testUuid("carried-episode-writers"));
		const doc = editDoc(base, (draft) => {
			draft.appSettings.runsOnlyOn = "android";
			const review = draft.forms[start].caseOperations?.find(
				(op) => op.action === "create" && op.retype === "reviewed",
			);
			const own = draft.forms[finish].caseOperations?.find(
				(op) => op.action === "own",
			);
			const reviewed = draft.caseTypes
				?.find((type) => type.name === "reviewed")
				?.properties.find((property) => property.name === "note");
			if (review?.action !== "create" || !own?.writes?.length || !reviewed)
				throw new Error("Expected a new episode and its follow-up note.");
			if (conditional)
				review.retypeCondition = eq(formField(name), literal("review"));
			else delete review.retype;
			own.placement = {
				kind: "save-to-case",
				path: ["nova_operations", "finish_episode"],
			};
			own.links = [
				{
					identifier: "referral",
					relationship: "child",
					targetType: "household",
					target: { kind: "expression", expr: term(formField(note)) },
				},
			];

			// Only the separate create choosing its own type can keep text
			// beside the reviewed case's number. Finish writes to an existing ID.
			reviewed.data_type = "int";
			const count = testUuid("review-count");
			addFixtureField(draft, inspect, {
				uuid: count,
				id: "count",
				kind: "int",
				label: proseText("Count"),
			});
			const comment = term(formField(draft.fieldOrder[inspect][0]));
			const inspections = draft.forms[inspect].caseOperations;
			if (!inspections) throw new Error("Expected the episode inspection.");
			inspections.push(
				{
					uuid: testUuid("choose-review"),
					id: "choose_review",
					action: "create",
					target: { kind: "new" },
					caseType: "reviewed",
					typeChoice: {
						condition: eq(comment, literal("review")),
						otherwise: "episode",
					},
					name: comment,
					writes: [{ property: "note", value: comment }],
				},
				{
					uuid: testUuid("count-review"),
					id: "count_review",
					action: "create",
					target: { kind: "new" },
					caseType: "reviewed",
					name: comment,
					writes: [{ property: "note", value: term(formField(count)) }],
				},
			);
		});
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		const result = readHqApp(await readBackInput(doc, servedExport(doc)));
		expect(result.defects).toEqual([]);
		if (conditional) {
			expect(result.kind === "read" ? [] : result.findings).toMatchObject([
				{
					code: "questions/a-change-of-a-case-that-may-hold-several-types-writing-a-property-they-declare-unlike",
					place: { kind: "question", path: "nova_operations/finish_episode" },
				},
			]);
			return;
		}
		if (result.kind !== "read")
			throw new Error(JSON.stringify(result.findings));
		const types = result.draft.doc.caseTypes;
		expect(
			types
				?.find((type) => type.name === "reviewed")
				?.properties.find((property) => property.name === "note")?.data_type,
		).toBe("int");
		expect(result.draft.doc.forms[finish].caseOperations).toMatchObject([
			{ writes: [{ property: "note", value: term(formField(note)) }] },
		]);
	},
);
