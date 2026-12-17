/**
 * An answer over a form's slice (`lib/domain/formSlice.ts`) carries to the
 * next version of a document wherever the form's own parts are the same
 * objects there. Carried must equal cold: for every edit, each per-form
 * answer asked of the edited document, after the same answers were asked of
 * the document before the edit (so the table holds them), is the answer a
 * copy of the edited document that shares no object with either gives.
 *
 * A plausible failure: a derivation that reads something its slice key does
 * not hold (another form's field, the menu, the app's settings), so an edit
 * of that leaves the slice, and the answer kept for it, as they were, and the
 * carried answer is stale. Or a slice key that misses a part of the form's
 * tree, so an edit of that part keeps the slice.
 *
 * The documents are the corpora the batch equivalence test draws (each built
 * from an earlier state of itself, and the diff of two endpoints), applied
 * as a batch to the earlier document so the edited one shares every part the
 * batch left, and a fixture edited once for each kind of change a form's own
 * answers read: a label, a display condition, an id, a field added, removed
 * or moved within a form and across forms, a group's label, a field's kind,
 * a form added, removed or moved to another menu, a menu's case type, the
 * app's Connect roles and location setting, and a case change. Each edit is
 * made twice: as the batch the diff of the two documents gives, applied to
 * the first, and as a recipe over the first.
 */
import * as fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, editDoc, f } from "@/lib/__tests__/docHelpers";
import { advancedDocArbitrary } from "@/lib/commcare/__tests__/advancedDocArbitrary";
import { menuScreenDocArbitrary } from "@/lib/commcare/__tests__/menuScreenDocArbitrary";
import { suiteDocArbitrary } from "@/lib/commcare/__tests__/suiteDocArbitrary";
import { blueprintDocArbitrary } from "@/lib/commcare/__tests__/xformDocArbitrary";
import { placedCaseScalarText, planPlacements } from "@/lib/commcare/placement";
import { authoredCaseChangePaths } from "@/lib/commcare/xform/caseOps";
import {
	formItextUnits,
	ordinaryFormItextUnits,
} from "@/lib/commcare/xform/itextIds";
import { planQueryRepeatNames } from "@/lib/commcare/xform/queryRepeatNames";
import { planRepeatCountNames } from "@/lib/commcare/xform/repeatCountNames";
import { diffDocsToMutations } from "@/lib/doc/diffDocsToMutations";
import {
	hydratePersistedBlueprint,
	toPersistableDoc,
} from "@/lib/doc/fieldParent";
import { buildFieldTree as docTree } from "@/lib/doc/fieldWalk";
import { admitMutationBatch } from "@/lib/doc/mutationAdmission";
import { appliedBatch } from "@/lib/doc/mutations";
import { emptyBlueprintDoc } from "@/lib/doc/scaffolds";
import type { BlueprintDoc, Uuid } from "@/lib/domain";
import { basicCaseSlots, caseSlotFacts } from "@/lib/domain/basicCaseSlots";
import { formCaseScalarText } from "@/lib/domain/caseScalarTextGuard";
import { formCaseWriteViews } from "@/lib/domain/caseWriteViews";
import { entryDatumSupplies } from "@/lib/domain/entryDatumSupplies";
import { formField, gt, literal, term } from "@/lib/domain/expression/builders";
import { formExpressionFacts } from "@/lib/domain/expression/context";
import { formStructure } from "@/lib/domain/expression/formStructure";
import * as walks from "@/lib/domain/fieldWalk";
import { formSliceOf } from "@/lib/domain/formSlice";
import { proseText } from "@/lib/domain/prose";
import { queryRepeatPlacementNeeds } from "@/lib/domain/queryRepeatPlacement";
import { expressionSlotValues } from "@/lib/domain/referenceSlots";
import {
	recordEditOf,
	settledCopyOf,
	settledEditOf,
} from "@/lib/domain/settled";
import { formSubmissionLayout } from "@/lib/domain/submissionLayout";
import { buildFieldTree as previewTree } from "@/lib/preview/engine/fieldTree";
import { endpoint, endpointArb } from "./diffEndpoints";

