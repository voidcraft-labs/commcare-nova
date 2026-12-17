import { produce } from "immer";
import { describe, expect, it, vi } from "vitest";
import { testMediaAssetId, testUuid } from "@/__tests__/helpers/uuid";
import {
	mutationCommitVerdict,
	mutationCommitVerdictWithPrevalidation,
} from "@/lib/doc/commitVerdicts";
import { planFieldCaseWrite } from "@/lib/doc/fieldCaseWriteMutations";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { applyMutations } from "@/lib/doc/mutations";
import type { Mutation } from "@/lib/doc/types";
import {
	type BlueprintDoc,
	blueprintDocSchema,
	type Field,
} from "@/lib/domain";
import {
	instanceReadsDoc,
	reads,
	searchResults,
	withCalculate,
} from "@/lib/domain/expression/__tests__/instanceReadsFixture";
import {
	count,
	eq,
	formField,
	literal,
	now,
	term,
	today,
} from "@/lib/domain/expression/builders";
import type { Expression } from "@/lib/domain/expression/types";
import { proseText } from "@/lib/domain/prose";
import { buildEngineInput } from "@/lib/preview/engine/engineInput";
import { FormEngine } from "@/lib/preview/engine/formEngine";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "../../../__tests__/docHelpers";
import { evaluateBoundary, evaluateCommit } from "../gate";
import { inspectSelectStartingValueRisks, runValidation } from "../runner";

function valid(doc: BlueprintDoc): BlueprintDoc {
	blueprintDocSchema.parse(toPersistableDoc(doc));
	expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	return doc;
}

function fieldNamed(doc: BlueprintDoc, id: string): Field {
	const field = Object.values(doc.fields).find((field) => field.id === id);
	if (field === undefined) throw new Error(`Missing fixture field ${id}`);
	return field;
}

function codes(verdict: ReturnType<typeof evaluateCommit>) {
	if (verdict.ok) throw new Error("Expected the candidate to be refused");
	return verdict.findings.map(({ code }) => code);
}

// ── Fixtures ───────────────────────────────────────────────────────

/** Minimal valid doc: one registration module/form writing "patient". */
function minDoc(): BlueprintDoc {
	return valid(
		buildDoc({
			appName: "Test",
			modules: [
				{
					name: "Mod",
					caseType: "patient",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							name: "Form",
							type: "registration",
							fields: [
								f({
									kind: "text",
									id: "case_name",
									label: proseText("Name"),
									caseWrite: { caseType: "patient", property: "case_name" },
								}),
								// A second case-writing field, for a realistic registration
								// form (a name-only create is also valid — see form.ts).
								f({
									kind: "text",
									id: "village",
									label: proseText("Village"),
									caseWrite: { caseType: "patient", property: "village" },
								}),
							],
						},
					],
				},
			],
			caseTypes: [
				{
					name: "patient",
					properties: [
						{ name: "case_name", label: proseText("Name") },
						{ name: "village", label: proseText("Village") },
					],
				},
			],
		}),
	);
}

/** Two valid top-level modules; tests reparent the second under a form-less
 * case-list-only root so the gate sees the topology change atomically. */
function caseListRootDoc(childCaseType: string): BlueprintDoc {
	return valid(
		buildDoc({
			appName: "Nested case list",
			caseTypes: [
				{
					name: "household",
					properties: [{ name: "case_name", label: proseText("Name") }],
				},
				...(childCaseType === "household"
					? []
					: [
							{
								name: "visit",
								properties: [{ name: "case_name", label: proseText("Name") }],
							},
						]),
			],
			modules: [
				{
					name: "Households",
					caseType: "household",
					caseListMenuItem: {},
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [],
				},
				{
					name: "Visits",
					caseType: childCaseType,
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							name: "Visit",
							type: "followup",
							fields: [
								f({
									kind: "text",
									id: "notes",
									label: proseText("Notes"),
								}),
							],
						},
					],
				},
			],
		}),
	);
}

