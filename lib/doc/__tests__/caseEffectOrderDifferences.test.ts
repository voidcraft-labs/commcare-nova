// The order a worker's device applies a form's case blocks in, against the
// order CommCare HQ's server applies them in.
//
// Contract (`caseOperationOrder.ts::caseEffectOrderDifferences`): a device
// applies the blocks in the order the form submits them (Core's
// `CaseXmlParser`); HQ's server applies one case's blocks by the first action
// each holds, a create first, equal ranks in submitted order
// (`casexml/apps/case/xform.py::order_updates`). Two blocks that may reach one
// case and set one thing of it to values that may differ keep the later
// block's value on the device until sync and the earlier block's on HQ when HQ
// moves the later block first (`after-sync`), and the same value on both when
// it does not (`same-order`). An update before the create that alone makes its
// case stops the submission on the device (`device-refuses`). The builder's
// sentence for each change states the two results
// (`casePlacements.ts::caseChangeOrderNotes`).
//
// Plausible failures: a pair that HQ keeps in order reported as differing, a
// keyed create that may reach an existing case treated as fresh, equal values
// or disjoint properties reported as differing, a later repeat row's block
// left out, and a fresh create's dependent update not seen as refused.

import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import {
	OP,
	OWN,
	own,
	placementFixture,
	read,
} from "@/lib/commcare/__tests__/placementFixture";
import {
	caseEffectOrderDifferences,
	closeCommutesWithKeyedRepeat,
	fieldsOutsideRepeats,
} from "@/lib/doc/caseOperationOrder";
import { caseChangeOrderNotes } from "@/lib/doc/casePlacements";
import type { BlueprintDoc, CaseOperation, Uuid } from "@/lib/domain";
import { eq, formField, literal, term } from "@/lib/domain/expression";
import { proseText } from "@/lib/domain/prose";

const FORM = testUuid("order-form");
const ROOT_NAME = testUuid("order-root-name");
const MEMBERS = testUuid("order-members");
const MEMBER_NAME = testUuid("order-member-name");
const UPDATE = testUuid("order-root-update");
const CREATE = testUuid("order-repeat-create");
const CHILD_UPDATE = testUuid("order-child-update");

function survey(operations: readonly CaseOperation[]): BlueprintDoc {
	return buildDoc(
		{
			caseTypes: [
				{
					name: "visit",
					properties: [
						{ name: "note", label: "Note" },
						{ name: "outcome", label: "Outcome" },
					],
				},
			],
			modules: [
				{
					name: "Visits",
					caseType: "visit",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							uuid: FORM,
							name: "Members",
							type: "survey",
							fields: [
								f({ uuid: ROOT_NAME, kind: "text", id: "full_name" }),
								f({
									uuid: MEMBERS,
									kind: "repeat",
									id: "members",
									repeat_mode: "user_controlled",
									children: [
										f({ uuid: MEMBER_NAME, kind: "text", id: "member_name" }),
									],
								}),
							],
						},
					],
				},
			],
		},
		(draft) => {
			draft.forms[FORM].caseOperations = [...operations];
		},
	);
}

/** A root change of the case whose id the first question names. */
function rootUpdate(patch: Partial<CaseOperation>): CaseOperation {
	return {
		uuid: UPDATE,
		id: "root_change",
		action: "update",
		caseType: "visit",
		target: { kind: "expression", expr: term(formField(ROOT_NAME)) },
		...patch,
	} as CaseOperation;
}

/** A create in each member row, keyed by the row's name. */
function keyedRepeatCreate(patch: Partial<CaseOperation> = {}): CaseOperation {
	return {
		uuid: CREATE,
		id: "member_visit",
		action: "create",
		caseType: "visit",
		forEach: { repeat: MEMBERS },
		target: { kind: "new", idFrom: MEMBER_NAME },
		name: term(formField(MEMBER_NAME)),
		...patch,
	} as CaseOperation;
}

function kinds(doc: BlueprintDoc) {
	return caseEffectOrderDifferences(doc, FORM).map(
		({ kind, earlier, later, facets, acrossRows }) => ({
			kind,
			earlier,
			later,
			facets,
			acrossRows,
		}),
	);
}