/** `doc` as stored and read back: a copy that shares no object with it. */
function cold(doc: BlueprintDoc): BlueprintDoc {
	return hydratePersistedBlueprint(
		JSON.parse(JSON.stringify(toPersistableDoc(doc))),
	);
}

/**
 * A value as data, in order: a `Map` or `Set` as its entries, a class
 * instance with a path as the path it prints, a function as nothing (each
 * one is compared by what it answers, below).
 */
function plain(value: unknown): unknown {
	if (typeof value === "function") return "function";
	if (typeof value !== "object" || value === null) return value;
	if (value instanceof Map)
		return ["Map", [...value].map(([key, entry]) => [key, plain(entry)])];
	if (value instanceof Set) return ["Set", [...value].map(plain)];
	if (Array.isArray(value)) return value.map(plain);
	if ("toXPath" in value && typeof value.toXPath === "function")
		return ["path", value.toXPath()];
	return Object.fromEntries(
		Object.entries(value).map(([key, entry]) => [key, plain(entry)]),
	);
}

/** What an ask gives: its answer, or the message it throws. */
function outcome(ask: () => unknown): unknown {
	try {
		return plain(ask());
	} catch (error) {
		return { threw: error instanceof Error ? error.message : String(error) };
	}
}

/** Every per-form answer that stands on a form's slice, of `formUuid` in
 *  `doc`, as data. */
function formAnswers(doc: BlueprintDoc, formUuid: Uuid) {
	const structure = formStructure(doc, formUuid);
	const answers: Record<string, unknown> = {
		slice: outcome(() => formSliceOf(doc, formUuid)),
		layout: outcome(() => formSubmissionLayout(doc, formUuid)),
		structure: outcome(() => structure),
		authoredCaseChangePaths: outcome(() =>
			authoredCaseChangePaths(doc, formUuid),
		),
		writeViews: outcome(() => formCaseWriteViews(doc, formUuid)),
		scalarText: outcome(() => formCaseScalarText(doc, formUuid)),
	};
	if (doc.forms[formUuid] !== undefined) {
		answers.slotFacts = outcome(() => caseSlotFacts(doc, formUuid));
		answers.basicSlots = outcome(() => basicCaseSlots(doc, formUuid));
	}
	if (structure !== undefined) {
		answers.typedFields = outcome(
			() => formExpressionFacts(doc, formUuid)?.fields,
		);
		answers.entry = outcome(() =>
			entryDatumSupplies(doc, {
				kind: "form",
				module: structure.moduleUuid,
				form: formUuid,
			}),
		);
		answers.placement = outcome(() => planPlacements(doc, formUuid).placements);
		answers.placedText = outcome(() =>
			placedCaseScalarText(doc, formUuid, true),
		);
		answers.repeatCountNames = outcome(() => planRepeatCountNames(structure));
		answers.queryRepeatNames = outcome(() => planQueryRepeatNames(structure));
		answers.itextUnits = outcome(() => formItextUnits(structure));
		answers.ordinaryItextUnits = outcome(() =>
			ordinaryFormItextUnits(structure),
		);
		const expressions: unknown[] = [];
		const needs: unknown[] = [];
		const owners = [
			{ entity: "form" as const, uuid: formUuid },
			...[...structure.fields.keys()].map((uuid) => ({
				entity: "field" as const,
				uuid,
			})),
		];
		for (const owner of owners)
			for (const { ref } of expressionSlotValues(doc, owner))
				expressions.push([
					ref,
					outcome(() => structure.expressionAt(ref as never)),
				]);
		for (const [uuid, field] of structure.fields)
			if (field.kind === "repeat")
				needs.push([
					uuid,
					outcome(() => queryRepeatPlacementNeeds(structure, uuid)),
				]);
		answers.expressionAt = expressions;
		answers.queryRepeatPlacementNeeds = needs;
	}
	return answers;
}

/** Every form of `doc`, and every form `before` held. */
function formsOf(doc: BlueprintDoc, before: BlueprintDoc): Uuid[] {
	return [
		...new Set([...Object.keys(doc.forms), ...Object.keys(before.forms)]),
	] as Uuid[];
}

