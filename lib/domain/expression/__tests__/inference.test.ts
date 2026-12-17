// Hidden Value and case-property inference (`inference.ts`): the fixpoint's
// data types, what Core holds for each Hidden Value, clock loss, and the
// writer opinions the agreement rule reads. Each refusal-shaped fact sits
// beside the neighbour that differs from it in one fact.

import { produce } from "immer";
import { describe, expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	type FieldSpec,
	f,
} from "@/lib/__tests__/docHelpers";
import { runValidation } from "@/lib/commcare/validator/runner";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { appliedBatch } from "@/lib/doc/mutations";
import type { BlueprintDoc, CaseOperation } from "@/lib/domain";
import { caseWriteMarkFlips } from "../../caseWriteMark";
import { fieldCaseWriteViews } from "../../caseWriteViews";
import { effectiveCaseTypes } from "../../effectiveCaseTypes";
import { fieldValueType } from "../../fieldValueType";
import { simpleSearchInputDef } from "../../modules";
import { eq, ifExpr } from "../builders";
import * as contexts from "../context";
import {
	hiddenWriterVerdicts,
	inferExpressionTypes,
	inferenceFingerprint,
	moveKeepsExpressionFacts,
} from "../inference";
import * as rules from "../ruleSets";

const REGISTER = testUuid("inference-register");
const FOLLOW_UP = testUuid("inference-follow-up");

function doc(args: {
	readonly register?: FieldSpec[];
	readonly followUp?: FieldSpec[];
	readonly properties?: NonNullable<
		NonNullable<Parameters<typeof buildDoc>[0]>["caseTypes"]
	>[number]["properties"];
}): BlueprintDoc {
	return buildDoc({
		appName: "Inference",
		caseTypes: [{ name: "patient", properties: args.properties ?? [] }],
		modules: [
			{
				name: "Patients",
				caseType: "patient",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						uuid: REGISTER,
						name: "Register",
						type: "registration",
						fields: [
							f({
								kind: "text",
								id: "name",
								label: "Name",
								caseWrite: { caseType: "patient", property: "case_name" },
							}),
							f({ kind: "text", id: "flag", label: "Flag" }),
							...(args.register ?? []),
						],
					},
					{
						uuid: FOLLOW_UP,
						name: "Visit",
						type: "followup",
						fields: [
							f({ kind: "text", id: "note", label: "Note" }),
							...(args.followUp ?? []),
						],
					},
				],
			},
		],
	});
}
const uuid = (name: string) => testUuid(`inference-${name}`);
const hidden = (
	name: string,
	value: { calculate: string } | { default_value: string },
	property?: string,
): FieldSpec =>
	f({
		uuid: uuid(name),
		kind: "hidden",
		id: name,
		...value,
		...(property === undefined
			? {}
			: { caseWrite: { caseType: "patient", property } }),
	});
/**
 * The follow-up form with one more operation, an update of another patient
 * with these writes, after its own case's change: the form's own case saves
 * each property once, so a second writer of one property is another case's.
 */
function withFollowUpWrites(
	built: BlueprintDoc,
	writes: CaseOperation["writes"],
): BlueprintDoc {
	return editDoc(built, (doc) => {
		doc.forms[FOLLOW_UP].caseOperations = [
			...(doc.forms[FOLLOW_UP].caseOperations ?? []),
			{
				uuid: uuid("operation"),
				id: "update_patient",
				action: "update",
				caseType: "patient",
				target: {
					kind: "expression",
					expr: {
						kind: "term",
						term: { kind: "literal", value: "other-patient" },
					},
				},
				writes,
			},
		];
	});
}
const literalValue = (value: string | number) =>
	({ kind: "term", term: { kind: "literal", value } }) as const;
const fieldValue = (name: string) =>
	({ kind: "term", term: { kind: "field", uuid: uuid(name) } }) as const;
function saveCountPerRow(register: FieldSpec[], name: string) {
	const built = doc({
		register,
		properties: [{ name: "count", label: "Count", data_type: "int" }],
	});
	return editDoc(built, (draft) => {
		draft.forms[REGISTER].caseOperations = [
			...(draft.forms[REGISTER].caseOperations ?? []),
			{
				uuid: uuid("create"),
				id: "open_child",
				action: "create",
				caseType: "patient",
				target: { kind: "new" },
				forEach: { repeat: uuid("rows") },
				name: literalValue("Child"),
				writes: [{ property: "count", value: fieldValue(name) }],
			},
		];
	});
}

function withPrefixSearch(built: BlueprintDoc, bound = false) {
	return editDoc(built, (draft) => {
		const config = draft.modules[draft.moduleOrder[0]].caseListConfig;
		if (!config) throw new Error("Missing case list");
		config.searchInputs = [
			simpleSearchInputDef(
				uuid("prefix"),
				"prefix",
				"Confirmed",
				"text",
				"confirmed",
				{ mode: { kind: "starts-with" } },
			),
		];
		if (bound)
			config.searchInputs.push(
				simpleSearchInputDef(
					uuid("bound_prefix"),
					"bound_prefix",
					"Bound copy",
					"text",
					"bound",
					{ mode: { kind: "starts-with" } },
				),
			);
	});
}
const validate = (built: BlueprintDoc) =>
	runValidation(built, LOOKUP_CONTEXT_UNAVAILABLE);
function propertyType(built: BlueprintDoc, property: string) {
	return inferExpressionTypes(built)
		.caseTypes.find((type) => type.name === "patient")
		?.properties.find((entry) => entry.name === property)?.data_type;
}

it.each([5, 25])(
	"shares a fixed catalog and prior creates across %i case assignments",
	(count) => {
		const properties = Array.from({ length: count }, (_, index) => ({
			name: `score_${index}`,
			label: `Score ${index}`,
			data_type: "decimal" as const,
		}));
		const writes = properties.map(({ name }) => ({
			property: name,
			value: ifExpr(
				eq(literalValue(1), literalValue(1)),
				literalValue(2),
				literalValue(2.5),
			),
		}));
		const built = withFollowUpWrites(doc({ properties }), writes);
		// This pass used to rebuild the full property list for every write.
		// Count actual catalogs reaching the record checker. A declared type
		// leaves this catalog unchanged on subsequent passes.
		const catalogs = new Set<unknown>();
		const original = contexts.recordQueryContext;
		const queries = vi.spyOn(contexts, "recordQueryContext");
		try {
			queries.mockImplementation((input) => {
				const context = original(input);
				catalogs.add(context.facts.caseTypes);
				return context;
			});
			const facts = inferExpressionTypes(built);
			expect(queries.mock.calls.length).toBeGreaterThanOrEqual(count);
			expect(catalogs.size).toBe(1);
			const priorCreates = new Set<unknown>();
			for (const { property } of writes) {
				expect(facts.writerOpinions.get("patient")?.get(property)).toEqual(
					new Set(["decimal"]),
				);
				const slot = contexts.slotContext(built, {
					entity: "form",
					uuid: FOLLOW_UP,
					slot: "case_operation_write_value",
					member: { operationUuid: uuid("operation"), property },
				});
				expect(slot?.profile.expectation).toEqual({
					kind: "assignment",
					destinations: ["decimal"],
				});
				priorCreates.add(slot?.profile.operationIds);
			}
			expect(priorCreates.size).toBe(1);
		} finally {
			queries.mockRestore();
		}
	},
);

it("keeps the parent and shared entry's assignment destinations separate", () => {
	const selection = uuid("selection");
	const shared = uuid("shared");
	const operationUuid = uuid("save");
	const parent = FOLLOW_UP;
	const built = buildDoc(
		{
			caseTypes: [
				{
					name: "visit",
					properties: [{ name: "score", label: "Score", data_type: "int" }],
				},
				{
					name: "review",
					properties: [{ name: "score", label: "Score", data_type: "decimal" }],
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
							uuid: parent,
							name: "Score",
							type: "followup",
							fields: [f({ kind: "int", id: "score", uuid: uuid("score") })],
						},
					],
				},
				{
					name: "Reviews",
					caseType: "review",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [{ uuid: shared, name: "Review", type: "followup" }],
				},
			],
		},
		(draft) => {
			const [visits, reviews] = draft.moduleOrder;
			draft.modules[visits].heldKind = "advanced";
			draft.modules[reviews].heldKind = "advanced";
			draft.forms[parent].caseSelections = [
				{
					uuid: selection,
					name: "Visit",
					tag: "destination",
					caseType: "visit",
					source: { kind: "choose", module: visits },
				},
			];
			draft.forms[parent].caseOperations = [
				{
					uuid: operationUuid,
					id: "save",
					action: "own",
					writes: [{ property: "score", value: fieldValue("score") }],
				},
			];
			draft.forms[shared].shadowOf = {
				form: parent,
				selections: [
					{
						kind: "replace",
						selection,
						caseType: "review",
						source: { kind: "choose", module: reviews },
					},
				],
			};
		},
	);
	const slot = {
		entity: "form",
		uuid: parent,
		slot: "case_operation_write_value",
		member: { operationUuid, property: "score" },
	} as const;
	const original = contexts.slotContext(built, slot);
	const entry = () =>
		contexts.slotContext(built, slot, undefined, { sharedEntryUuid: shared });
	expect(original?.profile.expectation).toEqual({
		kind: "assignment",
		destinations: ["int"],
	});
	const replaced = entry();
	expect(replaced?.profile.expectation).toEqual({
		kind: "assignment",
		destinations: ["decimal"],
	});
	expect(entry()).toBe(replaced);
	expect(contexts.slotContext(built, slot)).toBe(original);
});

