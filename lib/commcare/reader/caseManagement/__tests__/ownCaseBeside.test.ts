/**
 * A Save to Case block that changes the form's own case beside the form's own
 * change of it.
 *
 * Managed updates and authored blocks keep their separate placements and
 * conditions when they overlap on a selected case. Where the own change is a
 * Save to Case block itself (a form of a menu that chooses several cases,
 * or an own write Case Management cannot state), a later block of the case
 * that saves what it saves, `external_id` among them, or closes the case, is
 * held as written by the gate too (`placement.ts::ownCaseChangesBesideOwn`).
 * A block beside Case Management's appended block that saves one of its
 * properties reads back under the HELD entry, the shape both platforms walk;
 * beside an own Save to Case block, the reading names the form not yet held.
 * On a registration, a block that reaches the case before the form creates it
 * stays refused.
 *
 * The plausible failure: the block read as a plain update or close of the
 * session's case, into a document the gate refuses with no finding (the
 * held sweep, `heldReading.ts`, fails that), or a close operation's block read
 * as the form's own close and refused as a block outside Nova's shape, which is
 * not true of a block Nova writes.
 *
 * Each source is Nova's print of the two changes (the emitter is total), as
 * HQ's form builder keeps them: a follow-up's Case Management update beside a
 * block's row, rename, owner or close; a close form's own close beside a
 * block's close; a registration's own create in a block beside an update of
 * it; an advanced follow-up's own load beside a block.
 */
import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig, f } from "@/lib/__tests__/docHelpers";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import type { BlueprintDoc, CaseOperation, Uuid } from "@/lib/domain";
import { eq, formField, literal, or, term } from "@/lib/domain/expression";
import {
	advancedFixture,
	OP,
	read,
} from "../../../__tests__/advancedPlacementFixture";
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

const FORM = testUuid("own-beside-form") as Uuid;
const NOTE = testUuid("own-beside-note");
const OWN = testUuid("own-beside-own") as Uuid;
const answer = term(formField(NOTE));
const onYes = eq(answer, literal("yes"));

/** A form of patients holding `operations`, the own change's uuid `OWN`. On a
 *  menu that chooses several cases, which only Web Apps runs. `after` follows
 *  the note. */
