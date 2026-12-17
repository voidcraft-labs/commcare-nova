/**
 * A Save to Case change of a case it names directly, after an earlier change
 * of the form that may give that case another type.
 *
 * Contract: a create whose case id is not a fresh `uuid()` (an answer, or the
 * `nova-case-v1:` key an answer gives) may name the case a menu chose, and a
 * create of a case that exists gives it the create's type on a device
 * (`CaseXmlParser.createCase` under `acceptCreateOverwrites`) and on CommCare
 * HQ's server (`update_strategy.py::_apply_create_action`). A later update of
 * the chosen case writes its properties to that case whatever its type (Core's
 * `CaseXmlParser.updateCase`, HQ's `_apply_update_action`). The gate holds
 * the later update with every type its case may hold
 * (`analyzeCaseOperationTargetOrder`'s `typeChangesMet` and
 * `directTargetTypes`), where each property it writes means the same on each
 * type, or is text on one and a number on another, and refuses a property the
 * types hold as other different kinds. The reading holds both blocks under the
 * HELD entry where the types declare each property alike or one declares it
 * nowhere, the shapes both platforms walk (`proof/formplayer/test_type_met.py`,
 * `proof/android/test_type_met.py`); where they declare it unlike (text beside
 * a number), and for the changes the gate holds by several types beyond the
 * met ones, it names the form not yet held under the unlike-declarations
 * entry, and the narrower residual (a link to such a case) stays refused.
 *
 * The plausible failure: the old alias refusal returns and the reader refuses
 * the form under the type-change entry, or the gate admits a write whose
 * meaning differs on the two types beyond text and a number, which Preview
 * would save as a value the case's type cannot read.
 */
import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	addFixtureField,
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import {
	changesHeldAcrossUnlikeDeclarations,
	validateCaseOperations,
} from "@/lib/commcare/validator/rules/caseOperations";
import { runValidation } from "@/lib/commcare/validator/runner";
import { addCaseOperationAfterMutations } from "@/lib/doc/caseOperationMutations";
import { analyzeCaseOperationTargetOrder } from "@/lib/doc/caseOperationOrder";
import { caseChangeOrderNotes } from "@/lib/doc/casePlacements";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { appliedBatch } from "@/lib/doc/mutations";
import type {
	BlueprintDoc,
	CaseOperation,
	CasePropertyDataType,
	Uuid,
} from "@/lib/domain";
import { caseWriteMarkFlips } from "@/lib/domain/caseWriteMark";
import { effectiveCaseTypes } from "@/lib/domain/effectiveCaseTypes";
import {
	arith,
	concat,
	type Expression,
	eq,
	formatDate,
	formField,
	ifExpr,
	literal,
	term,
	today,
} from "@/lib/domain/expression";
import { proseText } from "@/lib/domain/prose";
import { DERIVED_WIRE_IDENTITY } from "../../../wireIdentity";
import { exportedBody, inputFor } from "../../__tests__/novaExport";
import { heldAppOf } from "../../held";
import { matchingResolver } from "../../identity";
import { externalIdentityMap } from "../../identityMap";
import { catalogAsRead } from "../catalog";
import { readHqApp } from "./heldReading";

const MET =
	"questions/a-savetocase-change-of-a-case-an-earlier-change-of-the-form-may-give-another-type";
const TYPE_CHANGE =
	"questions/a-savetocase-change-of-a-case-s-type-another-change-of-the-form-may-read-as-its-earlier-type";
const UNLIKE =
	"questions/a-change-of-a-case-that-may-hold-several-types-writing-a-property-they-declare-unlike";

const FORM = testUuid("type-met-form") as Uuid;
const MODULE = testUuid("type-met-module") as Uuid;
const NOTE = testUuid("type-met-note");
const KEY = testUuid("type-met-key");
const COUNT = testUuid("type-met-count");
const DESCRIPTION = testUuid("type-met-description");
const OWN = testUuid("type-met-own") as Uuid;
const CREATE = testUuid("type-met-create") as Uuid;
const LATER = testUuid("type-met-later") as Uuid;
const answer = term(formField(NOTE));