describe("Hidden Value data types", () => {
	it("types a Hidden Value from its expression in its own slot", () => {
		const built = doc({
			register: [
				hidden("sum", { calculate: "#form/count + 1" }),
				f({ kind: "int", id: "count", label: "Count" }),
				hidden("label", { calculate: "concat('a', #form/name)" }),
				hidden("day", { default_value: "today()" }),
				hidden("rounded", { calculate: "round(#form/count div 2)" }),
				hidden("ratio", { calculate: "#form/count * 1.5" }),
			],
		});
		const types = inferExpressionTypes(built).hiddenTypes;
		expect(types.get(uuid("sum"))).toBe("int");
		expect(types.get(uuid("label"))).toBe("text");
		expect(types.get(uuid("day"))).toBe("date");
		// An integral function stores IntegerData (Recalculate.wrapData).
		expect(types.get(uuid("rounded"))).toBe("int");
		expect(types.get(uuid("ratio"))).toBe("decimal");
	});

	it("resolves a chain through a property its question types", () => {
		const built = doc({
			register: [
				f({
					kind: "date",
					id: "visit",
					label: "Visit",
					caseWrite: { caseType: "patient", property: "visit_date" },
				}),
			],
			followUp: [
				hidden("copy", { calculate: "#patient/visit_date" }, "last_seen"),
				hidden("again", { calculate: "#patient/last_seen" }, "seen_again"),
				// Reads only an answer, so it is typed again once "again" is.
				hidden("after", { calculate: "#form/again" }),
			],
		});
		expect(propertyType(built, "last_seen")).toBe("date");
		expect(propertyType(built, "seen_again")).toBe("date");
		expect(inferExpressionTypes(built).hiddenTypes.get(uuid("again"))).toBe(
			"date",
		);
		expect(inferExpressionTypes(built).hiddenTypes.get(uuid("after"))).toBe(
			"date",
		);
	});

	it("settles a long chain of operations and Hidden Values that each copy the one before", () => {
		// Each link needs its own pass, and an operation's write reaches a
		// Hidden Value's read one pass later, so the chain takes about two
		// passes per link before it settles.
		const links = 24;
		const hiddenLinks: FieldSpec[] = [];
		const writes: NonNullable<CaseOperation["writes"]> = [
			{ property: "step_0", value: literalValue(1) },
		];
		for (let index = 1; index <= links; index += 1) {
			hiddenLinks.push(
				hidden(`link_${index}`, {
					calculate: `#patient/step_${index - 1}`,
				}),
			);
			writes.push({
				property: `step_${index}`,
				value: fieldValue(`link_${index}`),
			});
		}
		const built = withFollowUpWrites(doc({ followUp: hiddenLinks }), writes);
		const inference = inferExpressionTypes(built);
		expect(propertyType(built, `step_${links}`)).toBe("int");
		expect(inference.hiddenTypes.get(uuid(`link_${links}`))).toBe("int");
	});

	it("leaves a self-copying writer and a copy cycle unknown", () => {
		const built = doc({
			followUp: [
				hidden("total", { calculate: "#patient/total + 1" }, "total"),
				hidden("left", { calculate: "#patient/right" }, "left"),
				hidden("right", { calculate: "#patient/left" }, "right"),
			],
		});
		expect(propertyType(built, "total")).toBeUndefined();
		expect(propertyType(built, "left")).toBeUndefined();
		expect(propertyType(built, "right")).toBeUndefined();
		expect(inferExpressionTypes(built).hiddenTypes.has(uuid("total"))).toBe(
			false,
		);
	});

	it("gives a writer its destination's type where its expression agrees or is unknown", () => {
		const built = doc({
			register: [
				f({ kind: "datetime", id: "seen", label: "Seen" }),
				hidden(
					"maybe",
					{ calculate: "if(#form/flag = 'yes', #form/seen, '')" },
					"seen_at",
				),
				hidden("count_copy", { calculate: "1" }, "amount"),
			],
			followUp: [
				f({
					kind: "decimal",
					id: "amount",
					label: "Amount",
					caseWrite: { caseType: "patient", property: "amount" },
				}),
			],
		});
		const inference = inferExpressionTypes(built);
		// The branches disagree as a whole (date and time against text), so
		// the expression is unknown; the destination decides.
		expect(propertyType(built, "seen_at")).toBe("datetime");
		expect(inference.hiddenTypes.get(uuid("maybe"))).toBe("datetime");
		// An integer is storage-assignable to the decimal its question saves.
		expect(inference.hiddenTypes.get(uuid("count_copy"))).toBe("decimal");
	});

	it.each([false, true])(
		"uses the emitted bind for a hidden clock with a calendar projection first: %s",
		(clockFirst) => {
			const stamped = doc({
				properties: [
					{ name: "visit_day", label: "Visit day", data_type: "date" },
					{ name: "visit_time", label: "Visit time", data_type: "datetime" },
				],
				followUp: [
					hidden("stamp", {
						calculate: "date(format-date(now(), '%Y-%m-%dT%H:%M:%S.%3%Z'))",
					}),
				],
			});
			const day = {
				property: "visit_day",
				value: { kind: "date-coerce", value: fieldValue("stamp") },
			} as const;
			const instant = { property: "visit_time", value: fieldValue("stamp") };
			const built = withFollowUpWrites(
				stamped,
				clockFirst ? [instant, day] : [day, instant],
			);
			const inference = inferExpressionTypes(built);
			const uuidOfStamp = uuid("stamp");
			const field = built.fields[uuidOfStamp];
			const bind = fieldValueType(
				field,
				inference.caseTypes,
				fieldCaseWriteViews(built, uuidOfStamp),
			);
			expect(bind).toBe(clockFirst ? "datetime" : "date");
			expect(inference.clockLost.has(uuidOfStamp)).toBe(!clockFirst);
		},
	);

	it("keeps a Hidden Value that writes nothing on a string bind whatever it infers", () => {
		const built = doc({
			register: [hidden("stamp", { calculate: "now()" })],
		});
		const inference = inferExpressionTypes(built);
		expect(inference.hiddenTypes.get(uuid("stamp"))).toBe("datetime");
		expect(
			fieldValueType(built.fields[uuid("stamp")], inference.caseTypes, []),
		).toBeUndefined();
	});
});

