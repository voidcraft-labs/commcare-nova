/**
 * What a load and an edit cost in an app's size.
 *
 * Every whole-app answer the commit gate and a mutation batch ask for is
 * remembered only for a settled document, so a document that reaches them
 * open (a stored app hydrated without freezing, the draft a batch writes)
 * derives the app's entry routes again at every question a form or a link
 * asks. One derivation walks every form, so the work was the square of the
 * app's size on an edit and its cube on a load, which held a production
 * instance for minutes.
 *
 * The count here is how many times the routes of the whole app are derived
 * (`caseLinkOwners.ts::entryRoutes`, counted at the one call it makes into
 * another module), which no machine moves. It depends on what the work is
 * and never on how many forms the app has.
 */
import { produce } from "immer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig } from "@/lib/__tests__/docHelpers";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import {
	hydratePersistedBlueprint,
	toPersistableDoc,
} from "@/lib/doc/fieldParent";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { applyMutations } from "@/lib/doc/mutations";
import type { Mutation } from "@/lib/doc/types";
import type { BlueprintDoc } from "@/lib/domain";
import { literal, prop, term } from "@/lib/domain/expression/builders";
import { inferExpressionTypes } from "@/lib/domain/expression/inference";
import { proseText } from "@/lib/domain/prose";
import { settledCopyOf } from "@/lib/domain/settled";

const derivations = vi.hoisted(() => ({ count: 0 }));

vi.mock("@/lib/domain/retainedCaseChoices", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("@/lib/domain/retainedCaseChoices")>();
	return {
		...actual,
		caseFrames: (...args: Parameters<typeof actual.caseFrames>) => {
			derivations.count++;
			return actual.caseFrames(...args);
		},
	};
});

afterEach(() => {
	derivations.count = 0;
});

const formOf = (index: number) => testUuid(`visit-form-${index}`);
const noteOf = (index: number) => testUuid(`visit-note-${index}`);

/** A stored app of `size` menus, each with one form that reads its case,
 * whose type has a parent, and links the case it saves to a village. */
function storedApp(size: number): BlueprintDoc {
	const open = buildDoc({
		caseTypes: [
			{ name: "household", properties: [] },
			{
				name: "visit",
				parent_type: "household",
				properties: [{ name: "note", label: "Note", data_type: "text" }],
			},
			{ name: "village", properties: [] },
		],
		modules: Array.from({ length: size }, (_, index) => ({
			uuid: testUuid(`visit-menu-${index}`),
			name: `Visits ${index}`,
			caseType: "visit",
			caseListConfig: caseListConfig([{ field: "case_name", header: "Name" }]),
			forms: [
				{
					uuid: formOf(index),
					name: `Visit ${index}`,
					type: "followup" as const,
					fields: [
						{
							uuid: noteOf(index),
							kind: "text" as const,
							id: "note",
							label: "Note",
							default_value: term(prop("visit", "note")),
						},
					],
				},
			],
		})),
	});
	for (let index = 0; index < size; index++)
		open.forms[formOf(index)].caseOperations = [
			{
				uuid: testUuid(`visit-save-${index}`),
				id: "save",
				action: "own",
				writes: [{ property: "note", value: term(literal("visited")) }],
				links: [
					{
						identifier: "referral",
						targetType: "village",
						relationship: "child",
						target: { kind: "expression", expr: term(literal("village-1")) },
						nativeIndex: "lookup",
					},
				],
			},
		];
	return hydratePersistedBlueprint(toPersistableDoc(open));
}

/** How many times the whole app's routes are derived while `work` runs. */
function derivationsDuring(work: () => void): number {
	derivations.count = 0;
	work();
	return derivations.count;
}

const SIZES = [4, 16] as const;

/** `measure` derives the app's routes as often for a large app as a small one. */
function expectSameAtEverySize(
	measure: (doc: BlueprintDoc, size: number) => void,
) {
	const [small, large] = SIZES.map((size) => {
		const doc = storedApp(size);
		return derivationsDuring(() => measure(doc, size));
	});
	expect(small).toBeGreaterThan(0);
	expect(large).toBe(small);
}

const edits: Array<[string, (size: number) => Mutation[]]> = [
	[
		"a question's hint",
		() => [
			{
				kind: "updateField",
				uuid: noteOf(0),
				targetKind: "text",
				patch: { hint: proseText("As the family said it") },
			},
		],
	],
	[
		"a menu's purpose",
		() => [
			{
				kind: "updateModule",
				uuid: testUuid("visit-menu-0"),
				patch: { purpose: "Home visits" },
			},
		],
	],
	[
		"a case property's name",
		() => [
			{
				kind: "renameCaseProperties",
				renames: [{ caseType: "visit", from: "note", to: "remark" }],
			},
		],
	],
	[
		"a removed form",
		(size) => [{ kind: "removeForm", uuid: formOf(size - 1) }],
	],
];

describe("whole-app derivations", () => {
	it("run as often on a load whatever the app's size", () => {
		expectSameAtEverySize((doc) => {
			mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
		});
	});

	it.each(edits)(
		"run as often to commit %s whatever the app's size",
		(_name, edit) => {
			expectSameAtEverySize((doc, size) => {
				mutationCommitVerdict(doc, edit(size), LOOKUP_CONTEXT_UNAVAILABLE);
			});
		},
	);

	it.each(edits)(
		"run as often to apply %s to a draft whatever the app's size",
		(_name, edit) => {
			expectSameAtEverySize((doc, size) => {
				produce(doc, (draft) => {
					applyMutations(draft, edit(size));
				});
			});
		},
	);

	// The gate asks a candidate for its inference, then validates a settled
	// copy of it. The doc store's candidate is frozen around a document that
	// is settled and bookkeeping that is not: one inference serves both.
	it("infer once for a store's document and the settled copy of it", () => {
		const held = Object.freeze({ ...storedApp(4), holds: new Map() });
		const asked = inferExpressionTypes(held);
		expect(inferExpressionTypes(settledCopyOf(held))).toBe(asked);
	});
});