/** A follow-up of patients; `visit` declares `outcome` as `visitOutcome`. */
function app(
	operations: CaseOperation[],
	visitOutcome: {
		readonly data_type?: CasePropertyDataType;
		readonly options?: readonly { value: string; label: string }[];
	} | null = {},
	patientOutcome: { readonly data_type?: CasePropertyDataType } = {},
	description?: Expression,
): BlueprintDoc {
	return buildDoc(
		{
			appId: "app-1",
			caseTypes: [
				{
					name: "patient",
					properties: [
						{ name: "outcome", label: "Outcome", ...patientOutcome } as never,
					],
				},
				{
					name: "visit",
					properties:
						visitOutcome === null
							? [{ name: "seen", label: "Seen" }]
							: [
									{
										name: "outcome",
										label: "Outcome",
										...visitOutcome,
									} as never,
								],
				},
			],
			modules: [
				{
					uuid: "type-met-module",
					name: "Patients",
					caseType: "patient",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							uuid: "type-met-form",
							name: "Visit",
							type: "followup",
							fields: [
								f({ kind: "text", id: "note", uuid: NOTE }),
								f({ kind: "text", id: "key", uuid: KEY }),
								f({ kind: "int", id: "count", uuid: COUNT }),
								...(description
									? [
											f({
												kind: "hidden",
												id: "description",
												uuid: DESCRIPTION,
												calculate: description,
											}),
										]
									: []),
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
	uuid: OWN,
	id: "patient",
	action: "own",
	writes: [{ property: "outcome", value: answer }],
};

/** A create of a `visit` whose case id the `key` answer gives. */
function create(target: "keyed" | "answer" | "fresh"): CaseOperation {
	return {
		uuid: CREATE,
		id: "mk",
		action: "create",
		caseType: "visit",
		name: answer,
		target:
			target === "keyed"
				? { kind: "new", idFrom: KEY }
				: target === "answer"
					? { kind: "new", expr: term(formField(KEY)) }
					: { kind: "new" },
	} as CaseOperation;
}

function later(extra: Readonly<Record<string, unknown>> = {}): CaseOperation {
	return {
		uuid: LATER,
		id: "later",
		action: "update",
		caseType: "patient",
		target: { kind: "session" },
		writes: [{ property: "outcome", value: answer }],
		...extra,
	} as CaseOperation;
}

function findings(doc: BlueprintDoc) {
	return validateCaseOperations(doc, FORM, MODULE).map((one) => ({
		code: one.code,
		reason: (one.details as { reason?: string } | undefined)?.reason,
	}));
}

/** The changes the gate holds by several types declared unlike, sorted. */
function unlike(doc: BlueprintDoc) {
	return [...changesHeldAcrossUnlikeDeclarations(doc, FORM, MODULE)].sort();
}

function met(doc: BlueprintDoc) {
	return analyzeCaseOperationTargetOrder(
		doc,
		FORM,
		doc.forms[FORM].caseOperations ?? [],
	).typeChangesMet;
}

async function readBack(doc: BlueprintDoc, previous = doc) {
	return readHqApp(
		await inputFor(exportedBody(doc), {
			resolver: matchingResolver(
				previous.appId,
				externalIdentityMap(previous, DERIVED_WIRE_IDENTITY),
			),
			held: heldAppOf(previous),
		}),
		{ claims: "full" },
	);
}

/** The entries the reading of `doc` names not yet held, where it refuses. */
async function notYet(doc: BlueprintDoc) {
	const outcome = await readBack(doc);
	if (outcome.kind === "read")
		throw new Error("The reading held a form it names no walk for.");
	return [...new Set(outcome.findings.map((one) => one.code))];
}

/** The creates a whole re-read of `doc` holds. */
async function readsWhole(doc: BlueprintDoc) {
	const outcome = await readBack(doc);
	if (outcome.kind !== "read")
		throw new Error(JSON.stringify(outcome.findings));
	return (outcome.draft.doc.forms[FORM]?.caseOperations ?? [])
		.filter(({ action }) => action === "create")
		.map(({ uuid }) => uuid);
}

/** A catalog with each label as its JSON, to compare as plain values. */
function plainCatalog(catalog: BlueprintDoc["caseTypes"] | null | undefined) {
	return (catalog ?? []).map((type) => ({
		...type,
		properties: type.properties.map((property) => ({
			...property,
			label: JSON.stringify(property.label),
		})),
	}));
}

describe("a conditional Save to Case write beside a Basic answer", () => {
	const basic = testUuid("enter-result");
	const flag = testUuid("result-flag");
	const one = testUuid("result-one");
	const choices = (id: string) => ({
		kind: "inline" as const,
		options: ["red", "green"].map((value) => ({
			uuid: testUuid(`${id}-${value}`),
			label: proseText(value),
			value,
		})),
	});
	const conditional = (yes: Expression, no: Expression) => ({
		property: "result",
		value: ifExpr(eq(formField(flag), literal("yes")), yes, no),
	});
	const choice = term(formField(one));
	const words = term(literal("blue sky"));
	const whole = term(literal(7));
	const fraction = term(literal(6.25));
	const iso = formatDate(today(), "%Y-%m-%d");
	const writes = {
		mixed: conditional(whole, term(literal("blue"))),
		choiceFirst: conditional(choice, words),
		wordsFirst: conditional(words, choice),
		wholeFirst: conditional(whole, fraction),
		fractionFirst: conditional(fraction, whole),
		dayFirst: conditional(today(), iso),
		isoFirst: conditional(iso, today()),
	};
	const answerWrite = { property: "result", value: term(formField(COUNT)) };
	const forms = {
		conditional: {
			uuid: FORM,
			name: "Calculate result",
			type: "followup" as const,
			fields: [f({ kind: "text", id: "flag", uuid: flag })],
		},
		basic: {
			uuid: basic,
			name: "Enter result",
			type: "followup" as const,
			fields: [f({ kind: "text", id: "count", uuid: COUNT })],
		},
	};

	function households(
		order: readonly (keyof typeof forms)[],
		branches: keyof typeof writes,
		declared: "text" | "int" = "text",
	) {
		return buildDoc(
			{
				appId: "app-1",
				caseTypes: [
					{
						name: "household",
						properties: [
							{ name: "result", label: "Result", data_type: declared },
						],
					},
				],
				modules: [
					{
						uuid: MODULE,
						name: "Households",
						caseType: "household",
						caseListConfig: caseListConfig([
							{ field: "case_name", header: "Name" },
						]),
						forms: order.map((writer) => forms[writer]),
					},
				],
			},
			(doc) => {
				if (doc.forms[FORM]) {
					if (branches === "choiceFirst" || branches === "wordsFirst")
						addFixtureField(doc, FORM, {
							kind: "single_select",
							id: "one",
							uuid: one,
							label: proseText("One"),
							optionsSource: choices("one"),
						});
					doc.forms[FORM].caseOperations = [
						later({ caseType: "household", writes: [writes[branches]] }),
					];
				}
				if (doc.forms[basic])
					doc.forms[basic].caseOperations = [
						{ ...own, id: "household", writes: [answerWrite] },
					];
			},
		);
	}

	it.each([
		[["conditional"], "mixed", "text", ["text"]],
		[["basic"], "mixed", "int", ["int"]],
		[["conditional", "basic"], "mixed", "int", ["text"]],
		[["basic", "conditional"], "mixed", "int", ["text"]],
		[["basic"], "mixed", "date", ["date"]],
		[["conditional", "basic"], "mixed", "date", ["text"]],
		[["basic", "conditional"], "mixed", "date", ["text"]],
		// Comparable branches may still need different storage. A single
		// choice fits a list, but "blue sky" is one text value.
		[["conditional"], "choiceFirst", "text", ["text"]],
		[["basic"], "choiceFirst", "multi_select", ["multi_select"]],
		[["conditional", "basic"], "choiceFirst", "multi_select", ["text"]],
		[["conditional", "basic"], "wordsFirst", "multi_select", ["text"]],
		[["conditional", "basic"], "wholeFirst", "int", ["decimal"]],
		[["conditional", "basic"], "fractionFirst", "int", ["decimal"]],
		// A day and its ISO spelling both fit a date or plain text.
		[["conditional", "basic"], "dayFirst", "date", ["date", "text"]],
		[["conditional", "basic"], "isoFirst", "date", ["date", "text"]],
	] as const)(
		"reads %j with %s and a %s answer and keeps the type on republish",
		async (order, branches, kind, expected) => {
			const previous = households(order, branches);
			expect(runValidation(previous, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
			// Only the Basic question changed in HQ. Its answer has to
			// share storage with every result of the unchanged calculation.
			const changed = produce(previous, (draft) => {
				if (!draft.fields[COUNT]) return;
				if (kind === "multi_select")
					draft.fields[COUNT] = {
						kind,
						id: "count",
						uuid: COUNT,
						label: proseText("count"),
						optionsSource: choices("count"),
					};
				else draft.fields[COUNT].kind = kind;
			});
			async function check(source: BlueprintDoc, held: BlueprintDoc) {
				const result = await readBack(source, held);
				if (result.kind !== "read")
					throw new Error(JSON.stringify(result.findings));
				expect(result.defects).toEqual([]);
				const doc = result.draft.doc;
				expect(doc.formOrder[MODULE]).toEqual(previous.formOrder[MODULE]);
				const type = effectiveCaseTypes(doc)
					.find(({ name }) => name === "household")
					?.properties.find(({ name }) => name === "result")?.data_type;
				expect(expected).toContain(type);
				if (previous.fields[one])
					expect(doc.fields[one]).toMatchObject({
						kind: "single_select",
						id: "one",
					});
				if (previous.forms[FORM])
					expect(
						doc.forms[FORM].caseOperations?.find((op) => op.uuid === LATER),
					).toMatchObject({
						action: "update",
						target: { kind: "session" },
						placement: { kind: "save-to-case" },
						writes: [writes[branches]],
					});
				if (previous.forms[basic]) {
					expect(doc.fields[COUNT]).toMatchObject({ id: "count", kind });
					expect(doc.forms[basic].caseOperations).toMatchObject([
						{
							action: "own",
							placement: { kind: "basic", slot: "own" },
							writes: [answerWrite],
						},
					]);
				}
				return { doc, type };
			}
			const read = await check(changed, previous);
			const reread = await check(read.doc, read.doc);
			expect(reread.type).toBe(read.type);
		},
	);

	it("keeps the numeric branch beside a single choice on first read and after an HQ edit", async () => {
		const withChoice = (includeCalculation: boolean) =>
			produce(
				households(
					includeCalculation ? ["basic", "conditional"] : ["basic"],
					"mixed",
				),
				(draft) => {
					draft.fields[COUNT] = {
						kind: "single_select",
						id: "count",
						uuid: COUNT,
						label: proseText("Result"),
						optionsSource: choices("count"),
					};
					const property = draft.caseTypes?.[0].properties[0];
					if (!property) throw new Error("Missing result property");
					if (includeCalculation) delete property.data_type;
					else property.data_type = "single_select";
				},
			);
		const before = withChoice(false);
		const after = withChoice(true);
		expect(runValidation(before, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		for (const result of [
			readHqApp(await inputFor(exportedBody(after)), { claims: "full" }),
			await readBack(after, before),
		]) {
			if (result.kind !== "read")
				throw new Error(JSON.stringify(result.findings));
			expect(result.defects).toEqual([]);
			const { doc } = result.draft;
			expect(
				effectiveCaseTypes(doc)
					.find(({ name }) => name === "household")
					?.properties.find(({ name }) => name === "result")?.data_type,
			).toBe("text");
			expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
			expect(
				Object.values(doc.fields).find(({ id }) => id === "count")?.kind,
			).toBe("single_select");
			const reread = await readBack(doc);
			if (reread.kind !== "read")
				throw new Error(JSON.stringify(reread.findings));
			expect(reread.defects).toEqual([]);
		}
	});

	it("refuses the text branch on an explicitly declared whole number", () => {
		const doc = households(["conditional"], "mixed", "int");
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toContainEqual(
			expect.objectContaining({
				code: "CASE_OPERATION_EXPRESSION_TYPE",
				details: expect.objectContaining({ operationUuid: LATER }),
			}),
		);
	});
});

describe("a Save to Case calculation that copies a Hidden Value", () => {
	const entry = testUuid("score-entry");
	const entered = testUuid("score-answer");
	const flag = testUuid("score-flag");
	const use = testUuid("score-use");
	const result = testUuid("score-result");
	const calculate = ifExpr(
		eq(formField(flag), literal("yes")),
		term(literal(7)),
		term(literal("blue")),
	);
	const useResult = eq(formField(use), literal("yes"));
	const entryWrite = { property: "score", value: term(formField(entered)) };
	const writes = [
		{
			property: "score",
			value: ifExpr(useResult, term(formField(result)), term(literal(9))),
		},
		{
			property: "count",
			value: ifExpr(useResult, term(literal(8)), term(literal(9))),
		},
	];

	function scores(first: "number" | "calculation", declared?: "int") {
		const number = {
			uuid: entry,
			name: "Enter score",
			type: "followup" as const,
			fields: [f({ kind: "int", id: "score", uuid: entered, label: "Score" })],
		};
		const calculation = {
			uuid: FORM,
			name: "Calculate score",
			type: "followup" as const,
			fields: [
				f({ kind: "text", id: "flag", uuid: flag }),
				f({ kind: "text", id: "use", uuid: use }),
				f({ kind: "hidden", id: "result", uuid: result, calculate }),
			],
		};
		const forms =
			first === "number" ? [number, calculation] : [calculation, number];
		return buildDoc(
			{
				appId: "app-1",
				caseTypes: [
					{
						name: "patient",
						properties: [
							{ name: "score", label: "Score", data_type: declared },
							{ name: "count", label: "Count" },
						],
					},
				],
				modules: [
					{
						name: "Patients",
						caseType: "patient",
						caseListConfig: caseListConfig([
							{ field: "case_name", header: "Name" },
						]),
						forms,
					},
				],
			},
			(doc) => {
				doc.forms[entry].caseOperations = [{ ...own, writes: [entryWrite] }];
				doc.forms[FORM].caseOperations = [later({ writes })];
			},
		);
	}

	it("checks a returned Hidden Value as one answer beside a single choice", async () => {
		const doc = produce(scores("number"), (draft) => {
			draft.fields[entered] = {
				kind: "single_select",
				id: "score",
				uuid: entered,
				label: proseText("Score"),
				optionsSource: {
					kind: "inline",
					options: ["blue", "red"].map((value) => ({
						uuid: testUuid(`score-${value}`),
						value,
						label: proseText(value),
					})),
				},
			};
			const property = draft.caseTypes?.[0].properties[0];
			if (!property) throw new Error("Missing score");
			property.data_type = "single_select";
			const score = draft.forms[FORM].caseOperations
				?.find(({ uuid }) => uuid === LATER)
				?.writes?.find((write) => write.property === "score");
			if (!score) throw new Error("Missing score update");
			score.value = ifExpr(
				useResult,
				term(formField(result)),
				term(literal("blue")),
			);
		});
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		const read = await readBack(doc);
		if (read.kind !== "read") throw new Error(JSON.stringify(read.findings));
		expect(read.defects).toEqual([]);
		expect(read.draft.doc.fields[result]).toMatchObject({ calculate });
		expect(
			effectiveCaseTypes(read.draft.doc)
				.find(({ name }) => name === "patient")
				?.properties.find(({ name }) => name === "score")?.data_type,
		).toBe("single_select");
	});

	async function readScores(doc: BlueprintDoc, previous?: BlueprintDoc) {
		// A first reading keeps the identities but has no previous catalog.
		const known = previous ?? doc;
		const reading = readHqApp(
			await inputFor(exportedBody(doc), {
				resolver: matchingResolver(
					known.appId,
					externalIdentityMap(known, DERIVED_WIRE_IDENTITY),
				),
				...(previous && { held: heldAppOf(previous) }),
			}),
		);
		if (reading.kind !== "read")
			throw new Error(JSON.stringify(reading.findings));
		expect(reading.defects).toEqual([]);
		const read = reading.draft.doc;
		const patient = effectiveCaseTypes(read).find(
			({ name }) => name === "patient",
		);
		const property = (name: string) =>
			patient?.properties.find((one) => one.name === name);
		expect(property("score")).toMatchObject({
			label: proseText("score"),
			data_type: "text",
		});
		expect(property("count")?.data_type).toBe("int");
		expect(read.fields[entered]).toMatchObject({
			kind: "int",
			label: proseText("Score"),
		});
		expect(read.forms[entry].caseOperations?.[0]).toMatchObject({
			uuid: OWN,
			action: "own",
			writes: [entryWrite],
		});
		expect(read.fields[result]).toMatchObject({ calculate });
		expect(
			read.forms[FORM].caseOperations?.find((op) => op.action === "update"),
		).toMatchObject({
			uuid: LATER,
			placement: { kind: "save-to-case" },
			writes,
		});
		return read;
	}

	it.each(["number", "calculation"] as const)(
		"reads every result of the conditional write with the %s form first",
		async (first) => {
			await readScores(scores(first));
		},
	);

	it.each(["number", "calculation"] as const)(
		"reads HQ changes to score alone with the %s form first",
		async (first) => {
			const changed = scores(first);
			// HQ changed only the Hidden Value. The same two writes previously
			// saved whole numbers, and count still fits its declaration.
			const previous = produce(changed, (draft) => {
				const hidden = draft.fields[result];
				if (hidden.kind !== "hidden")
					throw new Error("Expected a Hidden Value.");
				hidden.calculate = term(literal(7));
				for (const property of draft.caseTypes?.[0].properties ?? [])
					property.data_type = "int";
			});
			expect(runValidation(previous, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
			const held = heldAppOf(previous).caseTypes;
			expect(held.declaredTypeOf("patient", "score")).toBe("int");
			expect(held.declaredTypeOf("patient", "count")).toBe("int");
			const read = await readScores(changed, previous);
			// Dropping every declaration would infer count as int too.
			const kept = heldAppOf(read).caseTypes;
			expect(kept.declaredTypeOf("patient", "count")).toBe("int");
			const reread = await readScores(read, read);
			expect(plainCatalog(reread.caseTypes)).toEqual(
				plainCatalog(read.caseTypes),
			);
		},
	);

	it("refuses the conditional text result on a declared whole number", () => {
		expect(
			runValidation(scores("number", "int"), LOOKUP_CONTEXT_UNAVAILABLE),
		).toContainEqual(
			expect.objectContaining({
				code: "CASE_OPERATION_EXPRESSION_TYPE",
				details: expect.objectContaining({ operationUuid: LATER }),
				message: expect.stringContaining(
					"'text', which cannot be stored as 'int'",
				),
			}),
		);
	});
});

describe("a change of the chosen case after a create that may name it as another type", () => {
	it.each(["keyed", "answer"] as const)(
		"holds the later update with both types after a create whose id is %s",
		(target) => {
			const doc = app([own, create(target), later()]);
			expect(findings(doc)).toEqual([]);
			const entry = met(doc).get(LATER);
			expect(entry?.changes).toEqual([CREATE]);
			expect([...(entry?.types ?? [])].sort()).toEqual(["patient", "visit"]);
		},
	);

	it("names the create and the type it may meet in the later change's builder note", () => {
		const note = caseChangeOrderNotes(
			app([own, create("keyed"), later()]),
			FORM,
		).get(LATER);
		expect(note?.kind).toBe("another-type");
		expect(note?.text).toContain("“mk” may give this case the type “visit”");
		expect(
			caseChangeOrderNotes(app([own, create("fresh"), later()]), FORM).get(
				LATER,
			),
		).toBeUndefined();
	});

	it("meets no other type after a create under a fresh id, or on a branch the create never runs", () => {
		expect(met(app([own, create("fresh"), later()])).size).toBe(0);
		const yes = eq(answer, literal("yes"));
		const no = eq(answer, literal("no"));
		const guarded = app([
			own,
			{ ...create("keyed"), condition: yes } as CaseOperation,
			later({ condition: no }),
		]);
		expect(findings(guarded)).toEqual([]);
		expect(met(guarded).size).toBe(0);
	});

	it.each(["int", "decimal"] as const)(
		"holds a text write to a property the other type declares as %s",
		(dataType) => {
			const doc = app([own, create("keyed"), later()], { data_type: dataType });
			expect(findings(doc)).toEqual([]);
		},
	);

	it.each([
		["a date", { data_type: "date" }],
		[
			"a choice",
			{
				data_type: "single_select",
				options: [{ value: "done", label: "Done" }],
			},
		],
	] as const)(
		"refuses a write to a property the other type declares as %s",
		(_, declared) => {
			const doc = app([own, create("keyed"), later()], declared);
			expect(findings(doc)).toEqual([
				{ code: "CASE_OPERATION_TARGET_TYPE_MISMATCH", reason: "type-change" },
			]);
		},
	);

	it("still refuses a link to the chosen case after the create", () => {
		const linker = {
			uuid: testUuid("type-met-linker") as Uuid,
			id: "linker",
			action: "create",
			caseType: "patient",
			name: answer,
			target: { kind: "new" },
			links: [
				{
					identifier: "parent",
					relationship: "child",
					targetType: "patient",
					target: { kind: "session" },
				},
			],
		} as CaseOperation;
		expect(findings(app([own, create("keyed"), linker]))).toEqual([
			{ code: "CASE_OPERATION_TARGET_TYPE_MISMATCH", reason: "type-change" },
		]);
	});

	it("names the met change and the own change not yet where the types hold the property as text and a number", async () => {
		const doc = app([own, create("keyed"), later()], { data_type: "int" });
		expect(findings(doc)).toEqual([]);
		expect(unlike(doc)).toEqual([OWN, LATER].sort());
		expect(unlike(app([own, create("keyed"), later()], null))).toEqual([]);
		expect(unlike(app([own, create("keyed"), later()], {}))).toEqual([]);
		// A reading learns the other type's number from the answer the create
		// saves there, and names the form not yet held.
		const counted = app(
			[
				own,
				{
					...create("keyed"),
					writes: [{ property: "outcome", value: term(formField(COUNT)) }],
				} as CaseOperation,
				later(),
			],
			{ data_type: "int" },
		);
		expect(findings(counted)).toEqual([]);
		expect(await notYet(counted)).toEqual([UNLIKE]);
	});

	it.each([
		["the same kind", {}],
		["text on one type only", null],
	] as const)(
		"reads both blocks back under the held entry where the types hold the property as %s",
		async (_, declared) => {
			const doc = app([own, create("keyed"), later()], declared);
			const outcome = await readBack(doc);
			if (outcome.kind !== "read")
				throw new Error(JSON.stringify(outcome.findings));
			expect(outcome.defects).toEqual([]);
			const read = outcome.draft.doc.forms[FORM].caseOperations ?? [];
			expect(
				read.map((one) => [
					one.action,
					one.action === "own" ? "own" : one.caseType,
				]),
			).toEqual([
				["own", "own"],
				["create", "visit"],
				["update", "patient"],
			]);
			const records = [...outcome.claims.records()];
			expect(records).toContainEqual(
				expect.objectContaining({ entry: MET, standing: "held" }),
			);
			expect(records.map((one) => one.entry)).not.toContain(TYPE_CHANGE);
		},
	);

	// A conditional retype leaves the case under either type, so its writes
	// must fit both (`validateCaseOperations`' widening to the incoming
	// types). A type that declares the property nowhere takes the write's
	// own declaration in the catalog
	// (`caseOperationMutations.ts::caseOperationCatalogMutations`), and the
	// whole gate admits it. A type that declares it a number beside one that
	// holds it as text keeps the block's text answer as written, as a later
	// change's (`caseTypeFormula.ts::textHeldBesideNumber`); see the
	// same-block note below.
	function retyped(declared: Parameters<typeof app>[1]) {
		const base = app([own], declared);
		const retyping = later({
			retype: "visit",
			retypeCondition: eq(answer, literal("retype")),
		});
		const doc = appliedBatch(
			base,
			addCaseOperationAfterMutations(base, FORM, retyping),
		).doc;
		return { doc, retyping };
	}

	it("holds a text write beside a conditional retype to a type that declares the property nowhere", async () => {
		const { doc, retyping } = retyped(null);
		expect(
			runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE).map(({ code }) => code),
		).toEqual([]);
		expect(
			doc.caseTypes?.map((type) => [
				type.name,
				type.properties.find(({ name }) => name === "outcome")?.data_type ??
					"text",
			]),
		).toEqual([
			["patient", "text"],
			["visit", "text"],
		]);
		const outcome = await readBack(doc);
		if (outcome.kind !== "read")
			throw new Error(JSON.stringify(outcome.findings));
		expect(outcome.defects).toEqual([]);
		expect(
			outcome.draft.doc.forms[FORM].caseOperations?.find(
				(one) => one.action === "update",
			),
		).toMatchObject({
			retype: "visit",
			retypeCondition: retyping.retypeCondition,
			writes: retyping.writes,
		});
	});

	it("holds a text write beside a conditional retype to a type that declares the property a number, and names it not yet", () => {
		const { doc, retyping } = retyped({ data_type: "int" });
		expect(
			runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE).map(({ code }) => code),
		).toEqual([]);
		expect(unlike(doc)).toEqual([retyping.uuid]);
	});

	// The block is named only where its write stands by the hold: a text
	// value a numeric declaration would refuse. A calculated number fits both
	// types without it, and the block stays held where it was.
	it.each([
		["a text literal", term(literal("blue")), true],
		["a joined text", concat(answer, term(literal("!"))), true],
		[
			"a calculated number",
			arith("+", term(formField(COUNT)), term(literal(1))),
			false,
		],
		["a number answer", term(formField(COUNT)), false],
	] as const)(
		"names a conditional retype block writing %s only where it stands by the hold",
		(_, value, named) => {
			const base = app([own], { data_type: "int" });
			const retyping = later({
				retype: "visit",
				retypeCondition: eq(answer, literal("retype")),
				writes: [{ property: "outcome", value }],
			});
			const doc = appliedBatch(
				base,
				addCaseOperationAfterMutations(base, FORM, retyping),
			).doc;
			expect(
				runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE).map(({ code }) => code),
			).toEqual([]);
			expect(unlike(doc)).toEqual(named ? [retyping.uuid] : []);
		},
	);

	// A reading that learns the new type's number from a number question,
	// where the original type holds the property as text, reads a block whose
	// own write is a calculated number back as held, as before the hold.
	it("reads a conditional retype's calculated number back as held beside a type that holds the property as text", async () => {
		const counted = later({
			retype: "visit",
			retypeCondition: eq(answer, literal("retype")),
			writes: [
				{
					property: "outcome",
					value: arith("+", term(formField(COUNT)), term(literal(1))),
				},
			],
		});
		const fresh = {
			uuid: testUuid("type-met-counted-fresh") as Uuid,
			id: "fresh",
			action: "create",
			caseType: "visit",
			name: answer,
			target: { kind: "new" },
			writes: [{ property: "outcome", value: term(formField(COUNT)) }],
		} as CaseOperation;
		const doc = app([own, counted, fresh], null);
		const outcome = await readBack(doc);
		if (outcome.kind !== "read")
			throw new Error(JSON.stringify(outcome.findings));
		expect(
			effectiveCaseTypes(outcome.draft.doc)
				.find(({ name }) => name === "visit")
				?.properties.find(({ name }) => name === "outcome")?.data_type,
		).toBe("int");
		expect([...outcome.claims.records()].map((one) => one.entry)).not.toContain(
			UNLIKE,
		);
	});

	it("explains in the change's builder note that its text stays as written where the new type keeps the property a number", () => {
		const { doc, retyping } = retyped({ data_type: "int" });
		expect(caseChangeOrderNotes(doc, FORM).get(retyping.uuid)).toEqual({
			kind: "another-type",
			text: "This change may leave the case as “patient” or “visit”. “visit” keeps “outcome” as a number, so text this change saves there stays as written on the worker’s device and in CommCare HQ, and reads as no number while the case has that type.",
		});
		expect(
			caseChangeOrderNotes(retyped(null).doc, FORM).get(retyping.uuid),
		).toBeUndefined();
		const counted = produce(doc, (draft) => {
			const block = draft.forms[FORM].caseOperations?.find(
				(one) => one.uuid === retyping.uuid,
			);
			if (block?.writes === undefined) throw new Error("No retyping block.");
			block.writes[0].value = term(formField(COUNT));
		});
		// A number answer needs no hold: the block shows only the order note
		// its value differing from the own change's gives it.
		expect(caseChangeOrderNotes(counted, FORM).get(retyping.uuid)?.kind).toBe(
			"same-order",
		);
	});

	it("reads a conditional retype's text write back not yet where the new type declares the property a number", async () => {
		const { doc } = retyped({ data_type: "int" });
		expect(await notYet(doc)).toEqual([UNLIKE]);
	});

	it("still refuses a text write beside a conditional retype to a type that declares the property a date", () => {
		const { doc } = retyped({ data_type: "date" });
		expect(
			runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE).map(({ code }) => code),
		).toEqual(["FIELD_KIND_PROPERTY_TYPE_MISMATCH"]);
	});

	// Case Management's change of the form's own case after a keyed create of
	// another type that may name the chosen case: the gate admits it
	// whatever kind the other type holds the property as. The reading holds
	// it under Case Management's own rows where the other type declares the
	// property alike or nowhere, which both platforms walk, and names it not
	// yet where the other type declares it as another kind.
	it.each([
		["text", {}],
		["nothing", null],
	] as const)(
		"reads the own change after a keyed create that holds the property as %s",
		async (_, declared) => {
			const doc = app([own, create("keyed")], declared);
			expect(findings(doc)).toEqual([]);
			expect(met(doc).size).toBe(0);
			const outcome = await readBack(doc);
			if (outcome.kind !== "read")
				throw new Error(JSON.stringify(outcome.findings));
			const entries = [...outcome.claims.records()].map((one) => one.entry);
			expect(entries).not.toContain(MET);
			expect(entries).not.toContain(TYPE_CHANGE);
			expect(entries).not.toContain(UNLIKE);
		},
	);

	it.each([
		["a number", { data_type: "int" }],
		["a date", { data_type: "date" }],
	] as const)(
		"admits the own change after a keyed create that holds the property as %s, and names it not yet",
		(_, declared) => {
			const doc = app([own, create("keyed")], declared);
			expect(findings(doc)).toEqual([]);
			expect(unlike(doc)).toEqual([OWN]);
		},
	);
});

describe("selected case opening date claims", () => {
	const condition = eq(answer, literal("change"));
	const change = { retype: "visit" };
	const restore = { retype: "patient" };
	const unknown = { retypeExpression: answer };
	const createAt = (expr: Expression): CaseOperation =>
		({
			...create("fresh"),
			target: { kind: "new", expr },
		}) as CaseOperation;
	const authored = createAt(term(literal("existing-visit")));
	const selected = createAt(
		term({
			kind: "session-datum",
			datum: { kind: "selected-case", module: MODULE },
		}),
	);
	const rename = later({ rename: answer, writes: [] });
	const opening = (id: string, field: Uuid) =>
		later({
			uuid: testUuid(id),
			id,
			writes: [
				{
					property: "date_opened",
					reservedName: true,
					value: term(formField(field)),
				},
			],
		});

	it.each([
		["unchanged", [], true],
		["fresh create", [create("fresh")], true],
		["keyed create", [create("keyed")], false],
		["authored ID", [authored], false],
		["selected ID", [selected], false],
		["restored after an authored ID", [authored, restore], true],
		["rename guard restores the menu type", [selected, rename], true],
		[
			"rename guard may change the selected case",
			[
				later({
					rename: answer,
					writes: [],
					target: { kind: "expression", expr: term(formField(KEY)) },
					placement: {
						kind: "save-to-case",
						path: ["nova_operations", "later"],
						fixedRetypeGuardType: "visit",
					},
				}),
			],
			false,
		],
		[
			"restored through the selected create",
			[
				selected,
				{
					...restore,
					caseType: "visit",
					target: { kind: "op", opUuid: CREATE },
				},
			],
			true,
		],
		["possible retype", [{ ...change, retypeCondition: condition }], false],
		["unknown type", [unknown], false],
		["restored", [change, restore], true],
		["restored after an unknown type", [unknown, restore], true],
		[
			"possible restore",
			[change, { ...restore, retypeCondition: condition }],
			false,
		],
	] as const)(
		"claims both updates and pairs only writes known to reach the menu type (%s)",
		async (_, changes, paired) => {
			const blocks = changes.map((fields, index) => {
				if ("action" in fields) return fields;
				const id = `change_${index}`;
				return later({
					uuid: testUuid(id),
					id,
					writes: [],
					placement: {
						kind: "save-to-case",
						path: ["nova_operations", id],
						noRetypeKeyGuard: true,
					},
					...fields,
				});
			});
			const doc = app([
				own,
				opening("by_note", NOTE),
				...blocks,
				opening("by_count", COUNT),
			]);
			await expectOpeningClaims(doc, paired);
		},
	);

	it.each([true, false])(
		"accounts for a conditional group with a restoring guard (%s)",
		async (restored) => {
			const changes = restored ? [selected, rename] : [selected];
			const note = opening("by_note", NOTE);
			const count = opening("by_count", COUNT);
			const base = app([own, note, ...changes, count]);
			const doc = editDoc(base, (draft) => {
				const place = (parent: Uuid, op: CaseOperation) =>
					addFixtureField(draft, parent, {
						kind: "case_change",
						id: op.id,
						uuid: testUuid(`place-${op.id}`),
						operationUuid: op.uuid,
					});
				const group = testUuid("conditional-changes");
				place(FORM, note);
				addFixtureField(draft, FORM, {
					kind: "group",
					id: "changes",
					uuid: group,
					relevant: condition,
				});
				for (const op of changes) place(group, op);
				place(FORM, count);
			});
			await expectOpeningClaims(doc, restored);
		},
	);

	it.each(["relative", "current"] as const)(
		"binds a %s opening day beside an absolute text answer to the selected case",
		async (spelling) => {
			const doc = app([
				own,
				opening("by_note", NOTE),
				opening("by_count", COUNT),
			]);
			const start = spelling === "current" ? "current()/" : "";
			const calculate = `calculate="${start}../../../../../count"`;
			const body = exportedBody(doc, {
				xml: (xml) => {
					expect(xml).toContain('calculate="/data/count"');
					return xml.replace('calculate="/data/count"', calculate);
				},
			});
			const outcome = await expectOpeningClaims(doc, true, body);
			if (outcome.kind !== "read")
				throw new Error(JSON.stringify(outcome.findings));
			const read = outcome.draft.doc;
			const changes = Object.values(read.forms).flatMap(
				(form) => form.caseOperations ?? [],
			);
			for (const id of ["count", "note"]) {
				const field = Object.values(read.fields).find((item) => item.id === id);
				if (!field) throw new Error(`Missing ${id} answer`);
				const change = changes.find((item) => item.id === `by_${id}`);
				expect(change).toMatchObject({
					action: "update",
					target: { kind: "session" },
				});
				expect(change?.writes).toEqual([
					{
						property: "date_opened",
						reservedName: true,
						value:
							id === "count"
								? term({ kind: "field", uuid: field.uuid, spelling })
								: term(formField(field.uuid)),
					},
				]);
			}
			const published = exportedBody(read);
			const [xml] = Object.values(
				published._attachments as Record<string, string>,
			);
			expect(xml).toContain(calculate);
			const back = await expectOpeningClaims(read, true, published);
			expect(back.kind).toBe("read");
		},
	);

	it.each([1, 2, null])(
		"pairs a repeated answer only when it can supply at most one opening day (count %s)",
		async (count) => {
			const base = app([
				own,
				opening("by_note", NOTE),
				opening("by_count", COUNT),
			]);
			const doc = editDoc(base, (draft) => {
				const rows = testUuid("opening-rows");
				addFixtureField(draft, FORM, {
					kind: "repeat",
					id: "rows",
					uuid: rows,
					...(count === null
						? { repeat_mode: "user_controlled" as const }
						: {
								repeat_mode: "count_bound" as const,
								repeat_count: term(literal(count)),
							}),
				});
				draft.fieldOrder[FORM] = draft.fieldOrder[FORM].filter(
					(id) => id !== COUNT,
				);
				draft.fieldParent[COUNT] = rows;
				draft.fieldOrder[rows] = [COUNT];
			});
			if (count !== 1) {
				const result = readHqApp(await inputFor(exportedBody(doc)), {
					claims: "full",
				});
				if (result.kind !== "account")
					throw new Error("The opening day can read several answers.");
				expect(result.defects).toEqual([]);
				expect(result.findings.map((one) => one.code)).toContain(
					"questions/savetocase-expressions-outside-nova-s-typed-vocabularies-case-id",
				);
				const entries = [...result.claims.records()].map((row) => row.entry);
				expect(entries).not.toContain(
					"forms-and-case-writes/any-other-mixed-writer-pair",
				);
				return;
			}
			const result = await expectOpeningClaims(doc, true);
			if (result.kind !== "read")
				throw new Error(JSON.stringify(result.findings));
			const published = exportedBody(result.draft.doc);
			const [xml] = Object.values(
				published._attachments as Record<string, string>,
			);
			expect(xml).toContain('calculate="/data/rows/count"');
			const back = await expectOpeningClaims(result.draft.doc, true, published);
			expect(back.kind).toBe("read");
		},
	);

	it("keeps an Android app answer without claiming a free text opening date", async () => {
		const doc = produce(
			app([own, opening("by_note", NOTE), opening("by_count", COUNT)]),
			(draft) => {
				draft.appSettings.runsOnlyOn = "android";
				const note = draft.fields[NOTE];
				if (note.kind !== "text") throw new Error("Expected a text question");
				note.androidApp = {
					kind: "open-app",
					action: "org.example.SCAN",
					send: [],
					receive: [],
				};
			},
		);
		const outcome = await expectOpeningClaims(doc, false);
		if (outcome.kind !== "read")
			throw new Error(JSON.stringify(outcome.findings));
		expect(
			Object.values(outcome.draft.doc.fields).find(
				(field) => field.id === "note",
			),
		).toMatchObject({
			kind: "text",
			androidApp: { kind: "open-app", action: "org.example.SCAN" },
		});
	});

	it("refuses current() on an unplaced answer or a separate write condition", () => {
		const current = term({ kind: "field", uuid: NOTE, spelling: "current" });
		for (const update of [
			later({ writes: [{ property: "outcome", value: current }] }),
			later({
				placement: { kind: "save-to-case", path: ["nova_operations", "later"] },
				writes: [
					{
						property: "outcome",
						value: answer,
						condition: eq(current, literal("yes")),
					},
				],
			}),
		]) {
			const doc = app([own, update]);
			expect(validateCaseOperations(doc, FORM, MODULE)).toContainEqual(
				expect.objectContaining({
					code: "CASE_OPERATION_EXPRESSION_TYPE",
					details: expect.objectContaining({
						operationUuid: LATER,
						checkCode: "arm-unavailable",
						checkReason: "field",
					}),
				}),
			);
		}
	});

	async function expectOpeningClaims(
		doc: BlueprintDoc,
		paired: boolean,
		body = exportedBody(doc),
	) {
		const outcome = readHqApp(await inputFor(body), {
			claims: "full",
		});
		expect(outcome.defects).toEqual([]);
		const roles = [...outcome.claims.records()].filter(
			(row) =>
				row.key === "vellum-markup:model/instance//*@vellum:role" &&
				row.standing === "held",
		);
		const mixed = "forms-and-case-writes/any-other-mixed-writer-pair";
		const update = "questions/savetocase-update-case-id-xpath";
		const writers = ["by_note", "by_count"].map((id) => {
			const sites = roles.filter(
				(row) =>
					row.where.endsWith(`${id}[1]/@vellum:role`) && row.entry === update,
			);
			expect(sites).toHaveLength(1);
			return sites[0].where;
		});
		expect(
			roles
				.filter((row) => row.entry === mixed)
				.map((row) => row.where)
				.sort(),
		).toEqual(paired ? writers.sort() : []);
		return outcome;
	}
});

// The gate types a change by every type its case may hold there
// (`validateCaseOperations`, `writesFitCaseTypes` with `possibleTypes`) for
// more than the met types above: a later change of a case an earlier
// conditional type change of the form may have retyped, and a change whose
// own type change chooses between several types. Each is a change of a case
// that may hold either type when it runs, which a device and HQ's server
// write as written whatever the type (Core's `CaseXmlParser.updateCase`,
// HQ's `_apply_update_action`), so the 2026-12-08 retype ruling holds its
// text beside a number and a type that declares the property nowhere takes
// the write's declaration.
describe("a change of a case that may hold several types, beyond the met types", () => {
	const AFTER = testUuid("type-met-after") as Uuid;
	const after = {
		uuid: AFTER,
		id: "after",
		action: "update",
		caseType: "patient",
		target: { kind: "session" },
		writes: [{ property: "outcome", value: answer }],
	} as CaseOperation;
	const conditional = later({
		retype: "visit",
		retypeCondition: eq(answer, literal("retype")),
		writes: [],
	});
	const chosen = later({
		retypeExpression: ifExpr(
			eq(answer, literal("visit")),
			term(literal("visit")),
			term(literal("patient")),
		),
	});

	function types(doc: BlueprintDoc, uuid: Uuid) {
		return [
			...(analyzeCaseOperationTargetOrder(
				doc,
				FORM,
				doc.forms[FORM].caseOperations ?? [],
			).directTargetTypes.get(uuid) ?? []),
		].sort();
	}

	it.each([
		["declares the property nowhere", null],
		["declares it as text", {}],
		["declares it as a number", { data_type: "int" }],
	] as const)(
		"holds a later update after a conditional type change where the other type %s",
		(_, declared) => {
			const doc = app([own, conditional, after], declared);
			expect(met(doc).get(AFTER)).toBeUndefined();
			expect(types(doc, AFTER)).toEqual(["patient", "visit"]);
			expect(findings(doc)).toEqual([]);
			// Only where both types declare the property alike does the strict
			// check pass; otherwise the gate holds the write by its several
			// types, which no walk shows, and a reading names it not yet.
			expect(unlike(doc)).toEqual(
				declared !== null && !("data_type" in declared) ? [] : [AFTER],
			);
		},
	);

	// A reading learns the other type's number from the answer the type
	// change saves there, and names the later update not yet held.
	it("names the later update after a conditional type change not yet where the other type declares the property a number", async () => {
		const counted = later({
			retype: "visit",
			retypeCondition: eq(answer, literal("retype")),
			writes: [{ property: "outcome", value: term(formField(COUNT)) }],
		});
		const doc = app([own, counted, after], { data_type: "int" });
		expect(findings(doc)).toEqual([]);
		expect(unlike(doc)).toContain(AFTER);
		expect(await notYet(doc)).toEqual([UNLIKE]);
	});

	// A create whose type a condition chooses, then an update of the case it
	// makes: the update reaches either type.
	const chosenCreate = {
		uuid: CREATE,
		id: "mk",
		action: "create",
		caseType: "patient",
		name: answer,
		target: { kind: "new" },
		typeChoice: { condition: eq(answer, literal("visit")), otherwise: "visit" },
	} as CaseOperation;
	const afterCreate = {
		...after,
		target: { kind: "op", opUuid: CREATE },
	} as CaseOperation;

	it.each([
		["declares the property nowhere", null, [AFTER]],
		["declares it as text", {}, []],
		["declares it as a number", { data_type: "int" }, [AFTER]],
	] as const)(
		"holds an update of a create whose type a condition chooses, where the other type %s",
		(_, declared, named) => {
			const doc = app([own, chosenCreate, afterCreate], declared);
			expect(met(doc).get(AFTER)).toBeUndefined();
			expect(types(doc, AFTER)).toEqual(["patient", "visit"]);
			expect(findings(doc)).toEqual([]);
			expect(unlike(doc)).toEqual(named);
		},
	);

	// A menu whose list offers a second type: the chosen case may be either.
	function severalSessionTypes(declared: Parameters<typeof app>[1]) {
		return produce(app([own, after], declared), (draft) => {
			const config = draft.modules[MODULE].caseListConfig;
			if (config === undefined) throw new Error("The menu has no case list.");
			config.additionalCaseTypes = ["visit"];
		});
	}

	it.each([
		["declares the property nowhere", null, [AFTER]],
		["declares it as text", {}, []],
		["declares it as a number", { data_type: "int" }, [AFTER]],
	] as const)(
		"holds an update of the chosen case of a menu that offers two types, where the other type %s",
		(_, declared, named) => {
			const doc = severalSessionTypes(declared);
			expect(types(doc, AFTER)).toEqual(["patient", "visit"]);
			expect(findings(doc)).toEqual([]);
			expect(unlike(doc)).toEqual(named);
		},
	);

	it("refuses a later update after a conditional type change where the other type declares the property as a date", () => {
		const doc = app([own, conditional, after], { data_type: "date" });
		expect(findings(doc)).toEqual([
			{ code: "CASE_OPERATION_TARGET_TYPE_MISMATCH", reason: "type-change" },
		]);
	});

	// A block's own writes beside its own type change are typed by the field's
	// own rule and the retype rows, not by the several-type mode: a type that
	// declares the property nowhere takes the write, and nothing here names it.
	it("holds an update whose type change chooses between two types where the other type declares the property nowhere", () => {
		const doc = app([own, chosen], null);
		expect(met(doc).get(LATER)).toBeUndefined();
		expect(findings(doc)).toEqual([]);
		expect(unlike(doc)).toEqual([]);
	});

	// A text write in the same block as a type change that may leave the
	// case under a type declaring the property a number, beside one that
	// holds it as text, is held as the 2026-12-08 retype ruling holds a later
	// change's (decided 2026-12-10): the operation's own expression check
	// (`CASE_OPERATION_EXPRESSION_TYPE`) and the field's rule for the
	// conditional spelling (`FIELD_KIND_PROPERTY_TYPE_MISMATCH`, above) both
	// let its text through (`caseTypeFormula.ts::textHeldBesideNumber`), and
	// the gate names the block among the changes no walk shows.
	it("holds a text write whose type change may choose a type that declares the property a number, and names it not yet", async () => {
		const doc = app([own, chosen], { data_type: "int" });
		expect(findings(doc)).toEqual([]);
		expect(
			runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE).map(({ code }) => code),
		).toEqual([]);
		expect(unlike(doc)).toEqual([LATER]);
		// A reading declares a type a calculation names only where the app
		// holds that type elsewhere: here a create of a `visit` that writes
		// nothing to the property. The told number then stands beside the
		// block's text, and the reading names the block not yet.
		const visitMade = {
			uuid: testUuid("type-met-visit-made") as Uuid,
			id: "made",
			action: "create",
			caseType: "visit",
			name: answer,
			target: { kind: "new" },
		} as CaseOperation;
		const told = app([own, chosen, visitMade], { data_type: "int" });
		expect(unlike(told)).toEqual([LATER]);
		expect(await notYet(told)).toEqual([UNLIKE]);
	});

	it("names no block whose own write in a several-type type change is a number answer", () => {
		const counted = later({
			...chosen,
			writes: [{ property: "outcome", value: term(formField(COUNT)) }],
		});
		const doc = app([own, counted], { data_type: "int" });
		expect(findings(doc)).toEqual([]);
		expect(unlike(doc)).toEqual([]);
	});

	// A create whose own type a calculation or a condition chooses, writing
	// text to a property one type it may make declares a number beside one
	// that holds it as text: the same-block hold of 2026-12-10 holds it, as a
	// device and HQ's server save a create's text whatever type it makes
	// (Core's `CaseXmlParser.createCase` then `updateCase`, HQ's
	// `_apply_create_action` then `_apply_update_action`). An exhibit made in
	// CommCare HQ's editor walks that create on Core and HQ's server, open and
	// bounded calculations alike, retyped in the block or not
	// (`proof/editors/test_save_to_case_type_expression.py::
	// test_hq_applies_both_case_type_calculations_in_a_single_save_to_case_block`),
	// so a reading holds it whole (`caseOperations.ts::sameBlockTextWalked`).
	const calculating = {
		uuid: CREATE,
		id: "mk",
		action: "create",
		caseType: "",
		name: answer,
		target: { kind: "new" },
		typeExpression: ifExpr(
			eq(answer, literal("visit")),
			term(literal("visit")),
			term(literal("patient")),
		),
		writes: [{ property: "outcome", value: answer }],
	} as CaseOperation;
	const choosing = {
		...chosenCreate,
		writes: [{ property: "outcome", value: answer }],
	} as CaseOperation;
	const choosers = [
		["a calculation", calculating],
		["a condition", choosing],
	] as const;
	const fresh: CaseOperation = {
		uuid: testUuid("type-met-fresh"),
		id: "fresh",
		action: "create",
		caseType: "visit",
		name: answer,
		target: { kind: "new" },
		writes: [{ property: "outcome", value: term(formField(COUNT)) }],
	};

	it.each(choosers)(
		"keeps the declared number beside a text write whose create uses %s, in either order",
		async (_, create) => {
			for (const pair of [
				[create, fresh],
				[fresh, create],
			]) {
				const doc = app([own, ...pair], { data_type: "int" });
				expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
				const outcome = await readBack(doc);
				if (outcome.kind !== "read")
					throw new Error(JSON.stringify(outcome.findings));
				expect(outcome.defects).toEqual([]);
				const held = outcome.draft.doc;
				expect(
					held.caseTypes
						?.find(({ name }) => name === "visit")
						?.properties.find(({ name }) => name === "outcome")?.data_type,
				).toBe("int");
				expect(
					held.forms[FORM].caseOperations
						?.filter(({ action }) => action === "create")
						.map(({ writes }) => writes),
				).toEqual(pair.map(({ writes }) => writes));
				expect(unlike(held)).toEqual([]);
				expect(await readsWhole(held)).toEqual(pair.map(({ uuid }) => uuid));
			}
		},
	);

	function createFromDescription(first: string): CaseOperation {
		return {
			...calculating,
			typeExpression: ifExpr(
				eq(answer, literal(first)),
				term(literal(first)),
				term(literal(first === "visit" ? "patient" : "visit")),
			),
			writes: [{ property: "outcome", value: term(formField(DESCRIPTION)) }],
		} as CaseOperation;
	}

	it.each(["visit", "patient"])(
		"checks each branch of a reused Hidden Value when %s is the first type",
		(first) => {
			const calculate = ifExpr(
				eq(answer, literal("count")),
				term(formField(COUNT)),
				term(literal("blue")),
			);
			const dynamic = createFromDescription(first);
			const validate = (...changes: CaseOperation[]) =>
				runValidation(
					app(
						[own, ...changes],
						{ data_type: "int" },
						{ data_type: "text" },
						calculate,
					),
					LOOKUP_CONTEXT_UNAVAILABLE,
				);
			expect(validate(dynamic, fresh)).toEqual([]);
			const ordinary = { ...fresh, writes: dynamic.writes };
			expect(validate(dynamic, ordinary)).toContainEqual(
				expect.objectContaining({
					code: "CASE_OPERATION_EXPRESSION_TYPE",
					details: expect.objectContaining({ operationUuid: ordinary.uuid }),
					message: expect.stringContaining(
						"'text', which cannot be stored as 'int'",
					),
				}),
			);
			expect(validate(ordinary, dynamic)).toContainEqual(
				expect.objectContaining({ code: "HIDDEN_VALUE_WRITER_TYPE_MISMATCH" }),
			);
		},
	);

	it.each(["visit", "patient"])(
		"keeps the number beside a calculated text answer when %s is the first type",
		async (first) => {
			const description = concat(term(literal("x")), answer);
			const make = createFromDescription(first);
			const doc = app(
				[own, make, fresh],
				{ data_type: "int" },
				{ data_type: "text" },
				description,
			);
			expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
			const result = await readBack(doc);
			if (result.kind !== "read")
				throw new Error(JSON.stringify(result.findings));
			expect(result.defects).toEqual([]);
			const held = result.draft.doc;
			expect(
				held.caseTypes?.find(({ name }) => name === "visit")?.properties,
			).toContainEqual(
				expect.objectContaining({ name: "outcome", data_type: "int" }),
			);
			expect(held.fields[DESCRIPTION]).toMatchObject({
				calculate: concat(term(literal("x")), answer),
			});
			expect(await readsWhole(held)).toEqual([CREATE, fresh.uuid]);
			const plain = { ...fresh, writes: make.writes };
			const ordinary = app(
				[own, plain],
				{ data_type: "int" },
				{ data_type: "text" },
				description,
			);
			expect(
				runValidation(ordinary, LOOKUP_CONTEXT_UNAVAILABLE).map(
					({ code }) => code,
				),
			).toContain("HIDDEN_VALUE_WRITER_TYPE_MISMATCH");
			const shared = app(
				[own, make, plain],
				{ data_type: "int" },
				{ data_type: "text" },
				description,
			);
			expect(
				runValidation(shared, LOOKUP_CONTEXT_UNAVAILABLE).map(
					({ code }) => code,
				),
			).toContain("CASE_OPERATION_EXPRESSION_TYPE");
		},
	);

	// Only the first create can keep text beside a number. The next one
	// saves the very same Hidden Value to a separate property.
	function separateWrite(
		calculate: Expression,
		type: CasePropertyDataType | "date_opened",
	) {
		const property = type === "date_opened" ? type : "result";
		const plain = {
			...fresh,
			writes: [{ property, value: term(formField(DESCRIPTION)) }],
		};
		const doc = app(
			[own, createFromDescription("visit"), plain],
			{ data_type: "int" },
			{ data_type: "text" },
			calculate,
		);
		if (type === "date_opened") return doc;
		return produce(doc, (draft) => {
			const visit = draft.caseTypes?.find(({ name }) => name === "visit");
			if (!visit) throw new Error("Expected the visit case type.");
			visit.properties.push({
				name: property,
				label: proseText("Result"),
				data_type: type,
			});
		});
	}

	const mixed = ifExpr(
		eq(answer, literal("a")),
		term(literal(7)),
		term(literal("blue")),
	);
	const calculatedText = concat(term(literal("x")), answer);
	it.each([
		"int",
		"decimal",
		"date",
		"datetime",
		"time",
		"geopoint",
		"multi_select",
	] as const)("checks every result of a separate %s write", (type) => {
		for (const calculate of [calculatedText, mixed]) {
			const doc = separateWrite(calculate, type);
			expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toContainEqual(
				expect.objectContaining({
					code: "CASE_OPERATION_EXPRESSION_TYPE",
					details: expect.objectContaining({ operationUuid: fresh.uuid }),
					message: expect.stringContaining(
						`'text', which cannot be stored as '${type}'`,
					),
				}),
			);
		}
	});

	it("checks the whole answer for a separate single choice", () => {
		const validate = (calculate: Expression) =>
			runValidation(
				separateWrite(calculate, "single_select"),
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
		expect(validate(calculatedText)).toEqual([]);
		expect(validate(term(literal(7)))).toContainEqual(
			expect.objectContaining({
				code: "CASE_OPERATION_EXPRESSION_TYPE",
				details: expect.objectContaining({ operationUuid: fresh.uuid }),
			}),
		);
	});

	const yesNo = eq(answer, literal("blue"));
	const isoOr = (other: Expression) =>
		ifExpr(eq(answer, literal("x")), formatDate(today(), "%Y-%m-%d"), other);

	function nestedWrite(
		inner: Expression | undefined,
		type: CasePropertyDataType | "date_opened",
		source: "calculate" | "default_value" = "calculate",
	) {
		const uuid = testUuid("inner-result");
		const doc = separateWrite(isoOr(term(formField(uuid))), type);
		return produce(doc, (draft) => {
			addFixtureField(draft, FORM, {
				kind: "hidden",
				uuid,
				id: "inner_result",
				...(inner === undefined ? {} : { [source]: inner }),
			});
		});
	}

	function dayOrUntypedAnswer(type: "date" | "date_opened") {
		const previous = term({
			kind: "form-case",
			caseType: "patient",
			property: "previous",
		});
		return produce(nestedWrite(previous, type, "default_value"), (draft) => {
			const patient = draft.caseTypes?.find(({ name }) => name === "patient");
			if (!patient) throw new Error("Expected the patient case type.");
			patient.properties.push({
				name: "previous",
				label: proseText("Previous"),
			});
		});
	}

	it("checks untyped case text beside a formatted day", () => {
		expect(
			runValidation(dayOrUntypedAnswer("date"), LOOKUP_CONTEXT_UNAVAILABLE),
		).toContainEqual(
			expect.objectContaining({
				code: "CASE_OPERATION_EXPRESSION_TYPE",
				details: expect.objectContaining({ operationUuid: fresh.uuid }),
				message: expect.stringContaining(
					"'text', which cannot be stored as 'date'",
				),
			}),
		);
	});

	it.each(["date", "datetime", "time", "geopoint", "multi_select"] as const)(
		"checks a yes or no result and a copied result against %s",
		(type) => {
			for (const doc of [
				separateWrite(yesNo, type),
				separateWrite(isoOr(yesNo), type),
				nestedWrite(mixed, type),
				nestedWrite(mixed, type, "default_value"),
				nestedWrite(yesNo, type, "default_value"),
			])
				expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toContainEqual(
					expect.objectContaining({
						code: "CASE_OPERATION_EXPRESSION_TYPE",
						details: expect.objectContaining({ operationUuid: fresh.uuid }),
						message: expect.stringContaining(
							`'int', which cannot be stored as '${type}'`,
						),
					}),
				);
		},
	);

	it("keeps a submitted yes or no digit distinct from a single choice", () => {
		expect(
			runValidation(
				separateWrite(yesNo, "single_select"),
				LOOKUP_CONTEXT_UNAVAILABLE,
			),
		).toContainEqual(
			expect.objectContaining({
				code: "CASE_OPERATION_EXPRESSION_TYPE",
				details: expect.objectContaining({ operationUuid: fresh.uuid }),
				message: expect.stringContaining(
					"'int', which cannot be stored as 'single_select'",
				),
			}),
		);
	});

	it.each(["int", "decimal", "text"] as const)(
		"keeps the submitted yes or no digit on a %s property",
		(type) => {
			expect(
				runValidation(separateWrite(yesNo, type), LOOKUP_CONTEXT_UNAVAILABLE),
			).toEqual([]);
		},
	);

	it.each([
		["number or text", () => separateWrite(mixed, "date_opened")],
		["yes or no", () => separateWrite(yesNo, "date_opened")],
		["ISO day or yes or no", () => separateWrite(isoOr(yesNo), "date_opened")],
		["ISO day or copied answer", () => nestedWrite(mixed, "date_opened")],
		["ISO day or untyped case text", () => dayOrUntypedAnswer("date_opened")],
		[
			"ISO day or copied starting answer",
			() => nestedWrite(mixed, "date_opened", "default_value"),
		],
		[
			"ISO day or yes or no starting answer",
			() => nestedWrite(yesNo, "date_opened", "default_value"),
		],
	] as const)("keeps the opening day mark for %s", (_, build) => {
		const opening = build();
		expect(caseWriteMarkFlips(opening, FORM, () => true)).toEqual([
			{
				operation: fresh.uuid,
				key: { property: "date_opened" },
				held: true,
			},
		]);
		expect(runValidation(opening, LOOKUP_CONTEXT_UNAVAILABLE)).toContainEqual(
			expect.objectContaining({
				code: "CASE_OPERATION_EXPRESSION_TYPE",
				details: expect.objectContaining({ operationUuid: fresh.uuid }),
			}),
		);
		const marked = produce(opening, (draft) => {
			const write = draft.forms[FORM].caseOperations?.find(
				(op) => op.uuid === fresh.uuid,
			)?.writes?.[0];
			if (!write) throw new Error("Expected an opening day write.");
			write.reservedName = true;
		});
		expect(caseWriteMarkFlips(marked, FORM, () => true)).toEqual([]);
		expect(runValidation(marked, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	});

	it("accepts ISO days and blanks beside another date writer", () => {
		const day = isoOr(term(literal("")));
		for (const unmarked of [
			separateWrite(day, "date_opened"),
			nestedWrite(day, "date_opened"),
			nestedWrite(day, "date_opened", "default_value"),
			nestedWrite(undefined, "date_opened"),
		]) {
			expect(caseWriteMarkFlips(unmarked, FORM, () => true)).toEqual([]);
			expect(runValidation(unmarked, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		}
		const dates = produce(separateWrite(day, "date"), (draft) => {
			draft.forms[FORM].caseOperations?.push({
				...fresh,
				uuid: LATER,
				id: "observed",
				writes: [{ property: "result", value: today() }],
			});
		});
		expect(runValidation(dates, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	});

	it("joins a second mixed answer with an inferred date", () => {
		const built = produce(separateWrite(mixed, "date"), (draft) => {
			const visit = draft.caseTypes?.find(({ name }) => name === "visit");
			const result = visit?.properties.find(({ name }) => name === "result");
			if (!result) throw new Error("Expected a result property.");
			delete result.data_type;
			draft.forms[FORM].caseOperations?.push({
				...fresh,
				uuid: LATER,
				id: "observed",
				writes: [{ property: "result", value: today() }],
			});
		});
		expect(
			effectiveCaseTypes(built)
				.find(({ name }) => name === "visit")
				?.properties.find(({ name }) => name === "result")?.data_type,
		).toBe("text");
		expect(runValidation(built, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	});

	it("still refuses an ordinary text writer beside the declared number", () => {
		const text: CaseOperation = {
			...create("fresh"),
			writes: [{ property: "outcome", value: answer }],
		};
		const doc = app([own, fresh, text], { data_type: "int" });
		expect(
			runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE).map(({ code }) => code),
		).toContain("FIELD_KIND_PROPERTY_TYPE_MISMATCH");
	});

	it("still names the unwalked type change beside a number writer", async () => {
		const doc = app([own, chosen, fresh], { data_type: "int" });
		expect(await notYet(doc)).toEqual([UNLIKE]);
	});

	it.each(choosers)(
		"holds a text write of a create whose type %s chooses, where a type it may make declares the property a number, and reads it back whole",
		async (_, create) => {
			const doc = app([own, create], { data_type: "int" });
			expect(findings(doc)).toEqual([]);
			expect(
				runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE).map(({ code }) => code),
			).toEqual([]);
			expect(unlike(doc)).toEqual([]);
			expect(caseChangeOrderNotes(doc, FORM).get(CREATE)).toEqual({
				kind: "another-type",
				text: "This change may create the case as “patient” or “visit”. “visit” keeps “outcome” as a number, so text this change saves there stays as written on the worker’s device and in CommCare HQ, and reads as no number while the case has that type.",
			});
			expect(await readsWhole(doc)).toEqual([CREATE]);
		},
	);

	// The hold is as wide as the exhibit: a create under a condition of its
	// own, or whose text write has a condition of its own, has no walk, and a
	// reading names it not yet.
	it.each([
		[
			"under a condition of its own",
			{ ...calculating, condition: eq(answer, literal("go")) },
		],
		[
			"whose write has a condition of its own",
			{
				...calculating,
				writes: [
					{
						property: "outcome",
						value: answer,
						condition: eq(answer, literal("go")),
					},
				],
			},
		],
		[
			"whose type a condition chooses and whose write has a condition of its own",
			{
				...choosing,
				writes: [
					{
						property: "outcome",
						value: answer,
						condition: eq(answer, literal("go")),
					},
				],
			},
		],
	] as const)(
		"names a text write of a create %s, where a type it may make declares the property a number, not yet",
		async (_, create) => {
			const doc = app([own, create as CaseOperation], { data_type: "int" });
			expect(findings(doc)).toEqual([]);
			expect(unlike(doc)).toEqual([CREATE]);
			expect(await notYet(doc)).toEqual([UNLIKE]);
		},
	);

	it.each(choosers)(
		"names no create whose type %s chooses where its write is a number answer or the types hold the property alike",
		(_, create) => {
			const counted = {
				...create,
				writes: [{ property: "outcome", value: term(formField(COUNT)) }],
			} as CaseOperation;
			expect(findings(app([own, counted], { data_type: "int" }))).toEqual([]);
			expect(unlike(app([own, counted], { data_type: "int" }))).toEqual([]);
			expect(findings(app([own, create], {}))).toEqual([]);
			expect(unlike(app([own, create], {}))).toEqual([]);
			expect(
				caseChangeOrderNotes(app([own, create], {}), FORM).get(CREATE),
			).toBeUndefined();
		},
	);

	it.each([
		["a calculation", calculating, ["CASE_OPERATION_EXPRESSION_TYPE"]],
		["a condition", choosing, ["CASE_OPERATION_TYPE_CHOICE_INVALID"]],
	] as const)(
		"still refuses a text write of a create whose type %s chooses where a type it may make declares the property a date",
		(_, create, codes) => {
			expect(
				findings(app([own, create], { data_type: "date" })).map(
					({ code }) => code,
				),
			).toEqual(codes);
		},
	);

	// Its own type declaring the property a number and its other text holds
	// the same way: the number may be on either type.
	it.each(choosers)(
		"holds a text write of a create whose type %s chooses, where its own type declares the property a number and the other text, and reads it back whole",
		async (_, create) => {
			const doc = app([create], {}, { data_type: "int" });
			expect(findings(doc)).toEqual([]);
			expect(
				runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE).map(({ code }) => code),
			).toEqual([]);
			expect(unlike(doc)).toEqual([]);
			expect(await readsWhole(doc)).toEqual([CREATE]);
		},
	);

	// Text beside a number is held for a condition-chosen create only where
	// the document declares the property on both types
	// (`validateCreateTypeChoice`, `everyTypeDeclares`): its own type's
	// number beside a type that declares the property nowhere stays refused,
	// as it was before text beside a number was held, although the effective
	// catalog gives that type the write's own text.
	it("still refuses a text write of a create whose type a condition chooses, where its own type declares the property a number and the other declares it nowhere", () => {
		const doc = app([choosing], null, { data_type: "int" });
		expect(findings(doc).map(({ code }) => code)).toEqual([
			"CASE_OPERATION_TYPE_CHOICE_INVALID",
		]);
		expect(
			runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE).map(({ code }) => code),
		).toContain("CASE_OPERATION_TYPE_CHOICE_INVALID");
	});

	// Where its other type declares the property nowhere and its own declares
	// it as text, a condition-chosen create's write declares it there as it
	// does on its own type (`effectiveCaseTypes`), so the two hold it alike:
	// the gate admits it and names nothing, as it did before text beside a
	// number was held.
	it("holds a text write of a create whose type a condition chooses, where its other type declares the property nowhere, and names nothing", () => {
		const doc = app([own, choosing], null);
		expect(findings(doc)).toEqual([]);
		expect(
			runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE).map(({ code }) => code),
		).toEqual([]);
		expect(unlike(doc)).toEqual([]);
		expect(caseChangeOrderNotes(doc, FORM).get(CREATE)).toBeUndefined();
	});

	// A told case type only a calculation of a block names keeps its place
	// in the catalog a re-read gives, with the declarations the block's writes
	// give it, as the catalog Nova derives from the document keeps it
	// (`catalogAsRead`): what Nova writes, Nova reads.
	it.each([
		["a calculated type change", "nowhere", chosen, null],
		["a calculated type change", "as text", chosen, {}],
		[
			"a calculated type change that writes nothing",
			"as a number",
			later({ ...chosen, writes: [] }),
			{ data_type: "int" },
		],
		[
			"a conditional calculated type change",
			"as text",
			later({ ...chosen, retypeCondition: eq(answer, literal("retype")) }),
			{},
		],
		["a create whose type a calculation chooses", "as text", calculating, {}],
		["a create whose type a calculation chooses", "nowhere", calculating, null],
	] as const)(
		"keeps the told type only %s names, where it declares the property %s",
		async (_, __, block, declared) => {
			const doc = app([own, block as CaseOperation], declared);
			expect(findings(doc)).toEqual([]);
			const outcome = await readBack(doc);
			if (outcome.kind !== "read")
				throw new Error(JSON.stringify(outcome.findings));
			expect(
				(outcome.draft.doc.caseTypes ?? []).map(({ name }) => name).sort(),
			).toEqual(["patient", "visit"]);
			expect(plainCatalog(outcome.draft.doc.caseTypes)).toEqual(
				plainCatalog(catalogAsRead(doc)),
			);
		},
	);

	// A calculation that also names a type the document declares nowhere: the
	// gate counts that type among the block's several (it holds the property
	// nowhere), so a text write beside a told number is held, and the re-read
	// keeps the told number and names the block not yet, as the gate does.
	const ghostly = ifExpr(
		eq(answer, literal("visit")),
		term(literal("visit")),
		term(literal("ghost")),
	);
	it.each([
		[
			"a calculated type change",
			[own, later({ retypeExpression: ghostly })],
			LATER,
			{},
		],
		[
			"a conditional calculated type change from a type that declares it a number",
			[
				{ ...own, writes: [] },
				later({
					retypeExpression: ghostly,
					retypeCondition: eq(answer, literal("retype")),
				}),
			],
			LATER,
			{ data_type: "int" },
		],
	] as const)(
		"keeps the told number beside a text write of %s that may also make a type the document declares nowhere",
		async (_, operations, held, patientOutcome) => {
			const doc = app(
				operations as unknown as CaseOperation[],
				{ data_type: "int" },
				patientOutcome,
			);
			expect(findings(doc)).toEqual([]);
			expect(unlike(doc)).toEqual([held]);
			expect(await notYet(doc)).toEqual([UNLIKE]);
		},
	);

	// The create of those three is the walked shape: the re-read keeps the
	// told number and reads the create whole.
	it("keeps the told number beside a text write of a create whose type a calculation chooses that may also make a type the document declares nowhere, and reads it whole", async () => {
		const doc = app(
			[own, { ...calculating, typeExpression: ghostly } as CaseOperation],
			{ data_type: "int" },
		);
		expect(findings(doc)).toEqual([]);
		expect(unlike(doc)).toEqual([]);
		const outcome = await readBack(doc);
		if (outcome.kind !== "read")
			throw new Error(JSON.stringify(outcome.findings));
		expect(
			outcome.draft.doc.caseTypes
				?.find(({ name }) => name === "visit")
				?.properties.find(({ name }) => name === "outcome")?.data_type,
		).toBe("int");
	});

	it("still refuses a text write whose type change may choose a type that declares the property a date", () => {
		const doc = app([own, chosen], { data_type: "date" });
		expect(findings(doc).map(({ code }) => code)).toContain(
			"CASE_OPERATION_EXPRESSION_TYPE",
		);
	});

	// A reading relearns each property's type from its writers, and a text
	// answer the block saves joins any number writer of the same property as
	// text (`effectiveCaseTypes.ts`), so a reading meets no number beside the
	// block's text: it reads the block back as written, under types that
	// hold the property alike, and the gate admits what it reads
	// (`heldReading.ts`).
	it.each([
		["a calculated", "calculated"],
		["a conditional", "conditional"],
	] as const)(
		"reads %s type change's text write back as written beside a create that saves a number there",
		async (_, spelling) => {
			const block =
				spelling === "calculated"
					? chosen
					: later({
							retype: "visit",
							retypeCondition: eq(answer, literal("retype")),
						});
			const doc = app([own, block, fresh], {});
			expect(
				runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE).map(({ code }) => code),
			).toEqual([]);
			const outcome = await readBack(doc);
			if (outcome.kind !== "read")
				throw new Error(JSON.stringify(outcome.findings));
			const read = outcome.draft.doc.forms[FORM].caseOperations?.find(
				(one) => one.id === "later",
			);
			expect(read).toMatchObject({
				writes: block.writes,
				...(spelling === "calculated"
					? { retypeExpression: chosen.retypeExpression }
					: { retype: "visit", retypeCondition: block.retypeCondition }),
			});
			expect(
				changesHeldAcrossUnlikeDeclarations(outcome.draft.doc, FORM, MODULE)
					.size,
			).toBe(0);
			expect(
				[...outcome.claims.records()].map((one) => one.entry),
			).not.toContain(UNLIKE);
		},
	);
});