describe("Hidden Value writer opinions", () => {
	it("keeps text search on an untyped property when only yes or no answers write it", () => {
		const base = withFollowUpWrites(
			doc({
				properties: [
					{ name: "confirmed", label: "Confirmed" },
					{ name: "chosen", label: "Chosen" },
					{ name: "bound", label: "Bound copy" },
					{ name: "numeric", label: "Numeric", data_type: "int" },
				],
				register: [
					hidden(
						"confirmation",
						{ calculate: "#form/flag = 'yes'" },
						"confirmed",
					),
				],
				followUp: [
					f({
						kind: "text",
						id: "source",
						uuid: uuid("source"),
						default_value: "'ok'",
					}),
					hidden("answer", { calculate: "#form/source = 'ok'" }),
					hidden("other", { calculate: "#form/note = 'seen'" }),
					hidden("copy", { calculate: "#form/answer" }, "copied"),
					{
						...hidden("bound_copy", { calculate: "#form/answer" }, "bound"),
						answerType: "int",
					},
					hidden("initial", { default_value: "#form/copy" }, "initialized"),
				],
			}),
			[
				{
					property: "chosen",
					value: ifExpr(
						eq(fieldValue("source"), literalValue("check")),
						fieldValue("answer"),
						fieldValue("other"),
					),
				},
				{ property: "numeric", value: fieldValue("copy") },
			],
		);
		const built = withPrefixSearch(base, true);
		const facts = inferExpressionTypes(built);
		for (const property of [
			"confirmed",
			"copied",
			"initialized",
			"chosen",
			"bound",
		]) {
			expect(facts.propertyTypes.get("patient")?.get(property)).toEqual({
				type: undefined,
				origin: undefined,
			});
			expect(facts.writerOpinions.get("patient")?.get(property)).toEqual(
				new Set(),
			);
		}
		expect(facts.hiddenHeld.get(uuid("copy"))).toBe("boolean");
		expect(facts.hiddenHeld.get(uuid("bound_copy"))).toBe("boolean");
		expect(facts.submittedOutputs.get(uuid("initial"))).toMatchObject([
			{ blank: false, type: "int" },
		]);
		expect(propertyType(built, "numeric")).toBe("int");
		expect(validate(built)).toEqual([]);
	});

	it("keeps text search for a yes or no starting answer copied under an integer bind", () => {
		const base = doc({
			properties: [{ name: "confirmed", label: "Confirmed" }],
			register: [
				hidden("started", { default_value: "true()" }),
				{
					...hidden("copy", { calculate: "#form/started" }, "confirmed"),
					answerType: "int",
				},
				{
					...hidden("as_choice", { calculate: "#form/started" }, "choice"),
					answerType: "single_select",
				},
			],
		});
		const built = withPrefixSearch(base);
		expect(inferExpressionTypes(built).hiddenHeld.get(uuid("copy"))).toBe(
			"string",
		);
		expect(propertyType(built, "confirmed")).toBeUndefined();
		expect(propertyType(built, "choice")).toBe("single_select");
		expect(validate(built)).toEqual([]);
	});

	it.each(["today()", "format-date(today(), '%Y-%m-%d')"])(
		"keeps an unmarked opening day from %s while reading the case's opening instant",
		(calculate) => {
			const built = withFollowUpWrites(
				doc({
					followUp: [hidden("day", { calculate })],
				}),
				[{ property: "date_opened", value: fieldValue("day") }],
			);
			expect(propertyType(built, "date_opened")).toBe("datetime");
			expect(hiddenWriterVerdicts(built)).toEqual([]);
			expect(caseWriteMarkFlips(built, FOLLOW_UP, () => true)).toEqual([]);
			expect(validate(built)).toEqual([]);
		},
	);

	it.each(["today()", "format-date(today(), '%Y-%m-%d')", "now()"])(
		"uses the standard opening type for %s beside a label",
		(calculate) => {
			const built = withFollowUpWrites(
				doc({
					properties: [{ name: "date_opened", label: "Opened" }],
					followUp: [hidden("day", { calculate })],
				}),
				[{ property: "date_opened", value: fieldValue("day") }],
			);
			expect(propertyType(built, "date_opened")).toBe("datetime");
			expect(hiddenWriterVerdicts(built)).toEqual([]);
			expect(caseWriteMarkFlips(built, FOLLOW_UP, () => true)).toEqual([]);
			expect(validate(built)).toEqual([]);
		},
	);

	it.each(["'Never'", "42"])(
		"a label cannot make %s an opening date",
		(calculate) => {
			const built = withFollowUpWrites(
				doc({
					properties: [{ name: "date_opened", label: "Opened" }],
					followUp: [hidden("invalid", { calculate })],
				}),
				[{ property: "date_opened", value: fieldValue("invalid") }],
			);
			expect(propertyType(built, "date_opened")).toBe("datetime");
			expect(validate(built).map((error) => error.code)).toContain(
				"HIDDEN_VALUE_WRITER_TYPE_MISMATCH",
			);
		},
	);

	it.each([
		[
			"a yes or no answer",
			[hidden("result", { calculate: "#form/flag = 'yes'" }, "seen_on")],
		],
		[
			"a copied yes or no answer",
			[
				hidden("inner", { calculate: "#form/flag = 'yes'" }),
				hidden("result", { calculate: "#form/inner" }, "seen_on"),
			],
		],
		[
			"a copied calculation",
			[
				hidden("inner", { calculate: "if(#form/flag = 'yes', 7, 'blue')" }),
				hidden("result", { calculate: "#form/inner" }, "seen_on"),
			],
		],
		[
			"a copied starting answer",
			[
				hidden("inner", { default_value: "if(#form/flag = 'yes', 7, 'blue')" }),
				hidden("result", { calculate: "#form/inner" }, "seen_on"),
			],
		],
		[
			"a starting answer copied from a triggered calculation",
			[
				f({
					kind: "text",
					id: "signal",
					label: "Signal",
					default_value: "'no'",
				}),
				hidden("inner", { calculate: "if(#form/signal = 'yes', 7, 'blue')" }),
				hidden("result", { default_value: "#form/inner" }, "seen_on"),
			],
		],
	] as const)(
		"joins a date question with %s only on an inferred property",
		(_, fields) => {
			const build = (declared: boolean) =>
				doc({
					properties: declared
						? [{ name: "seen_on", label: "Seen", data_type: "date" }]
						: [],
					register: [...fields],
					followUp: [
						f({
							kind: "date",
							id: "day",
							label: "Day",
							caseWrite: { caseType: "patient", property: "seen_on" },
						}),
					],
				});
			const inferred = build(false);
			const inference = inferExpressionTypes(inferred);
			expect(
				inference.propertyTypes.get("patient")?.get("seen_on"),
			).toMatchObject({
				type: "text",
				origin: { kind: "joined" },
			});
			expect(inference.writerOpinions.get("patient")?.get("seen_on")).toEqual(
				new Set(["text"]),
			);
			expect(
				effectiveCaseTypes(inferred)
					.find(({ name }) => name === "patient")
					?.properties.find(({ name }) => name === "seen_on")?.data_type,
			).toBe("text");
			expect(validate(inferred)).toEqual([]);
			const declared = build(true);
			expect(propertyType(declared, "seen_on")).toBe("date");
			expect(validate(declared)).toContainEqual(
				expect.objectContaining({ code: "HIDDEN_VALUE_WRITER_TYPE_MISMATCH" }),
			);
		},
	);

	it.each([
		"no trigger",
		"later trigger",
		"through a copy",
		"integer bind",
	] as const)(
		"keeps a date when a default precedes the calculation it reads (%s)",
		(mode) => {
			const build = (declared: boolean) =>
				doc({
					properties: declared
						? [{ name: "seen_on", label: "Seen", data_type: "date" }]
						: [],
					register: [
						hidden("inner", {
							calculate:
								mode === "later trigger"
									? "if(#form/signal = 'yes', 7, 'blue')"
									: "if(#form/flag = 'yes', 7, 'blue')",
						}),
						...(mode === "through a copy"
							? [hidden("copy", { calculate: "#form/inner" })]
							: []),
						{
							...hidden(
								"result",
								{
									default_value:
										mode === "through a copy" ? "#form/copy" : "#form/inner",
								},
								"seen_on",
							),
							...(mode === "integer bind" && { answerType: "int" as const }),
						},
						...(mode === "later trigger"
							? [hidden("signal", { default_value: "'no'" })]
							: []),
					],
					followUp: [
						f({
							kind: "date",
							id: "day",
							label: "Day",
							caseWrite: { caseType: "patient", property: "seen_on" },
						}),
					],
				});
			for (const declared of [false, true]) {
				const built = build(declared);
				const results = inferExpressionTypes(built).submittedOutputs;
				expect(results.get(uuid("inner"))?.map(({ type }) => type)).toEqual([
					"int",
					"text",
				]);
				// Even a later edit that changes inner leaves this default blank.
				expect(results.get(uuid("result"))?.every(({ blank }) => blank)).toBe(
					true,
				);
				expect(propertyType(built, "seen_on")).toBe("date");
				expect(validate(built)).toEqual([]);
			}
		},
	);

	it("casts a starting copy after its source calculation has run", () => {
		const built = doc({
			register: [
				hidden("signal", { default_value: "'yes'" }),
				hidden("inner", { calculate: "if(#form/signal = 'yes', '7', '8')" }),
				{
					...hidden("result", { default_value: "#form/inner" }, "count"),
					answerType: "int",
				},
			],
			properties: [{ name: "count", label: "Count", data_type: "int" }],
		});
		const results = inferExpressionTypes(built).submittedOutputs;
		expect(
			results.get(uuid("inner"))?.every(({ type }) => type === "text"),
		).toBe(true);
		expect(results.get(uuid("result"))).toContainEqual(
			expect.objectContaining({ blank: false, type: "int", held: "number" }),
		);
		expect(hiddenWriterVerdicts(built)).toEqual([]);
	});

	it.each(["before", "after"] as const)(
		"captures a generated repeat count %s its input is assigned",
		(order) => {
			const countRead = {
				kind: "term",
				term: {
					kind: "form-node",
					node: {
						kind: "repeat",
						repeat: uuid("members"),
						role: "count-result",
					},
					spelling: "relative",
				},
			} as const;
			const input = f({
				kind: "int",
				id: "n",
				label: "Members",
				default_value: "1",
			});
			const built = doc({
				register: [
					...(order === "after" ? [input] : []),
					f({
						kind: "repeat",
						id: "members",
						uuid: uuid("members"),
						repeat_mode: "count_bound",
						repeat_count: "#form/n + 1",
						children: [f({ kind: "text", id: "member", label: "Member" })],
					}),
					f({ kind: "hidden", id: "relay", calculate: countRead }),
					hidden("captured", { default_value: "#form/relay" }, "count"),
					f({
						kind: "hidden",
						id: "direct",
						uuid: uuid("direct"),
						default_value: countRead,
						caseWrite: { caseType: "patient", property: "direct_count" },
					}),
					...(order === "before" ? [input] : []),
				],
			});
			// Assigning n fires the generated integer calculation and its
			// readers. The assignments capture either two or a blank.
			const results = inferExpressionTypes(built).submittedOutputs;
			for (const name of ["captured", "direct"]) {
				expect(results.get(uuid(name))).toMatchObject([
					order === "before"
						? { blank: true, type: undefined }
						: { blank: false, type: "int" },
				]);
			}
		},
	);

	it("accounts for a calculated writer alongside disagreeing question writers", () => {
		const built = doc({
			register: [
				f({
					kind: "int",
					id: "amount",
					label: "Amount",
					caseWrite: { caseType: "patient", property: "score" },
				}),
			],
			followUp: [
				hidden("explanation", { calculate: "'awaiting review'" }),
				f({
					kind: "date",
					id: "checked",
					label: "Checked on",
					caseWrite: { caseType: "patient", property: "score" },
				}),
			],
		});
		const result = withFollowUpWrites(built, [
			{
				property: "score",
				value: fieldValue("explanation"),
			},
		]);
		expect(
			inferExpressionTypes(result).propertyTypes.get("patient")?.get("score"),
		).toMatchObject({
			type: "text",
			origin: { kind: "joined", types: ["date", "int", "text"] },
		});
	});

	it("stores mixed Hidden answers as text and retains the receiving question’s cast", () => {
		const joined = doc({
			register: [hidden("number", { calculate: "1" }, "score")],
			followUp: [hidden("words", { calculate: "'high'" }, "score")],
		});
		expect(
			inferExpressionTypes(joined).propertyTypes.get("patient")?.get("score"),
		).toEqual({
			type: "text",
			origin: { kind: "joined", types: ["int", "text"] },
		});
		expect(hiddenWriterVerdicts(joined)).toEqual([]);
		// A whole-number question that opens on the value casts it, and would
		// stop on the text.
		const built = doc({
			register: [hidden("number", { calculate: "1" }, "score")],
			followUp: [
				hidden("words", { calculate: "'high'" }, "score"),
				f({
					uuid: uuid("score-seen"),
					kind: "int",
					id: "score_seen",
					label: "Score seen",
					default_value: "#patient/score",
				}),
			],
		});
		expect(propertyType(built, "score")).toBe("text");
		expect(
			inferExpressionTypes(built).propertyTypes.get("patient")?.get("score")
				?.castBy,
		).toEqual({ field: uuid("score-seen"), type: "int" });
		expect(hiddenWriterVerdicts(built)).toEqual([]);
	});

	it("agrees on decimal for a Hidden-only integer and decimal pair", () => {
		const built = doc({
			register: [hidden("whole", { calculate: "2" }, "weight")],
			followUp: [hidden("part", { calculate: "2.5" }, "weight")],
		});
		expect(propertyType(built, "weight")).toBe("decimal");
		expect(
			inferExpressionTypes(built).propertyTypes.get("patient")?.get("weight"),
		).toEqual({
			type: "decimal",
			origin: { kind: "hidden", fields: [uuid("whole"), uuid("part")] },
		});
		expect(hiddenWriterVerdicts(built)).toEqual([]);
	});

	it("holds a Hidden writer to an explicitly declared date property", () => {
		const date = f({
			uuid: uuid("visit"),
			kind: "date",
			id: "visit",
			label: "Visit",
			caseWrite: { caseType: "patient", property: "visit_date" },
		});
		const refused = doc({
			properties: [
				{ name: "visit_date", label: "Visit date", data_type: "date" },
			],
			register: [
				hidden("text", { calculate: "concat('not', '-a-date')" }, "visit_date"),
			],
			followUp: [date],
		});
		const verdicts = hiddenWriterVerdicts(refused);
		expect(verdicts).toHaveLength(1);
		expect(verdicts[0].writer.field).toBe(uuid("text"));
		expect(verdicts[0].property).toEqual({
			type: "date",
			origin: { kind: "declared" },
		});
		expect(verdicts[0].findings).toEqual([
			{ reason: "type", path: [], type: "text" },
		]);
		// Writer agreement does not move the property's type.
		expect(propertyType(refused, "visit_date")).toBe("date");
		const accepted = doc({
			register: [hidden("day", { calculate: "today()" }, "visit_date")],
			followUp: [date],
		});
		expect(hiddenWriterVerdicts(accepted)).toEqual([]);
		const blank = doc({
			register: [
				f({ kind: "date", id: "seen", label: "Seen" }),
				hidden(
					"blank",
					{ calculate: "if(#form/flag = 'yes', '', #form/seen)" },
					"visit_date",
				),
			],
			followUp: [date],
		});
		expect(hiddenWriterVerdicts(blank)).toEqual([]);
	});

	it("checks copied yes or no digits while preserving their truth", () => {
		const built = doc({
			properties: [{ name: "seen_on", label: "Seen", data_type: "date" }],
			register: [
				hidden("seen", { calculate: "#form/flag = 'yes'" }),
				hidden("copy", { calculate: "#form/seen" }),
				hidden("day", { calculate: "#form/copy" }, "seen_on"),
			],
		});
		const inference = inferExpressionTypes(built);
		expect(inference.hiddenHeld.get(uuid("day"))).toBe("boolean");
		expect(inference.hiddenTypes.has(uuid("seen"))).toBe(false);
		expect(hiddenWriterVerdicts(built)[0]?.findings).toEqual([
			{ reason: "type", path: [], type: "int" },
		]);
	});

	it("applies the receiving bind to each copied result", () => {
		const built = doc({
			properties: [{ name: "total", label: "Total", data_type: "int" }],
			register: [
				hidden("inner", { calculate: "if(#form/flag = 'yes', 7.5, 'blue')" }),
				f({
					kind: "hidden",
					id: "count",
					answerType: "int",
					calculate: "#form/inner",
					caseWrite: { caseType: "patient", property: "total" },
				}),
			],
		});
		expect(hiddenWriterVerdicts(built)[0]?.findings).toEqual([
			{ reason: "type", path: [], type: "text" },
		]);
	});

	it("keeps a result through repeated references and a copy cycle", () => {
		const copies = Array.from({ length: 12 }, (_, index) => {
			const source = index === 0 ? "inner" : `copy_${index - 1}`;
			return hidden(`copy_${index}`, {
				calculate: `if(#form/flag = 'yes', #form/${source}, #form/${source})`,
			});
		});
		const built = doc({
			properties: [{ name: "seen_on", label: "Seen", data_type: "date" }],
			register: [
				hidden("inner", {
					calculate: "if(#form/flag = 'blue', #form/loop, 7)",
				}),
				hidden("loop", { calculate: "#form/inner" }),
				...copies,
				hidden("day", { calculate: "#form/copy_11" }, "seen_on"),
			],
		});
		expect(hiddenWriterVerdicts(built)[0]?.findings).toEqual([
			{ reason: "type", path: [], type: "int" },
		]);
	});

	it("distinguishes a Hidden clock from a restored timestamp's text", () => {
		const built = doc({
			properties: [
				{ name: "visit_date", label: "Visit date", data_type: "date" },
				{ name: "previous", label: "Previous visit", data_type: "datetime" },
			],
			followUp: [
				{
					...hidden("copy", { calculate: "#patient/previous" }, "visit_date"),
					answerType: "datetime",
				},
			],
		});
		expect(hiddenWriterVerdicts(built)[0]?.findings).toEqual([
			{ reason: "type", path: [], type: "datetime" },
		]);
	});

	it("types a starting value that reads the case as the property it reads", () => {
		const date = f({
			kind: "date",
			id: "visit",
			label: "Visit",
			caseWrite: { caseType: "patient", property: "visit_date" },
		});
		const preloaded = doc({
			register: [date],
			followUp: [
				hidden("start", { default_value: "#patient/visit_date" }, "visit_date"),
			],
		});
		const inference = inferExpressionTypes(preloaded);
		expect(inference.hiddenOpinions.get(uuid("start"))?.opinion).toBe("date");
		expect(inference.hiddenTypes.get(uuid("start"))).toBe("date");
		expect(inference.writerOpinions.get("patient")?.get("visit_date")).toEqual(
			new Set(["date"]),
		);
		expect(hiddenWriterVerdicts(preloaded)).toEqual([]);
		// An independent text writer contributes its own spelling. The date
		// question still casts that spelling when the case supplies it.
		for (const value of [
			{ default_value: "'not-a-date'" },
			{ calculate: "'not-a-date'" },
		]) {
			const mixed = doc({
				register: [hidden("start", value, "visit_date")],
				followUp: [date],
			});
			expect(propertyType(mixed, "visit_date")).toBe("text");
			expect(hiddenWriterVerdicts(mixed)).toEqual([]);
		}
	});
});