function peerWriters(
	property: string,
	kind: "int" | "single_select" = "int",
): BlueprintDoc {
	return valid(
		buildDoc({
			appName: "Peer writers",
			caseTypes: [
				{
					name: "patient",
					properties: [
						{ name: "case_name", label: proseText("Name") },
						{ name: property, label: proseText(property) },
					],
				},
			],
			modules: ["A", "B"].map((name) => ({
				name,
				caseType: "patient",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						name: "Visit",
						type: "followup",
						fields: [
							f({
								kind,
								id: property,
								caseWrite: { caseType: "patient", property },
								...(kind === "single_select" && {
									options: [
										{ value: "low", label: "Low" },
										{ value: "high", label: "High" },
									],
								}),
							}),
						],
					},
				],
			})),
		}),
	);
}

function apply(doc: BlueprintDoc, mutations: Mutation[]): BlueprintDoc {
	return produce(doc, (draft) => {
		applyMutations(draft, mutations);
	});
}

/** A bare survey form payload for addForm mutations. */
function surveyForm(uuid: string, name: string) {
	return { uuid: testUuid(uuid), id: uuid, name, type: "survey" as const };
}

function textField(
	uuid: string,
	id: string,
	extra?: Partial<Extract<Field, { kind: "text" }>>,
): Field {
	return {
		uuid: testUuid(uuid),
		kind: "text",
		id,
		label: proseText(id),
		...extra,
	};
}

/** Run the full pipeline: apply, then validate the complete candidate. */
function gateCommit(prevDoc: BlueprintDoc, mutations: Mutation[]) {
	const nextDoc = apply(prevDoc, mutations);
	blueprintDocSchema.parse(toPersistableDoc(nextDoc));
	return evaluateCommit({
		nextDoc,
		lookupContext: LOOKUP_CONTEXT_UNAVAILABLE,
	});
}

/** `minDoc()` plus one empty survey form with a known uuid. */
function docWithEmptyForm(formUuid = "form-e1"): BlueprintDoc {
	const base = minDoc();
	return apply(base, [
		{
			kind: "addForm",
			moduleUuid: base.moduleOrder[0],
			form: surveyForm(formUuid, `Empty ${formUuid}`),
		},
	]);
}

// ── evaluateCommit ─────────────────────────────────────────────────

