/**
 * Save to Case blocks the commit gate refuses on their own: each reads to one
 * true finding at the block, never to a document the gate refuses.
 *
 * Contract: the reader never returns, without a finding, a document the gate
 * refuses, and the finding it gives names what the source holds. Each source
 * here is Nova's print of a document the gate refuses (the emitter is total),
 * which is a source CommCare HQ can hold:
 *
 * - a block a device refuses on every submission (`index.ts::settleCaseChanges`,
 *   asking `validateCaseOperations` and choosing by the reason it gives): an
 *   update whose case id is the case a menu chooses on a survey, which chooses
 *   none (`CASE_OPERATION_SESSION_UNAVAILABLE` reason `target`); an update whose
 *   case id is a blank literal (`CASE_OPERATION_TARGET_INVALID` reason
 *   `blank-target`); a link of the block's case to itself
 *   (`CASE_OPERATION_LINK_INVALID` reason `self-link`). The id is blank on every
 *   submission in the first two, which HQ's server and Core refuse, and Core
 *   refuses a case's link to itself;
 * - a link name longer than CommCare HQ's index column holds (255 characters,
 *   `CASE_OPERATION_LINK_INVALID` reason `too-long`): its own entry, at the
 *   block (`saveToCase.ts::readBlock`);
 * - a survey's create that links to the case a menu chooses, or whose value
 *   reads it (`CASE_OPERATION_SESSION_UNAVAILABLE` reasons `link-target`,
 *   `case-read`): the entry of a read of a case the form holds none of, whose
 *   link a device takes as no link;
 * - a block or a link that names the case it reaches by a type the case does
 *   not hold, with no type change behind it
 *   (`CASE_OPERATION_TARGET_TYPE_MISMATCH` reason `declared-type`): that
 *   entry at the block, never the type change's at the form, since no case's
 *   type changes;
 * - a link whose name would add an action on save (`create` or `close`):
 *   the link-name entry (`saveToCase.ts::readBlock`, over
 *   `caseOperationLinkNameProblem`); a block, row or link named as it cannot
 *   open a form with (`instance`, `bind`): the question-id entry, and a row it
 *   reads as the block's close: the block-shape entry;

 * - a create keyed by an answer the gate takes as no key: a multi-select
 *   answer (`formFieldCanKeyCreate`), an answer in a repeat for a create at the
 *   root (`formFieldCorrelatesWithCreate`): the authored create id entry.
 *
 * Sources CommCare HQ holds that no gate document prints, each Nova's export
 * edited as a person would in HQ: a create whose link's value is its own case
 * id (`CaseXmlParser.indexCase`, "cannot index itself"), and an update whose
 * case id is the blank literal `''`, each the device-refuses entry at the
 * block (`saveToCase.ts::readBlock`).
 *
 * Beside them, an unlink of a type no other change names reads back into a
 * document that declares the type (`catalog.ts::readCaseCatalog`), which the
 * gate holds every link's to (`CASE_OPERATION_UNKNOWN_CASE_TYPE`).
 *
 * The plausible failure: each read as an operation with no finding, into a
 * document the gate refuses, which the held sweep (`heldReading.ts`) fails.
 */
import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig, f } from "@/lib/__tests__/docHelpers";
import { planPlacements } from "@/lib/commcare/placement";
import { updateCaseOperationMutations } from "@/lib/doc/caseOperationMutations";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { appliedBatch } from "@/lib/doc/mutations";
import type {
	BlueprintDoc,
	CaseOperation,
	CaseTypeCalculation,
	Uuid,
} from "@/lib/domain";
import { concat, eq, formField, literal, term } from "@/lib/domain/expression";
import { proseText } from "@/lib/domain/prose";
import { expandDoc } from "../../../expander";
import { DERIVED_WIRE_IDENTITY } from "../../../wireIdentity";
import {
	type ExportEdits,
	exportedBody,
	inputFor,
} from "../../__tests__/novaExport";
import { heldAppOf } from "../../held";
import { matchingResolver } from "../../identity";
import { externalIdentityMap } from "../../identityMap";
import { readHqApp } from "./heldReading";

const DEVICE =
	"questions/a-savetocase-change-a-device-refuses-a-blank-case-id-or-a-link-of-its-case-to-itself";
const CREATE_WITHOUT_TYPE_OR_NAME =
	"questions/a-savetocase-create-with-no-case-type-or-no-case-name";
const LINK_NAME = "questions/savetocase-link-name-changes-actions-on-save";
const AUTHORED_ID =
	"questions/savetocase-create-with-an-authored-non-uuid-case-id-xpath-inside";
const QUESTION_ID =
	"questions/question-id-failing-the-grammar-or-meta-in-any-case";
const OUTSIDE = "questions/savetocase-block-outside-nova-s-own-block-shape";
const READS_MENU_CASE =
	"questions/a-savetocase-change-that-reads-the-case-a-menu-chooses-on-a-form-whose-menu-chooses-none";
const CASE_TYPE_NAME =
	"questions/a-savetocase-case-type-outside-the-case-type-grammar-or-longer-than-255-characters";
const LONG_TYPE = `v${"x".repeat(299)}`;
const EXPRESSION_OUTSIDE =
	"questions/savetocase-expressions-outside-nova-s-typed-vocabularies-case-id";
const LONG_LINK =
	"questions/a-savetocase-link-name-longer-than-commcare-hq-stores";

const FORM = testUuid("block-gate-form") as Uuid;
const NOTE = testUuid("block-gate-note");
const MANY = testUuid("block-gate-many");
const KIDS = testUuid("block-gate-kids");
const KID = testUuid("block-gate-kid");
const VISIT = testUuid("block-gate-visit") as Uuid;
const answer = term(formField(NOTE));
const onYes = eq(answer, literal("yes"));