describe("writer opinions beside a case operation's write", () => {
	it.each(["direct", "operation"] as const)(
		"keeps a copied list answer through a %s write while its aliases settle",
		(writer) => {
			const build = (declared: boolean, textWriter = false) => {
				const property = "picked_codes";
				const built = doc({
					properties: [
						{
							name: property,
							label: "Picked codes",
							...(declared && { data_type: "multi_select" as const }),
						},
					],
					register: textWriter
						? [
								f({
									kind: "text",
									id: "description",
									label: "Description",
									caseWrite: { caseType: "patient", property },
								}),
							]
						: [],
					followUp: [
						f({ kind: "text", id: "mode", uuid: uuid("mode") }),
						f({
							kind: "multi_select",
							id: "codes",
							uuid: uuid("codes"),
							label: "Codes",
							options: [
								{ value: "one", label: "One" },
								{ value: "two", label: "Two" },
							],
						}),
						hidden("padded", {
							calculate: "if(#form/note = 'pad', ' one ', #form/codes)",
						}),
						// The choice arm is itself a copy. Its type arrives after
						// the first pass has already seen text beside the list.
						hidden("original", { calculate: "#form/codes" }),
						hidden("mixed", {
							calculate:
								"if(#form/note = 'keep', #form/original, #form/padded)",
						}),
						hidden("copy", { calculate: "#form/mixed" }),
						hidden(
							"result",
							{ calculate: "#form/copy" },
							writer === "direct" ? property : undefined,
						),
					],
				});
				return writer === "direct"
					? built
					: withFollowUpWrites(built, [
							{
								property,
								value: ifExpr(
									eq(fieldValue("mode"), literalValue("save")),
									fieldValue("result"),
									fieldValue("codes"),
								),
							},
						]);
			};
			for (const declared of [false, true]) {
				const built = build(declared);
				const facts = inferExpressionTypes(built);
				expect(facts.hiddenTypes.get(uuid("result"))).toBe("multi_select");
				expect(propertyType(built, "picked_codes")).toBe("multi_select");
				expect(
					facts.writerOpinions.get("patient")?.get("picked_codes"),
				).toEqual(new Set(["multi_select"]));
				expect(
					facts.submittedOutputs.get(uuid("result"))?.map(({ type }) => type),
				).toContain("text");
				expect(validate(built)).toEqual([]);
			}
			const mixed = build(false, true);
			expect(propertyType(mixed, "picked_codes")).toBe("text");
			expect(validate(mixed)).toEqual([]);
			expect(validate(build(true, true))).toContainEqual(
				expect.objectContaining({ code: "FIELD_KIND_PROPERTY_TYPE_MISMATCH" }),
			);
		},
	);

	it("keeps a copied text answer out of a list when only its destination gives it a choice type", () => {
		const built = doc({
			properties: [
				{ name: "stage", label: "Stage", data_type: "single_select" },
				{ name: "codes", label: "Codes", data_type: "multi_select" },
			],
			followUp: [
				hidden("source", { calculate: "'blue sky'" }, "stage"),
				hidden("copy", { calculate: "#form/source" }, "codes"),
			],
		});
		expect(inferExpressionTypes(built).hiddenTypes.get(uuid("source"))).toBe(
			"single_select",
		);
		expect(hiddenWriterVerdicts(built)[0]?.findings).toEqual([
			{ reason: "type", path: [], type: "text" },
		]);
	});

	const status = f({
		kind: "single_select",
		id: "stage",
		label: "Stage",
		caseWrite: { caseType: "patient", property: "stage" },
		options: [
			{ value: "open", label: "Open" },
			{ value: "closed", label: "Closed" },
		],
	});
	const amount = f({
		kind: "decimal",
		id: "amount",
		label: "Amount",
		caseWrite: { caseType: "patient", property: "amount" },
	});
	const properties = [
		{ name: "stage", label: "Stage" },
		{ name: "amount", label: "Amount" },
	];

	it("counts a Hidden Value's text that a choice property stores as that choice type", () => {
		const agreeing = withFollowUpWrites(
			doc({
				register: [status],
				properties,
				followUp: [hidden("closing", { calculate: "'closed'" }, "stage")],
			}),
			[{ property: "stage", value: literalValue("open") }],
		);
		expect(
			inferExpressionTypes(agreeing)
				.writerOpinions.get("patient")
				?.get("stage"),
		).toEqual(new Set(["single_select"]));
		expect(validate(agreeing)).toEqual([]);
		const mixed = withFollowUpWrites(
			doc({
				register: [status],
				properties,
				followUp: [hidden("closing", { calculate: "now()" }, "stage")],
			}),
			[{ property: "stage", value: literalValue("open") }],
		);
		expect(validate(mixed)).toEqual([]);
		expect(
			inferExpressionTypes(mixed).propertyTypes.get("patient")?.get("stage")
				?.type,
		).toBe("text");
	});

	it("counts a Hidden Value's integer that a decimal property stores as decimal", () => {
		const agreeing = withFollowUpWrites(
			doc({
				register: [amount],
				properties,
				followUp: [hidden("rounded", { calculate: "round(2.5)" }, "amount")],
			}),
			[{ property: "amount", value: literalValue(1.5) }],
		);
		expect(
			inferExpressionTypes(agreeing)
				.writerOpinions.get("patient")
				?.get("amount"),
		).toEqual(new Set(["decimal"]));
		expect(validate(agreeing)).toEqual([]);
		const mixed = withFollowUpWrites(
			doc({
				register: [amount],
				properties,
				followUp: [hidden("rounded", { calculate: "now()" }, "amount")],
			}),
			[{ property: "amount", value: literalValue(1.5) }],
		);
		expect(validate(mixed)).toEqual([]);
		expect(
			inferExpressionTypes(mixed).propertyTypes.get("patient")?.get("amount")
				?.type,
		).toBe("text");
	});

	it("refuses only the Hidden Value whose value a declared type does not store", () => {
		const ageProperties = [
			{ name: "age", label: "Age", data_type: "int" as const },
		];
		const withHidden = withFollowUpWrites(
			doc({
				properties: ageProperties,
				followUp: [hidden("age_text", { calculate: "'abc'" }, "age")],
			}),
			[{ property: "age", value: literalValue(5) }],
		);
		expect(
			inferExpressionTypes(withHidden)
				.writerOpinions.get("patient")
				?.get("age"),
		).toEqual(new Set(["int"]));
		expect(validate(withHidden).map((error) => error.code)).toEqual([
			"HIDDEN_VALUE_WRITER_TYPE_MISMATCH",
		]);
		const operationAlone = withFollowUpWrites(
			doc({ properties: ageProperties }),
			[{ property: "age", value: literalValue(5) }],
		);
		expect(validate(operationAlone)).toEqual([]);
	});

	it("counts a question's integer that a decimal property stores as decimal", () => {
		const count = f({
			kind: "int",
			id: "count",
			label: "Count",
			caseWrite: { caseType: "patient", property: "amount" },
		});
		const declared = [
			{ name: "amount", label: "Amount", data_type: "decimal" as const },
		];
		// The question's integer and the operation's decimal both fit the
		// decimal property, so the operation meets no conflicting writer.
		const beside = withFollowUpWrites(
			doc({ register: [count], properties: declared }),
			[{ property: "amount", value: literalValue(1.5) }],
		);
		expect(
			inferExpressionTypes(beside).writerOpinions.get("patient")?.get("amount"),
		).toEqual(new Set(["decimal"]));
		expect(validate(beside)).toEqual([]);
		// Without a declaration the question and the decimal question beside it
		// agree on decimal, and the operation's decimal fits it too.
		const undeclared = withFollowUpWrites(
			doc({ register: [count], followUp: [amount], properties }),
			[{ property: "amount", value: literalValue(1.5) }],
		);
		expect(propertyType(undeclared, "amount")).toBe("decimal");
		expect(
			inferExpressionTypes(undeclared)
				.writerOpinions.get("patient")
				?.get("amount"),
		).toEqual(new Set(["decimal"]));
		expect(validate(undeclared)).toEqual([]);
	});

	it("finds a shared text property for a Hidden Value that captures a day or a moment", () => {
		const raw = doc({
			register: [hidden("first", { calculate: "'abc'" }, "untyped")],
			followUp: [hidden("second", { calculate: "now()" }, "untyped")],
		});
		expect(
			inferExpressionTypes(raw).writerOpinions.get("patient")?.get("untyped"),
		).toEqual(new Set(["text"]));
		expect(propertyType(raw, "untyped")).toBe("text");
		// A date beside text uses the same shared property.
		const joined = doc({
			register: [hidden("first", { calculate: "'abc'" }, "untyped")],
			followUp: [hidden("second", { calculate: "today()" }, "untyped")],
		});
		expect(
			inferExpressionTypes(joined)
				.writerOpinions.get("patient")
				?.get("untyped"),
		).toEqual(new Set(["text"]));
	});

	it("gives an operation's write the held class the gate reads, so a yes or no Hidden Value decides its branch", () => {
		const choose = (cond: string) => ({
			kind: "if" as const,
			cond: fieldValue(cond),
			// biome-ignore lint/suspicious/noThenProperty: Stored AST branch is an object, never a callable thenable.
			then: literalValue("a"),
			else: literalValue("b"),
		});
		// `seen` is a condition Core holds as BooleanData, and `copy` holds
		// what it copies; both stand as the branch's condition, as the gate
		// reads them. `note` is text, which stands as no condition.
		const built = withFollowUpWrites(
			doc({
				followUp: [
					hidden("seen", { calculate: "#form/note = 'x'" }),
					hidden("copy", { calculate: "#form/seen" }),
				],
				properties: ["by_flag", "by_copy", "by_text"].map((name) => ({
					name,
					label: name,
				})),
			}),
			[
				{ property: "by_flag", value: choose("seen") },
				{ property: "by_copy", value: choose("copy") },
				{ property: "by_text", value: choose("note") },
			],
		);
		const inference = inferExpressionTypes(built);
		expect(inference.hiddenHeld.get(uuid("seen"))).toBe("boolean");
		expect(inference.hiddenHeld.get(uuid("copy"))).toBe("boolean");
		const opinions = inference.writerOpinions.get("patient");
		expect(opinions?.get("by_flag")).toEqual(new Set(["text"]));
		expect(opinions?.get("by_copy")).toEqual(new Set(["text"]));
		expect(opinions?.get("by_text")).toEqual(new Set());
		expect(propertyType(built, "by_flag")).toBe("text");
		// The gate admits the two the opinions read, and refuses the text one.
		const admitted = produce(built, (draft) => {
			const operation = draft.forms[FOLLOW_UP].caseOperations?.at(-1);
			if (operation?.action === "update")
				operation.writes = operation.writes?.filter(
					(write) => write.property !== "by_text",
				);
		});
		expect(validate(admitted)).toEqual([]);
		expect(validate(built).length).toBeGreaterThan(0);
	});

	it("uses text for a Hidden Value whose branches write a number or a clock", () => {
		const built = doc({
			register: [
				hidden(
					"mixed",
					{ calculate: "if(#form/flag = 'yes', 1, now())" },
					"seen",
				),
			],
		});
		expect(
			inferExpressionTypes(built).writerOpinions.get("patient")?.get("seen"),
		).toEqual(new Set(["text"]));
	});
});