describe("evaluateCommit", () => {
	it.each(["household", "visit"])(
		"opens a %s child under a form-less case-list root",
		(caseType) => {
			const doc = caseListRootDoc(caseType);
			const [rootUuid, childUuid] = doc.moduleOrder;
			if (rootUuid === undefined || childUuid === undefined) {
				throw new Error("missing nested-menu gate fixture modules");
			}
			expect(
				gateCommit(doc, [
					{
						kind: "moveModule",
						uuid: childUuid,
						parentModuleUuid: rootUuid,
						after: null,
					},
				]),
			).toMatchObject({ ok: true });
		},
	);

	it("a new EMPTY_FORM (completeness) is rejected — an entity lands complete or not at all", () => {
		const doc = minDoc();
		const verdict = gateCommit(doc, [
			{
				kind: "addForm",
				moduleUuid: doc.moduleOrder[0],
				form: surveyForm("form-new", "New"),
			},
		]);
		expect(codes(verdict)).toEqual(["EMPTY_FORM"]);
	});

	it("accepts a new form together with the question that makes it complete", () => {
		const doc = minDoc();
		expect(
			gateCommit(doc, [
				{
					kind: "addForm",
					moduleUuid: doc.moduleOrder[0],
					form: surveyForm("new", "Interview"),
				},
				{
					kind: "addField",
					parentUuid: testUuid("new"),
					field: textField("answer", "answer"),
				},
			]),
		).toEqual({ ok: true });
	});

	it("retains a shape backstop for a legacy hidden field carrying required", () => {
		const doc = buildDoc({
			appName: "Legacy",
			modules: [
				{
					name: "Survey",
					forms: [
						{
							name: "Interview",
							type: "survey",
							fields: [
								f({ kind: "text", id: "answer" }),
								f({
									kind: "hidden",
									id: "computed",
									calculate: "1",
									required: "true()",
								}),
							],
						},
					],
				},
			],
		});
		expect(blueprintDocSchema.safeParse(toPersistableDoc(doc)).success).toBe(
			false,
		);
		expect(
			codes(
				evaluateCommit({
					nextDoc: doc,
					lookupContext: LOOKUP_CONTEXT_UNAVAILABLE,
				}),
			),
		).toEqual(["REQUIRED_ON_HIDDEN"]);
	});

	it("admits a starting answer alongside a calculation and clearing either independently", () => {
		const doc = minDoc();
		const formUuid = doc.formOrder[doc.moduleOrder[0]][0];
		const hidden: Field = {
			uuid: testUuid("fld-hidden-both"),
			kind: "hidden",
			id: "computed",
			calculate: term(literal(1)),
			default_value: today(),
		};
		const both = apply(doc, [
			{ kind: "addField", parentUuid: formUuid, field: hidden },
		]);
		expect(blueprintDocSchema.safeParse(toPersistableDoc(both)).success).toBe(
			true,
		);
		expect(
			gateCommit(doc, [
				{ kind: "addField", parentUuid: formUuid, field: hidden },
			]),
		).toEqual({ ok: true });
		expect(
			gateCommit(both, [
				{
					kind: "updateField",
					uuid: hidden.uuid,
					targetKind: "hidden",
					patch: { default_value: null },
				},
			]),
		).toEqual({ ok: true });
	});

	it("a new INVALID_REF (soundness) is rejected", () => {
		const doc = minDoc();
		const fieldUuid = Object.values(doc.fields)[0].uuid;
		const verdict = gateCommit(doc, [
			{
				kind: "updateField",
				uuid: fieldUuid,
				targetKind: "text",
				patch: {
					relevant: eq(formField(testUuid("does-not-exist")), literal("x")),
				},
			},
		]);
		expect(codes(verdict)).toEqual(["INVALID_REF"]);
	});

	it("rejects an unrelated edit when the complete candidate remains invalid", () => {
		// The deliberately damaged candidate carries a bad reference in another form.
		const base = docWithEmptyForm("form-e1");
		const broken = apply(base, [
			{
				kind: "addField",
				parentUuid: testUuid("form-e1"),
				field: textField("fld-bad", "q1", {
					relevant: eq(formField(testUuid("missing")), literal("1")),
				}),
			},
		]);
		expect(
			runValidation(broken, LOOKUP_CONTEXT_UNAVAILABLE).length,
		).toBeGreaterThan(0);
		const caseNameField = fieldNamed(broken, "case_name");
		const verdict = gateCommit(broken, [
			{
				kind: "updateField",
				uuid: caseNameField.uuid,
				targetKind: "text",
				patch: { id: "case_name" },
			},
		]);
		expect(codes(verdict)).toEqual(["INVALID_REF"]);
	});

	it("fixing an error passes", () => {
		const broken = docWithEmptyForm("form-e1");
		const fix: Mutation[] = [
			{
				kind: "addField",
				parentUuid: testUuid("form-e1"),
				field: textField("fld-fill", "q1"),
			},
		];
		expect(gateCommit(broken, fix)).toEqual({ ok: true });
	});

	it("setAppName catches EMPTY_APP_NAME on the complete candidate", () => {
		const doc = minDoc();
		const mutations: Mutation[] = [{ kind: "setAppName", name: "" }];
		const verdict = gateCommit(doc, mutations);
		expect(codes(verdict)).toEqual(["EMPTY_APP_NAME"]);
	});

	it("never fires environment rules — commit runs carry no manifest", () => {
		// A field media ref pointing at an asset that doesn't exist would be
		// MEDIA_ASSET_NOT_FOUND at a boundary; the commit gate must not see it.
		const doc = minDoc();
		const fieldUuid = Object.values(doc.fields)[0].uuid;
		const verdict = gateCommit(doc, [
			{
				kind: "setFieldMedia",
				fieldUuid,
				slot: "label",
				media: { image: testMediaAssetId("asset-missing") },
			},
		]);
		expect(verdict).toEqual({ ok: true });
	});

	it("renaming one field preserves a peer writer's identity and case destination", () => {
		const doc = peerWriters("age");
		const [first, second] = Object.values(doc.fields);
		const nextDoc = apply(doc, [
			{
				kind: "updateField",
				uuid: first.uuid,
				targetKind: "int",
				patch: { id: "weight" },
			},
		]);
		blueprintDocSchema.parse(toPersistableDoc(nextDoc));
		expect(
			evaluateCommit({ nextDoc, lookupContext: LOOKUP_CONTEXT_UNAVAILABLE }),
		).toEqual({ ok: true });
		expect(nextDoc.fields[first.uuid]).toEqual({ ...first, id: "weight" });
		expect(nextDoc.fields[second.uuid]).toEqual(second);
	});

	it("catches a search-input finding a new writer flips in a relation-walking module of another type", () => {
		// The Households module's search input `via`-walks to the PATIENT
		// type. Adding a date writer for `patient.age` types the property,
		// flipping UNKNOWN_PROPERTY to MODE_PROPERTY_TYPE_MISMATCH in another
		// module. The complete-candidate gate must still refuse that app.
		const doc = buildDoc({
			appName: "Walk",
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							name: "Register",
							type: "registration",
							fields: [
								f({
									kind: "text",
									id: "case_name",
									label: proseText("Name"),
									caseWrite: { caseType: "patient", property: "case_name" },
								}),
							],
						},
					],
				},
				{
					name: "Households",
					caseType: "household",
					caseListConfig: {
						...caseListConfig([{ field: "case_name", header: "Name" }]),
						searchInputs: [
							{
								kind: "simple",
								uuid: testUuid("sin-walk"),
								name: "age",
								label: "Age",
								type: "text",
								property: "age",
								mode: { kind: "starts-with" },
								via: {
									kind: "ancestor",
									via: [{ identifier: "parent" }],
								},
							},
						],
					},
					forms: [
						{
							name: "Visit",
							type: "followup",
							fields: [
								f({ kind: "text", id: "note", label: proseText("Note") }),
							],
						},
					],
				},
			],
			caseTypes: [
				{
					name: "patient",
					properties: [{ name: "case_name", label: proseText("Name") }],
				},
				{
					name: "household",
					parent_type: "patient",
					properties: [{ name: "case_name", label: proseText("Name") }],
				},
			],
		});
		const registerForm = doc.formOrder[doc.moduleOrder[0]][0];
		const prevCodes = runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE).map(
			(e) => e.code,
		);
		blueprintDocSchema.parse(toPersistableDoc(doc));
		expect(prevCodes).toEqual(["CASE_LIST_SEARCH_INPUT_UNKNOWN_PROPERTY"]);
		const addAge: Mutation = {
			kind: "addField",
			parentUuid: registerForm,
			field: {
				uuid: testUuid("fld-age-new"),
				kind: "date",
				id: "age",
				label: proseText("Age"),
			},
		};
		// The new question saves to `age` through the registration's own case,
		// planned as the builder's "Saves to" plans it.
		const saves = planFieldCaseWrite(
			apply(doc, [addAge]),
			testUuid("fld-age-new"),
			{ caseType: "patient", property: "age" },
		);
		if (!saves.ok) throw new Error(saves.message);
		const verdict = gateCommit(doc, [addAge, ...saves.mutations]);
		expect(codes(verdict)).toEqual([
			"CASE_LIST_SEARCH_INPUT_MODE_PROPERTY_TYPE_MISMATCH",
		]);
	});

	it("keeps a whole-number starting value when another writer becomes decimal", () => {
		const doc = peerWriters("score");
		const [first, second] = Object.values(doc.fields);
		if (second.kind !== "int")
			throw new Error("Expected the whole-number question.");
		const convert: Mutation = {
			kind: "convertField",
			uuid: first.uuid,
			toKind: "decimal",
		};
		const verdict = mutationCommitVerdict(
			doc,
			[convert],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
		expect(verdict.nextDoc.fields[first.uuid]?.kind).toBe("decimal");
		expect(verdict.nextDoc.fields[second.uuid]).toMatchObject({
			kind: "int",
			default_value: second.default_value,
		});
	});

	it("joins one choice and several on several after a kind change", () => {
		// One choice is a list holding it alone, so the writers agree on a
		// list of choices. The reader still applies its own platform's choice
		// projection to the saved value.
		const doc = peerWriters("score", "single_select");
		const [first] = Object.values(doc.fields);
		const verdict = gateCommit(doc, [
			{ kind: "convertField", uuid: first.uuid, toKind: "multi_select" },
		]);
		expect(verdict).toEqual({ ok: true });
	});
});