function app(
	type: "followup" | "survey",
	operations: CaseOperation[],
	extraTypes: readonly string[] = [],
): BlueprintDoc {
	return buildDoc(
		{
			appId: "app-1",
			caseTypes: [
				{
					name: "patient",
					properties: [{ name: "outcome", label: "Outcome" }],
				},
				{ name: "visit", properties: [{ name: "outcome", label: "Outcome" }] },
				...extraTypes.map((name) => ({
					name,
					properties: [{ name: "outcome", label: "Outcome" }],
				})),
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							uuid: "block-gate-form",
							name: "Visit",
							type,
							fields: [
								f({ kind: "text", id: "note", uuid: NOTE }),
								f({
									kind: "multi_select",
									id: "many",
									uuid: MANY,
									options: [
										{ value: "a", label: "A" },
										{ value: "b", label: "B" },
									],
								} as never),
								f({
									kind: "repeat",
									id: "kids",
									uuid: KIDS,
									repeat_mode: "user_controlled",
									children: [f({ kind: "text", id: "kid", uuid: KID })],
								} as never),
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
		},
	);
}

const own: CaseOperation = {
	uuid: testUuid("block-gate-own") as Uuid,
	id: "patient",
	action: "own",
	writes: [{ property: "outcome", value: answer }],
};

function update(extra: Readonly<Record<string, unknown>>): CaseOperation {
	return {
		uuid: testUuid("block-gate-update"),
		id: "again",
		action: "update",
		caseType: "patient",
		target: { kind: "session" },
		...extra,
	} as CaseOperation;
}

/** A link named `identifier` of a `targetType` to the case a menu chooses. */
function sessionLink(identifier: string, targetType: string) {
	return {
		identifier,
		targetType,
		relationship: "child" as const,
		target: { kind: "session" as const },
	};
}

/** A create of a visit, its name the note, with `extra`. */
function visitCreate(
	extra: Readonly<Record<string, unknown>> = {},
): CaseOperation {
	return {
		uuid: VISIT,
		id: "mk",
		action: "create",
		caseType: "visit",
		target: { kind: "new" },
		name: answer,
		...extra,
	} as CaseOperation;
}

function keyedCreate(idFrom: Uuid): CaseOperation {
	return {
		uuid: testUuid("block-gate-create"),
		id: "member",
		action: "create",
		caseType: "patient",
		target: { kind: "new", idFrom },
		name: answer,
	} as CaseOperation;
}

async function readBack(doc: BlueprintDoc, edits: ExportEdits = {}) {
	return readHqApp(
		await inputFor(exportedBody(doc, edits), {
			resolver: matchingResolver(
				doc.appId,
				externalIdentityMap(doc, DERIVED_WIRE_IDENTITY),
			),
			held: heldAppOf(doc),
		}),
		{ claims: "full" },
	);
}

function gateCodes(doc: BlueprintDoc): string[] {
	const verdict = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
	return verdict.ok ? [] : verdict.findings.map((one) => one.code);
}

const cases: readonly (readonly [
	string,
	string,
	string,
	() => BlueprintDoc,
])[] = [
	[
		"a survey's update of the case a menu chooses",
		"CASE_OPERATION_SESSION_UNAVAILABLE",
		DEVICE,
		() =>
			app("survey", [
				update({
					writes: [{ property: "outcome", value: answer, condition: onYes }],
				}),
			]),
	],
	[
		"an update whose case id is a blank literal",
		"CASE_OPERATION_TARGET_INVALID",
		DEVICE,
		() =>
			app("followup", [
				own,
				update({
					target: { kind: "expression", expr: term(literal(" ")) },
					writes: [{ property: "outcome", value: answer, condition: onYes }],
				}),
			]),
	],
	[
		"a link of the block's case to itself",
		"CASE_OPERATION_LINK_INVALID",
		DEVICE,
		() =>
			app("followup", [
				own,
				update({
					links: [
						{
							identifier: "self",
							targetType: "patient",
							relationship: "child",
							target: { kind: "session" },
						},
					],
				}),
			]),
	],
	...(
		[
			["close", LINK_NAME],
			["create", LINK_NAME],
			["instance", QUESTION_ID],
		] as const
	).map(
		([name, entry]) =>
			[
				`a link named ${name}`,
				"CASE_OPERATION_LINK_INVALID",
				entry,
				() =>
					app("followup", [
						own,
						update({
							links: [
								{
									identifier: name,
									targetType: "patient",
									relationship: "child",
									target: null,
								},
							],
						}),
					]),
			] as const,
	),

	[
		"a create at the root keyed by an answer in a repeat",
		"CASE_OPERATION_REPEAT_CORRELATION",
		AUTHORED_ID,
		() => app("followup", [own, keyedCreate(KID as Uuid)]),
	],
	[
		"a block named as HQ's form builder cannot open a form with",
		"CASE_OPERATION_INVALID_ID",
		QUESTION_ID,
		() =>
			app("followup", [
				own,
				update({
					id: "instance",
					writes: [{ property: "visited", value: answer, condition: onYes }],
				}),
			]),
	],
	[
		"a row named as HQ's form builder cannot open a form with",
		"CASE_PROPERTY_NAME_FORM_BUILDER_CANNOT_KEEP",
		QUESTION_ID,
		() =>
			app("followup", [
				own,
				update({
					writes: [{ property: "bind", value: answer, condition: onYes }],
				}),
			]),
	],
	[
		"a row HQ's form builder reads as the block's close",
		"CASE_PROPERTY_NAME_FORM_BUILDER_CANNOT_KEEP",
		OUTSIDE,
		() =>
			app("followup", [
				own,
				update({
					writes: [{ property: "close", value: answer, condition: onYes }],
				}),
			]),
	],
	[
		"a survey's create whose value reads the case a menu chooses",
		"CASE_OPERATION_SESSION_UNAVAILABLE",
		READS_MENU_CASE,
		() =>
			app("survey", [
				{
					uuid: testUuid("block-gate-survey-create"),
					id: "visit",
					action: "create",
					caseType: "visit",
					target: { kind: "new" },
					name: answer,
					writes: [
						{
							property: "outcome",
							value: {
								kind: "term",
								term: {
									kind: "prop",
									caseType: "patient",
									property: "outcome",
								},
							},
						},
					],
				} as never,
			]),
	],
	[
		"a survey's create that links to the case a menu chooses",
		"CASE_OPERATION_SESSION_UNAVAILABLE",
		READS_MENU_CASE,
		() =>
			app("survey", [
				visitCreate({ links: [sessionLink("parent", "patient")] }),
			]),
	],
	[
		"a link named with more than 255 characters",
		"CASE_OPERATION_LINK_INVALID",
		LONG_LINK,
		() =>
			app("followup", [
				own,
				visitCreate({ links: [sessionLink(`p${"a".repeat(299)}`, "patient")] }),
			]),
	],

	...(
		[
			["a create of a type longer than 255 characters", LONG_TYPE, "create"],
			["a create of a type outside the case type grammar", "a.b", "create"],
			["a link to a type longer than 255 characters", LONG_TYPE, "link"],
			["a change of a case's type to one outside the grammar", "a.b", "retype"],
		] as const
	).map(
		([name, typeName, where]) =>
			[
				name,
				"CASE_OPERATION_INVALID_CASE_TYPE",
				CASE_TYPE_NAME,
				() =>
					app(
						"followup",
						[
							own,
							where === "create"
								? visitCreate({ caseType: typeName })
								: where === "link"
									? visitCreate({
											links: [
												{
													identifier: "parent",
													targetType: typeName,
													relationship: "child",
													target: null,
												},
											],
										})
									: update({
											retype: typeName,
											writes: [
												{
													property: "outcome",
													value: answer,
													condition: onYes,
												},
											],
										}),
						],
						[typeName],
					),
			] as const,
	),
];

describe("links named for a direct Save to Case action", () => {
	it.each(["create", "close"] as const)(
		"keeps the %s action, link and link target through the gate and HQ reader",
		async (name) => {
			const link = sessionLink(name, "patient");
			const operation =
				name === "create"
					? visitCreate({ links: [link] })
					: update({
							action: "close",
							caseType: "visit",
							target: { kind: "op", opUuid: VISIT },
							links: [link],
						});
			const doc = app("followup", [
				own,
				...(name === "close" ? [visitCreate()] : []),
				operation,
			]);

			expect(gateCodes(doc)).toEqual([]);
			const outcome = await readBack(doc);
			expect(outcome.defects).toEqual([]);
			if (outcome.kind !== "read")
				throw new Error(
					`A link sharing its block's action was refused: ${JSON.stringify(outcome.findings.map((one) => one.code))}`,
				);
			expect(
				outcome.draft.doc.forms[FORM].caseOperations?.find(
					(one) => one.id === operation.id,
				),
			).toMatchObject({
				...(name === "create"
					? { action: "create" }
					: { action: "update", closeAfter: true }),
				links: [link],
			});
		},
	);

	it("refuses a link when its direct action is in a different case block of the form", async () => {
		const doc = app("followup", [
			own,
			visitCreate(),
			update({
				target: { kind: "op", opUuid: VISIT },
				caseType: "visit",
				links: [sessionLink("create", "patient")],
			}),
		]);
		expect(gateCodes(doc)).toContain("CASE_OPERATION_LINK_INVALID");
		const outcome = await readBack(doc);
		expect(outcome.defects).toEqual([]);
		expect(outcome.kind).toBe("account");
		if (outcome.kind === "account")
			expect(outcome.findings.map((one) => one.code)).toEqual([LINK_NAME]);
	});
});

describe("Save to Case blocks the gate refuses on their own", () => {
	for (const [name, code, entry, make] of cases)
		it(`reads ${name} as its finding at the block`, async () => {
			const doc = make();
			expect(gateCodes(doc)).toContain(code);
			const outcome = await readBack(doc);
			expect(outcome.defects).toEqual([]);
			if (outcome.kind !== "account")
				throw new Error(`${name}, which the gate refuses, was read.`);
			// The one finding, with no other beside it (an `unrecognized` one
			// for a node around the block among them).
			expect(outcome.findings.map((one) => one.code)).toEqual([entry]);
			expect(outcome.findings[0]?.place).toMatchObject({ kind: "question" });
		});

	it("keeps a multiple-choice answer as the authored case key", async () => {
		const doc = app("followup", [own, keyedCreate(MANY as Uuid)]);
		expect(gateCodes(doc)).toEqual([]);
		const outcome = await readBack(doc);
		expect(outcome.defects).toEqual([]);
		if (outcome.kind !== "read")
			throw new Error(JSON.stringify(outcome.findings));
		expect(
			outcome.draft.doc.forms[FORM].caseOperations?.find(
				(operation) => operation.action === "create",
			)?.target,
		).toMatchObject({ kind: "new", idFrom: MANY });
	});

	it("keeps the saved link label and uses the selected case ID", async () => {
		const doc = app("followup", [
			own,
			visitCreate({ links: [sessionLink("parent", "visit")] }),
		]);
		expect(gateCodes(doc)).toContain("CASE_OPERATION_TARGET_TYPE_MISMATCH");
		const outcome = await readBack(doc);
		expect(outcome.defects).toEqual([]);
		if (outcome.kind !== "read")
			throw new Error(JSON.stringify(outcome.findings));
		const create = outcome.draft.doc.forms[FORM].caseOperations?.find(
			(operation) => operation.action === "create",
		);
		expect(create?.links).toEqual([
			{
				...sessionLink("parent", "visit"),
				keepTargetId: true,
			},
		]);
	});

	it("keeps the editor's type label on a conditional write to an earlier create", async () => {
		const requested = update({
			target: { kind: "op", opUuid: VISIT },
			writes: [{ property: "outcome", value: answer, condition: onYes }],
		});
		const doc = app("followup", [own, visitCreate(), requested]);
		expect(gateCodes(doc)).toContain("CASE_OPERATION_TARGET_TYPE_MISMATCH");
		const outcome = await readBack(doc);
		expect(outcome.defects).toEqual([]);
		if (outcome.kind !== "read")
			throw new Error(JSON.stringify(outcome.findings));
		const read = outcome.draft.doc.forms[FORM].caseOperations?.find(
			(one) => one.id === requested.id,
		);
		expect(read).toMatchObject({
			caseType: "visit",
			placement: { kind: "save-to-case", editorCaseType: requested.caseType },
			writes: [{ property: "outcome", condition: expect.any(Object) }],
		});
	});

	it("retains an empty editor label for a repeated update of a root create", async () => {
		const requested = update({
			caseType: "visit",
			target: { kind: "op", opUuid: VISIT },
			forEach: { repeat: KIDS },
			placement: {
				kind: "save-to-case",
				repeat: KIDS,
				path: ["again"],
				editorCaseType: "",
			},
			writes: [{ property: "outcome", value: term(formField(KID)) }],
		});
		const doc = app("followup", [own, visitCreate(), requested]);
		expect(gateCodes(doc)).not.toContain("CASE_OPERATION_TARGET_TYPE_MISMATCH");
		const outcome = await readBack(doc);
		if (outcome.kind !== "read") throw Error(JSON.stringify(outcome.findings));
		const found = outcome.draft.doc.forms[FORM].caseOperations?.find(
			(one) => one.id === requested.id,
		);
		expect(found).toMatchObject({
			caseType: "visit",
			placement: { kind: "save-to-case", editorCaseType: "", repeat: KIDS },
			target: { kind: "op", opUuid: VISIT },
		});
	});

	it.each([
		{ editorCaseType: "visit", closes: true },
		{ editorCaseType: "commcare-user", closes: false },
	])(
		"keeps a selected case change with the saved $editorCaseType editor label",
		async ({ editorCaseType, closes }) => {
			const requested = update({
				placement: {
					kind: "save-to-case",
					path: ["again"],
					editorCaseType,
				},
				condition: onYes,
				rename: answer,
				writes: [{ property: "outcome", value: answer }],
				...(closes && { closeAfter: true }),
			});
			const doc = app("followup", [{ ...own, writes: [] }, requested]);
			expect(gateCodes(doc)).not.toContain(
				"CASE_OPERATION_TARGET_TYPE_MISMATCH",
			);
			const outcome = await readBack(doc);
			if (outcome.kind !== "read")
				throw Error(JSON.stringify(outcome.findings));
			expect(
				outcome.draft.doc.forms[FORM].caseOperations?.find(
					(one) => one.id === requested.id,
				),
			).toMatchObject({
				caseType: "patient",
				placement: { kind: "save-to-case", editorCaseType },
				target: { kind: "session" },
				condition: onYes,
				rename: answer,
				...(closes && { closeAfter: true }),
			});
		},
	);

	it.each(["visit", ""] as const)(
		"keeps editor type %j separate from the explicit case lookup",
		async (editorCaseType) => {
			const requested = update({
				target: { kind: "expression", expr: term(literal("existing-patient")) },
				placement: { kind: "save-to-case", path: ["again"], editorCaseType },
				writes: [{ property: "outcome", value: answer }],
			});
			const doc = app("followup", [{ ...own, writes: [] }, requested]);
			expect(gateCodes(doc)).not.toContain(
				"CASE_OPERATION_TARGET_TYPE_MISMATCH",
			);
			const outcome = await readBack(doc);
			if (outcome.kind !== "read")
				throw Error(JSON.stringify(outcome.findings));
			expect(outcome.defects).toEqual([]);
			expect(
				outcome.draft.doc.forms[FORM].caseOperations?.find(
					(one) => one.id === requested.id,
				),
			).toMatchObject({
				caseType: "patient",
				placement: { kind: "save-to-case", editorCaseType },
				target: requested.target,
			});
		},
	);

	it("keeps a saved direct index label after the earlier create changes type", async () => {
		const link = {
			identifier: "linked_visit",
			relationship: "child" as const,
			targetType: "visit",
			target: { kind: "op" as const, opUuid: VISIT },
		};
		const requested = update({ links: [link] });
		for (const caseType of ["visit", "patient"]) {
			const doc = app("followup", [own, visitCreate({ caseType }), requested]);
			expect(gateCodes(doc)).not.toContain(
				"CASE_OPERATION_TARGET_TYPE_MISMATCH",
			);
			const outcome = await readBack(doc);
			if (outcome.kind !== "read")
				throw Error(JSON.stringify(outcome.findings));
			expect(
				outcome.draft.doc.forms[FORM].caseOperations?.find(
					(one) => one.id === requested.id,
				),
			).toMatchObject({ links: [link] });
		}
	});

	it("reads an unlink of a type no other change names into a document that declares it", async () => {
		const doc = app("followup", [
			own,
			update({
				links: [
					{
						identifier: "parent",
						targetType: "visit",
						relationship: "child",
						target: null,
					},
				],
			}),
		]);
		expect(gateCodes(doc)).not.toContain("CASE_OPERATION_UNKNOWN_CASE_TYPE");
		const outcome = await readBack(doc);
		expect(outcome.defects).toEqual([]);
		if (outcome.kind !== "read")
			throw new Error(
				`An admitted unlink was refused: ${JSON.stringify(outcome.findings.map((one) => one.code))}`,
			);
		expect(
			(outcome.draft.doc.caseTypes ?? []).map((one) => one.name),
		).toContain("visit");
	});
});

// Sources HQ holds that no gate document prints: Nova's export, edited as a
// person would in HQ's form builder or by hand.
const edited: readonly (readonly [
	string,
	() => BlueprintDoc,
	(xml: string) => string,
])[] = [
	...["current()/../../@case_id", "/data/nova_operations/mk/case/@case_id"].map(
		(value) =>
			[
				`a create whose link's value is its own case id, as ${value}`,
				() =>
					app("followup", [
						own,
						visitCreate({ links: [sessionLink("parent", "patient")] }),
					]),
				(xml: string) =>
					replaceOnce(
						xml,
						`nodeset="/data/nova_operations/mk/case/index/parent" calculate="instance(&apos;commcaresession&apos;)/session/data/case_id"`,
						`nodeset="/data/nova_operations/mk/case/index/parent" calculate="${value}"`,
					),
			] as const,
	),
	[
		"an update whose case id is the blank literal",
		() =>
			app("followup", [
				own,
				update({
					target: { kind: "expression", expr: term(literal("abc")) },
					writes: [{ property: "outcome", value: answer, condition: onYes }],
				}),
			]),
		(xml: string) =>
			replaceOnce(
				xml,
				`calculate="instance(&apos;casedb&apos;)/casedb/case[@case_id = &apos;abc&apos; and @case_type = &apos;patient&apos;]/@case_id"`,
				`calculate="&apos;&apos;"`,
			),
	],
];

/** `xml` with its one `from` replaced by `to`; a test whose source lacks it fails. */
function replaceOnce(xml: string, from: string, to: string): string {
	const at = xml.indexOf(from);
	if (at < 0 || xml.indexOf(from, at + 1) >= 0)
		throw new Error(
			"The export does not hold the text this edit replaces once.",
		);
	return xml.slice(0, at) + to + xml.slice(at + from.length);
}

describe("Save to Case blocks a device refuses, as a person writes them in HQ", () => {
	it("distinguishes a required many-child comparison from a conditional or a count", async () => {
		const doc = app("followup", [
			own,
			update({
				target: { kind: "expression", expr: term(literal("abc")) },
				writes: [{ property: "outcome", value: answer, condition: onYes }],
			}),
		]);
		const original = await readBack(doc);
		expect(original.kind).toBe("read");
		for (const key of [
			"@case_id = /data/note",
			"/data/note = @case_id",
			"@case_type = &apos;patient&apos; and @case_id = /data/note",
			"&apos;patient&apos; = @case_type][/data/note = @case_id",
			"@case_id = /data/note][@case_type = &apos;patient&apos;",
		]) {
			const result = await readBack(doc, {
				xml: (xml) =>
					replaceOnce(
						xml,
						"@case_id = &apos;abc&apos; and @case_type = &apos;patient&apos;",
						key,
					),
			});
			expect(result.defects, key).toEqual([]);
			if (result.kind !== "read")
				throw new Error(
					`${key} was refused: ${JSON.stringify(result.findings)}`,
				);
			expect(result.draft.doc.forms[FORM].caseOperations).toContainEqual(
				expect.objectContaining({
					target: expect.objectContaining({
						kind: "expression",
						expr: expect.objectContaining({
							kind: "project",
							value: {
								kind: "restored-property",
								name: "case_id",
								attribute: true,
							},
						}),
					}),
				}),
			);
		}
		const select = (test: string) =>
			readBack(doc, {
				xml: (xml) =>
					replaceOnce(
						xml,
						"@case_id = &apos;abc&apos; and @case_type = &apos;patient&apos;",
						`@case_type = &apos;patient&apos; and (${test})`,
					),
			});
		for (const test of ["* = /data/note", "/data/note != (./*)"]) {
			const result = await select(test);
			if (result.kind !== "account")
				throw new Error("A case selector with no usable ID was admitted.");
			expect(result.findings.map(({ code }) => code)).toEqual([DEVICE]);
			expect(result.findings[0].place.kind).toBe("question");
		}
		for (const test of [
			"count(*) = 7",
			"@case_id = /data/note or * = /data/note",
			"case_name = /data/note",
		]) {
			const result = await select(test);
			expect(result.defects).toEqual([]);
			if (result.kind === "account")
				expect(result.findings.map(({ code }) => code)).not.toContain(DEVICE);
		}
	});

	for (const [name, make, xml] of edited)
		it(`reads ${name} as the device's refusal at the block`, async () => {
			const doc = make();
			// The document behind the edit holds no case change the gate refuses.
			expect(gateCodes(doc).filter((code) => code.startsWith("CASE_"))).toEqual(
				[],
			);
			const outcome = await readBack(doc, { xml });
			expect(outcome.defects).toEqual([]);
			if (outcome.kind !== "account")
				throw new Error(`${name}, which a device refuses, was read.`);
			expect(outcome.findings.map((one) => one.code)).toEqual([DEVICE]);
			expect(
				outcome.findings.find((one) => one.code === DEVICE)?.place,
			).toMatchObject({ kind: "question" });
		});

	// The control: each source unedited reads with no finding.
	for (const [name, make] of edited)
		it(`reads the unedited export behind ${name}`, async () => {
			const outcome = await readBack(make());
			expect(outcome.defects).toEqual([]);
			expect(
				outcome.kind === "account"
					? outcome.findings.map((one) => one.code)
					: [],
			).toEqual([]);
		});
});

// A Save to Case question HQ's form builder saves with a field it requires
// left empty (it warns, and saves): an empty Case ID, no case action, an
// empty Date Modified, a create with no Case Name or Case Type, or with no
// Owner ID and an empty User ID; and a create holding another element, as a
// person writes one by hand. Core refuses each such block whenever the form
// submits it (`CaseXmlParser.parse`, `createCase`), so each is the
// device-refusal entry at its question, never the block-shape entry. Each is
// one root update and one root create at an authored position, as the form
// builder places a Save to Case question.
const SAVE_OUTCOME = "/data/save_outcome/case";
const MAKE_VISIT = "/data/make_visit/case";

function rootChanges(): BlueprintDoc {
	const change = update({
		target: { kind: "expression", expr: term(literal("patient-01")) },
		writes: [{ property: "outcome", value: answer }],
	});
	const create = visitCreate({ id: "make_visit" });
	return produce(app("survey", [change, create]), (draft) => {
		delete draft.modules[draft.moduleOrder[0]].caseType;
		for (const [operation, id] of [
			[change, "save_outcome"],
			[create, "make_visit"],
		] as const) {
			const position = testUuid(`root-change-${id}`);
			draft.fields[position] = {
				kind: "case_change",
				id,
				uuid: position,
				operationUuid: operation.uuid,
			};
			draft.fieldParent[position] = FORM;
			draft.fieldOrder[FORM].push(position);
		}
	});
}

/** The whole `<bind …/>` of `xml` whose `nodeset` is `nodeset`. */
function bindAt(xml: string, nodeset: string): string {
	const at = xml.indexOf(`nodeset="${nodeset}"`);
	const start = xml.lastIndexOf("<bind", at);
	const end = xml.indexOf("/>", at);
	if (at < 0 || start < 0 || end < 0)
		throw new Error(`The export holds no bind of ${nodeset}.`);
	return xml.slice(start, end + 2);
}

/** `xml` with the bind of `nodeset` left with no calculation, as the form
 *  builder writes a field left empty. */
function emptied(xml: string, nodeset: string): string {
	const bind = bindAt(xml, nodeset);
	return replaceOnce(xml, bind, bind.replace(/ calculate="[^"]*"/, ""));
}

/** `xml` with the bind of `nodeset` removed. */
function unbound(xml: string, nodeset: string): string {
	return replaceOnce(xml, bindAt(xml, nodeset), "");
}

const leftEmpty: readonly (readonly [
	string,
	(xml: string) => string,
	string?,
])[] = [
	[
		"an update whose Case ID is left empty",
		(xml) => emptied(xml, `${SAVE_OUTCOME}/@case_id`),
	],
	[
		"an update whose Case ID bind is gone",
		(xml) => unbound(xml, `${SAVE_OUTCOME}/@case_id`),
	],
	[
		"a question with no case action",
		(xml) =>
			["update/outcome", "@date_modified", "@user_id", "@case_id"].reduce(
				(text, leaf) => unbound(text, `${SAVE_OUTCOME}/${leaf}`),
				replaceOnce(
					xml,
					"<update><outcome/></update></case></save_outcome>",
					"</case></save_outcome>",
				),
			),
	],
	[
		"an update whose Date Modified is left empty",
		(xml) => emptied(xml, `${SAVE_OUTCOME}/@date_modified`),
	],
	[
		"a create whose Date Modified is left empty",
		(xml) => emptied(xml, `${MAKE_VISIT}/@date_modified`),
	],
	[
		"a create whose Case Name is left empty",
		(xml) =>
			unbound(
				replaceOnce(
					xml,
					"<create><case_type/><case_name/><owner_id/></create>",
					"<create><case_type/><owner_id/></create>",
				),
				`${MAKE_VISIT}/create/case_name`,
			),
		CREATE_WITHOUT_TYPE_OR_NAME,
	],
	[
		"a create whose Case Type is left empty",
		(xml) =>
			unbound(
				replaceOnce(
					replaceOnce(
						xml,
						'<make_visit vellum:role="SaveToCase" vellum:case_type="visit">',
						'<make_visit vellum:role="SaveToCase" vellum:case_type="">',
					),
					"<create><case_type/><case_name/><owner_id/></create>",
					"<create><case_name/><owner_id/></create>",
				),
				`${MAKE_VISIT}/create/case_type`,
			),
		CREATE_WITHOUT_TYPE_OR_NAME,
	],
	[
		"a create with no Owner ID whose User ID is left empty",
		(xml) =>
			emptied(
				unbound(
					replaceOnce(
						xml,
						"<create><case_type/><case_name/><owner_id/></create>",
						"<create><case_type/><case_name/></create>",
					),
					`${MAKE_VISIT}/create/owner_id`,
				),
				`${MAKE_VISIT}/@user_id`,
			),
	],
	[
		"a create whose Owner ID has no value",
		(xml) => unbound(xml, `${MAKE_VISIT}/create/owner_id`),
	],
	[
		"a create holding an element other than its type, name and owner",
		(xml) => {
			const bind = bindAt(xml, `${MAKE_VISIT}/create/case_name`);
			return replaceOnce(
				replaceOnce(
					xml,
					"<create><case_type/><case_name/><owner_id/></create>",
					"<create><case_type/><case_name/><owner_id/><outcome/></create>",
				),
				bind,
				`${bind}<bind nodeset="${MAKE_VISIT}/create/outcome" calculate="/data/note"/>`,
			);
		},
	],
];

describe("Save to Case questions saved with a required field left empty", () => {
	it("reads the unedited root changes with no finding", async () => {
		const doc = rootChanges();
		expect(gateCodes(doc)).toEqual([]);
		const outcome = await readBack(doc);
		expect(outcome.defects).toEqual([]);
		if (outcome.kind !== "read")
			throw new Error(JSON.stringify(outcome.findings));
	});

	// A create with no Case Type or Case Name has an entry of its own, since
	// HQ's build also refuses it once HQ's form builder has saved its form; the
	// other shapes are the device's refusal alone, which HQ builds.
	for (const [name, xml, entry = DEVICE] of leftEmpty)
		it(`reads ${name} as the device's refusal at its question`, async () => {
			const outcome = await readBack(rootChanges(), { xml });
			expect(outcome.defects).toEqual([]);
			if (outcome.kind !== "account")
				throw new Error(`${name}, which a device refuses, was read.`);
			expect(outcome.findings.map((one) => one.code)).toEqual([entry]);
			expect(
				outcome.findings.find((one) => one.code === entry)?.place,
			).toMatchObject({ kind: "question" });
		});

	// Controls: a value Core does have is never the device's refusal. A create
	// with no Owner ID takes the User ID (`createCase`), and an update's Case ID
	// a setvalue gives is no empty one.
	it("is not the device's refusal where a create with no Owner ID has its User ID", async () => {
		const outcome = await readBack(rootChanges(), {
			xml: (xml) =>
				unbound(
					replaceOnce(
						xml,
						"<create><case_type/><case_name/><owner_id/></create>",
						"<create><case_type/><case_name/></create>",
					),
					`${MAKE_VISIT}/create/owner_id`,
				),
		});
		expect(outcome.defects).toEqual([]);
		expect(
			outcome.kind === "account" ? outcome.findings.map((one) => one.code) : [],
		).not.toContain(DEVICE);
	});

	it("is not the device's refusal where a setvalue gives an update its Case ID", async () => {
		const outcome = await readBack(rootChanges(), {
			xml: (xml) =>
				replaceOnce(
					emptied(xml, `${SAVE_OUTCOME}/@case_id`),
					"<setvalue ",
					`<setvalue event="xforms-ready" ref="${SAVE_OUTCOME}/@case_id" value="&apos;patient-01&apos;"/><setvalue `,
				),
		});
		expect(outcome.defects).toEqual([]);
		expect(
			outcome.kind === "account" ? outcome.findings.map((one) => one.code) : [],
		).not.toContain(DEVICE);
	});
});

// A change whose case is the one a create in a repeat makes, from outside
// that repeat's rows: from the root, which every row's case answers
// (`CASE_OPERATION_AMBIGUOUS_REFERENCE`), and from another repeat, whose rows
// are not the create's (`CASE_OPERATION_REPEAT_CORRELATION`). Each row makes
// its own case, and Nova holds a change of it only in the same row. Each is
// read from Nova's print, which names the create's id from `current()`, and
// with that id named by the create block's absolute path, as an author may
// write it in HQ, which Core resolves to the same nodes. Either way the source
// is one finding at the block, never a reader defect and never an expression
// Core cannot evaluate:
// - at the root, an unqualified repeat path does not name one case ID,
//   so both spellings point to the case-ID expression;
// - from another repeat, the gate's refusal, the entry of a case id outside
//   Nova's typed vocabularies (`index.ts::settleCaseChanges`), where the id is
//   read from `current()`; and the block-shape entry where it is spelled by
//   the absolute path, which Nova writes from `current()` and the block's
//   re-emission holds the source to (`saveToCase.ts::settleSaveToCase`).
const PETS = testUuid("block-gate-pets");
const PET = testUuid("block-gate-pet");

/** `app`'s followup with a second repeat, `pets`, beside `kids`. */
function twoRepeats(operations: CaseOperation[]): BlueprintDoc {
	return produce(app("followup", operations), (draft) => {
		const pets = f({
			kind: "repeat",
			id: "pets",
			uuid: PETS,
			repeat_mode: "user_controlled",
		} as never);
		const pet = f({ kind: "text", id: "pet", uuid: PET });
		draft.fields[PETS as Uuid] = pets as never;
		draft.fields[PET as Uuid] = pet as never;
		draft.fieldOrder[FORM]?.push(PETS as Uuid);
		draft.fieldOrder[PETS as Uuid] = [PET as Uuid];
	});
}

const kidVisit = visitCreate({ forEach: { repeat: KIDS } });
const opTargets: readonly (readonly [
	string,
	string,
	() => BlueprintDoc,
	string,
	{ readonly printed: string; readonly absolute: string },
])[] = [
	[
		"a change at the root of the case a repeat's create makes",
		"CASE_OPERATION_AMBIGUOUS_REFERENCE",
		() =>
			twoRepeats([
				own,
				kidVisit,
				update({
					caseType: "visit",
					target: { kind: "op", opUuid: VISIT },
					writes: [{ property: "outcome", value: answer, condition: onYes }],
				}),
			]),
		"current()/../../../../kids/nova_operations/mk/case/@case_id",
		{ printed: EXPRESSION_OUTSIDE, absolute: EXPRESSION_OUTSIDE },
	],
	[
		"a change in another repeat of the case a repeat's create makes",
		"CASE_OPERATION_REPEAT_CORRELATION",
		() =>
			twoRepeats([
				own,
				kidVisit,
				update({
					caseType: "visit",
					forEach: { repeat: PETS },
					target: { kind: "op", opUuid: VISIT },
					writes: [{ property: "outcome", value: answer, condition: onYes }],
				}),
			]),
		"current()/../../../../../kids/nova_operations/mk/case/@case_id",
		{ printed: EXPRESSION_OUTSIDE, absolute: OUTSIDE },
	],
];

describe("Save to Case changes of the case a repeat's create makes, from outside its rows", () => {
	for (const [name, code, make, printed, entries] of opTargets)
		for (const spelling of ["printed", "absolute"] as const)
			it(`reads ${name}, its case id ${spelling === "printed" ? "as Nova prints it" : "by the create's absolute path"}, as one finding at the block`, async () => {
				const doc = make();
				expect(gateCodes(doc)).toContain(code);
				const outcome = await readBack(
					doc,
					spelling === "printed"
						? {}
						: {
								xml: (xml) =>
									replaceOnce(
										xml,
										`calculate="${printed}"`,
										`calculate="/data/kids/nova_operations/mk/case/@case_id"`,
									),
							},
				);
				expect(outcome.defects).toEqual([]);
				if (outcome.kind !== "account")
					throw new Error(`${name}, which the gate refuses, was read.`);
				expect(outcome.findings.map((one) => one.code)).toEqual([
					entries[spelling],
				]);
				expect(outcome.findings[0]?.place).toMatchObject({ kind: "question" });
			});
});

it("binds an absolute earlier-create ID to its own repeat row", async () => {
	const change = update({
		caseType: "visit",
		forEach: { repeat: KIDS },
		target: { kind: "op", opUuid: VISIT },
		writes: [{ property: "outcome", value: answer, condition: onYes }],
	});
	const doc = app("followup", [own, kidVisit, change]);
	const absolute = "/data/kids/nova_operations/mk/case/@case_id";
	const outcome = await readBack(doc, {
		xml: (xml) =>
			replaceOnce(
				xml,
				'calculate="current()/../../../mk/case/@case_id"',
				`calculate="${absolute}"`,
			),
	});
	if (outcome.kind !== "read")
		throw new Error(JSON.stringify(outcome.findings));
	expect(outcome.defects).toEqual([]);
	expect(
		outcome.draft.doc.forms[FORM].caseOperations?.find(
			(op) => op.uuid === change.uuid,
		),
	).toMatchObject({
		target: { kind: "op", opUuid: VISIT },
		forEach: { repeat: KIDS },
	});
});

it.each([
	{ visible: false, newId: false },
	{ visible: true, newId: false },
	{ visible: false, newId: true },
	{ visible: true, newId: true },
])(
	"holds an enclosing case ID in a nested row with visible answer $visible and calculated new ID $newId",
	async ({ visible, newId }) => {
		const nested = testUuid("visits-nested");
		const branch = testUuid("producer-branch");
		const branchName = "nova_condition_visits";
		const created = testUuid("create-parent-visit");
		const written = testUuid("update-parent-visit");
		const note = testUuid("child-visit-note");
		const enclosingId = { kind: "id-of", opUuid: VISIT } as const;
		const newTarget = {
			kind: "new",
			expr: concat(term(literal("child-")), enclosingId),
		} as const;
		const updateTarget = { kind: "op", opUuid: VISIT } as const;
		const change = update({
			caseType: "visit",
			forEach: { repeat: nested },
			target: updateTarget,
			writes: [{ property: "outcome", value: enclosingId }],
		});
		const descendant = newId
			? visitCreate({
					uuid: testUuid("other-fresh"),
					id: "child_visit",
					forEach: { repeat: nested },
					target: newTarget,
					name: term(literal("Nested visit")),
					writes: change.writes,
				})
			: change;
		const doc = produce(
			newId
				? app("survey", [kidVisit, descendant])
				: app("followup", [own, kidVisit, descendant]),
			(draft) => {
				draft.fields[nested] = {
					kind: "repeat",
					uuid: nested,
					id: "visits",
					repeat_mode: "user_controlled",
				};
				draft.fields[created] = {
					kind: "case_change",
					uuid: created,
					id: "created_visit",
					operationUuid: VISIT,
				};
				draft.fields[written] = {
					kind: "case_change",
					uuid: written,
					id: "updated_visit",
					operationUuid: descendant.uuid,
				};
				draft.fields[branch] = {
					kind: "group",
					uuid: branch,
					id: branchName,
					relevant: { kind: "match-all" },
				};
				if (visible) {
					draft.fields[note] = {
						kind: "text",
						uuid: note,
						id: "visit_note",
						label: proseText("Visit note"),
					};
					draft.fieldParent[note] = nested;
				}
				draft.fieldParent[nested] = KIDS;
				draft.fieldParent[branch] = KIDS;
				draft.fieldParent[created] = branch;
				draft.fieldParent[written] = nested;
				draft.fieldOrder[branch] = [created];
				draft.fieldOrder[KIDS]?.push(branch, nested);
				draft.fieldOrder[nested] = visible ? [note, written] : [written];
			},
		);
		expect(gateCodes(doc)).toEqual([]);
		const outcome = await readBack(
			doc,
			newId
				? {
						xml: (xml) => {
							const bind = xml.match(
								/<bind [^>]*nodeset="[^"]*updated_visit\/case\/@case_id"[^>]*>/,
							)?.[0];
							const original = bind?.match(
								/current\(\)\/[./a-z_]*@case_id/,
							)?.[0];
							if (bind === undefined || original === undefined)
								throw new Error("The nested create's generated ID is absent.");
							return xml.replace(
								bind,
								bind.replace(
									original,
									`/data/kids/${branchName}/created_visit/case/@case_id`,
								),
							);
						},
					}
				: undefined,
		);
		if (outcome.kind !== "read")
			throw new Error(JSON.stringify(outcome.findings));
		expect(outcome.defects).toEqual([]);
		expect(outcome.draft.doc.fields[branch]).toMatchObject({
			kind: "group",
			id: branchName,
		});
		expect(outcome.draft.facts.rewrites.map(({ id }) => id)).not.toContain(
			"row-predicate-current",
		);
		expect(
			outcome.draft.doc.forms[FORM].caseOperations?.find(
				(op) => op.uuid === descendant.uuid,
			),
		).toMatchObject({
			target: newId ? newTarget : updateTarget,
			forEach: { repeat: nested },
			writes: [
				{ property: "outcome", value: { kind: "id-of", opUuid: VISIT } },
			],
		});
	},
);

it("holds a case update between the same submitted questions after HQ read-back", async () => {
	const change = update({
		target: { kind: "expression", expr: term(literal("patient-01")) },
		writes: [{ property: "outcome", value: answer }],
	});
	const position = testUuid("authored-case-update");
	const doc = produce(app("survey", [change]), (draft) => {
		delete draft.modules[draft.moduleOrder[0]].caseType;
		draft.fields[position] = {
			kind: "case_change",
			id: "save_outcome",
			uuid: position,
			operationUuid: change.uuid,
		};
		draft.fieldParent[position] = FORM;
		draft.fieldOrder[FORM].splice(1, 0, position);
	});
	expect(gateCodes(doc)).toEqual([]);
	const outcome = await readBack(doc);
	expect(outcome.defects).toEqual([]);
	if (outcome.kind !== "read")
		throw new Error(JSON.stringify(outcome.findings));
	expect(outcome.draft.doc.fieldOrder[FORM].slice(0, 3)).toEqual([
		NOTE,
		position,
		MANY,
	]);
	expect(outcome.draft.doc.fields[position]).toMatchObject({
		kind: "case_change",
		operationUuid: change.uuid,
	});
	expect(
		outcome.draft.doc.forms[FORM].caseOperations?.map((entry) => entry.uuid),
	).toEqual([change.uuid]);
});

it("keeps a positioned update before the managed block when their target IDs can coincide", async () => {
	const change = update({
		target: { kind: "expression", expr: term(literal("patient-01")) },
		writes: [{ property: "outcome", value: term(literal("authored outcome")) }],
	});
	const position = testUuid("authored-case-order-violation");
	const doc = produce(app("followup", [own, change]), (draft) => {
		draft.fields[position] = {
			kind: "case_change",
			id: "save_outcome",
			uuid: position,
			operationUuid: change.uuid,
		};
		draft.fieldParent[position] = FORM;
		draft.fieldOrder[FORM].splice(1, 0, position);
	});
	expect(gateCodes(doc)).not.toContain("CASE_CHANGE_POSITION_INVALID");
	const outcome = await readBack(doc);
	expect(outcome.defects).toEqual([]);
	if (outcome.kind !== "read") throw Error(JSON.stringify(outcome.findings));
	expect(outcome.draft.doc.fields[position]).toMatchObject({
		kind: "case_change",
		operationUuid: change.uuid,
	});
	expect(
		outcome.draft.doc.forms[FORM].caseOperations?.find(
			(operation) => operation.uuid === change.uuid,
		),
	).toMatchObject({ target: change.target, writes: change.writes });
});

it.each([
	["renames", { rename: term(literal("Authored name")) }],
	["closes", { action: "close" }],
])(
	"holds a positioned block that %s a case the managed own change also renames",
	async (_what, facet) => {
		const change = update({
			target: { kind: "expression", expr: term(literal("patient-01")) },
			writes: [
				{ property: "outcome", value: term(literal("authored outcome")) },
			],
			...facet,
		});
		const position = testUuid("authored-case-coupled");
		const managed = {
			...own,
			name: answer,
			placement: { kind: "basic", slot: "own" },
		} as const;
		const doc = produce(app("followup", [managed, change]), (draft) => {
			draft.fields[position] = {
				kind: "case_change",
				id: "save_outcome",
				uuid: position,
				operationUuid: change.uuid,
			};
			draft.fieldParent[position] = FORM;
			draft.fieldOrder[FORM].splice(1, 0, position);
		});
		expect(gateCodes(doc)).toEqual([]);
		const outcome = await readBack(doc);
		expect(outcome.defects).toEqual([]);
		if (outcome.kind !== "read") throw Error(JSON.stringify(outcome.findings));
		expect(
			outcome.draft.doc.forms[FORM].caseOperations?.find(
				(operation) => operation.uuid === change.uuid,
			),
		).toMatchObject({ action: change.action, target: change.target });
		expect([...outcome.claims.records()]).toContainEqual(
			expect.objectContaining({
				entry:
					"questions/a-positioned-case-change-coupled-to-an-hq-case-action",
				standing: "held",
			}),
		);
	},
);

// The Basic own change's write through its `parent` link is a block of its
// own under `/data/parents`, after the authored content
// (`app_manager/xform.py::XForm._add_case_updates`): a Save to Case update
// among the questions of a case that link may reach, saving the same
// property, is coupled to it as to the own block.
it("holds a positioned update of a case the managed own change writes through its link", async () => {
	const change = update({
		caseType: "household",
		target: { kind: "expression", expr: term(literal("household-01")) },
		writes: [{ property: "outcome", value: term(literal("authored outcome")) }],
	});
	const position = testUuid("authored-parent-coupled");
	const managed = {
		...own,
		writes: [
			{
				property: "outcome",
				value: answer,
				via: [{ identifier: "parent" }],
			},
		],
		placement: { kind: "basic", slot: "own" },
	} as CaseOperation;
	const doc = produce(
		app("followup", [managed, change], ["household"]),
		(draft) => {
			draft.caseTypes = (draft.caseTypes ?? []).map((caseType) =>
				caseType.name === "patient"
					? { ...caseType, parent_type: "household" }
					: caseType,
			);
			draft.fields[position] = {
				kind: "case_change",
				id: "save_household",
				uuid: position,
				operationUuid: change.uuid,
			};
			draft.fieldParent[position] = FORM;
			draft.fieldOrder[FORM].splice(1, 0, position);
		},
	);
	expect(gateCodes(doc)).toEqual([]);
	const outcome = await readBack(doc);
	expect(outcome.defects).toEqual([]);
	if (outcome.kind !== "read") throw Error(JSON.stringify(outcome.findings));
	expect(
		outcome.draft.doc.forms[FORM].caseOperations?.find(
			(operation) => operation.uuid === change.uuid,
		),
	).toMatchObject({ target: change.target, writes: change.writes });
	expect([...outcome.claims.records()]).toContainEqual(
		expect.objectContaining({
			entry: "questions/a-positioned-case-change-coupled-to-an-hq-case-action",
			standing: "held",
		}),
	);
});

it.each([false, true])(
	"keeps fixed Text before the managed answer (positioned: %s)",
	async (positioned) => {
		const change = update({
			writes: [{ property: "outcome", value: term(literal("fixed")) }],
		});
		const position = testUuid("authored-case-fixed-text");
		const managed = {
			...own,
			placement: { kind: "basic", slot: "own" },
		} as const;
		const candidate = produce(app("followup", [managed, change]), (draft) => {
			if (!positioned) return;
			draft.fields[position] = {
				kind: "case_change",
				id: "again",
				uuid: position,
				operationUuid: change.uuid,
			};
			draft.fieldParent[position] = FORM;
			draft.fieldOrder[FORM].splice(1, 0, position);
		});
		expect(gateCodes(candidate)).toEqual([]);
		const outcome = await readBack(candidate);
		expect(outcome.defects).toEqual([]);
		if (outcome.kind !== "read")
			throw new Error(JSON.stringify(outcome.findings));
		expect(
			outcome.draft.doc.forms[FORM].caseOperations?.find(
				(operation) => operation.action === "update",
			)?.writes,
		).toEqual([{ property: "outcome", value: term(literal("fixed")) }]);
		expect([...outcome.claims.records()]).toContainEqual(
			expect.objectContaining({
				entry: "questions/a-basic-own-text-write-after-an-authored-update",
				standing: "held",
			}),
		);

		const computed = produce(candidate, (draft) => {
			const matched = draft.forms[FORM].caseOperations?.find(
				(operation) => operation.uuid === change.uuid,
			);
			if (matched === undefined) throw Error("Missing authored update");
			matched.writes = [
				{ property: "outcome", value: concat(term(literal("Note: ")), answer) },
			];
		});
		expect(gateCodes(computed)).toEqual([]);
		const held = await readBack(computed);
		if (held.kind !== "read") throw Error(JSON.stringify(held.findings));
		expect(held.defects).toEqual([]);
		expect(
			held.draft.doc.forms[FORM].caseOperations?.find(
				(operation) => operation.action === "update",
			)?.writes,
		).toEqual([
			{ property: "outcome", value: concat(term(literal("Note: ")), answer) },
		]);
	},
);

it("keeps a positioned create and its text guard together in submission order", async () => {
	const change = visitCreate({});
	const position = testUuid("authored-case-create");
	const doc = produce(app("survey", [change]), (draft) => {
		delete draft.modules[draft.moduleOrder[0]].caseType;
		draft.fields[position] = {
			kind: "case_change",
			id: "save_visit",
			uuid: position,
			operationUuid: change.uuid,
		};
		draft.fieldParent[position] = FORM;
		draft.fieldOrder[FORM].splice(1, 0, position);
	});
	expect(gateCodes(doc)).toEqual([]);
	const attachment = Object.values(expandDoc(doc)._attachments).find(
		(xml): xml is string =>
			typeof xml === "string" && xml.includes("save_visit"),
	);
	expect(attachment).toMatch(
		/<save_visit[^>]+>[\s\S]+?<\/save_visit><nova_guard_save_visit_text[ >]/,
	);
	const outcome = await readBack(doc);
	expect(outcome.defects).toEqual([]);
	if (outcome.kind !== "read")
		throw new Error(JSON.stringify(outcome.findings));
	expect(outcome.draft.doc.fieldOrder[FORM].slice(0, 3)).toEqual([
		NOTE,
		position,
		MANY,
	]);
	expect(outcome.draft.doc.forms[FORM].caseOperations?.[0]).toMatchObject({
		action: "create",
		uuid: change.uuid,
	});
});

it.each(["close", "update", "create"] as const)(
	"keeps the %s block's close condition separate from its own relevance",
	async (action) => {
		const change =
			action === "create"
				? visitCreate({ closeAfter: true, closeCondition: onYes })
				: update({
						action,
						target: { kind: "expression", expr: term(literal("patient-01")) },
						closeCondition: onYes,
						writes: [{ property: "outcome", value: answer }],
						...(action === "update" && {
							closeAfter: true,
							rename: term(literal("Renamed")),
						}),
					});
		const doc = produce(app("survey", [change]), (draft) => {
			delete draft.modules[draft.moduleOrder[0]].caseType;
		});
		expect(gateCodes(doc)).toEqual([]);
		const outcome = await readBack(doc);
		expect(outcome.defects).toEqual([]);
		if (outcome.kind !== "read")
			throw new Error(JSON.stringify(outcome.findings));
		const [read] = outcome.draft.doc.forms[FORM].caseOperations ?? [];
		expect(read).toMatchObject({
			uuid: change.uuid,
			action,
			closeCondition: onYes,
		});
		expect(read.condition).toBeUndefined();
		if (action !== "create")
			expect(read.writes).toEqual([{ property: "outcome", value: answer }]);
		expect(read.closeAfter).toBe(action === "close" ? undefined : true);
	},
);

it("keeps the owner condition on the create leaf of a fresh case", async () => {
	const change = visitCreate({
		owner: term(literal("team-01")),
		ownerCondition: onYes,
	});
	const doc = produce(app("survey", [change]), (draft) => {
		delete draft.modules[draft.moduleOrder[0]].caseType;
	});
	expect(gateCodes(doc)).toEqual([]);
	const outcome = await readBack(doc);
	expect(outcome.defects).toEqual([]);
	if (outcome.kind !== "read")
		throw new Error(JSON.stringify(outcome.findings));
	expect(outcome.draft.doc.forms[FORM].caseOperations).toEqual([
		{
			...change,
			placement: { kind: "save-to-case", path: ["nova_operations", "mk"] },
		},
	]);
});

it("round-trips two independently placed owner effects on a fresh case", async () => {
	const change = visitCreate({
		owner: term(literal("team-01")),
		ownerAfterCreate: { value: term(literal("team-02")), condition: onYes },
		writes: [{ property: "outcome", value: answer }],
	});
	const doc = produce(app("survey", [change]), (draft) => {
		delete draft.modules[draft.moduleOrder[0]].caseType;
	});
	expect(gateCodes(doc)).toEqual([]);
	const outcome = await readBack(doc);
	expect(outcome.defects).toEqual([]);
	if (outcome.kind !== "read")
		throw new Error(JSON.stringify(outcome.findings));
	expect(outcome.draft.doc.forms[FORM].caseOperations).toEqual([
		{
			...change,
			ownerAfterCreate: {
				...change.ownerAfterCreate,
				nativeUpdate: { guarded: true, position: 0 },
			},
			placement: { kind: "save-to-case", path: ["nova_operations", "mk"] },
		},
	]);
	const retained = exportedBody(outcome.draft.doc);
	expect(retained._attachments).toEqual(exportedBody(doc)._attachments);
});

it("keeps an otherwise eligible advanced create as a Save to Case block with a later owner", () => {
	const ordinary = visitCreate({ caseType: "patient", name: answer });
	const guarded = {
		...ordinary,
		ownerAfterCreate: { value: term(literal("team-02")), condition: onYes },
	} as CaseOperation;
	const place = (operation: CaseOperation) =>
		planPlacements(app("survey", [operation]), FORM, {
			moduleKind: "advanced",
		}).placements.get(operation.uuid)?.placement.kind;
	expect(place(ordinary)).toBe("advanced");
	expect(place(guarded)).toBe("save-to-case");
});

it("refuses the later owner on aliased and competing case changes", () => {
	const change = visitCreate({
		owner: term(literal("team-01")),
		ownerAfterCreate: { value: term(literal("team-02")), condition: onYes },
	});
	if (change.action !== "create") throw new Error("Missing the create.");
	const alias: CaseOperation = {
		...change,
		target: { kind: "new" as const, expr: term(literal("visit-01")) },
	};
	for (const changes of [[alias], [change, update({})]]) {
		const doc = produce(app("survey", changes), (draft) => {
			delete draft.modules[draft.moduleOrder[0]].caseType;
		});
		expect(gateCodes(doc)).toContain("CASE_OPERATION_OWNER_CONDITION_INVALID");
	}
});

/**
 * A later owner on any Save to Case create, as HQ's form builder writes one:
 * Vellum keeps an `owner_id` row the person adds under the create beside the
 * create's own owner (`saveToCase.js::parseBindElement` reads it as a create
 * property, `getBindList` writes it back as `update/owner_id` with its
 * `relevant`), and the block applies its create, then its update, on a device
 * and on HQ's server alike. Each source is Nova's print of a create with a
 * later owner, its owner row then made the form builder's: a bare answer,
 * which no guard checks. Contract: each reads as the create with its later
 * owner in its saved place, the gate holds it, and Nova prints the source
 * back byte for byte. The plausible failure: a later owner held only on a
 * survey's one fresh root create, and every other create's refused.
 */
describe("a later owner on any Save to Case create", () => {
	const laterOwner = {
		value: term(literal("team-02")),
		condition: onYes,
	};
	const shapes: readonly (readonly [string, () => BlueprintDoc])[] = [
		[
			"a create in each row of a repeat",
			() =>
				survey([
					visitCreate({
						forEach: { repeat: KIDS },
						name: term(formField(KID as Uuid)),
						ownerAfterCreate: laterOwner,
					}),
				]),
		],
		[
			"a create an answer of its row keys",
			() =>
				survey([
					visitCreate({
						forEach: { repeat: KIDS },
						target: { kind: "new", idFrom: KID },
						name: term(formField(KID as Uuid)),
						ownerAfterCreate: laterOwner,
					}),
				]),
		],
		[
			"a create of a case id an expression gives",
			() =>
				survey([
					visitCreate({
						target: { kind: "new", expr: term(literal("visit-01")) },
						ownerAfterCreate: laterOwner,
					}),
				]),
		],
		[
			"a create beside the form's own change on a follow-up",
			() =>
				app("followup", [own, visitCreate({ ownerAfterCreate: laterOwner })]),
		],
		[
			"a create beside another create",
			() =>
				survey([
					visitCreate({ ownerAfterCreate: laterOwner }),
					{
						...visitCreate(),
						uuid: testUuid("block-gate-second-visit") as Uuid,
						id: "mk_again",
					},
				]),
		],
	];
	const OWNER_GUARD =
		"(not(/data/note = &apos;yes&apos;) or string-length(current()/../../../mk/case/update/owner_id) &gt; 0 and string-length(current()/../../../mk/case/update/owner_id) &lt;= 255) and ";
	/** The later owner a person gives in the form builder: the note as it is. */
	const builderOwner = (xml: string): string => {
		const at = xml.search(/<bind nodeset="[^"]*\/mk\/case\/update\/owner_id"/);
		const end = xml.indexOf("/>", at);
		if (at < 0) throw new Error("The export holds no later owner.");
		const bind = xml.slice(at, end + 2);
		const nodeset = bind.slice(0, bind.indexOf('" ') + 1);
		return replaceOnce(
			xml.slice(0, at) +
				`${nodeset} relevant="/data/note = &apos;yes&apos;" calculate="/data/note"/>` +
				xml.slice(end + 2),
			OWNER_GUARD,
			"",
		);
	};

	for (const [name, make] of shapes)
		it(`holds ${name}`, async () => {
			const doc = make();
			const source = exportedBody(doc, { xml: builderOwner });
			const outcome = await readBack(doc, { xml: builderOwner });
			expect(outcome.defects).toEqual([]);
			if (outcome.kind !== "read")
				throw new Error(JSON.stringify(outcome.findings));
			const read = outcome.draft.doc.forms[FORM].caseOperations?.find(
				(one) => one.id === "mk",
			);
			expect(read?.action === "create" && read.ownerAfterCreate).toEqual({
				value: answer,
				condition: onYes,
				nativeUpdate: { position: 0, raw: true },
			});
			expect(exportedBody(outcome.draft.doc)._attachments).toEqual(
				source._attachments,
			);
		});

	// Nova's own guarded print of a later owner: its text guard checks the
	// later owner under the row's condition. The same print with that check
	// edited is no print of the create, so it reads as one finding at the
	// block, never as the held later owner. Python's `later_owner_on_create`
	// holds the same guards to the same print
	// (`test_manifest_value_classes.py::test_a_later_owner_beside_nova_s_text_guard`).
	it("reads Nova's guarded later owner as held, with its guard", async () => {
		const doc = survey([visitCreate({ ownerAfterCreate: laterOwner })]);
		const source = exportedBody(doc);
		expect(
			Object.values(source._attachments as Record<string, string>).some((xml) =>
				xml.includes(OWNER_GUARD),
			),
		).toBe(true);
		const outcome = await readBack(doc);
		expect(outcome.defects).toEqual([]);
		if (outcome.kind !== "read")
			throw new Error(JSON.stringify(outcome.findings));
		expect(exportedBody(outcome.draft.doc)._attachments).toEqual(
			source._attachments,
		);
	});

	for (const [name, edited] of [
		[
			"a bound edited",
			OWNER_GUARD.replace("owner_id) &lt;= 255)", "owner_id) &lt;= 254)"),
		],
		[
			"its condition's arm removed",
			"string-length(current()/../../../mk/case/update/owner_id) &gt; 0 and string-length(current()/../../../mk/case/update/owner_id) &lt;= 255 and ",
		],
	] as const)
		it(`reads Nova's guarded later owner with ${name} as one finding at the block`, async () => {
			const doc = survey([visitCreate({ ownerAfterCreate: laterOwner })]);
			const outcome = await readBack(doc, {
				xml: (xml) => replaceOnce(xml, OWNER_GUARD, edited),
			});
			if (outcome.kind !== "account")
				throw new Error("An edited guard was read as the held later owner.");
			expect(outcome.findings.map((one) => one.code)).toEqual([OUTSIDE]);
			expect(outcome.findings[0]?.place).toMatchObject({
				kind: "question",
				path: "nova_operations/mk",
			});
		});

	const blank = (xml: string): string =>
		xml.replace(
			/(<bind nodeset="[^"]*\/case\/update\/owner_id"[^>]*calculate=")[^"]*"/,
			'$1&apos; &apos;"',
		);
	it("allows a saved blank update only where no guard requires it", () => {
		const blankOwner = term(literal(""));
		const change = (guarded: boolean) =>
			update({
				owner: blankOwner,
				placement: {
					kind: "save-to-case",
					path: ["nova_operations", "again"],
					nativeOwnerUpdate: {
						position: 0,
						raw: true,
						...(guarded && { guarded: true }),
					},
				},
			});
		expect(gateCodes(app("followup", [own, change(false)]))).toEqual([]);
		for (const operation of [change(true), update({ owner: blankOwner })])
			expect(gateCodes(app("followup", [own, operation]))).toContain(
				"CASE_OPERATION_EXPRESSION_TYPE",
			);
		// The later row's placement gives no permission to omit the initial owner.
		expect(
			gateCodes(
				survey([
					visitCreate({
						owner: blankOwner,
						ownerAfterCreate: {
							...laterOwner,
							nativeUpdate: { position: 0, raw: true },
						},
						placement: {
							kind: "save-to-case",
							path: ["nova_operations", "mk"],
						},
					}),
				]),
			),
		).toContain("CASE_OPERATION_EXPRESSION_TYPE");
	});
	it("keeps a literal blank owner after creation without an owner check", async () => {
		const doc = survey([visitCreate({ ownerAfterCreate: laterOwner })]);
		const edits = { xml: (xml: string) => blank(builderOwner(xml)) };
		const outcome = await readBack(doc, edits);
		if (outcome.kind !== "read")
			throw new Error(JSON.stringify(outcome.findings));
		expect(outcome.defects).toEqual([]);
		const created = outcome.draft.doc.forms[FORM].caseOperations?.find(
			(one) => one.id === "mk",
		);
		expect(created?.action === "create" && created.ownerAfterCreate).toEqual({
			value: term(literal(" ")),
			condition: onYes,
			nativeUpdate: { position: 0, raw: true },
		});
		expect(exportedBody(outcome.draft.doc)._attachments).toEqual(
			exportedBody(doc, edits)._attachments,
		);
	});
	for (const [name, make] of [
		[
			"a create's later owner",
			() => survey([visitCreate({ ownerAfterCreate: laterOwner })]),
		],
		[
			"an update's owner on a condition",
			() =>
				app("followup", [
					own,
					update({
						owner: term(literal("team-02")),
						ownerCondition: onYes,
						writes: [{ property: "outcome", value: answer, condition: onYes }],
					}),
				]),
		],
	] as const)
		it(`refuses a guarded blank for ${name}`, async () => {
			const outcome = await readBack(make(), { xml: blank });
			if (outcome.kind !== "account")
				throw new Error("A guarded blank owner was read as an owner.");
			expect(outcome.findings.map((one) => one.code)).toEqual([
				EXPRESSION_OUTSIDE,
			]);
			expect(outcome.findings[0]?.place).toMatchObject({ kind: "question" });
		});
});

/** A survey of `operations` on a menu that tracks no case type. */
function survey(operations: CaseOperation[]): BlueprintDoc {
	return produce(app("survey", operations), (draft) => {
		delete draft.modules[draft.moduleOrder[0]].caseType;
	});
}

describe("a Save to Case create's calculated type", () => {
	const doc = produce(app("survey", [visitCreate()]), (draft) => {
		delete draft.modules[draft.moduleOrder[0]].caseType;
	});
	const calculation: CaseTypeCalculation = {
		kind: "concat",
		parts: [
			{ kind: "term", term: { kind: "literal", value: "vi" } },
			{ kind: "term", term: { kind: "literal", value: "sit" } },
		],
	};

	const source = (xpath: string): ExportEdits => ({
		xml: (xml) =>
			replaceOnce(
				replaceOnce(
					xml,
					'<mk vellum:role="SaveToCase" vellum:case_type="visit">',
					'<mk vellum:role="SaveToCase" vellum:case_type="">',
				),
				'nodeset="/data/nova_operations/mk/case/create/case_type" calculate="&apos;visit&apos;"',
				`nodeset="/data/nova_operations/mk/case/create/case_type" calculate="${xpath}"`,
			),
		modules: (modules) => {
			const [form] = modules[0].forms as Array<{
				case_references_data: { save: Record<string, { case_type: string }> };
			}>;
			const rows = Object.entries(form.case_references_data.save).filter(
				([path]) => path.endsWith("/mk"),
			);
			expect(rows).toHaveLength(1);
			rows[0][1].case_type = "";
			return modules;
		},
	});

	it("keeps the fixed expression, its blank HQ metadata and the original operation identity", async () => {
		const edits = source("concat(&apos;vi&apos;, &apos;sit&apos;)");
		const outcome = await readBack(doc, edits);
		expect(outcome.defects).toEqual([]);
		if (outcome.kind !== "read")
			throw new Error(JSON.stringify(outcome.findings));
		const saved = outcome.draft.doc;
		const operation = saved.forms[FORM].caseOperations?.find(
			(op) => op.id === "mk",
		);
		expect(operation).toMatchObject({
			uuid: VISIT,
			action: "create",
			caseType: "visit",
			typeCalculation: calculation,
		});
		expect(gateCodes(saved)).toEqual([]);
		const exported = exportedBody(saved);
		const original = exportedBody(doc, edits);
		expect(exported._attachments).toEqual(original._attachments);
		expect(exported.modules).toEqual(original.modules);

		if (operation?.action !== "create") throw new Error("Missing the create.");
		const { typeCalculation: _carried, ...editable } = operation;
		const renamed = appliedBatch(
			saved,
			updateCaseOperationMutations(saved, FORM, {
				...editable,
				name: term(literal("Changed name")),
			}),
		).doc;
		expect(renamed.forms[FORM].caseOperations?.[0]).toMatchObject({
			typeCalculation: calculation,
			name: term(literal("Changed name")),
		});
		const changedType = appliedBatch(
			renamed,
			updateCaseOperationMutations(renamed, FORM, {
				...editable,
				caseType: "patient",
			}),
		).doc;
		expect(changedType.forms[FORM].caseOperations?.[0]).toMatchObject({
			caseType: "patient",
		});
		expect(changedType.forms[FORM].caseOperations?.[0]).not.toHaveProperty(
			"typeCalculation",
		);
		expect(gateCodes(changedType)).toEqual([]);
		const mismatched = produce(saved, (draft) => {
			const create = draft.forms[FORM].caseOperations?.[0];
			if (create?.action === "create") create.caseType = "patient";
		});
		expect(gateCodes(mismatched)).toContain(
			"CASE_OPERATION_TYPE_CALCULATION_MISMATCH",
		);
	});

	// HQ's form builder opens a bare quoted type in its named-case-type control
	// and keeps a grouped one in its expression mode
	// (`saveToCase.js::parseBindElement`), so each spelling is written back as
	// it was saved, and the builder's next save changes neither.
	it("reads a bare quoted type saved with a blank label as that type, and writes both back", async () => {
		const edits = source("&apos;visit&apos;");
		const outcome = await readBack(doc, edits);
		expect(outcome.defects).toEqual([]);
		if (outcome.kind !== "read")
			throw new Error(JSON.stringify(outcome.findings));
		const saved = outcome.draft.doc;
		const operation = saved.forms[FORM].caseOperations?.find(
			(op) => op.id === "mk",
		);
		expect(operation).toMatchObject({
			action: "create",
			caseType: "visit",
			placement: { kind: "save-to-case", editorCaseType: "" },
		});
		expect(operation).not.toHaveProperty("typeExpression");
		expect(gateCodes(saved)).toEqual([]);
		const exported = exportedBody(saved);
		const original = exportedBody(doc, edits);
		expect(exported._attachments).toEqual(original._attachments);
		expect(exported.modules).toEqual(original.modules);
	});

	// HQ's form builder opens a bare quoted type as the block's named type
	// whatever label the block was saved with, and refuses a create of the
	// worker's record (`saveToCase.js::case_type.validationFunc`): neither
	// runtime reads the label, so a blank and a saved label read alike.
	it.each([
		["a blank label", ""],
		["another saved label", "visit"],
	])(
		"refuses a bare quoted worker's record type beside %s as the builder does",
		async (_name, label) => {
			const outcome = await readBack(doc, {
				...source("&apos;commcare-user&apos;"),
				...(label !== "" && {
					xml: (xml: string) =>
						replaceOnce(
							xml,
							'nodeset="/data/nova_operations/mk/case/create/case_type" calculate="&apos;visit&apos;"',
							'nodeset="/data/nova_operations/mk/case/create/case_type" calculate="&apos;commcare-user&apos;"',
						),
				}),
			});
			if (outcome.kind !== "account")
				throw new Error("The create was read, not refused.");
			expect(outcome.findings.map((one) => one.code)).toEqual([
				"questions/savetocase-create-close-or-link-of-commcare-user-or-type-user",
			]);
		},
	);

	it("writes a quoted type expression grouped, which the builder keeps in its expression mode", () => {
		const grouped = produce(doc, (draft) => {
			const create = draft.forms[FORM].caseOperations?.[0];
			if (create?.action !== "create") throw new Error("Missing the create.");
			create.caseType = "";
			create.typeExpression = term(literal("visit"));
		});
		const xml = Object.values(
			exportedBody(grouped)._attachments as Record<string, string>,
		).find((attachment) => attachment.includes("/mk/case/create/case_type"));
		expect(xml).toContain('<mk vellum:role="SaveToCase" vellum:case_type="">');
		expect(xml).toContain(
			'nodeset="/data/nova_operations/mk/case/create/case_type" calculate="(&apos;visit&apos;)"',
		);
	});

	// HQ's form builder reads a create's type from its calculation in place of
	// the label the block was saved with (`saveToCase.js::parseBindElement`),
	// and neither runtime reads the label: the type is the calculation's, and
	// the label is written back as it was saved.
	const LABEL = '<mk vellum:role="SaveToCase" vellum:case_type="visit">';
	const OTHER_LABEL =
		'<mk vellum:role="SaveToCase" vellum:case_type="patient">';
	const TYPE_BIND =
		'nodeset="/data/nova_operations/mk/case/create/case_type" calculate="&apos;visit&apos;"';

	it("reads a calculation beside a saved label as the calculation, and writes the label back", async () => {
		const edits: ExportEdits = {
			...source("concat(&apos;vi&apos;, &apos;sit&apos;)"),
			xml: (xml) =>
				replaceOnce(
					replaceOnce(xml, LABEL, OTHER_LABEL),
					TYPE_BIND,
					'nodeset="/data/nova_operations/mk/case/create/case_type" calculate="concat(&apos;vi&apos;, &apos;sit&apos;)"',
				),
		};
		const outcome = await readBack(doc, edits);
		expect(outcome.defects).toEqual([]);
		if (outcome.kind !== "read")
			throw new Error(JSON.stringify(outcome.findings));
		const saved = outcome.draft.doc;
		expect(
			saved.forms[FORM].caseOperations?.find((op) => op.id === "mk"),
		).toMatchObject({
			action: "create",
			caseType: "visit",
			typeCalculation: calculation,
			placement: { editorCaseType: "patient" },
		});
		expect(gateCodes(saved)).toEqual([]);
		const exported = exportedBody(saved);
		const original = exportedBody(doc, edits);
		expect(exported._attachments).toEqual(original._attachments);
		expect(exported.modules).toEqual(original.modules);
	});

	it("reads a quoted type beside another saved label as that type, and writes the label back", async () => {
		const edits: ExportEdits = {
			xml: (xml) => replaceOnce(xml, LABEL, OTHER_LABEL),
		};
		const outcome = await readBack(doc, edits);
		expect(outcome.defects).toEqual([]);
		if (outcome.kind !== "read")
			throw new Error(JSON.stringify(outcome.findings));
		const saved = outcome.draft.doc;
		const operation = saved.forms[FORM].caseOperations?.find(
			(op) => op.id === "mk",
		);
		expect(operation).toMatchObject({
			action: "create",
			caseType: "visit",
			placement: { editorCaseType: "patient" },
		});
		expect(operation).not.toHaveProperty("typeCalculation");
		expect(gateCodes(saved)).toEqual([]);
		const exported = exportedBody(saved);
		const original = exportedBody(doc, edits);
		expect(exported._attachments).toEqual(original._attachments);
		expect(exported.modules).toEqual(original.modules);
		// Without the label, the create prints the type as its label.
		const unlabelled = produce(saved, (draft) => {
			const create = draft.forms[FORM].caseOperations?.find(
				(op) => op.id === "mk",
			);
			if (create?.placement?.kind === "save-to-case")
				delete create.placement.editorCaseType;
		});
		const forms = Object.values(
			exportedBody(unlabelled)._attachments as Record<string, string>,
		);
		expect(forms.some((xml) => xml.includes(LABEL))).toBe(true);
		expect(forms.some((xml) => xml.includes(OTHER_LABEL))).toBe(false);
	});

	// The three shapes the reader files under the entry of a create's type it
	// cannot hold: a saved label with no type calculation, a saved label beside
	// a calculation Nova cannot parse, and a choice between two types the gate
	// refuses (`CASE_OPERATION_TYPE_CHOICE_INVALID`, `index.ts::settleCaseChanges`).
	const CASE_TYPE_XPATH = "questions/savetocase-case-type-given-as-an-xpath";

	it("leaves a saved label beside a calculation Nova cannot parse to its entry", async () => {
		const outcome = await readBack(doc, {
			xml: (xml) =>
				replaceOnce(
					xml,
					TYPE_BIND,
					'nodeset="/data/nova_operations/mk/case/create/case_type" calculate="concat(&apos;vi&apos;, "',
				),
		});
		if (outcome.kind !== "account")
			throw new Error("An unparsed type calculation was read as a type.");
		expect(outcome.findings.map((one) => one.code)).toEqual([CASE_TYPE_XPATH]);
		expect(outcome.findings[0]?.place).toMatchObject({
			kind: "question",
			path: "nova_operations/mk",
		});
	});

	it("leaves a choice between two case types the gate refuses to its entry", async () => {
		// A choice that restores its first type at the end, whose new case a
		// later change of the form updates: the gate holds a choice only where
		// no later change assumes the new case's type.
		const chosen = survey([
			visitCreate({
				typeChoice: {
					condition: onYes,
					otherwise: "patient",
					reapplyPrimaryAtEnd: true,
				},
			}),
			update({
				caseType: "visit",
				target: { kind: "op", opUuid: VISIT },
				writes: [{ property: "outcome", value: answer }],
			}),
		]);
		expect(gateCodes(chosen)).toEqual(["CASE_OPERATION_TYPE_CHOICE_INVALID"]);
		const outcome = await readBack(chosen);
		if (outcome.kind !== "account")
			throw new Error("A refused type choice was read without a finding.");
		expect(outcome.findings.map((one) => one.code)).toEqual([CASE_TYPE_XPATH]);
		expect(outcome.findings[0]?.place).toMatchObject({
			kind: "question",
			path: "nova_operations/mk",
		});
	});

	it("leaves a saved label with no calculation of the create's type to its entry", async () => {
		const outcome = await readBack(doc, {
			xml: (xml) => {
				const at = xml.indexOf(TYPE_BIND);
				expect(at).toBeGreaterThan(-1);
				const start = xml.lastIndexOf("<bind", at);
				const end = xml.indexOf("/>", at) + 2;
				return xml.slice(0, start) + xml.slice(end);
			},
		});
		expect(outcome.kind).toBe("account");
		expect(
			outcome.kind === "account" ? outcome.findings.map((one) => one.code) : [],
		).toContain(CASE_TYPE_XPATH);
	});

	it("holds a calculation depending on a form answer at its case change", async () => {
		const outcome = await readBack(
			doc,
			source(
				"if(/data/note = &apos;yes&apos;, &apos;visit&apos;, &apos;commcare-user&apos;)",
			),
		);
		expect(outcome.defects).toEqual([]);
		if (outcome.kind !== "read")
			throw new Error(JSON.stringify(outcome.findings));
		expect(
			outcome.draft.doc.forms[FORM].caseOperations?.find(
				(operation) => operation.action === "create",
			),
		).toMatchObject({
			caseType: "visit",
			typeChoice: { otherwise: "commcare-user" },
		});
	});
});

it("round trips a create that chooses one of two declared case types from an answer", async () => {
	const doc = buildDoc(
		{
			appId: "app-1",
			caseTypes: [
				{ name: "visit", properties: [] },
				{ name: "patient", properties: [] },
			],
			modules: [
				{
					name: "Visits",
					caseType: "visit",
					forms: [
						{
							uuid: "block-gate-form",
							name: "Visit",
							type: "survey",
							fields: [f({ kind: "text", id: "note", uuid: NOTE })],
						},
					],
				},
				{
					name: "Patients",
					caseType: "patient",
					forms: [
						{
							name: "Note",
							type: "survey",
							fields: [f({ kind: "text", id: "remark" })],
						},
					],
				},
			],
		},
		(draft) => {
			draft.forms[FORM].caseOperations = [
				visitCreate({
					typeChoice: { condition: onYes, otherwise: "patient" },
					writes: [{ property: "saved_note", value: answer }],
				}),
			];
		},
	);
	const body = exportedBody(doc);
	const attachments = Object.values(
		body._attachments as Record<string, string>,
	);
	const xml = attachments.find(
		(attachment) =>
			attachment.includes("'saved_note'") || attachment.includes("<saved_note"),
	);
	expect(xml).toContain('vellum:role="SaveToCase" vellum:case_type=""');
	expect(xml).toContain("current()/../../../../mk/case/create/case_type");
	const first = await readHqApp(await inputFor(body));
	if (first.kind !== "read") throw new Error(JSON.stringify(first.findings));
	expect(
		Object.values(first.draft.doc.forms)
			.flatMap((form) => form.caseOperations ?? [])
			.find((operation) => operation.action === "create"),
	).toMatchObject({ typeChoice: { otherwise: "patient" } });
	const unfamiliar = await readBack(doc, {
		xml: (source) =>
			source.replace("&apos;patient&apos;)", "&apos;missing_type&apos;)"),
	});
	if (unfamiliar.kind !== "read")
		throw new Error(JSON.stringify(unfamiliar.findings));
	expect(
		unfamiliar.draft.doc.forms[FORM].caseOperations?.find(
			(operation) => operation.action === "create",
		),
	).toMatchObject({ caseType: "", typeExpression: expect.anything() });
	const workerRecord = await readBack(doc, {
		xml: (source) =>
			source.replace("&apos;patient&apos;)", "&apos;commcare-user&apos;)"),
	});
	if (workerRecord.kind !== "read")
		throw new Error(JSON.stringify(workerRecord.findings));
	const ordinaryCreate = workerRecord.draft.doc.forms[
		FORM
	].caseOperations?.find((operation) => operation.action === "create");
	expect(ordinaryCreate).toMatchObject({ typeExpression: { kind: "if" } });
	expect(JSON.stringify(ordinaryCreate)).toContain("commcare-user");
	expect(gateCodes(workerRecord.draft.doc)).toEqual([]);
	const outcome = await readBack(doc);
	expect(outcome.defects).toEqual([]);
	if (outcome.kind !== "read")
		throw new Error(JSON.stringify(outcome.findings));
	const result = outcome.draft.doc;
	expect(result.forms[FORM].caseOperations?.[0]).toMatchObject({
		uuid: VISIT,
		caseType: "visit",
		typeChoice: { condition: onYes, otherwise: "patient" },
	});
	expect(gateCodes(result)).toEqual([]);
	for (const name of ["visit", "patient"])
		expect(
			result.caseTypes
				?.find((type) => type.name === name)
				?.properties.map((property) => property.name),
		).toContain("saved_note");

	const incompatible = produce(result, (draft) => {
		const alternate = draft.caseTypes?.find((type) => type.name === "patient");
		const notes = alternate?.properties.find(
			(property) => property.name === "saved_note",
		);
		if (notes === undefined)
			throw new Error("Expected the alternate type to hold the write.");
		notes.data_type = "date";
	});
	expect(gateCodes(incompatible)).toContain(
		"CASE_OPERATION_TYPE_CHOICE_INVALID",
	);

	const operation = result.forms[FORM].caseOperations?.[0];
	if (operation?.action !== "create") throw new Error("Expected the create.");
	const changed = appliedBatch(
		result,
		updateCaseOperationMutations(result, FORM, {
			...operation,
			caseType: "patient",
		}),
	).doc;
	expect(changed.forms[FORM].caseOperations?.[0]).toMatchObject({
		caseType: "patient",
	});
	expect(changed.forms[FORM].caseOperations?.[0]).not.toHaveProperty(
		"typeChoice",
	);
	expect(gateCodes(changed)).toEqual([]);

	const once = exportedBody(result);
	const twice = await readBack(result);
	expect(twice.kind).toBe("read");
	if (twice.kind === "read")
		expect(exportedBody(twice.draft.doc)).toEqual(once);

	const withLabeledGuard = produce(result, (draft) => {
		const create = draft.forms[FORM].caseOperations?.[0];
		if (create?.action !== "create" || !create.typeChoice)
			throw new Error("Expected the branch create.");
		create.placement = {
			kind: "save-to-case",
			path: ["nova_operations", "mk"],
		};
		create.typeChoice.keepPrimaryGuardLabel = true;
		draft.forms[FORM].caseOperations?.push({
			uuid: testUuid("close visit after choosing its type"),
			id: "close_visit",
			action: "close",
			caseType: "visit",
			target: { kind: "op", opUuid: create.uuid },
			condition: onYes,
		});
	});
	expect(gateCodes(withLabeledGuard)).toEqual([]);
	// Where a publish recorded the create is kept is no part of the verdict:
	// the same create with no recorded place (as a duplicate starts) is judged
	// by where the planner keeps it, a Save to Case block.
	const unheld = produce(withLabeledGuard, (draft) => {
		const create = draft.forms[FORM].caseOperations?.[0];
		if (create === undefined) throw new Error("Expected the branch create.");
		delete create.placement;
	});
	expect(
		planPlacements(unheld, FORM).placements.get(VISIT)?.placement.kind,
	).toBe("save-to-case");
	expect(gateCodes(unheld)).toEqual([]);
	const labeled = await readBack(withLabeledGuard);
	if (labeled.kind !== "read")
		throw new Error(JSON.stringify(labeled.findings));
	expect(labeled.draft.doc.forms[FORM].caseOperations).toMatchObject([
		{ typeChoice: { keepPrimaryGuardLabel: true, otherwise: "patient" } },
		{ action: "close", target: { kind: "op", opUuid: VISIT } },
	]);
});
