/** Read the ordering of managed actions and authored blocks together.
 * The reader keeps physical case effects in the same places across a publish. */
import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, f } from "@/lib/__tests__/docHelpers";
import { caseOperationMultiplicityScopes } from "@/lib/doc/caseOperationOrder";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import type { BlueprintDoc, CaseOperation, Uuid } from "@/lib/domain";
import { eq, formField, literal, term } from "@/lib/domain/expression";
import { proseText } from "@/lib/domain/prose";
import {
	advancedFixture,
	OP,
	read,
	U,
} from "../../../__tests__/advancedPlacementFixture";
import { planPlacements } from "../../../placement";
import { DERIVED_WIRE_IDENTITY } from "../../../wireIdentity";
import { exportedBody, inputFor } from "../../__tests__/novaExport";
import { READER_CANONICAL_CHOICES } from "../../assemble";
import { heldAppOf } from "../../held";
import { matchingResolver } from "../../identity";
import { externalIdentityMap } from "../../identityMap";
import { readMenusOf } from "../../menus/__tests__/menuReading";
import {
	inWireScopeOrder,
	positionedChangesBesideCaseManagement,
} from "../operationOrder";
import { readHqApp } from "./heldReading";

const FORM = testUuid("order-form");
const NOTE = testUuid("order-note");
const KIDS = testUuid("order-kids");
const KID_NAME = testUuid("order-kid-name");
const PROPERTY = testUuid("order-property") as Uuid;

const NOTE_AND_SCORE = [
	{ name: "note", label: proseText("Note"), data_type: "text" as const },
	{ name: "score", label: proseText("Score"), data_type: "text" as const },
];

function visitApp(operations: CaseOperation[]): BlueprintDoc {
	return buildDoc(
		{
			appId: "app-1",
			// A patient and a photo hold the same properties, so a retype of
			// one to the other keeps every value (`planCaseRetype`).
			caseTypes: [
				{ name: "patient", properties: NOTE_AND_SCORE },
				{ name: "photo", properties: NOTE_AND_SCORE },
				{ name: "kid", properties: [] },
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					forms: [
						{
							uuid: "order-form",
							name: "Visit",
							type: "followup",
							fields: [
								f({ kind: "text", id: "note", uuid: NOTE }),
								f({
									kind: "repeat",
									id: "kids",
									uuid: KIDS,
									children: [
										f({ kind: "text", id: "kid_name", uuid: KID_NAME }),
									],
								}),
							],
						},
					],
				},
			],
		},
		(built) => {
			built.forms[FORM] = {
				...built.forms[FORM],
				caseOperations: operations,
			} as never;
			built.userProperties = {
				[PROPERTY]: { uuid: PROPERTY, slug: "team_note", label: "Note" },
			};
			built.userPropertyOrder = [PROPERTY];
		},
	);
}

const worker: CaseOperation = {
	uuid: testUuid("order-worker"),
	id: "worker",
	action: "update",
	caseType: "commcare-user",
	target: { kind: "worker-record" },
	writes: [{ property: "team_note", value: term(formField(NOTE)) }],
};

async function readWhole(
	doc: BlueprintDoc,
	modules?: (modules: Record<string, unknown>[]) => Record<string, unknown>[],
) {
	const body = exportedBody(doc, modules === undefined ? {} : { modules });
	return readHqApp(
		await inputFor(body, {
			resolver: matchingResolver(
				doc.appId,
				externalIdentityMap(doc, DERIVED_WIRE_IDENTITY),
			),
			held: heldAppOf(doc),
		}),
	);
}

/** A form's changes other than the own arm, each by its action, case type
 *  and whether an answer keys it, in order. */
function changes(operations: readonly CaseOperation[] | undefined): string[] {
	return (operations ?? []).flatMap((one) =>
		one.action === "own"
			? []
			: [
					`${one.action} ${one.caseType}${one.target.kind === "new" && one.target.idFrom !== undefined ? " keyed" : ""}`,
				],
	);
}

/** The codes the commit gate refuses `doc` on, case operations' alone. */
function gateCaseCodes(doc: BlueprintDoc): string[] {
	const verdict = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
	return (verdict.ok ? [] : verdict.findings)
		.map((one) => one.code)
		.filter((code) => code.startsWith("CASE_OPERATION"));
}

/** The form's own change, writing the note to the patient it loads. */
const ownWritingNote: CaseOperation = {
	uuid: testUuid("order-own"),
	id: "patient",
	action: "own",
	writes: [{ property: "note", value: term(formField(NOTE)) }],
};

function canonical(doc: BlueprintDoc): BlueprintDoc {
	return READER_CANONICAL_CHOICES.reduce((one, row) => row.apply(one), doc);
}