// ── The checker's and writer agreement's codes ─────────────────────

const WRITER = testUuid("gate-stamp");
const STAGE_WRITER = testUuid("gate-stage-value");
const NOTES = testUuid("gate-notes");
const DAY = testUuid("gate-day");
const INSIDE = testUuid("gate-inside");

/** A registration form whose Hidden Values save a date and a choice that a
 * follow-up's questions fill themselves from, beside a question whose display
 * condition the cases below rewrite. */
function writersDoc(): BlueprintDoc {
	return valid(
		buildDoc({
			appName: "Writers",
			caseTypes: [
				{
					name: "patient",
					properties: [
						{ name: "case_name", label: proseText("Name") },
						{
							name: "visit_date",
							label: proseText("Visit date"),
							data_type: "date",
						},
						{ name: "stage", label: proseText("Stage") },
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
					forms: [
						{
							name: "Register",
							type: "registration",
							fields: [
								f({
									kind: "text",
									id: "case_name",
									label: proseText("Name"),
									caseWrite: { caseType: "patient", property: "case_name" },
								}),
								f({
									uuid: "gate-stamp",
									kind: "hidden",
									id: "stamp",
									calculate: "today()",
									caseWrite: { caseType: "patient", property: "visit_date" },
								}),
								f({
									uuid: "gate-stage-value",
									kind: "hidden",
									id: "stage_value",
									calculate: "'a'",
									caseWrite: { caseType: "patient", property: "stage" },
								}),
								f({
									uuid: "gate-notes",
									kind: "text",
									id: "notes",
									label: proseText("Notes"),
								}),
								f({
									uuid: "gate-day",
									kind: "date",
									id: "day",
									label: proseText("Day"),
								}),
								f({
									kind: "repeat",
									id: "rows",
									label: proseText("Rows"),
									children: [
										f({
											uuid: "gate-inside",
											kind: "text",
											id: "inside",
											label: proseText("Inside"),
										}),
									],
								}),
							],
						},
						{
							name: "Visit",
							type: "followup",
							fields: [
								f({
									kind: "date",
									id: "visit_date",
									label: proseText("Visit date"),
									caseWrite: { caseType: "patient", property: "visit_date" },
								}),
								f({
									kind: "single_select",
									id: "stage_question",
									label: proseText("Stage"),
									caseWrite: { caseType: "patient", property: "stage" },
									options: [
										{ value: "a", label: "A" },
										{ value: "b", label: "B" },
									],
								}),
							],
						},
					],
				},
			],
		}),
	);
}

describe("evaluateCommit — the checker's and writer agreement's codes", () => {
	const hiddenPatch = (
		uuid: typeof WRITER,
		calculate: Expression,
	): Mutation => ({
		kind: "updateField",
		uuid,
		targetKind: "hidden",
		patch: { calculate },
	});
	const notesRelevant = (relevant: Expression): Mutation => ({
		kind: "updateField",
		uuid: NOTES,
		targetKind: "text",
		patch: { relevant },
	});
	it("admits writes whose choice compatibility depends on the form that opens", () => {
		const doc = writersDoc();
		for (const value of ["z", "b"]) {
			const verdict = mutationCommitVerdict(
				doc,
				[hiddenPatch(STAGE_WRITER, term(literal(value)))],
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
			const risks = inspectSelectStartingValueRisks(
				verdict.nextDoc,
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			expect(
				risks.some(({ code }) => code === "SELECT_PRELOAD_WRITE_NOT_AN_OPTION"),
			).toBe(value === "z");
		}
	});
	it.each([
		{
			code: "HIDDEN_VALUE_WRITER_TYPE_MISMATCH",
			refused: hiddenPatch(WRITER, term(literal("soon"))),
			admitted: hiddenPatch(WRITER, today()),
		},
		// A date and time Core holds as text is compared whole, so it never
		// equals a day (`XPathEqExpr.testEquality` through
		// `FunctionUtils.toString`): proof/core/form-comparisons.json's refused
		// vector, which Core answers false for every answer.
		{
			code: "XPATH_INCOMPATIBLE_VALUES",
			refused: notesRelevant(
				eq(formField(DAY), literal("2024-01-01T10:00:00")),
			),
			admitted: notesRelevant(eq(formField(DAY), today())),
		},
		{
			code: "XPATH_MANY_VALUES",
			refused: notesRelevant(eq(formField(INSIDE), literal("yes"))),
			admitted: notesRelevant(
				eq({ kind: "count", via: term(formField(INSIDE)) }, literal(1)),
			),
		},
	] as const)(
		"$code gates the commit that introduces it",
		({ code, refused, admitted }) => {
			const doc = writersDoc();
			expect(codes(gateCommit(doc, [refused]))).toEqual([code]);
			expect(gateCommit(doc, [admitted])).toEqual({ ok: true });
		},
	);
	// A date against now() is Core's own equality, by day: `now()` is a Date,
	// which `FunctionUtils.toString` writes as its ISO day
	// (`DateUtils.formatDate`, FORMAT_ISO8601), so the question shows on the
	// device's today and on no other day.
	it("admits a date compared with now(), which Preview answers by the device's day as Core does", () => {
		const doc = writersDoc();
		const mutation = notesRelevant(eq(formField(DAY), now()));
		expect(gateCommit(doc, [mutation])).toEqual({ ok: true });
		const next = apply(doc, [mutation]);
		const formUuid = next.formOrder[next.moduleOrder[0]][0];
		const input = buildEngineInput(next, formUuid, null);
		if (input === undefined) throw Error("The form cannot open in Preview.");
		const instant = Date.UTC(2024, 5, 15, 9, 30);
		const local = new Date(instant);
		const day = (offset: number) =>
			[
				local.getFullYear(),
				String(local.getMonth() + 1).padStart(2, "0"),
				String(local.getDate() + offset).padStart(2, "0"),
			].join("-");
		vi.useFakeTimers({ toFake: ["Date"], now: instant });
		try {
			const engine = new FormEngine(input);
			engine.setValue("/data/day", day(0));
			expect(engine.getState("/data/notes").visible).toBe(true);
			engine.setValue("/data/day", day(1));
			expect(engine.getState("/data/notes").visible).toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("evaluateCommit — an edit that strands an instance read", () => {
	/** The absolute gate and the Builder's scoped gate over one batch. */
	function bothGates(prevDoc: BlueprintDoc, mutations: Mutation[]) {
		return [
			mutationCommitVerdict(prevDoc, mutations, LOOKUP_CONTEXT_UNAVAILABLE),
			mutationCommitVerdictWithPrevalidation(
				prevDoc,
				mutations,
				LOOKUP_CONTEXT_UNAVAILABLE,
			),
		];
	}
	function refusedAt(
		verdict: ReturnType<typeof mutationCommitVerdict>,
		code: string,
	) {
		if (verdict.ok) throw new Error("Expected the batch to be refused");
		return verdict.findings
			.filter((finding) => finding.code === code)
			.map((finding) => finding.location.fieldId);
	}
	/** Check in counts what Find patient's search found; the module has
	 * no case list registration form, so Forms read the search is the only
	 * supply. */
	function searchReadDoc(): BlueprintDoc {
		const doc = editDoc(instanceReadsDoc(), (doc) => {
			doc.formOrder[reads.find] = [reads.checkIn, reads.note];
			const { caseListRegistrationForm: _, ...find } = doc.modules[reads.find];
			doc.modules[reads.find] = find;
			delete doc.forms[reads.register];
			delete doc.fieldOrder[reads.register];
			for (const field of Object.values(doc.fields))
				if (field.id === "case_name" || field.uuid === reads.registerProbe)
					delete doc.fields[field.uuid];
		});
		return valid(withCalculate(doc, reads.found, count(searchResults())));
	}

	it.each<[string, Mutation[]]>([
		[
			"turning Forms read the search off",
			[
				{
					kind: "updateModule",
					uuid: reads.find,
					patch: {},
					caseSearchConfigPatch: { formsReadSearch: null },
				},
			],
		],
		[
			"moving the form out of the module",
			[
				{
					kind: "moveForm",
					uuid: reads.checkIn,
					toModuleUuid: reads.households,
					after: null,
				},
			],
		],
	])(
		"refuses %s while a question reads what the search found",
		(_label, mutations) => {
			for (const verdict of bothGates(searchReadDoc(), mutations))
				expect(refusedAt(verdict, "SEARCH_RESULTS_NOT_SUPPLIED")).toEqual([
					"found",
				]);
		},
	);

	it("refuses a registration menu form joining the module while a question reads what the search found", () => {
		for (const verdict of bothGates(searchReadDoc(), [
			{
				kind: "addForm",
				moduleUuid: reads.find,
				form: {
					uuid: testUuid("instance-reads-new-registration"),
					id: "new_patient",
					name: "New patient",
					type: "registration",
				},
			},
		]))
			expect(verdict.ok).toBe(false);
	});

	it("refuses wording that gains an answer while another question reads it, in both gates", () => {
		const doc = withCalculate(instanceReadsDoc(), reads.greeting, {
			kind: "itext",
			unit: { field: reads.name, role: "field-label" },
		});
		valid(doc);
		const label = (shows: boolean): Mutation => ({
			kind: "updateField",
			uuid: reads.name,
			targetKind: "text",
			patch: {
				label: shows
					? {
							parts: [
								{ kind: "text", text: "Name for " },
								{ kind: "field-ref", uuid: reads.choice },
							],
						}
					: proseText("Full name"),
			},
		});
		for (const verdict of bothGates(doc, [label(true)]))
			expect(refusedAt(verdict, "XPATH_FUNCTION_CONTEXT_UNAVAILABLE")).toEqual([
				"greeting",
			]);
		for (const verdict of bothGates(doc, [label(false)]))
			expect(verdict.ok).toBe(true);
	});
});

// ── evaluateBoundary ───────────────────────────────────────────────

describe("evaluateBoundary", () => {
	it("returns every finding on a full run, media included", () => {
		const doc = docWithEmptyForm("form-e1");
		const withMedia = apply(doc, [
			{
				kind: "setFieldMedia",
				fieldUuid: Object.values(doc.fields)[0].uuid,
				slot: "label",
				media: { image: testMediaAssetId("asset-missing") },
			},
		]);
		const findings = evaluateBoundary(
			withMedia,
			new Map(),
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		const codes = findings.map((e) => e.code);
		expect(codes.sort()).toEqual(["EMPTY_FORM", "MEDIA_ASSET_NOT_FOUND"]);
	});

	it("returns nothing for a valid doc", () => {
		expect(
			evaluateBoundary(minDoc(), new Map(), LOOKUP_CONTEXT_UNAVAILABLE),
		).toEqual([]);
	});
});