/**
 * `before`'s answers asked, then `after`'s held equal to those of a cold copy
 * of `after`, form by form.
 */
function expectCarriedEqualsCold(before: BlueprintDoc, after: BlueprintDoc) {
	for (const formUuid of Object.keys(before.forms))
		formAnswers(before, formUuid as Uuid);
	const copy = cold(after);
	for (const formUuid of formsOf(after, before))
		expect(
			formAnswers(after, formUuid),
			`the answers of form ${formUuid} carried to the edited document`,
		).toEqual(formAnswers(copy, formUuid));
}

/** `target` reached from `doc` by the batch the diff of the two gives. */
function byBatch(doc: BlueprintDoc, target: BlueprintDoc): BlueprintDoc {
	return appliedBatch(
		doc,
		admitMutationBatch(diffDocsToMutations(doc, cold(target))),
	).doc;
}

const corpora = [
	["suite", suiteDocArbitrary],
	["menu screens", menuScreenDocArbitrary],
	["advanced menus", advancedDocArbitrary],
	["field trees", blueprintDocArbitrary],
] as const;

/** Runs per corpus; each run checks two edits of a drawn app. */
const CORPUS_RUNS = 20;
/** Runs over two independently drawn endpoints. */
const ENDPOINT_RUNS = 30;

describe("an answer over a form's slice, carried to an edited document", () => {
	it.each(corpora)(
		"equals the answer of a cold copy for a %s document built from an earlier state of itself",
		async (_name, arbitrary) => {
			await fc.assert(
				fc.property(arbitrary, fc.nat(), (draw, cut) => {
					const next = cold(draw);
					const empty = emptyBlueprintDoc(next.appId);
					const birth = admitMutationBatch(diffDocsToMutations(empty, next));
					const earlier = appliedBatch(
						empty,
						birth.slice(0, cut % (birth.length + 1)),
					).doc;
					const after = byBatch(earlier, next);
					expectCarriedEqualsCold(earlier, after);
					// And back: the earlier state reached from the whole app.
					expectCarriedEqualsCold(after, byBatch(after, earlier));
				}),
				{ numRuns: CORPUS_RUNS, seed: 20261216 },
			);
		},
		60_000,
	);

	it("equals the answer of a cold copy for the diff of two endpoints", async () => {
		await fc.assert(
			fc.property(endpointArb, endpointArb, (a, b) => {
				const from = endpoint(a);
				expectCarriedEqualsCold(from, byBatch(from, endpoint(b)));
			}),
			{ numRuns: ENDPOINT_RUNS, seed: 20261216 },
		);
	}, 60_000);
});

const HOUSEHOLDS = testUuid("carry-households");
const MEMBERS = testUuid("carry-members");
const REGISTER = testUuid("carry-register");
const VISIT = testUuid("carry-visit");
const MEMBER_VISIT = testUuid("carry-member-visit");
const NAME = testUuid("carry-name");
const AGE = testUuid("carry-age");
const GROUP = testUuid("carry-group");
const IN_GROUP = testUuid("carry-in-group");
const SHOWN = testUuid("carry-shown");
const ROWS = testUuid("carry-rows");
const ROW_NAME = testUuid("carry-row-name");
const CALC = testUuid("carry-calc");

/** Two menus of three forms: a registration with a group and a repeat, a
 *  follow-up with a Hidden Value, and a follow-up of another case type. */