describe("the order a reading gives a form's case operations", () => {
	it("keeps the plain create before the keyed create that links to it beside HQ's worker update", async () => {
		const plain: CaseOperation = {
			uuid: testUuid("order-plain"),
			id: "photo",
			action: "create",
			caseType: "photo",
			target: { kind: "new" },
			name: term(formField(NOTE)),
		};
		const keyed: CaseOperation = {
			uuid: testUuid("order-keyed"),
			id: "photo_keyed",
			action: "create",
			caseType: "photo",
			target: { kind: "new", idFrom: NOTE },
			name: term(formField(NOTE)),
			links: [
				{
					identifier: "source",
					targetType: "photo",
					target: { kind: "op", opUuid: plain.uuid },
					relationship: "child",
				},
			],
		};
		const doc = visitApp([plain, keyed, worker]);
		// The source's order is one the gate admits.
		const before = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
		expect(
			(before.ok ? [] : before.findings).filter((one) =>
				one.code.startsWith("CASE_OPERATION"),
			),
		).toEqual([]);
		const outcome = await readWhole(doc);
		expect(outcome.defects).toEqual([]);
		expect(outcome.kind === "account" ? outcome.findings : []).toEqual([]);
		if (outcome.kind !== "read") throw new Error("The export did not read.");
		const read = outcome.draft.doc;
		const form = Object.values(read.forms).find(
			(one) => (one.caseOperations ?? []).length > 0,
		);
		const ORDER = [
			"update commcare-user",
			"create photo",
			"create photo keyed",
		];
		expect(changes(form?.caseOperations)).toEqual(ORDER);
		const verdict = mutationCommitVerdict(read, [], LOOKUP_CONTEXT_UNAVAILABLE);
		expect(verdict.ok ? [] : verdict.findings).toEqual([]);
		// The canonical row gives the source document the same order.
		expect(changes(canonical(doc).forms[FORM]?.caseOperations)).toEqual(ORDER);
	});

	it("keeps a namespaced repeated create beside HQ's managed worker write", async () => {
		const keyedKid: CaseOperation = {
			uuid: testUuid("order-keyed-kid"),
			id: "kid",
			action: "create",
			caseType: "kid",
			target: { kind: "new", idFrom: KID_NAME },
			name: term(formField(KID_NAME)),
			forEach: { repeat: KIDS },
		};
		const doc = visitApp([keyedKid]);
		const outcome = await readWhole(doc, (modules) => {
			for (const module of modules)
				for (const form of module.forms as Record<string, unknown>[]) {
					const actions = form.actions as Record<string, unknown>;
					actions.usercase_update = {
						doc_type: "UpdateCaseAction",
						condition: {
							doc_type: "FormActionCondition",
							type: "always",
							question: null,
							answer: null,
							operator: null,
						},
						update: {
							team_note: {
								doc_type: "ConditionalCaseUpdate",
								question_path: "/data/note",
								update_mode: "always",
							},
						},
					};
				}
			return modules;
		});
		expect(outcome.defects).toEqual([]);
		if (outcome.kind !== "read")
			throw new Error(JSON.stringify(outcome.findings));
		expect(changes(outcome.draft.doc.forms[FORM]?.caseOperations)).toEqual([
			"update commcare-user",
			"create kid keyed",
		]);
		expect(gateCaseCodes(outcome.draft.doc)).toEqual([]);
	});

	it("compares a change whose scope is unranked with none, as the gate does", () => {
		const unranked: CaseOperation = {
			uuid: testUuid("order-unranked"),
			id: "kid",
			action: "create",
			caseType: "kid",
			target: { kind: "new" },
			name: term(formField(KID_NAME)),
			forEach: { repeat: testUuid("order-no-such-repeat") as Uuid },
		};
		const operations = [unranked, worker];
		expect(inWireScopeOrder(operations, new Map([[undefined, 0]]))).toBe(
			operations,
		);
	});
});

describe("a change of a case's type another change of the form may read as its earlier type", () => {
	const keyed = (caseType: string): CaseOperation => ({
		uuid: testUuid("order-keyed-visit"),
		id: "visit",
		action: "create",
		caseType,
		target: { kind: "new", idFrom: NOTE },
		name: term(formField(NOTE)),
	});
	const retype = (target: CaseOperation["target"]): CaseOperation =>
		({
			uuid: testUuid("order-retype"),
			id: "retype",
			action: "update",
			caseType: "patient",
			target,
			retype: "photo",
			writes: [{ property: "score", value: term(formField(NOTE)) }],
		}) as CaseOperation;

	for (const [name, operations] of [
		[
			"a create keyed by an answer, of a type other than the loaded case's",
			[ownWritingNote, keyed("photo")],
		],
		[
			"a `case_type` row on the loaded case",
			[ownWritingNote, retype({ kind: "session" })],
		],
		[
			"a `case_type` row on a case an answer names",
			[
				ownWritingNote,
				retype({ kind: "expression", expr: term(formField(NOTE)) }),
			],
		],
	] as const)
		it(`keeps ${name} before the native save to the selected case ID`, async () => {
			const doc = visitApp([...operations]);
			expect(gateCaseCodes(doc)).toEqual([]);
			const outcome = await readWhole(doc);
			expect(outcome.defects).toEqual([]);
			if (outcome.kind !== "read")
				throw new Error(JSON.stringify(outcome.findings));
			const read = outcome.draft.doc;
			expect(gateCaseCodes(read)).toEqual([]);
			const held = read.forms[FORM]?.caseOperations;
			expect(held).toHaveLength(2);
			expect(held).toContainEqual(
				expect.objectContaining({
					action: "own",
					writes: [expect.objectContaining({ property: "note" })],
				}),
			);
			expect(held).toContainEqual(
				expect.objectContaining(
					operations[1].action === "create"
						? { action: "create", caseType: "photo" }
						: { action: "update", retype: "photo" },
				),
			);
		});

	it("reads a keyed create of the loaded case's own type into a document the gate admits", async () => {
		const doc = visitApp([ownWritingNote, keyed("patient")]);
		expect(gateCaseCodes(doc)).toEqual([]);
		const outcome = await readWhole(doc);
		expect(outcome.defects).toEqual([]);
		expect(outcome.kind === "account" ? outcome.findings : []).toEqual([]);
		if (outcome.kind !== "read") throw new Error("The export did not read.");
		expect(gateCaseCodes(outcome.draft.doc)).toEqual([]);
		expect(changes(outcome.draft.doc.forms[FORM]?.caseOperations)).toEqual([
			"create patient keyed",
		]);
	});
});