describe("what Core holds for a Hidden Value", () => {
	it("follows the source slot: a calculate keeps its result's class, a default the bind's", () => {
		const built = doc({
			register: [
				hidden("calculated", { calculate: "1" }),
				hidden("started", { default_value: "1" }),
				hidden("text", { calculate: "'x'" }),
				hidden("now", { calculate: "now()" }),
				hidden("stamped", { default_value: "now()" }, "stamped_at"),
				f({
					kind: "datetime",
					id: "stamp_question",
					label: "Stamp",
					caseWrite: { caseType: "patient", property: "stamped_at" },
				}),
			],
		});
		const held = inferExpressionTypes(built).hiddenHeld;
		// Recalculate.wrapData stores a number as IntegerData whatever the bind.
		expect(held.get(uuid("calculated"))).toBe("number");
		// SetValueAction casts a default through the bind's StringData.
		expect(held.get(uuid("started"))).toBe("string");
		expect(held.get(uuid("text"))).toBe("string");
		expect(held.get(uuid("now"))).toBe("date");
		// An xsd:dateTime bind casts the default to DateTimeData.
		expect(held.get(uuid("stamped"))).toBe("date");
	});
});

describe("clock loss", () => {
	it.each(["untyped", "text"] as const)(
		"carries a clock through %s calculations in bounded passes without restoring its time",
		(answerType) => {
			for (const count of [8, 64]) {
				const seed = f({
					uuid: uuid("seed"),
					kind: "hidden",
					id: "seed",
					answerType: "datetime",
					calculate: { kind: "now" },
				});
				const chain = Array.from({ length: count }, (_, index) => {
					const id = `copy_${index}`;
					return f({
						uuid: uuid(id),
						kind: "hidden",
						id,
						answerType,
						calculate: fieldValue(index ? `copy_${index - 1}` : "seed"),
					});
				});
				const last = `copy_${count - 1}`;
				const saved = hidden("save", { calculate: `#form/${last}` }, "stamp");
				const built = doc({ register: [seed, ...chain, saved] });
				const transfers = vi.spyOn(rules, "calculatedAssignmentType");
				try {
					const facts = inferExpressionTypes(built);
					expect(facts.hiddenTypes.get(uuid(last))).toBe("datetime");
					expect(facts.hiddenHeld.get(uuid(last))).toBe("date");
					expect(facts.clockLost.has(uuid("seed"))).toBe(false);
					expect(facts.clockLost.has(uuid(last))).toBe(true);
					expect(facts.clockLost.has(uuid("save"))).toBe(true);
					expect(transfers.mock.calls.length).toBeGreaterThanOrEqual(count);
					expect(transfers.mock.calls.length).toBeLessThanOrEqual(count * 20);
				} finally {
					transfers.mockRestore();
				}
			}
		},
	);

	it("keeps the source type and held class separate from a clock copy's submitted cast", () => {
		const copies = ["day", "part", "number", "empty"].map((source) =>
			f({
				id: `copy_${source}`,
				uuid: uuid(`copy_${source}`),
				kind: "hidden",
				answerType: "datetime",
				calculate: fieldValue(source),
			}),
		);
		const built = doc({
			register: [
				...copies,
				f({ id: "clock", uuid: uuid("clock"), kind: "time", label: "Clock" }),
				hidden("day", { calculate: "today()" }),
				hidden("part", { calculate: "#form/clock" }),
				hidden("number", { calculate: "7" }),
				f({
					id: "empty",
					uuid: uuid("empty"),
					kind: "hidden",
					answerType: "datetime",
					calculate: literalValue(""),
				}),
			],
		});
		const facts = inferExpressionTypes(built);
		for (const [source, type, held, submitted] of [
			["day", "date", "date", "datetime"],
			["part", "time", "string", "time"],
			["number", "int", "number", "int"],
			["empty", undefined, "string", undefined],
		] as const) {
			const copy = uuid(`copy_${source}`);
			expect(facts.hiddenTypes.get(copy)).toBe(type);
			expect(facts.hiddenHeld.get(copy)).toBe(held);
			expect(facts.submittedOutputs.get(copy)).toMatchObject([
				{ type: submitted, blank: source === "empty" },
			]);
		}
	});

	it("resolves clocks in reverse dependency order without following the call stack", () => {
		const count = 2500;
		const fields = Array.from({ length: count }, (_, index) => {
			const id = `clock_${index}`;
			return f({
				id,
				uuid: uuid(id),
				kind: "hidden",
				answerType: "datetime",
				calculate:
					index === count - 1
						? { kind: "now" }
						: fieldValue(`clock_${index + 1}`),
			});
		});
		const built = doc({ register: fields });
		const facts = inferExpressionTypes(built);
		expect(facts.hiddenTypes.get(uuid("clock_0"))).toBe("datetime");
		expect(facts.hiddenHeld.get(uuid("clock_0"))).toBe("date");
		expect(facts.submittedOutputs.get(uuid("clock_0"))).toMatchObject([
			{ type: "datetime", clockLost: false, blank: false },
		]);
	});

	it.each([16, 64])(
		"bounds transfers through %i calculations with their own starting answers",
		(count) => {
			const seed = f({
				id: "seed",
				uuid: uuid("seed"),
				kind: "hidden",
				default_value: literalValue(7),
			});
			const relays = Array.from({ length: count }, (_, index) => {
				const id = `relay_${index}`;
				return f({
					id,
					uuid: uuid(id),
					kind: "hidden",
					default_value: literalValue("blue"),
					calculate: fieldValue(index ? `relay_${index - 1}` : "seed"),
				});
			});
			const last = `relay_${count - 1}`;
			const early = f({
				id: "early",
				uuid: uuid("early"),
				kind: "hidden",
				default_value: fieldValue(last),
			});
			const capture = f({
				id: "captured",
				uuid: uuid("captured"),
				kind: "hidden",
				default_value: fieldValue(last),
				caseWrite: { caseType: "patient", property: "saved" },
			});
			// These defaults can read the seed, never the relays. They do
			// not distinguish the relays' intermediate expiry times.
			const interleaved = relays.flatMap((relay, index) => [
				relay,
				f({
					id: `other_${index}`,
					uuid: uuid(`other_${index}`),
					kind: "hidden",
					default_value: fieldValue("seed"),
				}),
			]);
			for (const mode of ["uncaptured", "captured", "interleaved"]) {
				const readsDefault = mode !== "uncaptured";
				const chain = mode === "interleaved" ? interleaved : relays;
				const built = doc({
					register: readsDefault
						? [early, seed, ...chain, capture]
						: [seed, ...chain],
				});
				// Count the actual receiving conversions, including provisional
				// passes. The last default can see blue, while the settled answer
				// comes from the seed. Earlier overwritten answers reach neither.
				const transfers = vi.spyOn(rules, "calculatedAssignmentType");
				try {
					const facts = inferExpressionTypes(built);
					expect(facts.hiddenTypes.get(uuid(last))).toBe("int");
					expect(facts.submittedOutputs.get(uuid(last))).toMatchObject([
						{ type: "int" },
					]);
					if (readsDefault) {
						expect(facts.submittedOutputs.get(uuid("early"))).toMatchObject([
							{ blank: true },
						]);
						expect(facts.propertyTypes.get("patient")?.get("saved")?.type).toBe(
							"text",
						);
					}
					if (mode === "interleaved")
						expect(facts.submittedOutputs.get(uuid("other_0"))).toMatchObject([
							{ type: "int" },
						]);
					expect(transfers.mock.calls.length).toBeGreaterThanOrEqual(count);
					expect(transfers.mock.calls.length).toBeLessThanOrEqual(
						count * (readsDefault ? 8 : 2),
					);
				} finally {
					transfers.mockRestore();
				}
			}
		},
	);

	it.each(["date", "time"] as const)(
		"preserves the automatic starting clock bind through a %s copy",
		(kind) => {
			const built = doc({
				properties: [
					{ name: "seen_at", label: "Seen", data_type: "datetime" },
					{ name: "part", label: "Part", data_type: kind },
				],
				followUp: [
					hidden("carried", { default_value: "#patient/seen_at" }, "seen_at"),
					f({
						uuid: uuid("part"),
						kind: "hidden",
						id: "part",
						answerType: kind,
						calculate: "#form/carried",
						caseWrite: { caseType: "patient", property: "part" },
					}),
				],
			});
			const facts = inferExpressionTypes(built);
			expect(facts.hiddenHeld.get(uuid("carried"))).toBe("date");
			expect(hiddenWriterVerdicts(built)).toEqual([]);
		},
	);

	it.each(["direct", "relay", "earlier default"] as const)(
		"checks the starting answer captured before a calculation clears it (%s)",
		(route) => {
			const stage = f({
				uuid: uuid("stage"),
				kind: "hidden",
				id: "stage",
				default_value: "'blue'",
				calculate: "''",
			});
			const relay = hidden(
				"relay",
				{ calculate: "#form/stage" },
				"final_count",
			);
			const captured = hidden(
				"captured",
				{
					default_value: route === "direct" ? "#form/stage" : "#form/relay",
				},
				"count",
			);
			const built = doc({
				register:
					route === "earlier default"
						? [captured, stage, relay]
						: [stage, relay, captured],
				properties: [
					{ name: "count", label: "Count", data_type: "int" },
					{ name: "final_count", label: "Final count", data_type: "int" },
				],
			});
			// The relay carries blue during the cascade, then submits blank.
			expect(
				inferExpressionTypes(built).submittedOutputs.get(uuid("relay")),
			).toMatchObject([{ blank: true }]);
			expect(hiddenWriterVerdicts(built)).toMatchObject(
				route === "earlier default"
					? []
					: [
							{
								writer: { field: uuid("captured") },
								findings: [{ reason: "type", path: [], type: "text" }],
							},
						],
			);
		},
	);

	it.each(["before", "after"] as const)(
		"checks a default captured %s a second starting assignment",
		(order) => {
			const captured = hidden(
				"captured",
				{ default_value: "#form/latched" },
				"count",
			);
			const latched = hidden(
				"latched",
				{ default_value: "#form/relay" },
				"saved",
			);
			const built = doc({
				register: [
					f({
						kind: "hidden",
						id: "stage",
						default_value: "'blue'",
						calculate: "7",
					}),
					hidden("relay", { calculate: "#form/stage" }),
					...(order === "before" ? [captured, latched] : [latched, captured]),
				],
				properties: [
					{ name: "count", label: "Count", data_type: "int" },
					{ name: "saved", label: "Saved", data_type: "text" },
				],
			});
			const { submittedOutputs } = inferExpressionTypes(built);
			// The second setvalue retains the temporary text for its own
			// case write. Only a subsequent default can read it.
			expect(
				submittedOutputs.get(uuid("latched"))?.map(({ type }) => type),
			).toContain("text");
			if (order === "before") {
				expect(
					submittedOutputs.get(uuid("captured"))?.every(({ blank }) => blank),
				).toBe(true);
				expect(hiddenWriterVerdicts(built)).toEqual([]);
			} else {
				expect(hiddenWriterVerdicts(built)).toMatchObject([
					{
						writer: { field: uuid("captured") },
						findings: [{ reason: "type", path: [], type: "text" }],
					},
				]);
			}
		},
	);

	it.each(["before", "after", "triggered again"] as const)(
		"checks a relay captured between starting assignments (%s)",
		(order) => {
			const stage = f({
				kind: "hidden",
				id: "stage",
				default_value: order === "triggered again" ? "7" : "'blue'",
				calculate: "7",
			});
			const relay = f({
				kind: "hidden",
				id: "relay",
				uuid: uuid("relay"),
				default_value: order === "triggered again" ? "'blue'" : "7",
				calculate: "#form/stage",
			});
			const captured = hidden(
				"captured",
				{ default_value: "#form/relay" },
				"count",
			);
			const built = doc({
				register:
					order === "before"
						? [stage, captured, relay]
						: order === "after"
							? [stage, relay, captured]
							: [relay, stage, captured],
				properties: [{ name: "count", label: "Count", data_type: "int" }],
			});
			// A relay's own default can overwrite a triggered calculation,
			// and a subsequent trigger can overwrite its default.
			expect(
				inferExpressionTypes(built).submittedOutputs.get(uuid("relay")),
			).toMatchObject([{ type: "int" }]);
			expect(hiddenWriterVerdicts(built)).toMatchObject(
				order === "before"
					? [
							{
								writer: { field: uuid("captured") },
								findings: [{ reason: "type", path: [], type: "text" }],
							},
						]
					: [],
			);
		},
	);

	it.each(["hidden", "visible", "indirect", "later", "both sides"] as const)(
		"uses a condition to trigger a replacement before capture (%s)",
		(mode) => {
			const stage =
				mode === "visible"
					? f({
							kind: "text",
							id: "stage",
							label: "Stage",
							default_value: "'yes'",
						})
					: hidden("stage", { default_value: "'yes'" });
			const captured = hidden(
				"captured",
				{ default_value: "#form/relay" },
				"count",
			);
			const built = doc({
				register: [
					...(mode === "both sides"
						? [hidden("early", { default_value: "'yes'" })]
						: []),
					f({
						kind: "hidden",
						id: "relay",
						default_value: "'blue'",
						calculate:
							mode === "both sides"
								? "if(#form/early = 'yes' or #form/stage = 'yes', 1, 2)"
								: mode === "indirect"
									? "if(#form/operand = 'yes', 1, 2)"
									: "if(#form/stage = 'yes', 1, 2)",
					}),
					...(mode === "indirect"
						? [hidden("operand", { calculate: "#form/stage" })]
						: []),
					...(mode === "later" ? [captured, stage] : [stage, captured]),
				],
				properties: [{ name: "count", label: "Count", data_type: "int" }],
			});
			if (mode !== "later") {
				expect(
					inferExpressionTypes(built).submittedOutputs.get(uuid("captured")),
				).toContainEqual(expect.objectContaining({ type: "int" }));
			}
			expect(hiddenWriterVerdicts(built)).toMatchObject(
				mode === "later"
					? [
							{
								writer: { field: uuid("captured") },
								findings: [{ reason: "type", path: [], type: "text" }],
							},
						]
					: [],
			);
		},
	);

	it.each(["blank", "number", "indirect", "later"] as const)(
		"checks the row answer after insert actions (%s)",
		(mode) => {
			const stage = hidden("stage", {
				default_value: mode === "blank" ? "#form/rows/later" : "7",
			});
			const relay = f({
				kind: "hidden",
				uuid: uuid("relay"),
				id: "relay",
				default_value: "'blue'",
				calculate:
					mode === "indirect" ? "#form/rows/operand" : "#form/rows/stage",
			});
			const built = saveCountPerRow(
				[
					f({
						kind: "repeat",
						id: "rows",
						uuid: uuid("rows"),
						repeat_mode: "user_controlled",
						children: [
							...(mode === "indirect"
								? [hidden("operand", { calculate: "#form/rows/stage" })]
								: []),
							...(mode === "later" ? [relay, stage] : [stage, relay]),
							...(mode === "blank"
								? [hidden("later", { default_value: "'blue'" })]
								: []),
						],
					}),
				],
				"relay",
			);
			// Stage triggers a direct reader even with a blank assignment.
			// A subsequent default on that reader survives the rooted pass.
			// A later trigger or a reader reached only indirectly reruns it.
			expect(hiddenWriterVerdicts(built)).toMatchObject(
				mode === "blank" || mode === "number"
					? [
							{
								writer: { field: uuid("relay") },
								findings: [{ reason: "type", path: [], type: "text" }],
							},
						]
					: [],
			);
		},
	);

	it.each(["root", "outer row", "settled relay"] as const)(
		"checks a row default against the settled %s answer",
		(mode) => {
			const stage = f({
				kind: "hidden",
				id: "stage",
				default_value: "'blue'",
				...(mode === "settled relay" && { calculate: "7" }),
			});
			const rows = f({
				kind: "repeat",
				id: "rows",
				uuid: uuid("rows"),
				repeat_mode: "user_controlled",
				children: [
					hidden("captured", {
						default_value:
							mode === "outer row"
								? "#form/visits/stage"
								: mode === "root"
									? "#form/stage"
									: "#form/relay",
					}),
				],
			});
			const built = saveCountPerRow(
				mode === "outer row"
					? [
							f({
								kind: "repeat",
								id: "visits",
								repeat_mode: "user_controlled",
								children: [rows, stage],
							}),
						]
					: mode === "root"
						? [rows, stage]
						: [stage, hidden("relay", { calculate: "#form/stage" }), rows],
				"captured",
			);
			// A worker inserts a row after the enclosing form or row has
			// finished opening, regardless of the order of the fields.
			if (mode === "settled relay")
				expect(
					inferExpressionTypes(built).submittedOutputs.get(uuid("captured")),
				).toMatchObject([{ blank: false, type: "int" }]);
			expect(hiddenWriterVerdicts(built)).toMatchObject(
				mode === "settled relay"
					? []
					: [
							{
								writer: { field: uuid("captured") },
								findings: [{ reason: "type", path: [], type: "text" }],
							},
						],
			);
		},
	);

	it("follows now() through two Hidden Values into a date-and-time write", () => {
		const built = doc({
			register: [
				hidden("first", { calculate: "now()" }),
				hidden("second", { calculate: "#form/first" }),
				hidden("saved", { calculate: "#form/second" }, "seen_at"),
			],
			followUp: [hidden("direct", { calculate: "now()" }, "seen_at")],
			properties: [
				{
					name: "seen_at",
					label: "Seen",
					data_type: "datetime",
				},
			],
		});
		const inference = inferExpressionTypes(built);
		expect([...inference.clockLost].sort()).toEqual(
			[uuid("first"), uuid("second"), uuid("saved")].sort(),
		);
		// A date-and-time bind keeps the clock of now() itself.
		expect(inference.clockLost.has(uuid("direct"))).toBe(false);
		expect(
			hiddenWriterVerdicts(built).map((verdict) => [
				verdict.writer.field,
				verdict.findings,
			]),
		).toEqual([
			[uuid("saved"), [{ reason: "clock-lost", path: [], type: "datetime" }]],
		]);
	});

	it("carries a lost clock through one branch of an if", () => {
		const built = doc({
			register: [
				hidden("first", { calculate: "now()" }),
				hidden(
					"branch",
					{ calculate: "if(#form/flag = 'yes', #form/first, '')" },
					"seen_at",
				),
			],
			properties: [
				{
					name: "seen_at",
					label: "Seen",
					data_type: "datetime",
				},
			],
		});
		expect(inferExpressionTypes(built).clockLost.has(uuid("branch"))).toBe(
			true,
		);
		expect(hiddenWriterVerdicts(built)[0]?.findings).toEqual([
			{ reason: "clock-lost", path: ["if", "then"], type: "datetime" },
		]);
	});

	it("settles a copy cycle with both members' clocks lost", () => {
		const built = doc({
			register: [
				hidden("a", {
					calculate: "if(#form/flag = 'yes', now(), #form/b)",
				}),
				hidden("b", { calculate: "#form/a" }),
			],
		});
		const lost = inferExpressionTypes(built).clockLost;
		expect(lost.has(uuid("a"))).toBe(true);
		expect(lost.has(uuid("b"))).toBe(true);
	});

	it("keeps a copy of date-and-time text and a date its clock or day", () => {
		const built = doc({
			register: [
				f({
					kind: "datetime",
					id: "seen",
					label: "Seen",
					caseWrite: { caseType: "patient", property: "seen" },
				}),
			],
			followUp: [
				// A case property reads as StringData, which never loses a clock.
				hidden("text_copy", { calculate: "#patient/seen" }),
				hidden("day", { calculate: "today()" }),
				hidden("explicit_day", { calculate: "date(now())" }),
			],
		});
		const inference = inferExpressionTypes(built);
		expect(inference.hiddenTypes.get(uuid("text_copy"))).toBe("datetime");
		expect(inference.hiddenHeld.get(uuid("text_copy"))).toBe("string");
		expect(inference.clockLost.size).toBe(0);
	});
	it("holds a starting value read from the case's date and time as a date, so a copy under a text bind loses its clock", () => {
		const chain = (carried: FieldSpec): FieldSpec[] => [
			carried,
			hidden("text_copy", { calculate: "#form/carried" }),
			hidden("saved", { calculate: "#form/text_copy" }, "checked_at"),
		];
		const properties = [
			{ name: "seen_at", label: "Seen", data_type: "datetime" as const },
			{ name: "checked_at", label: "Checked", data_type: "datetime" as const },
		];
		const preloaded = doc({
			// The form opens it showing the case's date and time.
			followUp: chain(
				hidden("carried", { default_value: "#patient/seen_at" }, "seen_at"),
			),
			properties,
		});
		const inference = inferExpressionTypes(preloaded);
		// SetValueAction casts the starting value through DateTimeData.
		expect(inference.hiddenHeld.get(uuid("carried"))).toBe("date");
		expect(inference.clockLost.has(uuid("carried"))).toBe(false);
		expect(inference.clockLost.has(uuid("text_copy"))).toBe(true);
		expect(
			hiddenWriterVerdicts(preloaded).map((verdict) => [
				verdict.writer.field,
				verdict.findings,
			]),
		).toEqual([
			[uuid("saved"), [{ reason: "clock-lost", path: [], type: "datetime" }]],
		]);
		// With no value the field stays blank text.
		const blank = doc({
			register: chain(
				f({
					uuid: uuid("carried"),
					kind: "hidden",
					id: "carried",
					caseWrite: { caseType: "patient", property: "seen_at" },
				}),
			),
			properties,
		});
		expect(inferExpressionTypes(blank).hiddenHeld.get(uuid("carried"))).toBe(
			"string",
		);
		expect(inferExpressionTypes(blank).clockLost.size).toBe(0);
		expect(hiddenWriterVerdicts(blank)).toEqual([]);
	});
});