function fixture(): BlueprintDoc {
	return cold(
		buildDoc({
			appName: "Carry",
			caseTypes: [
				{
					name: "household",
					properties: [
						{ name: "case_name", label: "Name" },
						{ name: "age", label: "Age", data_type: "int" },
						{ name: "note", label: "Note" },
					],
				},
				{
					name: "member",
					properties: [
						{ name: "case_name", label: "Name" },
						{ name: "remark", label: "Remark" },
					],
				},
			],
			modules: [
				{
					uuid: "carry-households",
					name: "Households",
					caseType: "household",
					forms: [
						{
							uuid: "carry-register",
							name: "Register",
							type: "registration",
							fields: [
								f({
									kind: "text",
									id: "name",
									uuid: "carry-name",
									caseWrite: { caseType: "household", property: "case_name" },
								}),
								f({
									kind: "int",
									id: "age",
									uuid: "carry-age",
									caseWrite: { caseType: "household", property: "age" },
								}),
								f({
									kind: "group",
									id: "grp",
									uuid: "carry-group",
									label: proseText("Group"),
									children: [
										f({ kind: "text", id: "in_group", uuid: "carry-in-group" }),
										f({
											kind: "int",
											id: "shown",
											uuid: "carry-shown",
											relevant: "#form/age > 1",
										}),
									],
								}),
								f({
									kind: "repeat",
									id: "rows",
									uuid: "carry-rows",
									label: proseText("Rows"),
									children: [
										f({ kind: "text", id: "row_name", uuid: "carry-row-name" }),
									],
								}),
							],
						},
						{
							uuid: "carry-visit",
							name: "Visit",
							type: "followup",
							fields: [
								f({
									kind: "text",
									id: "note",
									uuid: "carry-note",
									caseWrite: { caseType: "household", property: "note" },
								}),
								f({
									kind: "hidden",
									id: "calc",
									uuid: "carry-calc",
									calculate: "#form/note",
								}),
							],
						},
					],
				},
				{
					uuid: "carry-members",
					name: "Members",
					caseType: "member",
					forms: [
						{
							uuid: "carry-member-visit",
							name: "Member visit",
							type: "followup",
							fields: [
								f({
									kind: "text",
									id: "remark",
									uuid: "carry-member-note",
									caseWrite: { caseType: "member", property: "remark" },
								}),
							],
						},
					],
				},
			],
		}),
	);
}

type Recipe = Parameters<typeof editDoc<BlueprintDoc>>[1];

/** Move `uuid` from `from`'s order to the end of `to`'s. */
const move =
	(uuid: Uuid, from: Uuid, to: Uuid): Recipe =>
	(draft) => {
		draft.fieldOrder[from] = draft.fieldOrder[from].filter(
			(one) => one !== uuid,
		);
		draft.fieldOrder[to] = [...(draft.fieldOrder[to] ?? []), uuid];
	};

const edits: Array<[string, Recipe]> = [
	[
		"a label",
		(draft) => {
			Object.assign(draft.fields[NAME], { label: proseText("Full name") });
		},
	],
	[
		"a display condition",
		(draft) => {
			Object.assign(draft.fields[SHOWN], {
				relevant: gt(formField(AGE), literal(7)),
			});
		},
	],
	[
		"an id",
		(draft) => {
			draft.fields[IN_GROUP].id = "renamed";
		},
	],
	[
		"a field added to a form",
		(draft) => {
			const added = testUuid("carry-added");
			draft.fields[added] = {
				uuid: added,
				kind: "text",
				id: "added",
				label: proseText("Added"),
			} as never;
			draft.fieldOrder[VISIT] = [...draft.fieldOrder[VISIT], added];
		},
	],
	[
		"a field removed",
		(draft) => {
			delete draft.fields[CALC];
			draft.fieldOrder[VISIT] = draft.fieldOrder[VISIT].filter(
				(uuid) => uuid !== CALC,
			);
		},
	],
	[
		"a field moved within its form",
		(draft) => {
			move(IN_GROUP, GROUP, REGISTER)(draft);
		},
	],
	[
		"a field moved to another form",
		(draft) => {
			move(ROW_NAME, ROWS, MEMBER_VISIT)(draft);
		},
	],
	[
		"a field moved to another form's group",
		(draft) => {
			move(CALC, VISIT, GROUP)(draft);
		},
	],
	[
		"a group's label",
		(draft) => {
			Object.assign(draft.fields[GROUP], { label: proseText("Household") });
		},
	],
	[
		"a field's kind",
		(draft) => {
			Object.assign(draft.fields[IN_GROUP], { kind: "int" });
		},
	],
	[
		"a form added",
		(draft) => {
			const added = testUuid("carry-added-form");
			const question = testUuid("carry-added-form-question");
			draft.forms[added] = {
				...draft.forms[MEMBER_VISIT],
				uuid: added,
				id: "added_form",
				name: "Added",
				caseOperations: undefined,
			} as never;
			draft.fields[question] = {
				uuid: question,
				kind: "text",
				id: "question",
				label: proseText("Question"),
			} as never;
			draft.fieldOrder[added] = [question];
			draft.formOrder[MEMBERS] = [...draft.formOrder[MEMBERS], added];
		},
	],
	[
		"a form removed",
		(draft) => {
			for (const uuid of draft.fieldOrder[VISIT]) delete draft.fields[uuid];
			delete draft.fieldOrder[VISIT];
			delete draft.forms[VISIT];
			draft.formOrder[HOUSEHOLDS] = draft.formOrder[HOUSEHOLDS].filter(
				(uuid) => uuid !== VISIT,
			);
		},
	],
	[
		"a form moved to another menu",
		(draft) => {
			draft.formOrder[HOUSEHOLDS] = draft.formOrder[HOUSEHOLDS].filter(
				(uuid) => uuid !== VISIT,
			);
			draft.formOrder[MEMBERS] = [...draft.formOrder[MEMBERS], VISIT];
		},
	],
	[
		"a menu's case type",
		(draft) => {
			draft.modules[MEMBERS].caseType = "household";
		},
	],
	[
		"the app's Connect roles",
		(draft) => {
			draft.connectRoles = ["deliver"];
		},
	],
	[
		"the app's location setting",
		(draft) => {
			draft.appSettings = { ...draft.appSettings, captureLocation: true };
		},
	],
	[
		"a case change",
		(draft) => {
			const [operation] = draft.forms[VISIT].caseOperations ?? [];
			if (operation === undefined)
				throw new Error("The visit form saves its note.");
			operation.writes = [
				...(operation.writes ?? []),
				{ property: "age", value: term(formField(CALC)) },
			];
		},
	],
];