// A form whose Save to Case block stands at a position of its own holds a
// case effect layout, and its reading keeps the source's order without the
// scope sort (`operationOrder.ts`, `formHoldsCaseEffectLayout`). Beside a
// child case Case Management opens in each row of a repeat, a root block at
// any place in the form, or in the operations group, still reads into an
// order the form's case blocks keep: no probed source ends in an order the
// gate refuses (`CASE_OPERATION_EXECUTION_ORDER`), which `settleCaseChanges`
// would raise as a reader defect.
describe("a root block beside a repeat's Case Management child case", () => {
	const visit = {
		name: "Visit",
		type: "followup" as const,
		fields: [
			f({ kind: "text", id: "notes" }),
			f({
				kind: "repeat",
				id: "kids",
				children: [f({ kind: "text", id: "kid" })],
			}),
			f({ kind: "text", id: "other" }),
		],
	};
	const CASE = "/case";
	it.each([
		["after the repeat", "<other/>", "/data"],
		["before the repeat", "<kids", "/data"],
		["in the operations group", "<other/>", "/data/nova_operations"],
	])(
		"reads one %s in an order the gate admits",
		async (_name, before, group) => {
			const doc = buildDoc({
				caseTypes: [
					{
						name: "patient",
						properties: [{ name: "seen", label: proseText("Seen") }],
					},
				],
				modules: [{ name: "Patients", caseType: "patient", forms: [visit] }],
			});
			const reading = await readMenusOf(doc, (json) => {
				const form = (
					json.modules as unknown as {
						forms: { actions: Record<string, unknown> }[];
					}[]
				)[0].forms[0];
				form.actions.subcases = [
					{
						doc_type: "OpenSubCaseAction",
						case_type: "patient",
						name_update: { question_path: "/data/kids/kid" },
						case_properties: {},
						condition: { type: "always", doc_type: "FormActionCondition" },
						close_condition: { type: "never", doc_type: "FormActionCondition" },
						relationship: "child",
						repeat_context: "/data/kids",
						reference_id: "parent",
					},
				];
				const attachments = json._attachments as unknown as Record<
					string,
					string
				>;
				const [name] = Object.keys(attachments).filter((key) =>
					attachments[key].includes("<kids"),
				);
				if (name === undefined) throw new Error("No form holds the repeat.");
				const block = `<again vellum:role="SaveToCase" vellum:case_type="patient"><case case_id="" date_modified="" user_id="" xmlns="http://commcarehq.org/case/transaction/v2"><update><seen/></update></case></again>`;
				const at = `${group}/again${CASE}`;
				attachments[name] = attachments[name]
					.replace(
						before,
						`${group === "/data" ? block : `<nova_operations>${block}</nova_operations>`}${before}`,
					)
					.replace(
						"<itext>",
						`<bind nodeset="${at}/update/seen" calculate="/data/other"/><bind type="xsd:dateTime" nodeset="${at}/@date_modified" calculate="/data/meta/timeEnd"/><bind nodeset="${at}/@user_id" calculate="/data/meta/userID"/><bind nodeset="${at}/@case_id" calculate="instance(&apos;commcaresession&apos;)/session/data/case_id"/><itext>`,
					)
					.replace(
						"</instance>",
						'</instance><instance id="commcaresession" src="jr://instance/session"/>',
					)
					.replace(
						"</h:body>",
						group === "/data"
							? "</h:body>"
							: '<group ref="/data/nova_operations"/></h:body>',
					);
			});
			expect(reading.outcome.defects).toEqual([]);
			if (reading.doc === undefined)
				throw new Error(JSON.stringify(reading.findings));
			const form = Object.values(reading.doc.forms)[0];
			expect(
				form?.caseOperations?.map((one) => [one.action, one.placement?.kind]),
			).toEqual(
				expect.arrayContaining([
					["own", "basic"],
					["create", "basic"],
					["update", "save-to-case"],
				]),
			);
			const verdict = mutationCommitVerdict(
				reading.doc,
				[],
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			expect(verdict.ok ? [] : verdict.findings.map((one) => one.code)).toEqual(
				[],
			);
		},
	);
});

// The same forms beside a create keyed by an answer, which HQ's form builder
// keeps in a one-row repeat of its own inside the root operations group (Nova
// prints it so, `xform/caseOps.ts`): a root block at a position of its own
// after the repeat or before it, or in the operations group where that group
// stands ahead of the repeat or is moved after it. The last is where the
// gate's multiplicity scopes rank the root after the repeat
// (`caseOperationOrder.ts::caseOperationMultiplicityScopes`) while the
// reading's scope order ranks the root first (`index.ts::holdWireScopeOrder`).
// A form that holds a block at a position of its own, or a placed operations
// group, holds a case effect layout over every one of its changes
// (`caseEffectLayout`), and the gate orders the changes by that layout, never
// by multiplicity scope: each reads whole, into a document the gate admits,
// and none ends in an order the gate refuses.
describe("a root block beside a repeat's Case Management child case and a keyed create", () => {
	const VISIT_FORM = testUuid("keyed-visit-form");
	const NOTES = testUuid("keyed-visit-notes");
	const keyedVisit: CaseOperation = {
		uuid: testUuid("keyed-visit-create"),
		id: "visit",
		action: "create",
		caseType: "patient",
		target: { kind: "new", idFrom: NOTES },
		name: term(formField(NOTES)),
	};
	it.each([
		["after the repeat", "after"],
		["before the repeat", "before"],
		["in the operations group, ahead of the repeat", "group"],
		["in the operations group, moved after the repeat", "group-after"],
	] as const)(
		"reads one %s in an order the gate admits",
		async (_name, where) => {
			const group = where.startsWith("group")
				? "/data/nova_operations"
				: "/data";
			const doc = buildDoc(
				{
					caseTypes: [
						{
							name: "patient",
							properties: [{ name: "seen", label: proseText("Seen") }],
						},
					],
					modules: [
						{
							name: "Patients",
							caseType: "patient",
							forms: [
								{
									uuid: "keyed-visit-form",
									name: "Visit",
									type: "followup",
									fields: [
										f({ kind: "text", id: "notes", uuid: NOTES }),
										f({
											kind: "repeat",
											id: "kids",
											children: [f({ kind: "text", id: "kid" })],
										}),
										f({ kind: "text", id: "other" }),
									],
								},
							],
						},
					],
				},
				(built) => {
					built.forms[VISIT_FORM] = {
						...built.forms[VISIT_FORM],
						caseOperations: [keyedVisit],
					} as never;
				},
			);
			expect(gateCaseCodes(doc)).toEqual([]);
			const reading = await readMenusOf(doc, (json) => {
				const form = (
					json.modules as unknown as {
						forms: { actions: Record<string, unknown> }[];
					}[]
				)[0].forms[0];
				form.actions.subcases = [
					{
						doc_type: "OpenSubCaseAction",
						case_type: "patient",
						name_update: { question_path: "/data/kids/kid" },
						case_properties: {},
						condition: { type: "always", doc_type: "FormActionCondition" },
						close_condition: { type: "never", doc_type: "FormActionCondition" },
						relationship: "child",
						repeat_context: "/data/kids",
						reference_id: "parent",
					},
				];
				const attachments = json._attachments as unknown as Record<
					string,
					string
				>;
				const [name] = Object.keys(attachments).filter((key) =>
					attachments[key].includes("<kids"),
				);
				if (name === undefined) throw new Error("No form holds the repeat.");
				const block = `<again vellum:role="SaveToCase" vellum:case_type="patient"><case case_id="" date_modified="" user_id="" xmlns="http://commcarehq.org/case/transaction/v2"><update><seen/></update></case></again>`;
				const at = `${group}/again/case`;
				const xml = attachments[name];
				const from = xml.indexOf("<nova_operations>");
				const to =
					xml.indexOf("</nova_operations>") + "</nova_operations>".length;
				if (from < 0 || to < from)
					throw new Error("The export holds no operations group.");
				const operations = xml.slice(from, to);
				const withBlock = operations.replace(
					"</nova_operations>",
					`${block}</nova_operations>`,
				);
				const data =
					where === "after"
						? xml.replace("<other/>", `${block}<other/>`)
						: where === "before"
							? xml.replace("<kids", `${block}<kids`)
							: where === "group"
								? xml.replace(operations, withBlock)
								: xml
										.replace(operations, "")
										.replace("<other/>", `${withBlock}<other/>`);
				attachments[name] = data
					.replace(
						"<itext>",
						`<bind nodeset="${at}/update/seen" calculate="/data/other"/><bind type="xsd:dateTime" nodeset="${at}/@date_modified" calculate="/data/meta/timeEnd"/><bind nodeset="${at}/@user_id" calculate="/data/meta/userID"/><bind nodeset="${at}/@case_id" calculate="instance(&apos;commcaresession&apos;)/session/data/case_id"/><itext>`,
					)
					.replace(
						"</instance>",
						data.includes('id="commcaresession"')
							? "</instance>"
							: '</instance><instance id="commcaresession" src="jr://instance/session"/>',
					);
				const references = (form as Record<string, unknown>)
					.case_references_data as { save: Record<string, unknown> };
				references.save[`${group}/again`] = {
					doc_type: "CaseSaveReference",
					case_type: "patient",
					properties: ["seen"],
					create: false,
					close: false,
				};
			});
			expect(reading.outcome.defects).toEqual([]);
			if (reading.doc === undefined)
				throw new Error(JSON.stringify(reading.findings));
			const form = Object.values(reading.doc.forms)[0];
			expect(changes(form?.caseOperations)).toEqual(
				expect.arrayContaining([
					"create patient",
					"update patient",
					"create patient keyed",
				]),
			);
			expect(gateCaseCodes(reading.doc)).toEqual([]);
			// Moved after the repeat, the group stands where the gate's
			// multiplicity scopes rank the form's root after the repeat's rows.
			const scopes = caseOperationMultiplicityScopes(
				reading.doc,
				form?.uuid as Uuid,
			);
			expect(scopes.indexOf(undefined)).toBe(
				where === "group-after" ? scopes.length - 1 : 0,
			);
		},
	);
});

// A form with no case effect layout (no block at a position of its own, no
// placed operations group, no Case Management block appended after a keyed
// create, no change per selected case): the gate ranks its changes by
// multiplicity scope (`caseOperationOrder.ts::
// caseOperationWireOrderViolations`), and that layout, where it exists,
// holds every change of the form, so only such a form can break the rank.
// The reading sorts such a form's changes into scope order
// (`index.ts::holdWireScopeOrder`); only `saveToCase.ts::withTargetOrder`,
// moving a repeat's block right after the root change it names ahead of a
// later root change, can leave a lower rank after a higher one, and it keeps
// that move only where the moved order prints the source more closely. Each
// source here is Nova's print of a document in that moved order, whose
// guards and types an earlier root change of the named case could alter:
// each reads whole into scope order, so none ends in an order the gate
// refuses.
describe("a repeat's block naming a root change ahead of a later root change of its case", () => {
	const MADE = testUuid("moved-made") as Uuid;
	const note = term(formField(NOTE));
	const made = (keyed: boolean): CaseOperation => ({
		uuid: MADE,
		id: "made",
		action: "create",
		caseType: "patient",
		target: keyed ? { kind: "new", idFrom: NOTE } : { kind: "new" },
		name: note,
	});
	const kidUpdate = (extra: Readonly<Record<string, unknown>> = {}) =>
		({
			uuid: testUuid("moved-kid-update"),
			id: "kid_score",
			action: "update",
			caseType: "patient",
			target: { kind: "op", opUuid: MADE },
			forEach: { repeat: KIDS },
			writes: [{ property: "score", value: term(formField(KID_NAME)) }],
			...extra,
		}) as CaseOperation;
	const kidCreate = {
		uuid: testUuid("moved-kid-create"),
		id: "kid",
		action: "create",
		caseType: "kid",
		target: { kind: "new" },
		name: term(formField(KID_NAME)),
		forEach: { repeat: KIDS },
		links: [
			{
				identifier: "parent",
				targetType: "patient",
				target: { kind: "op", opUuid: MADE },
				relationship: "child",
			},
		],
	} as CaseOperation;
	const later = (extra: Readonly<Record<string, unknown>>) =>
		({
			uuid: testUuid("moved-later"),
			id: "later",
			action: "update",
			caseType: "patient",
			target: { kind: "op", opUuid: MADE },
			...extra,
		}) as CaseOperation;
	const onMove = eq(note, literal("move"));

	it.each([
		[
			"a conditional type change",
			false,
			kidUpdate(),
			later({ retype: "photo", retypeCondition: onMove }),
		],
		[
			"a conditional type change",
			false,
			kidCreate,
			later({ retype: "kid", retypeCondition: onMove }),
		],
		["a type change", false, kidUpdate(), later({ retype: "photo" })],
		["a type change", false, kidCreate, later({ retype: "photo" })],
		[
			"a conditional close",
			false,
			kidUpdate(),
			{ ...later({}), action: "close", condition: onMove },
		],
		[
			"a conditional close",
			false,
			kidCreate,
			{ ...later({}), action: "close", condition: onMove },
		],
		[
			"a conditional write",
			false,
			kidUpdate(),
			later({ condition: onMove, writes: [{ property: "note", value: note }] }),
		],
		[
			"a conditional type change",
			true,
			kidUpdate(),
			later({ retype: "photo", retypeCondition: onMove }),
		],
		[
			"a conditional type change",
			true,
			kidCreate,
			later({ retype: "kid", retypeCondition: onMove }),
		],
		[
			"a conditional type change",
			false,
			kidUpdate({
				retype: "photo",
				retypeCondition: eq(term(formField(KID_NAME)), literal("photo")),
			}),
			later({ retype: "photo", retypeCondition: onMove }),
		],
	] as const)(
		"reads %s after it (keyed create: %s, repeat block %#) whole, in an order the gate admits",
		async (_, keyed, kid, change) => {
			const doc = visitApp([made(keyed), kid, change as CaseOperation]);
			// The moved order is one the gate refuses by scope, except beside
			// a keyed create, whose form the gate lays out whole.
			expect(
				gateCaseCodes(doc).includes("CASE_OPERATION_EXECUTION_ORDER"),
			).toBe(!keyed);
			const outcome = await readHqApp(await inputFor(exportedBody(doc)), {
				claims: "full",
			});
			expect(outcome.defects).toEqual([]);
			if (outcome.kind !== "read")
				throw new Error(
					JSON.stringify(outcome.findings.map(({ code }) => code)),
				);
			expect(gateCaseCodes(outcome.draft.doc)).toEqual([]);
		},
	);
});

// The same family across two repeats, sibling or one inside the other, whose
// scope ranks (`caseOperationMultiplicityScopes`: the root, then each repeat
// in post-order, an inner repeat ahead of the one that holds it) could rank
// the target order's two repeat blocks apart from the scope order's; and the
// same family in an advanced form with no position, where the later root
// change of the created case could be an Advanced action. A Save to Case
// block names only a create of its form by an operation's id (the gate's
// `priorCreates`), and an Advanced action changes a case its form loads or
// opens; the one Advanced change of a created case, a conditional close of
// an Advanced open, moves the open and the close to Save to Case blocks
// (`placement.ts::planAdvancedCore`), so the probes read a form with the
// open, its close and a repeat block, whose case changes Nova prints all
// as Save to Case blocks and Case Management's own. Every probe reads with
// no reader defect (a reading left in an order the gate refuses is the
// defect `gate-refusal-unplaced`, `executionOrderGuard.test.ts`); each the
// gate admits in some order reads whole into an order the gate admits. An
// inner repeat's change of the create in its outer row is refused by the gate
// in either order (`CASE_OPERATION_REFERENCE_ORDER` ahead of the create,
// `CASE_OPERATION_EXECUTION_ORDER` after it), so Nova writes neither, and
// each reads under an entry of its own.
describe("the moved order across two repeats, and beside an Advanced change", () => {
	const PETS = testUuid("order-pets");
	const PET_NAME = testUuid("order-pet-name");
	const MADE = testUuid("two-made") as Uuid;
	const KID = testUuid("two-kid") as Uuid;
	const note = term(formField(NOTE));
	const onMove = eq(note, literal("move"));
	const rowName = (repeat: Uuid) => (repeat === PETS ? PET_NAME : KID_NAME);

	/** `visitApp` with a second repeat of pets, beside the kids or inside them. */
	function twoRepeatApp(
		operations: CaseOperation[],
		nested: boolean,
	): BlueprintDoc {
		return produce(visitApp(operations), (draft) => {
			draft.fields[PETS] = {
				...draft.fields[KIDS],
				uuid: PETS,
				id: "pets",
			} as never;
			draft.fields[PET_NAME] = {
				...draft.fields[KID_NAME],
				uuid: PET_NAME,
				id: "pet_name",
			} as never;
			draft.fieldOrder[PETS] = [PET_NAME];
			draft.fieldOrder[PET_NAME] = [];
			const parent = nested ? KIDS : FORM;
			draft.fieldOrder[parent] = [...(draft.fieldOrder[parent] ?? []), PETS];
		});
	}

	const made: CaseOperation = {
		uuid: MADE,
		id: "made",
		action: "create",
		caseType: "patient",
		target: { kind: "new" },
		name: note,
	};
	const inRepeat = (
		uuid: Uuid,
		id: string,
		repeat: Uuid,
		target: Uuid,
		extra: Readonly<Record<string, unknown>> = {},
	) =>
		({
			uuid,
			id,
			action: "update",
			caseType: "patient",
			target: { kind: "op", opUuid: target },
			forEach: { repeat },
			writes: [{ property: "score", value: term(formField(rowName(repeat))) }],
			...extra,
		}) as CaseOperation;
	const kidOf = (repeat: Uuid, uuid: Uuid, id: string, parent: Uuid) =>
		({
			uuid,
			id,
			action: "create",
			caseType: "kid",
			target: { kind: "new" },
			name: term(formField(rowName(repeat))),
			forEach: { repeat },
			links: [
				{
					identifier: "parent",
					targetType: "patient",
					target: { kind: "op", opUuid: parent },
					relationship: "child",
				},
			],
		}) as CaseOperation;
	const later = (extra: Readonly<Record<string, unknown>>) =>
		({
			uuid: testUuid("two-later"),
			id: "later",
			action: "update",
			caseType: "patient",
			target: { kind: "op", opUuid: MADE },
			...extra,
		}) as CaseOperation;
	const retypeLater = later({ retype: "photo", retypeCondition: onMove });
	const closeLater = {
		...later({}),
		action: "close",
		condition: onMove,
	} as CaseOperation;

	/** Each probe, whether its repeats nest, its changes in the order written,
	 *  and what the reading gives: `"whole"`, or the entries it names. */
	const probes: readonly (readonly [
		string,
		boolean,
		CaseOperation[],
		"whole" | readonly string[],
	])[] = [
		[
			"two sibling repeats' updates of the create, then its conditional type change",
			false,
			[
				made,
				inRepeat(KID, "kid_score", KIDS, MADE),
				inRepeat(testUuid("two-pet") as Uuid, "pet_score", PETS, MADE),
				retypeLater,
			],
			"whole",
		],
		[
			"two sibling repeats' updates of the create, then its conditional close",
			false,
			[
				made,
				inRepeat(KID, "kid_score", KIDS, MADE),
				inRepeat(testUuid("two-pet") as Uuid, "pet_score", PETS, MADE),
				closeLater,
			],
			"whole",
		],
		[
			"the later sibling repeat's update first, then the earlier's, then the conditional type change",
			false,
			[
				made,
				inRepeat(testUuid("two-pet") as Uuid, "pet_score", PETS, MADE),
				inRepeat(KID, "kid_score", KIDS, MADE),
				retypeLater,
			],
			"whole",
		],
		[
			"two sibling repeats' creates linking the create, then its conditional type change",
			false,
			[
				made,
				kidOf(KIDS, KID, "kid", MADE),
				kidOf(PETS, testUuid("two-pet") as Uuid, "pet", MADE),
				later({ retype: "kid", retypeCondition: onMove }),
			],
			"whole",
		],
		[
			"an outer repeat's create linking the create, an inner repeat's update of it, then the conditional type change",
			true,
			[
				made,
				kidOf(KIDS, KID, "kid", MADE),
				{
					...inRepeat(testUuid("two-pet") as Uuid, "pet_score", PETS, KID),
					caseType: "kid",
					writes: [],
					rename: term(formField(PET_NAME)),
				} as CaseOperation,
				later({ retype: "photo", retypeCondition: onMove }),
			],
			[
				"questions/savetocase-expressions-outside-nova-s-typed-vocabularies-case-id",
			],
		],
		[
			"the conditional type change, an inner repeat's update of an outer repeat's create, then that create",
			true,
			[
				made,
				later({ retype: "photo", retypeCondition: onMove }),
				{
					...inRepeat(testUuid("two-pet") as Uuid, "pet_score", PETS, KID),
					caseType: "kid",
					writes: [],
					rename: term(formField(PET_NAME)),
				} as CaseOperation,
				kidOf(KIDS, KID, "kid", MADE),
			],
			[
				"questions/a-savetocase-change-a-device-refuses-a-blank-case-id-or-a-link-of-its-case-to-itself",
			],
		],
		[
			"an outer repeat's update of the create, an inner repeat's update of it, then the conditional type change",
			true,
			[
				made,
				inRepeat(KID, "kid_score", KIDS, MADE),
				inRepeat(testUuid("two-pet") as Uuid, "pet_score", PETS, MADE),
				retypeLater,
			],
			"whole",
		],
		[
			"an inner repeat's update of the create ahead of an outer repeat's, then the conditional type change",
			true,
			[
				made,
				inRepeat(testUuid("two-pet") as Uuid, "pet_score", PETS, MADE),
				inRepeat(KID, "kid_score", KIDS, MADE),
				retypeLater,
			],
			"whole",
		],
	];

	const visit: CaseOperation = {
		uuid: OP("visit"),
		id: "visit",
		action: "create",
		caseType: "visit",
		target: { kind: "new" },
		name: read("name"),
	};
	const pet = {
		uuid: OP("pet"),
		id: "pet",
		action: "create",
		caseType: "pet",
		target: { kind: "new" },
		name: read("kid_name"),
		forEach: { repeat: U("kids") },
		links: [
			{
				identifier: "parent",
				targetType: "visit",
				target: { kind: "op", opUuid: OP("visit") },
				relationship: "child",
			},
		],
	} as CaseOperation;
	const visitRemark = {
		uuid: OP("visit-remark"),
		id: "visit_remark",
		action: "update",
		caseType: "visit",
		target: { kind: "op", opUuid: OP("visit") },
		forEach: { repeat: U("kids") },
		writes: [{ property: "remark", value: read("kid_name") }],
	} as CaseOperation;
	const close = {
		uuid: OP("visit-close"),
		id: "visit_close",
		action: "close",
		caseType: "visit",
		target: { kind: "op", opUuid: OP("visit") },
		condition: eq(read("name"), literal("done")),
	} as CaseOperation;
	const advancedProbes: readonly (readonly [string, CaseOperation[]])[] = [
		[
			"a repeat's create linking an open, then the open's conditional close",
			[visit, pet, close],
		],
		[
			"a repeat's update of an open, then the open's conditional close",
			[visit, visitRemark, close],
		],
		[
			"the open's conditional close ahead of a repeat's create linking it",
			[visit, close, pet],
		],
	];

	it.each(advancedProbes)(
		"reads an advanced form's %s whole, in an order the gate admits",
		async (_, operations) => {
			const doc = advancedFixture({
				formType: "followup",
				menu: "households",
				operations: () => operations,
			}).doc;
			const outcome = await readHqApp(await inputFor(exportedBody(doc)), {
				claims: "full",
			});
			expect(outcome.defects).toEqual([]);
			if (outcome.kind !== "read")
				throw new Error(
					JSON.stringify(outcome.findings.map(({ code }) => code)),
				);
			expect(gateCaseCodes(outcome.draft.doc)).toEqual([]);
			// No Advanced action of the reading changes the created visit.
			expect(
				Object.values(outcome.draft.doc.forms).flatMap((form) =>
					(form.caseOperations ?? []).flatMap((op) =>
						op.action !== "own" &&
						op.caseType === "visit" &&
						op.placement?.kind === "advanced"
							? [op.id]
							: [],
					),
				),
			).toEqual([]);
		},
	);

	// Nova writes no Advanced change of a case a form creates after a Save to
	// Case block of it: the one such change, an Advanced open's conditional
	// close, moves the open and its close to Save to Case blocks together
	// (`placement.ts::planAdvancedCore`).
	it.each(advancedProbes)(
		"plans an advanced form's %s as Save to Case blocks, the open included",
		(_, operations) => {
			const { doc, formUuid } = advancedFixture({
				formType: "followup",
				menu: "households",
				operations: () => operations,
			});
			const { placements } = planPlacements(doc, formUuid);
			expect(
				operations.map(
					({ uuid }) => placements.get(uuid)?.placement.kind ?? "none",
				),
			).toEqual(operations.map(() => "save-to-case"));
		},
	);

	// CommCare HQ's own Advanced open with a close condition, beside a
	// repeat's Save to Case block that names the open's case: an app made in
	// HQ, not Nova's export. HQ's build appends the open's block, its close
	// included, after the authored blocks (`app_manager/xform.py::
	// XForm._create_casexml`), so the reading meets the Advanced change last.
	it.each([
		["a repeat's create linking the open", [visit, pet]],
		["a repeat's create linking the open, its block first", [pet, visit]],
	] as const)(
		"reads HQ's Advanced open with a close condition beside %s with no reader defect",
		async (_, operations) => {
			const { doc } = advancedFixture({
				formType: "followup",
				menu: "households",
				operations: () => [...operations],
			});
			let opens = 0;
			const body = exportedBody(doc, {
				modules: (modules) =>
					modules.map((module) => ({
						...module,
						forms: (module.forms as Record<string, unknown>[]).map((form) => {
							const actions = form.actions as
								| { open_cases?: Record<string, unknown>[] }
								| undefined;
							if (actions?.open_cases === undefined) return form;
							return {
								...form,
								actions: {
									...actions,
									open_cases: actions.open_cases.map((open) => {
										if (open.case_type !== "visit") return open;
										opens += 1;
										return {
											...open,
											close_condition: {
												type: "if",
												question: "/data/status",
												answer: "yes",
												operator: "=",
												doc_type: "FormActionCondition",
											},
										};
									}),
								},
							};
						}),
					})),
			});
			expect(opens).toBe(1);
			const outcome = await readHqApp(await inputFor(body), {
				claims: "full",
			});
			expect(outcome.defects).toEqual([]);
			if (outcome.kind !== "read")
				throw new Error(
					JSON.stringify(outcome.findings.map(({ code }) => code)),
				);
			expect(gateCaseCodes(outcome.draft.doc)).toEqual([]);
			// The reading holds HQ's open as the Advanced action it is, its
			// close beside it under its condition, and the repeat's create as
			// its block, in an order the gate admits.
			const form = Object.values(outcome.draft.doc.forms).find((one) =>
				(one.caseOperations ?? []).some(({ id }) => id === "pet"),
			);
			expect(
				(form?.caseOperations ?? [])
					.filter((op) => op.action !== "own")
					.map((op) => ({
						action: op.action,
						caseType: op.caseType,
						placement: op.placement?.kind,
						conditional: op.condition !== undefined,
					})),
			).toEqual([
				{
					action: "create",
					caseType: "visit",
					placement: "advanced",
					conditional: false,
				},
				{
					action: "close",
					caseType: "visit",
					placement: undefined,
					conditional: true,
				},
				{
					action: "create",
					caseType: "pet",
					placement: "save-to-case",
					conditional: false,
				},
			]);
		},
	);

	it.each(probes)(
		"reads %s (nested: %s) with no reader defect",
		async (_, nested, operations, whole) => {
			const doc = twoRepeatApp(operations, nested);
			// The order of the operations as written is one the gate refuses by
			// scope, or by reference ahead of the create.
			expect(gateCaseCodes(doc)).not.toEqual([]);
			const outcome = await readHqApp(await inputFor(exportedBody(doc)), {
				claims: "full",
			});
			expect(outcome.defects).toEqual([]);
			if (whole !== "whole") {
				// Nova never writes either order; each reads under the entry its
				// inner repeat's read of the outer row's create names.
				if (outcome.kind === "read")
					throw Error("The refused order read whole.");
				expect([...new Set(outcome.findings.map(({ code }) => code))]).toEqual(
					whole,
				);
				return;
			}
			if (outcome.kind !== "read")
				throw new Error(
					JSON.stringify(outcome.findings.map(({ code }) => code)),
				);
			expect(gateCaseCodes(outcome.draft.doc)).toEqual([]);
		},
	);
});

describe("the Save to Case questions beside a form's managed changes", () => {
	it("looks at the form's own questions, however many the app holds elsewhere", () => {
		// The settle asks once a form; a walk of every question of the app each
		// time grows with forms times questions.
		const doc = buildDoc({
			modules: [
				{
					name: "Visits",
					forms: [
						{
							uuid: "beside-own",
							name: "Own",
							type: "survey",
							fields: [f({ kind: "text", id: "own", label: proseText("Own") })],
						},
						{
							name: "Elsewhere",
							type: "survey",
							fields: Array.from({ length: 60 }, (_, index) =>
								f({
									kind: "text",
									id: `q${index}`,
									label: proseText("Q"),
								}),
							),
						},
					],
				},
			],
		});
		const formUuid = testUuid("beside-own");
		let reads = 0;
		const counted: BlueprintDoc = produce(doc, (draft) => {
			draft.forms = {
				...doc.forms,
				[formUuid]: {
					...doc.forms[formUuid],
					caseOperations: [{ uuid: testUuid("beside-op") } as CaseOperation],
				},
			};
			draft.fields = new Proxy(doc.fields, {
				get(target, key, receiver) {
					if (typeof key === "string" && Object.hasOwn(target, key)) reads++;
					return Reflect.get(target, key, receiver);
				},
			});
		});
		expect(
			positionedChangesBesideCaseManagement(counted, formUuid, []),
		).toEqual(new Set());
		expect(reads).toBeLessThanOrEqual(1);
	});
});