describe("the inference fingerprint", () => {
	it("moves with an inferred fact and stays with an unrelated edit", () => {
		const base = doc({
			register: [hidden("score", { calculate: "1" }, "score")],
		});
		const retyped = doc({
			register: [hidden("score", { calculate: "'high'" }, "score")],
		});
		const relabelled = doc({
			register: [
				hidden("score", { calculate: "1" }, "score"),
				f({ kind: "text", id: "other", label: "Other" }),
			],
		});
		expect(inferenceFingerprint(retyped)).not.toBe(inferenceFingerprint(base));
		expect(inferenceFingerprint(relabelled)).toBe(inferenceFingerprint(base));
	});
});

describe("whether a field move keeps expression facts", () => {
	const built = () =>
		doc({
			register: [
				f({ uuid: uuid("count"), kind: "int", id: "count", label: "Count" }),
				hidden("copy", { calculate: "#form/count" }),
				f({ uuid: uuid("plain"), kind: "text", id: "plain", label: "Plain" }),
				f({
					uuid: uuid("saved"),
					kind: "text",
					id: "saved",
					label: "Saved",
					caseWrite: { caseType: "patient", property: "saved" },
				}),
				f({
					uuid: uuid("entries"),
					kind: "repeat",
					id: "entries",
					children: [f({ kind: "text", id: "inside", label: "Inside" })],
				}),
			],
		});
	it("can use the form structure alone for an unrelated question", () => {
		expect(
			moveKeepsExpressionFacts(
				built(),
				new Set([uuid("plain")]),
				uuid("entries"),
			),
		).toBe(true);
	});
	it("keeps the inferred type of a direct save even when a repeat changes its cardinality", () => {
		const before = built();
		const field = uuid("saved");
		const parent = uuid("entries");
		expect(moveKeepsExpressionFacts(before, new Set([field]), parent)).toBe(
			true,
		);
		const after = appliedBatch(before, [
			{ kind: "moveField", uuid: field, toParentUuid: parent, after: null },
		]).doc;
		expect(after.fieldOrder[parent]).toContain(field);
		expect(inferenceFingerprint(after)).toBe(inferenceFingerprint(before));
	});
	it.each([
		["a question a Hidden Value reads", "count"],
		["a Hidden Value", "copy"],
	])("derives it again for %s", (_, name) => {
		const before = built();
		expect(
			moveKeepsExpressionFacts(before, new Set([uuid(name)]), uuid("entries")),
		).toBe(false);
	});
});