describe("each kind of edit", () => {
	it.each(edits)(
		"carries the per-form answers of %s as a cold copy has them",
		(_name, recipe) => {
			const before = fixture();
			const target = editDoc(before, recipe);
			expectCarriedEqualsCold(before, target);
			expectCarriedEqualsCold(before, byBatch(before, target));
		},
	);
});

describe("a label edit in one form", () => {
	it("tracks no predecessors through replay without slice readers and resumes at the next read", () => {
		let doc = settledCopyOf(structuredClone(fixture()));
		for (let i = 0; i < 20; i++) {
			doc = settledEditOf(doc, (draft) => {
				draft.fields[NAME].id = `name_${i}`;
			});
			expect(recordEditOf(doc.fields)).toBeUndefined();
		}
		const held = formSliceOf(doc, VISIT);
		expect(formSliceOf(doc, REGISTER)?.fields[NAME].id).toBe("name_19");
		const next = settledEditOf(doc, (draft) => {
			draft.fields[NAME].id = "last";
		});
		const edit = recordEditOf(next.fields);
		expect(edit?.changed).toEqual([NAME]);
		expect(edit?.previous).toEqual({});
		expect(formSliceOf(next, VISIT)).toBe(held);
		expect(formSliceOf(next, REGISTER)?.fields[NAME].id).toBe("last");
	});
	it("reads the field sequence only for the form that changed, including a write undone in the same recipe", () => {
		const before = fixture();
		const forms = [REGISTER, VISIT, MEMBER_VISIT];
		for (const form of forms) formSliceOf(before, form);
		const after = settledEditOf(before, (draft) => {
			const original = draft.fields[NAME].id;
			draft.fields[NAME].id = "other";
			draft.fields[NAME].id = original;
		});
		expect(after.fields[NAME]).not.toBe(before.fields[NAME]);
		const reads = vi.spyOn(walks, "fieldWalkOf");
		try {
			for (const form of forms) formSliceOf(after, form);
			expect(reads.mock.calls.map(([, form]) => form)).toEqual([REGISTER]);
			expect(formSliceOf(after, REGISTER)?.fields[NAME]).toBe(
				after.fields[NAME],
			);
		} finally {
			reads.mockRestore();
		}
	});
	it("keeps every other form's slice, structure and layout, and gives the edited form new ones", () => {
		const before = fixture();
		for (const form of [REGISTER, VISIT, MEMBER_VISIT])
			formSliceOf(before, form);
		const after = byBatch(
			before,
			editDoc(before, (draft) => {
				Object.assign(draft.fields[NAME], { label: proseText("Full name") });
			}),
		);
		expect(formSliceOf(after, REGISTER)?.tree).toBe(
			walks.fieldWalkOf(before.fieldOrder, REGISTER),
		);
		for (const form of [VISIT, MEMBER_VISIT]) {
			const point = {
				kind: "form" as const,
				module: form === VISIT ? HOUSEHOLDS : MEMBERS,
				form,
			};
			expect(entryDatumSupplies(after, point)).toBe(
				entryDatumSupplies(before, point),
			);
			expect(formExpressionFacts(after, form)?.fields).toBe(
				formExpressionFacts(before, form)?.fields,
			);
			expect(planPlacements(after, form).placements).toBe(
				planPlacements(before, form).placements,
			);
			expect(placedCaseScalarText(after, form, true)).toBe(
				placedCaseScalarText(before, form, true),
			);
		}
		const ask = (doc: BlueprintDoc, form: Uuid) => ({
			slice: formSliceOf(doc, form),
			structure: formStructure(doc, form),
			layout: formSubmissionLayout(doc, form),
			facts: caseSlotFacts(doc, form),
		});
		for (const form of [REGISTER, VISIT, MEMBER_VISIT]) {
			const was = ask(before, form);
			const now = ask(after, form);
			for (const key of ["slice", "structure", "layout", "facts"] as const)
				if (form === REGISTER) expect(now[key]).not.toBe(was[key]);
				else expect(now[key]).toBe(was[key]);
		}
	});
});