describe("the device's order and HQ's order of one form's case blocks", () => {
	it("finds a root rename that HQ applies after a later keyed create of the same case", () => {
		const doc = survey([
			rootUpdate({ rename: term(literal("Root name")) }),
			keyedRepeatCreate(),
		]);
		expect(kinds(doc)).toEqual([
			{
				kind: "after-sync",
				earlier: UPDATE,
				later: CREATE,
				facets: ["case_name"],
				acrossRows: false,
			},
		]);
		const notes = caseChangeOrderNotes(doc, FORM);
		expect(notes.get(UPDATE)).toEqual({
			kind: "after-sync",
			text: "The worker’s device saves “root_change” first and “member_visit” after it, so until the worker syncs, the case keeps the case name from “member_visit”. CommCare HQ applies “member_visit” first, so after sync the case keeps the case name from “root_change”.",
		});
		expect(notes.get(CREATE)).toBe(notes.get(UPDATE));
	});

	it("finds nothing where the two set different properties or the same value", () => {
		expect(
			kinds(
				survey([
					rootUpdate({
						writes: [{ property: "note", value: term(literal("Seen")) }],
					}),
					keyedRepeatCreate(),
				]),
			),
		).toEqual([]);
		expect(
			kinds(
				survey([
					rootUpdate({ rename: term(literal("Same name")) }),
					keyedRepeatCreate({ name: term(literal("Same name")) }),
				]),
			),
		).toEqual([]);
		expect(
			caseChangeOrderNotes(
				survey([
					rootUpdate({ rename: term(literal("Same name")) }),
					keyedRepeatCreate({ name: term(literal("Same name")) }),
				]),
				FORM,
			).size,
		).toBe(0);
	});

	it("keeps the sync warning when a wildcard write on a close can miss a later answer", () => {
		const compare = (wildcard: boolean) => {
			const value = term({
				...formField(ROOT_NAME),
				spelling: "absolute",
				...(wildcard && { rootWildcard: true as const }),
			});
			const writes = [{ property: "note", value }];
			const close = rootUpdate({ action: "close", writes });
			const create = keyedRepeatCreate({ writes });
			const doc = survey([close, create]);
			return {
				commutes: closeCommutesWithKeyedRepeat(
					close,
					create,
					fieldsOutsideRepeats(doc, FORM),
				),
				differences: kinds(doc),
			};
		};
		expect(compare(false)).toEqual({ commutes: true, differences: [] });
		expect(compare(true)).toEqual({
			commutes: false,
			differences: [
				{
					kind: "after-sync",
					earlier: UPDATE,
					later: CREATE,
					facets: ["note"],
					acrossRows: false,
				},
			],
		});
	});

	it("finds a later row's create of the case an earlier row's update changed", () => {
		const doc = survey([
			keyedRepeatCreate({
				writes: [{ property: "outcome", value: term(literal("Opened")) }],
			}),
			{
				uuid: CHILD_UPDATE,
				id: "member_outcome",
				action: "update",
				caseType: "visit",
				forEach: { repeat: MEMBERS },
				target: { kind: "op", opUuid: CREATE },
				writes: [{ property: "outcome", value: term(literal("Followed")) }],
			} as CaseOperation,
		]);
		expect(kinds(doc)).toEqual([
			{
				kind: "same-order",
				earlier: CREATE,
				later: CHILD_UPDATE,
				facets: ["outcome"],
				acrossRows: false,
			},
			{
				kind: "after-sync",
				earlier: CHILD_UPDATE,
				later: CREATE,
				facets: ["outcome"],
				acrossRows: true,
			},
		]);
		// A change in both kinds of pair shows the sentence of the pair whose
		// results differ.
		expect(caseChangeOrderNotes(doc, FORM).get(CREATE)?.kind).toBe(
			"after-sync",
		);
	});

	// A Save to Case change writes each guard as its own block after its
	// block, and the guard writes the case's type: a later change that
	// retypes the same case keeps its type only because it stands later.
	it("finds a guard's type write beside another change's retype of the case", () => {
		const RETYPE = testUuid("order-retype");
		const doc = survey([
			rootUpdate({
				rename: term(literal("Root name")),
				placement: {
					kind: "save-to-case",
					path: ["nova_operations", "root_change"],
					fixedGuardTypes: { text: "household" },
				},
			}),
			{
				...rootUpdate({ retype: "patient" }),
				uuid: RETYPE,
				id: "root_retype",
			} as CaseOperation,
		]);
		expect(kinds(doc)).toEqual([
			{
				kind: "same-order",
				earlier: UPDATE,
				later: RETYPE,
				facets: ["case_type"],
				acrossRows: false,
			},
		]);
	});

	// A rename with no saved guard type writes its case's own type back in
	// its guard block. Ahead of a retype, the device and HQ both apply the
	// retype after it, so nothing differs; after a retype, it puts the own
	// type back, which the case then keeps.
	it.each([
		["ahead of", false],
		["after", true],
	])(
		"finds an own-type guard %s another change's retype only where it puts the type back",
		(_, afterRetype) => {
			const RETYPE = testUuid("order-retype");
			const rename = rootUpdate({
				rename: term(literal("Root name")),
				placement: {
					kind: "save-to-case",
					path: ["nova_operations", "root_change"],
				},
			});
			const retype = {
				...rootUpdate({ retype: "household" }),
				uuid: RETYPE,
				id: "root_retype",
			} as CaseOperation;
			const doc = survey(afterRetype ? [retype, rename] : [rename, retype]);
			expect(kinds(doc)).toEqual(
				afterRetype
					? [
							{
								kind: "same-order",
								earlier: RETYPE,
								later: UPDATE,
								facets: ["case_type"],
								acrossRows: false,
							},
						]
					: [],
			);
		},
	);

	// A fresh create at the form's root makes one case for the whole
	// submission, so two repeated changes of it reach that one case in every
	// row: the device keeps row 2's link where row 2's link-only change is
	// skipped, while HQ applies every link-only change after every update.
	it("finds repeated changes of a root create across rows", () => {
		const LINK_ONLY = testUuid("order-link-only");
		const link = {
			identifier: "parent",
			targetType: "visit",
			target: { kind: "expression", expr: term(formField(MEMBER_NAME)) },
			relationship: "child",
		} as const;
		const doc = survey([
			keyedRepeatCreate({
				forEach: undefined,
				target: { kind: "new" },
				name: term(literal("Household")),
			}),
			{
				uuid: CHILD_UPDATE,
				id: "member_note",
				action: "update",
				caseType: "visit",
				forEach: { repeat: MEMBERS },
				target: { kind: "op", opUuid: CREATE },
				writes: [{ property: "note", value: term(formField(MEMBER_NAME)) }],
				links: [link],
			} as CaseOperation,
			{
				uuid: LINK_ONLY,
				id: "member_link",
				action: "update",
				caseType: "visit",
				forEach: { repeat: MEMBERS },
				target: { kind: "op", opUuid: CREATE },
				condition: eq(term(formField(MEMBER_NAME)), literal("Ana")),
				links: [link],
			} as CaseOperation,
		]);
		expect(kinds(doc)).toContainEqual({
			kind: "after-sync",
			earlier: LINK_ONLY,
			later: CHILD_UPDATE,
			facets: ["index:parent"],
			acrossRows: true,
		});
	});

	// A fresh create in the shared repeat makes a new case in each row, so
	// a change in one row never reaches another row's case.
	it("finds nothing across rows of a create made fresh in each row", () => {
		const LINK_ONLY = testUuid("order-link-only");
		const link = {
			identifier: "parent",
			targetType: "visit",
			target: { kind: "expression", expr: term(formField(MEMBER_NAME)) },
			relationship: "child",
		} as const;
		const doc = survey([
			keyedRepeatCreate({ target: { kind: "new" } }),
			{
				uuid: CHILD_UPDATE,
				id: "member_note",
				action: "update",
				caseType: "visit",
				forEach: { repeat: MEMBERS },
				target: { kind: "op", opUuid: CREATE },
				writes: [{ property: "note", value: term(formField(MEMBER_NAME)) }],
				links: [link],
			} as CaseOperation,
			{
				uuid: LINK_ONLY,
				id: "member_link",
				action: "update",
				caseType: "visit",
				forEach: { repeat: MEMBERS },
				target: { kind: "op", opUuid: CREATE },
				condition: eq(term(formField(MEMBER_NAME)), literal("Ana")),
				links: [link],
			} as CaseOperation,
		]);
		expect(kinds(doc).filter(({ acrossRows }) => acrossRows)).toEqual([]);
	});

	it("finds an update before the fresh create that alone makes its case", () => {
		const fresh = keyedRepeatCreate({
			forEach: undefined,
			target: { kind: "new" },
			name: term(literal("Fresh")),
		});
		const doc = survey([
			rootUpdate({
				target: { kind: "op", opUuid: CREATE as Uuid },
				writes: [{ property: "note", value: term(literal("Early")) }],
			}),
			fresh,
		]);
		expect(kinds(doc)).toEqual([
			{
				kind: "device-refuses",
				earlier: UPDATE,
				later: CREATE,
				facets: [],
				acrossRows: false,
			},
		]);
	});

	// The own change of a several-case form is a Save to Case block of its
	// own, first in the form; a later block of the selected case that saves
	// the same property keeps its value on the device and on HQ, and the
	// builder names it. Case Management's appended block, last in the form,
	// keeps its value instead.
	it.each([
		["a several-case follow-up", true, undefined, OP("again")],
		[
			"a follow-up whose own write is guarded",
			false,
			eq(read("flag"), literal("yes")),
			OP("again"),
		],
		["a Basic follow-up", false, undefined, OWN],
	] as const)(
		"names the change whose value the selected case keeps on %s",
		(_name, severalCases, condition, kept) => {
			const { doc, formUuid } = placementFixture("followup", {
				severalCases,
				operations: () => [
					own({
						writes: [
							{
								property: "age",
								value: read("age"),
								...(condition !== undefined && { condition }),
							},
						],
					}),
					{
						uuid: OP("again"),
						id: "again",
						action: "update",
						caseType: "patient",
						target: { kind: "session" },
						writes: [{ property: "age", value: term(literal("40")) }],
					} as CaseOperation,
				],
			});
			const keptId = kept === OWN ? "patient" : "again";
			const otherId = kept === OWN ? "again" : "patient";
			const note = caseChangeOrderNotes(doc, formUuid).get(OWN);
			expect(note).toEqual({
				kind: "same-order",
				text: `“${otherId}” and “${keptId}” both save “age” to this case. The worker’s device and CommCare HQ apply “${keptId}” after “${otherId}”, so the case keeps “age” from “${keptId}” whenever “${keptId}” saves it.`,
			});
			expect(caseChangeOrderNotes(doc, formUuid).get(OP("again"))).toBe(note);
		},
	);

	// A Basic follow-up's write of `parent/outcome` is a block of its own, an
	// update of the case the session case's `parent` link reaches, which HQ's
	// build writes under `/data/parents` after the authored content
	// (`app_manager/xform.py::XForm._add_case_updates`). A Save to Case
	// update of that case among the questions stands before it, and both are
	// updates, so the device and HQ both keep the Basic block's value.
	it("names the Basic change's write through its link beside a positioned update of the case the link reaches", () => {
		const POSITION = testUuid("order-parent-position");
		const fixture = placementFixture("followup", {
			operations: () => [
				own({
					writes: [
						{
							property: "outcome",
							value: read("status"),
							via: [{ identifier: "parent" }],
						},
					],
				}),
				{
					uuid: OP("household"),
					id: "household_outcome",
					action: "update",
					caseType: "household",
					target: { kind: "expression", expr: read("flag") },
					writes: [{ property: "outcome", value: term(literal("Seen")) }],
				} as CaseOperation,
			],
		});
		const { formUuid } = fixture;
		const doc = editDoc(fixture.doc, (doc) => {
			doc.caseTypes = (doc.caseTypes ?? []).map((caseType) =>
				caseType.name === "patient"
					? { ...caseType, parent_type: "household" }
					: caseType.name === "household"
						? {
								...caseType,
								properties: [
									...caseType.properties,
									{ name: "outcome", label: proseText("Outcome") },
								],
							}
						: caseType,
			);
			doc.fields[POSITION] = {
				kind: "case_change",
				id: "save_household",
				uuid: POSITION,
				operationUuid: OP("household"),
			};
			doc.fieldParent[POSITION] = formUuid;
			doc.fieldOrder[formUuid] = [POSITION, ...doc.fieldOrder[formUuid]];
		});
		const operations = doc.forms[formUuid].caseOperations ?? [];
		expect(
			caseEffectOrderDifferences(doc, formUuid, operations, [OWN]),
		).toEqual([
			{
				kind: "same-order",
				earlier: OP("household"),
				later: OWN,
				facets: ["outcome"],
				acrossRows: false,
				through: { change: OWN, links: ["parent"] },
			},
		]);
		const note = caseChangeOrderNotes(doc, formUuid).get(OP("household"));
		expect(note).toEqual({
			kind: "same-order",
			text: "“household_outcome” and “patient” both save “outcome” to the case “patient” reaches through its “parent” link. The worker’s device and CommCare HQ apply “patient” after “household_outcome”, so the case keeps “outcome” from “patient” whenever “patient” saves it.",
		});
		expect(caseChangeOrderNotes(doc, formUuid).get(OWN)).toBe(note);
		// The write through the link and the own case's are other cases'
		// blocks of one change, never compared with each other.
		const both = operations.map((operation) =>
			operation.action === "own"
				? {
						...operation,
						writes: [
							...(operation.writes ?? []),
							{ property: "outcome", value: read("status") },
						],
					}
				: { ...operation, target: { kind: "worker-record" as const } },
		) as CaseOperation[];
		expect(caseEffectOrderDifferences(doc, formUuid, both, [OWN])).toEqual([]);
	});
});