describe("the clock-keeping date", () => {
	const JOIN =
		"date(format-date(if(#form/day = '' or #form/clock = '', '', concat(#form/day, 'T', #form/clock)), '%Y-%m-%dT%H:%M:%S.%3%Z'))";
	const parts: FieldSpec[] = [
		f({ kind: "date", id: "day", label: "Day" }),
		f({ kind: "time", id: "clock", label: "Clock" }),
	];
	it("holds its clock as a date and time, whether its Hidden Value writes a property or none", () => {
		const built = doc({
			register: [
				...parts,
				hidden("joined", { calculate: JOIN }),
				hidden("saved", { calculate: JOIN }, "seen_at"),
			],
			properties: [{ name: "seen_at", label: "Seen", data_type: "datetime" }],
		});
		const inference = inferExpressionTypes(built);
		for (const name of ["joined", "saved"]) {
			expect(inference.hiddenTypes.get(uuid(name))).toBe("datetime");
			// R3 binds both xsd:dateTime, so Recalculate.wrapData keeps the
			// Date as DateTimeData with its clock.
			expect(inference.hiddenHeld.get(uuid(name))).toBe("date");
			expect(inference.clockLost.has(uuid(name))).toBe(false);
		}
		expect(hiddenWriterVerdicts(built)).toEqual([]);
	});
	it("loses its clock under a text property's bind, which R3 follows", () => {
		const built = doc({
			register: [...parts, hidden("as_text", { calculate: JOIN }, "noted")],
			properties: [{ name: "noted", label: "Noted", data_type: "text" }],
		});
		expect(inferExpressionTypes(built).clockLost.has(uuid("as_text"))).toBe(
			true,
		);
	});
});