describe("the readers of one field preorder", () => {
	it("keeps a missing branch out and descends through a leaf only for layout and Preview", () => {
		const missing = testUuid("missing");
		const doc = editDoc(fixture(), (draft) => {
			draft.fieldOrder[REGISTER] = [missing, NAME, GROUP];
			draft.fieldOrder[missing] = [AGE];
			draft.fieldOrder[NAME] = [SHOWN];
			draft.fieldOrder[GROUP] = [];
		});
		expect(formSliceOf(doc, REGISTER)?.tree.uuids).toEqual([
			missing,
			AGE,
			NAME,
			SHOWN,
			GROUP,
		]);
		expect([...(formStructure(doc, REGISTER)?.fields.keys() ?? [])]).toEqual([
			NAME,
			GROUP,
		]);
		expect([...formSubmissionLayout(doc, REGISTER).controlParents]).toEqual([
			[NAME, REGISTER],
			[SHOWN, NAME],
			[GROUP, REGISTER],
		]);
		expect(docTree(doc, REGISTER)).toEqual([
			doc.fields[NAME],
			doc.fields[GROUP],
		]);
		expect(previewTree(REGISTER, doc.fields, doc.fieldOrder)).toEqual([
			{ field: doc.fields[NAME], children: [{ field: doc.fields[SHOWN] }] },
			{ field: doc.fields[GROUP], children: [] },
		]);
	});
	it("finds a second occurrence when the first is unreachable, preserving duplicate children only in the trees", () => {
		const doc = editDoc(fixture(), (draft) => {
			draft.fieldOrder[REGISTER] = [NAME, GROUP];
			draft.fieldOrder[NAME] = [AGE];
			draft.fieldOrder[GROUP] = [AGE, AGE];
		});
		expect(formStructure(doc, REGISTER)?.fields.has(AGE)).toBe(true);
		expect(formSubmissionLayout(doc, REGISTER).controlParents.get(AGE)).toBe(
			NAME,
		);
		expect(docTree(doc, REGISTER)[1].children).toEqual([
			doc.fields[AGE],
			doc.fields[AGE],
		]);
		expect(
			previewTree(REGISTER, doc.fields, doc.fieldOrder)[1].children,
		).toEqual([{ field: doc.fields[AGE] }, { field: doc.fields[AGE] }]);
	});
});