function app(
	type: "followup" | "close" | "registration",
	operations: CaseOperation[],
	severalCases = false,
	after: ReturnType<typeof f>[] = [],
): BlueprintDoc {
	const list = caseListConfig([{ field: "case_name", header: "Name" }]);
	return buildDoc(
		{
			appId: "app-1",
			caseTypes: [
				{
					name: "patient",
					properties: [
						{ name: "outcome", label: "Outcome" },
						{ name: "visited", label: "Visited" },
					],
				},
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseListConfig: severalCases
						? { ...list, selection: { kind: "multiple", maximum: 5 } }
						: list,
					forms: [
						{
							uuid: "own-beside-form",
							name: "Visit",
							type,
							fields: [f({ kind: "text", id: "note", uuid: NOTE }), ...after],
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
			if (severalCases) built.appSettings.runsOnlyOn = "web-apps";
		},
	);
}

const KIDS = testUuid("own-beside-kids") as Uuid;
const KID = testUuid("own-beside-kid");

/** `app("registration", operations)` with a repeat of kids after its note. */
function withKids(operations: CaseOperation[]): BlueprintDoc {
	return app("registration", operations, false, [
		f({
			kind: "repeat",
			id: "kids",
			uuid: KIDS,
			children: [f({ kind: "text", id: "kid", uuid: KID })],
		}),
	]);
}

const ownWrites: CaseOperation = {
	uuid: OWN,
	id: "patient",
	action: "own",
	writes: [{ property: "outcome", value: answer }],
};

/** An update of the session's case: a write's own condition keeps it in a block. */
function sessionUpdate(
	extra: Readonly<Record<string, unknown>>,
	property = "outcome",
): CaseOperation {
	return {
		uuid: testUuid("own-beside-update"),
		id: "again",
		action: "update",
		caseType: "patient",
		target: { kind: "session" },
		writes: [{ property, value: answer, condition: onYes }],
		...extra,
	} as CaseOperation;
}

function sessionClose(condition?: typeof onYes): CaseOperation {
	return {
		uuid: testUuid("own-beside-close"),
		id: "shut",
		action: "close",
		caseType: "patient",
		target: { kind: "session" },
		...(condition !== undefined && { condition }),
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

/** An advanced follow-up of members whose own load writes `age`, beside `second`. */
function advanced(second: CaseOperation): BlueprintDoc {
	return advancedFixture({
		formType: "followup",
		menu: "members",
		operations: (): CaseOperation[] => [
			{
				uuid: OP("own"),
				id: "member",
				action: "own",
				writes: [{ property: "age", value: read("age") }],
			},
			second,
		],
	}).doc;
}

it.each([
	term(literal("2026-04-05T12:34:56.000Z")),
	{ kind: "now", clock: "form-start" } as const,
])(
	"reads the date %j and worker of an authored block independently of Case Management",
	async (modifiedAt) => {
		const attribution = {
			modifiedAt,
			modifiedBy: term(literal("worker-for-this-close")),
		};
		const doc = app("followup", [
			ownWrites,
			{ ...sessionClose(), ...attribution },
		]);
		expect(gateCodes(doc)).toEqual([]);
		const outcome = await readBack(doc);
		if (outcome.kind !== "read")
			throw new Error(JSON.stringify(outcome.findings));
		expect(outcome.draft.doc.forms[FORM].caseOperations?.[1]).toMatchObject(
			attribution,
		);
	},
);

describe("a Save to Case change of the form's own case beside the form's own change of it", () => {
	it.each([
		["name", "rename"],
		["owner", "owner"],
	] as const)(
		"keeps the authored and managed %s writes on the selected case",
		async (managed, authored) => {
			const source = app("followup", [
				{ ...ownWrites, [managed]: answer },
				sessionUpdate(
					{ [authored]: term(literal("Earlier value")) },
					"visited",
				),
			]);
			expect(gateCodes(source)).toEqual([]);
			const outcome = await readBack(source);
			if (outcome.kind !== "read")
				throw new Error(JSON.stringify(outcome.findings));
			expect(outcome.draft.doc.forms[FORM].caseOperations).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						action: "own",
						[managed]: answer,
						placement: { kind: "basic", slot: "own" },
					}),
					expect.objectContaining({
						action: "update",
						[authored]: term(literal("Earlier value")),
						placement: expect.objectContaining({ kind: "save-to-case" }),
					}),
				]),
			);
		},
	);

	it.each(["outcome", "visited"])(
		"reports a block that reaches a Basic registration before the case exists (%s)",
		async (property) => {
			const doc = app("registration", [
				{
					...ownWrites,
					name: answer,
					placement: { kind: "basic", slot: "own" },
				},
				sessionUpdate(
					{
						target: { kind: "op", opUuid: OWN },
						placement: {
							kind: "save-to-case",
							path: ["nova_operations", "again"],
						},
					},
					property,
				),
			]);
			expect(gateCodes(doc)).toContain("CASE_OPERATION_TARGET_INVALID");
		},
	);

	it("keeps a later authored change to the case an earlier registration block creates", async () => {
		const target = { kind: "op" as const, opUuid: OWN };
		const doc = app("registration", [
			{
				...ownWrites,
				name: answer,
				placement: { kind: "save-to-case", path: ["nova_operations", "own"] },
			},
			sessionUpdate({
				target,
				rename: term({ kind: "literal", value: "Renamed after opening" }),
				closeAfter: true,
				placement: { kind: "save-to-case", path: ["nova_operations", "again"] },
			}),
		]);
		expect(gateCodes(doc)).toEqual([]);
		const outcome = await readBack(doc);
		if (outcome.kind !== "read") throw Error(JSON.stringify(outcome.findings));
		expect(outcome.defects).toEqual([]);
		const form = Object.values(outcome.draft.doc.forms)[0];
		const [opened, changed] = form.caseOperations ?? [];
		expect(changed).toMatchObject({
			action: "update",
			target: { kind: "op", opUuid: opened.uuid },
			closeAfter: true,
		});
	});

	it.each([
		["followup", onYes],
		["followup", undefined],
		["close", onYes],
	] as const)(
		"keeps a %s's separate close with condition %j",
		async (type, condition) => {
			const source = app(type, [ownWrites, sessionClose(condition)]);
			expect(gateCodes(source)).toEqual([]);
			const outcome = await readBack(source);
			if (outcome.kind !== "read")
				throw Error(JSON.stringify(outcome.findings));
			const form = outcome.draft.doc.forms[FORM];
			expect(form.type).toBe(type);
			expect(
				form.caseOperations?.find(({ action }) => action === "close"),
			).toMatchObject({
				target: { kind: "session" },
				placement: { kind: "save-to-case" },
				...(condition !== undefined && { condition }),
			});
		},
	);

	it("keeps the writes and separate close before an Advanced managed update", async () => {
		const condition = eq(read("name"), literal("x"));
		const source = advanced({
			uuid: OP("again"),
			id: "again",
			action: "close",
			caseType: "member",
			target: { kind: "session" },
			closeCondition: condition,
			writes: [{ property: "age", value: read("age"), condition }],
		});
		expect(gateCodes(source)).toEqual([]);
		const outcome = await readBack(source);
		if (outcome.kind !== "read") throw Error(JSON.stringify(outcome.findings));
		const form = Object.values(outcome.draft.doc.forms).find(
			({ name }) => name === "Under test",
		);
		expect(form?.caseOperations).toMatchObject([
			{
				action: "own",
				placement: { kind: "advanced" },
				writes: [{ property: "age" }],
			},
			{
				action: "close",
				placement: { kind: "save-to-case" },
				closeCondition: condition,
				writes: [{ property: "age", condition }],
			},
		]);
	});

	it("keeps the guarded authored write and later Basic write of the same property", async () => {
		const update = sessionUpdate({});
		const doc = app("followup", [ownWrites, update]);
		expect(gateCodes(doc)).toEqual([]);
		const outcome = await readBack(doc);
		if (outcome.kind !== "read") throw Error(JSON.stringify(outcome.findings));
		expect(outcome.defects).toEqual([]);
		expect(
			outcome.draft.doc.forms[FORM].caseOperations?.find(
				(operation) => operation.action === "update",
			)?.writes,
		).toEqual(update.writes);
	});

	// An advanced follow-up's block of the own case that writes another
	// property than the own load's reads back too.
	it("reads an advanced block of the own case that writes another property", async () => {
		const doc = advanced({
			uuid: OP("again"),
			id: "again",
			action: "update",
			caseType: "member",
			target: { kind: "session" },
			writes: [
				{
					property: "visited",
					value: read("name"),
					condition: eq(read("name"), literal("x")),
				},
			],
		});
		expect(gateCodes(doc)).toEqual([]);
		const outcome = await readBack(doc);
		expect(outcome.defects).toEqual([]);
		expect(
			outcome.kind === "account" ? outcome.findings.map((one) => one.code) : [],
		).toEqual([]);
	});

	// A block of the own case that writes only what the own change does not is
	// a document the gate admits, and reads back as it.
	it("reads a block of the own case that writes another property", async () => {
		const doc = app("followup", [ownWrites, sessionUpdate({}, "visited")]);
		expect(gateCodes(doc)).not.toContain("CASE_WRITE_DUPLICATE_PROPERTY");
		const outcome = await readBack(doc);
		expect(outcome.defects).toEqual([]);
		if (outcome.kind !== "read")
			throw new Error(
				`An admitted block of the own case was refused: ${JSON.stringify(outcome.findings.map((one) => one.code))}`,
			);
		const operations =
			outcome.draft.doc.forms[FORM]?.caseOperations?.map((one) => [
				one.action,
				one.action === "own" ? "own" : one.target.kind,
				(one.writes ?? []).map((write) => write.property),
			]) ?? [];
		expect(operations).toEqual([
			["own", "own", ["outcome"]],
			["update", "session", ["visited"]],
		]);
	});

	// The own close a close form keeps in a block of its own (a condition Case
	// Management's close condition cannot state) still reads as the own close:
	// its block holds no `update`.
	it("still reads the own close kept in a block of its own", async () => {
		const doc = produce(app("close", [ownWrites]), (draft) => {
			const form = draft.forms[FORM];
			if (form !== undefined)
				form.closeCondition = or(onYes, eq(answer, literal("y"))) as never;
		});
		expect(gateCodes(doc)).not.toContain("CASE_OPERATION_CLOSES_OWN_CASE");
		const outcome = await readBack(doc);
		expect(outcome.defects).toEqual([]);
		if (outcome.kind !== "read")
			throw new Error(
				`A close form's own close was refused: ${JSON.stringify(outcome.findings.map((one) => one.code))}`,
			);
		const form = outcome.draft.doc.forms[FORM];
		expect(form?.type).toBe("close");
		expect(form?.closeCondition).toBeDefined();
		expect(
			(form?.caseOperations ?? []).filter((one) => one.action === "close"),
		).toEqual([]);
	});

	// The same own close's block with an empty `update` added by hand: no
	// runtime acts on it beside the close, HQ's form builder drops it on its
	// next save (Vellum writes `update` only for rows), and no block Nova
	// writes holds one. It is outside Nova's block shape and nothing else: no
	// close of the form's own case beside its own change, which the source does
	// not hold (`saveToCase.ts::readSaveToCaseBlocks`, `holdsUpdateRow`).
	it("reads the own close's block with an empty update as outside Nova's shape alone", async () => {
		const doc = produce(app("close", [ownWrites]), (draft) => {
			const form = draft.forms[FORM];
			if (form !== undefined)
				form.closeCondition = or(onYes, eq(answer, literal("y"))) as never;
		});
		const block = `<nova_close vellum:role="SaveToCase" vellum:case_type="patient"><case case_id="" date_modified="" user_id="" xmlns="http://commcarehq.org/case/transaction/v2"><close/>`;
		const outcome = await readBack(doc, {
			xml: (xml) => {
				const at = xml.indexOf(block);
				if (at < 0 || xml.indexOf(block, at + 1) >= 0)
					throw new Error(
						"The export does not hold the own close's block once.",
					);
				return (
					xml.slice(0, at) +
					block.replace("<close/>", "<update/><close/>") +
					xml.slice(at + block.length)
				);
			},
		});
		expect(outcome.defects).toEqual([]);
		if (outcome.kind !== "account")
			throw new Error("A block outside Nova's shape was read.");
		expect(outcome.findings.map((one) => one.code)).toEqual([
			"questions/savetocase-block-outside-nova-s-own-block-shape",
		]);
		expect(outcome.findings[0]?.place).toMatchObject({ kind: "question" });
	});

	const BESIDE =
		"questions/a-savetocase-change-of-the-form-s-own-case-beside-the-form-s-own-change-of-it";
	const UNWALKED =
		"questions/a-savetocase-change-of-the-form-s-own-case-s-name-owner-or-close-or-beside-an-own-savetocase-block";
	const guarded = { property: "outcome", value: answer, condition: onYes };
	const plain = { property: "outcome", value: answer };
	it.each([
		["a several-case follow-up", "followup", true, [plain]],
		["a several-case close form", "close", true, [plain]],
		["a follow-up whose own write is guarded", "followup", false, [guarded]],
	] as const)(
		"admits a later block of the own case beside an own change in a block of its own on %s, and names it not yet",
		async (_name, type, severalCases, writes) => {
			const own = { ...ownWrites, writes: [...writes] } as CaseOperation;
			const pairs: [CaseOperation, CaseOperation][] = [
				[own, sessionUpdate({})],
				[
					{ ...own, name: answer } as CaseOperation,
					sessionUpdate({ rename: term(literal("Renamed")) }, "visited"),
				],
				[own, sessionClose()],
			];
			for (const [first, second] of pairs) {
				const source = app(type, [first, second], severalCases);
				expect(gateCodes(source)).toEqual([]);
				// No walk shows an own change that is a Save to Case block of its
				// own beside another block of the case, on either platform.
				const outcome = await readBack(source);
				if (outcome.kind === "read")
					throw new Error("The reading held a pair no walk shows.");
				expect(outcome.findings.map((one) => one.code)).toEqual([UNWALKED]);
			}
		},
	);

	it("reads a block's external_id beside Case Management's external_id", async () => {
		const source = app("followup", [
			{
				...ownWrites,
				writes: [{ property: "external_id", value: answer }],
			} as CaseOperation,
			sessionUpdate({}, "external_id"),
		]);
		expect(gateCodes(source)).toEqual([]);
		const outcome = await readBack(source);
		if (outcome.kind !== "read")
			throw new Error(JSON.stringify(outcome.findings));
		expect(outcome.defects).toEqual([]);
		expect(outcome.draft.doc.forms[FORM].caseOperations).toEqual([
			expect.objectContaining({
				action: "own",
				placement: { kind: "basic", slot: "own" },
				writes: [{ property: "external_id", value: answer }],
			}),
			expect.objectContaining({
				action: "update",
				placement: expect.objectContaining({ kind: "save-to-case" }),
				writes: [{ property: "external_id", value: answer, condition: onYes }],
			}),
		]);
		expect([...outcome.claims.records()]).toContainEqual(
			expect.objectContaining({ entry: BESIDE, standing: "held" }),
		);
	});

	// A Save to Case block HQ's form builder keeps ahead of a Basic
	// registration's create, naming the case that create makes by the session
	// value HQ's build gives it (`case_id_new_patient_0`). A block that runs,
	// always or on a condition, reaches a case Core does not hold yet. A block
	// in a group whose condition is `false()` never runs, and still reads as a
	// block outside Nova's shape: Nova writes no Basic create after a block that
	// names its case, so the reading never reaches the registration-ahead entry
	// (`questions/a-change-of-a-registration-s-new-case-ahead-of-the-change-that-creates-it`)
	// from a source CommCare HQ holds.
	const AHEAD =
		"questions/savetocase-reaches-registration-case-before-managed-create";
	const OUTSIDE = "questions/savetocase-block-outside-nova-s-own-block-shape";
	const AHEAD_ROW =
		"questions/a-change-of-a-registration-s-new-case-ahead-of-the-change-that-creates-it";
	const aheadCases: [
		string,
		string | undefined,
		string,
		[string, string][],
		string,
	][] = [
		["that always runs", undefined, "<close/>", [], AHEAD],
		["on a condition", "/data/note = &apos;x&apos;", "<close/>", [], AHEAD],
		[
			"that never runs",
			"false()",
			"<update><outcome/></update>",
			[["outcome", "/data/note"]],
			OUTSIDE,
		],
		[
			"that never runs and closes",
			"false()",
			"<update><case_type/></update><close/>",
			[["case_type", "&apos;patient&apos;"]],
			OUTSIDE,
		],
	];
	it.each(aheadCases)(
		"reads a block ahead of a Basic registration's create %s by the entry its source reaches",
		async (_name, relevant, inner, leaves, entry) => {
			const doc = app("registration", [
				{
					...ownWrites,
					name: answer,
					placement: { kind: "basic", slot: "own" },
				},
			]);
			expect(gateCodes(doc)).toEqual([]);
			const group = "/data/nova_operations/nova_condition_early";
			const at = `${group}/early/case`;
			const rows = leaves.map(
				([leaf, value]) =>
					`<bind nodeset="${at}/update/${leaf}" calculate="${value}"/>`,
			);
			const outcome = await readBack(doc, {
				xml: (xml) => {
					if (!xml.includes("<note/>") || !xml.includes("<h:body>"))
						throw new Error(
							"The export does not hold the registration's note.",
						);
					return xml
						.replace(
							"<note/>",
							`<nova_operations><nova_condition_early><early vellum:role="SaveToCase" vellum:case_type="patient"><case case_id="" date_modified="" user_id="" xmlns="http://commcarehq.org/case/transaction/v2">${inner}</case></early></nova_condition_early></nova_operations><note/>`,
						)
						.replace(
							"<itext>",
							`${relevant === undefined ? "" : `<bind nodeset="${group}" relevant="${relevant}"/>`}${rows.join("")}<bind type="xsd:dateTime" nodeset="${at}/@date_modified" calculate="/data/meta/timeEnd"/><bind nodeset="${at}/@user_id" calculate="/data/meta/userID"/><bind nodeset="${at}/@case_id" calculate="instance(&apos;commcaresession&apos;)/session/data/case_id_new_patient_0"/><itext>`,
						)
						.replace(
							"</instance>",
							'</instance><instance id="commcaresession" src="jr://instance/session"/>',
						)
						.replace(
							"<h:body>",
							`<h:body><group ref="/data/nova_operations"><group ref="${group}"/></group>`,
						);
				},
			});
			expect(outcome.defects).toEqual([]);
			if (outcome.kind !== "account")
				throw new Error("A block ahead of the registration's create was read.");
			const codes = outcome.findings.map((one) => one.code);
			expect(codes).toEqual([entry]);
			expect(codes).not.toContain(AHEAD_ROW);
		},
	);

	// An Advanced registration (an open of the menu's case type and no load)
	// beside a Save to Case block that names the case the open makes by the
	// open's session value (`AdvancedOpenCaseAction.case_session_var`,
	// `case_id_new_household_0`). HQ's build appends the open's block after
	// the authored one, so the block stands ahead of the create. Nova keeps a
	// create another change reaches out of Case Management
	// (`advancedEntryDatums.ts`, `case-changed-before-create`), so no print of
	// Nova's holds the pair: each reads as a block outside Nova's shape,
	// whatever the block writes and whether it runs.
	const advancedAhead: [string, string, [string, string][], string?][] = [
		[
			"writes what the open writes",
			"<update><remark/></update>",
			[["remark", "/data/owner_q"]],
		],
		[
			"writes another property",
			"<update><visited/></update>",
			[["visited", "/data/owner_q"]],
		],
		["closes the case", "<close/>", []],
		[
			"closes the case on a condition",
			"<close/>",
			[],
			"/data/owner_q = &apos;x&apos;",
		],
		[
			"never runs",
			"<update><remark/></update>",
			[["remark", "/data/owner_q"]],
			"false()",
		],
	];
	it.each(advancedAhead)(
		"reads a block ahead of an Advanced registration's open that %s as outside Nova's shape",
		async (_name, inner, leaves, relevant) => {
			const doc = advancedFixture({
				formType: "registration",
				menu: "households",
				operations: (): CaseOperation[] => [
					{
						uuid: OP("own"),
						id: "household",
						action: "own",
						name: read("name"),
						writes: [{ property: "remark", value: read("name") }],
					},
				],
			}).doc;
			expect(gateCodes(doc)).toEqual([]);
			const group = "/data/nova_operations/nova_condition_early";
			const at = `${group}/early/case`;
			const outcome = await readBack(doc, {
				xml: (xml) => {
					if (!xml.includes("<owner_q/>")) return xml;
					if (!xml.includes("<itext>") || !xml.includes("<h:body>"))
						throw new Error(
							"The export does not hold the registration's form.",
						);
					const session = xml.includes('id="commcaresession"')
						? ""
						: '<instance id="commcaresession" src="jr://instance/session"/>';
					return xml
						.replace(
							"<owner_q/>",
							`<owner_q/><nova_operations><nova_condition_early><early vellum:role="SaveToCase" vellum:case_type="household"><case case_id="" date_modified="" user_id="" xmlns="http://commcarehq.org/case/transaction/v2">${inner}</case></early></nova_condition_early></nova_operations>`,
						)
						.replace(
							"<itext>",
							`${relevant === undefined ? "" : `<bind nodeset="${group}" relevant="${relevant}"/>`}${leaves.map(([leaf, value]) => `<bind nodeset="${at}/update/${leaf}" calculate="${value}"/>`).join("")}<bind type="xsd:dateTime" nodeset="${at}/@date_modified" calculate="/data/meta/timeEnd"/><bind nodeset="${at}/@user_id" calculate="/data/meta/userID"/><bind nodeset="${at}/@case_id" calculate="instance(&apos;commcaresession&apos;)/session/data/case_id_new_household_0"/><itext>`,
						)
						.replace("</instance>", `</instance>${session}`)
						.replace(
							"<h:body>",
							`<h:body><group ref="/data/nova_operations"><group ref="${group}"/></group>`,
						);
				},
			});
			expect(outcome.defects).toEqual([]);
			if (outcome.kind !== "account")
				throw new Error("A block ahead of the registration's open was read.");
			const codes = outcome.findings.map((one) => one.code);
			expect(codes).toContain(OUTSIDE);
			expect(codes).not.toContain(AHEAD_ROW);
		},
	);

	// A registration whose own case is a Save to Case create, and a block that
	// changes that case by the create's own case id, moved ahead of the
	// create in the source. A block names a create of its form by that id
	// only where the create's block comes earlier (`saveToCase.ts::
	// readTarget`), so the block ahead reads as a case id outside Nova's
	// typed vocabularies and never as a change of the case ahead of its create.
	it.each([
		[
			"writes another property",
			{ writes: [{ property: "visited", value: answer, condition: onYes }] },
		],
		[
			"writes what the create writes",
			{ writes: [{ property: "outcome", value: answer }] },
		],
		["closes the case", { action: "close", writes: undefined }],
	] as const)(
		"reads a block moved ahead of the Save to Case create it names, that %s, by its case id",
		async (_name, extra) => {
			const doc = app("registration", [
				{
					...ownWrites,
					name: answer,
					placement: { kind: "save-to-case", path: ["nova_operations", "own"] },
				},
				sessionUpdate({
					target: { kind: "op", opUuid: OWN },
					placement: {
						kind: "save-to-case",
						path: ["nova_operations", "again"],
					},
					...extra,
				}),
			]);
			const outcome = await readBack(doc, {
				xml: (xml) => {
					const block = (tag: string) => {
						const from = xml.indexOf(`<${tag} vellum:role="SaveToCase"`);
						const to = xml.indexOf(`</${tag}>`, from) + `</${tag}>`.length;
						if (from < 0 || to < from)
							throw new Error(`The export holds no ${tag} block.`);
						return xml.slice(from, to);
					};
					const create = block("own");
					const change = block("again");
					if (xml.indexOf(create) > xml.indexOf(change))
						throw new Error("The export holds the change ahead of the create.");
					return xml.replace(change, "").replace(create, `${change}${create}`);
				},
			});
			expect(outcome.defects).toEqual([]);
			if (outcome.kind !== "account")
				throw new Error("A block ahead of the create it names was read.");
			const codes = outcome.findings.map((one) => one.code);
			expect(codes).toEqual([
				"questions/savetocase-expressions-outside-nova-s-typed-vocabularies-case-id",
			]);
		},
	);

	// A registration whose own case is a Save to Case create at the form's
	// root, ahead of a repeat, and a block in each row of the repeat that
	// changes that case by the create's own case id. The block follows the
	// create in the source and in the order the gate takes, so it is held as
	// a later change of the case and the gate raises no own-case refusal; a
	// refusal the reading placed nowhere would stand as a reader defect.
	it.each([
		[
			"writes another property",
			{ writes: [{ property: "visited", value: term(formField(KID)) }] },
		],
		[
			"writes what the create writes",
			{ writes: [{ property: "outcome", value: term(formField(KID)) }] },
		],
		["closes the case", { action: "close", writes: undefined }],
	] as const)(
		"reads a block in a later repeat that %s, of the Save to Case create it names",
		async (_name, extra) => {
			const doc = withKids([
				{
					...ownWrites,
					name: answer,
					placement: { kind: "save-to-case", path: ["nova_operations", "own"] },
				},
				sessionUpdate({
					target: { kind: "op", opUuid: OWN },
					forEach: { repeat: KIDS },
					...extra,
				}),
			]);
			expect(gateCodes(doc)).toEqual([]);
			const outcome = await readBack(doc);
			expect(outcome.defects).toEqual([]);
			if (outcome.kind !== "read")
				throw new Error(JSON.stringify(outcome.findings));
			const [opened, changed] =
				outcome.draft.doc.forms[FORM].caseOperations ?? [];
			expect(opened).toMatchObject({ action: "own" });
			expect(changed).toMatchObject({
				target: { kind: "op", opUuid: opened.uuid },
				forEach: { repeat: expect.any(String) },
			});
			expect(gateCodes(outcome.draft.doc)).toEqual([]);
		},
	);

	// A Basic registration beside a Save to Case create keyed by an answer,
	// and a block HQ's form builder keeps ahead of both that names the Basic
	// create's case by its session value and never runs. Nova prints no Basic
	// create after a block that names its case, so the block reads as outside
	// Nova's shape, with the keyed create beside it or not.
	it("reads a never-running block ahead of a Basic registration beside a keyed create as outside Nova's shape", async () => {
		const doc = app("registration", [
			{ ...ownWrites, name: answer, placement: { kind: "basic", slot: "own" } },
			{
				uuid: testUuid("own-beside-keyed"),
				id: "visit",
				action: "create",
				caseType: "patient",
				target: { kind: "new", idFrom: NOTE },
				name: answer,
				writes: [{ property: "outcome", value: answer }],
			} as CaseOperation,
		]);
		expect(gateCodes(doc)).toEqual([]);
		const group = "/data/nova_operations/nova_condition_early";
		const at = `${group}/early/case`;
		const outcome = await readBack(doc, {
			xml: (xml) => {
				if (
					!xml.includes("<nova_operations>") ||
					!xml.includes('<group ref="/data/nova_operations">')
				)
					throw new Error(
						"The export does not hold the keyed create's operations group.",
					);
				const session = xml.includes('id="commcaresession"')
					? ""
					: '<instance id="commcaresession" src="jr://instance/session"/>';
				return xml
					.replace(
						"<nova_operations>",
						`<nova_operations><nova_condition_early><early vellum:role="SaveToCase" vellum:case_type="patient"><case case_id="" date_modified="" user_id="" xmlns="http://commcarehq.org/case/transaction/v2"><update><outcome/></update></case></early></nova_condition_early>`,
					)
					.replace(
						"<itext>",
						`<bind nodeset="${group}" relevant="false()"/><bind nodeset="${at}/update/outcome" calculate="/data/note"/><bind type="xsd:dateTime" nodeset="${at}/@date_modified" calculate="/data/meta/timeEnd"/><bind nodeset="${at}/@user_id" calculate="/data/meta/userID"/><bind nodeset="${at}/@case_id" calculate="instance(&apos;commcaresession&apos;)/session/data/case_id_new_patient_0"/><itext>`,
					)
					.replace("</instance>", `</instance>${session}`)
					.replace(
						'<group ref="/data/nova_operations">',
						`<group ref="/data/nova_operations"><group ref="${group}"/>`,
					);
			},
		});
		expect(outcome.defects).toEqual([]);
		if (outcome.kind !== "account")
			throw new Error("A block ahead of the registration's create was read.");
		const codes = outcome.findings.map((one) => one.code);
		expect(codes).toContain(OUTSIDE);
		expect(codes).not.toContain(AHEAD_ROW);
	});
});