it("keeps a 64-bit starting answer numeric in a formula and stores its submitted digits in a case", () => {
	const built = doc({
		register: [
			f({
				uuid: uuid("large"),
				kind: "hidden",
				id: "large",
				answerType: "long",
				default_value: "'9223372036854775807'",
				caseWrite: { caseType: "patient", property: "large" },
			}),
		],
	});
	const inferred = inferExpressionTypes(built);
	expect(inferred.hiddenTypes.get(uuid("large"))).toBe("decimal");
	expect(inferred.hiddenHeld.get(uuid("large"))).toBe("number");
	expect(
		inferred.caseTypes
			.find((type) => type.name === "patient")
			?.properties.find((property) => property.name === "large")?.data_type,
	).toBe("text");
	expect(hiddenWriterVerdicts(built)).toEqual([]);
});

it("keeps an untyped starting answer's own type, as the automatic one keeps it", () => {
	// The form builder binds every Hidden Value with no type. Core holds its
	// starting answer uncast (DATATYPE_NULL's UncastData), the same text the
	// automatic `xsd:string` holds, so neither turns a date into text.
	const built = doc({
		register: [
			f({
				uuid: uuid("untyped_start"),
				kind: "hidden",
				id: "untyped_start",
				answerType: "untyped",
				default_value: "today()",
				caseWrite: { caseType: "patient", property: "untyped_seen" },
			}),
			f({
				uuid: uuid("automatic_start"),
				kind: "hidden",
				id: "automatic_start",
				default_value: "today()",
				caseWrite: { caseType: "patient", property: "automatic_seen" },
			}),
		],
	});
	const inferred = inferExpressionTypes(built);
	const patient = inferred.caseTypes.find((type) => type.name === "patient");
	for (const name of ["untyped", "automatic"]) {
		expect(inferred.hiddenTypes.get(uuid(`${name}_start`))).toBe("date");
		expect(
			patient?.properties.find((property) => property.name === `${name}_seen`)
				?.data_type,
		).toBe("date");
	}
	expect(hiddenWriterVerdicts(built)).toEqual([]);
});
