// Hidden Value writer agreement through the complete validator: a Hidden
// Value that saves to a declared property follows that declaration. Mixed
// inferred writers can store their submitted text and cast at form opening.

import { findOne } from "domutils";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	type FieldSpec,
	f,
} from "@/lib/__tests__/docHelpers";
import { mutationCommitVerdictWithPrevalidation } from "@/lib/doc/commitVerdicts";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { userFacingError } from "@/lib/doc/userFacingErrors";
import type { BlueprintDoc } from "@/lib/domain";
import {
	concat,
	dateLiteral,
	formField,
	ifExpr,
	literal,
	term,
} from "@/lib/domain/expression/builders";
import { inferExpressionTypes } from "@/lib/domain/expression/inference";
import type { Expression } from "@/lib/domain/expression/types";
import { settledCopyOf } from "@/lib/domain/settled";
import { expandDoc } from "../../expander";
import { parseXml } from "../../xmlParse";
import { runValidation } from "../runner";
import { ownArms } from "./ownArms";

const REGISTER = testUuid("writer-agreement-register");
const FOLLOW_UP = testUuid("writer-agreement-follow-up");
const CHECK_IN = testUuid("writer-agreement-check-in");
const uuid = (name: string) => testUuid(`writer-agreement-${name}`);

type Properties = NonNullable<
	NonNullable<Parameters<typeof buildDoc>[0]>["caseTypes"]
>[number]["properties"];

function doc(args: {
	readonly register?: FieldSpec[];
	readonly followUp?: FieldSpec[];
	/** A second follow-up form, for a writer beside the follow-up's own. */
	readonly checkIn?: FieldSpec[];
	readonly properties?: Properties;
}): BlueprintDoc {
	return buildDoc({
		appName: "Writer agreement",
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
							f({ kind: "text", id: "remark", label: "Remark" }),
							...(args.followUp ?? []),
						],
					},
					{
						uuid: CHECK_IN,
						name: "Check-in",
						type: "followup",
						fields: [
							f({ kind: "text", id: "comment", label: "Comment" }),
							...(args.checkIn ?? []),
						],
					},
				],
			},
		],
	});
}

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

/** The follow-up date question every Hidden-writer document shares: it
 * writes `visit_date` and fills itself from it when the form opens. */
const visitDateQuestion = f({
	uuid: uuid("visit-date"),
	kind: "date",
	id: "visit_date",
	label: "Visit date",
	caseWrite: { caseType: "patient", property: "visit_date" },
});

/** A text property the follow-up's copy reads. */
const noteQuestion = f({
	kind: "text",
	id: "note",
	label: "Note",
	caseWrite: { caseType: "patient", property: "note" },
});

const validate = (built: BlueprintDoc) =>
	runValidation(built, LOOKUP_CONTEXT_UNAVAILABLE);

describe("a saved leaf sharing the name of case metadata", () => {
	function savedLeaf(property: string, value: Expression) {
		const built = doc({
			checkIn: [
				hidden("stamp", { calculate: "now()" }),
				f({
					kind: "multi_select",
					uuid: uuid("options"),
					id: "options",
					label: "Options",
					options: [
						{ value: "a", label: "A" },
						{ value: "b", label: "B" },
					],
				}),
			],
		});
		return editDoc(built, (draft) => {
			draft.forms[CHECK_IN].caseOperations = [
				...ownArms(built.forms[CHECK_IN]),
				{
					uuid: uuid("operation"),
					id: "mark_seen",
					action: "update",
					caseType: "patient",
					target: { kind: "session" },
					placement: {
						kind: "save-to-case",
						path: ["nova_operations", "mark_seen"],
					},
					writes: [{ property, reservedName: true, value }],
				},
			];
		});
	}

	it("exports the submitted day of a copied clock to last_modified", () => {
		const stamp = term(formField(uuid("stamp")));
		const built = savedLeaf(
			"last_modified",
			ifExpr({ kind: "is-blank", left: stamp }, stamp, stamp),
		);
		expect(validate(built)).toEqual([]);
		const forms = expandDoc(built)._attachments as Record<string, string>;
		const source = Object.values(forms).find((xml) =>
			xml.includes("/case/update/last_modified"),
		);
		if (!source) throw new Error("Missing the saved update.");
		const calculate = findOne(
			(node) =>
				node.name === "bind" &&
				node.attribs.nodeset?.endsWith("/case/update/last_modified") === true,
			parseXml(source).children,
		)?.attribs.calculate;
		expect(calculate).toContain("if(");
		expect(calculate).toContain("/stamp");
		expect(calculate).not.toContain("nova_instant_");
	});

	it("checks the representation of each cond result saved as metadata", () => {
		const save = (fallback: Expression, first = term(literal(7))) =>
			validate(
				savedLeaf("status", {
					kind: "call",
					fn: "cond",
					args: [
						{ kind: "is-blank", left: term(formField(uuid("stamp"))) },
						first,
						fallback,
					],
				}),
			);
		expect(save(term(literal("saved")))).toEqual([]);
		for (const [errors, path] of [
			[
				save(concat(term(literal("saved-")), term(formField(uuid("options"))))),
				"call.args.2.parts.1",
			],
			[save(term(literal("saved")), term(literal(null))), "call.args.1"],
			[save(term(literal(true))), "call.args.2"],
			[save(term(dateLiteral(""))), "call.args.2"],
		] as const)
			expect(errors).toContainEqual(
				expect.objectContaining({
					code: "CASE_OPERATION_EXPRESSION_TYPE",
					details: expect.objectContaining({
						checkCode: "expected-value",
						path,
					}),
				}),
			);
	});

	it.each([
		[
			"status",
			concat(term(literal("saved-")), term(formField(uuid("options")))),
		],
		["last_modified", term(dateLiteral(""))],
		["case_id", term(literal(null))],
		["status", term(literal(true))],
	] as const)(
		"refuses a nonportable assignment to %s (%j)",
		(property, value) => {
			expect(validate(savedLeaf(property, value))).toContainEqual(
				expect.objectContaining({
					code: "CASE_OPERATION_EXPRESSION_TYPE",
					location: expect.objectContaining({ field: uuid("operation") }),
				}),
			);
		},
	);
});

describe("the four Hidden-writer documents", () => {
	it("A: refuses a registration Hidden Value that saves text to a declared date", () => {
		const errors = validate(
			doc({
				properties: [
					{ name: "visit_date", label: "Visit date", data_type: "date" },
				],
				register: [
					hidden(
						"stamp",
						{ calculate: "concat('not', '-a-date')" },
						"visit_date",
					),
				],
				followUp: [visitDateQuestion],
			}),
		);
		expect(errors).toEqual([
			expect.objectContaining({
				code: "HIDDEN_VALUE_WRITER_TYPE_MISMATCH",
				scope: "field",
				location: expect.objectContaining({
					formUuid: REGISTER,
					formName: "Register",
					fieldUuid: uuid("stamp"),
					fieldId: "stamp",
					field: "calculate",
				}),
				details: expect.objectContaining({
					caseType: "patient",
					property: "visit_date",
					reason: "type",
					valueType: "text",
					propertyType: "date",
					consequence: "stops-form",
					origin: "declared",
				}),
			}),
		]);
		expect(errors[0].message).toContain(
			"which holds a date (as the case type declares it)",
		);
	});

	it("B: lets two visible writers infer shared text", () => {
		const codes = validate(
			doc({
				register: [
					f({
						kind: "text",
						id: "visit_text",
						label: "Visit",
						caseWrite: { caseType: "patient", property: "visit_date" },
					}),
				],
				followUp: [visitDateQuestion],
			}),
		).map(({ code }) => code);
		expect(codes).toEqual([]);
	});

	it("C: refuses a follow-up Hidden Value copying a text property into a declared date property", () => {
		const errors = validate(
			doc({
				properties: [
					{ name: "visit_date", label: "Visit date", data_type: "date" },
				],
				register: [noteQuestion],
				followUp: [visitDateQuestion],
				checkIn: [hidden("copy", { calculate: "#patient/note" }, "visit_date")],
			}),
		);
		expect(errors).toEqual([
			expect.objectContaining({
				code: "HIDDEN_VALUE_WRITER_TYPE_MISMATCH",
				location: expect.objectContaining({
					formUuid: CHECK_IN,
					fieldUuid: uuid("copy"),
					field: "calculate",
				}),
				details: expect.objectContaining({
					reason: "type",
					valueType: "text",
					propertyType: "date",
				}),
			}),
		]);
	});

	it("D: admits a follow-up Hidden Value today() into the date property", () => {
		expect(
			validate(
				doc({
					followUp: [visitDateQuestion],
					checkIn: [hidden("day", { calculate: "today()" }, "visit_date")],
				}),
			),
		).toEqual([]);
	});
});

describe("a Hidden Value's outputs against the property", () => {
	it.each(["decimal_result", "outcome"])(
		"checks the calculated number independently when %s is written first",
		(first) => {
			const save = (calculate: string) => {
				const built = doc({
					properties: [
						{ name: "decimal_result", label: "Result", data_type: "decimal" },
						{ name: "outcome", label: "Outcome", data_type: "int" },
					],
					followUp: [
						f({
							kind: "int",
							id: "count",
							caseWrite: { caseType: "patient", property: "outcome" },
						}),
					],
					checkIn: [hidden("total", { calculate })],
				});
				const second = first === "outcome" ? "decimal_result" : "outcome";
				return editDoc(built, (draft) => {
					draft.forms[CHECK_IN].caseOperations = [
						...ownArms(built.forms[CHECK_IN]),
						{
							uuid: uuid("operation"),
							id: "save_total",
							action: "update",
							caseType: "patient",
							target: { kind: "session" },
							writes: [first, second].map((property) => ({
								property,
								value: term(formField(uuid("total"))),
							})),
						},
					];
				});
			};
			expect(validate(save("7"))).toEqual([]);
			const whole = save("if(#form/comment = 'count', 7, 9)");
			expect(validate(whole)).toEqual([]);
			const total = whole.fields[uuid("total")];
			if (total.kind !== "hidden" || total.calculate?.kind !== "if")
				throw new Error("Expected a conditional calculation.");
			// The operation and both declarations are unchanged. Reusing their
			// answers must still catch the fraction in the edited calculation.
			const verdict = mutationCommitVerdictWithPrevalidation(
				whole,
				[
					{
						kind: "updateField",
						uuid: total.uuid,
						targetKind: "hidden",
						patch: {
							calculate: { ...total.calculate, else: term(literal(9.5)) },
						},
					},
				],
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			if (verdict.ok) throw new Error("The whole number took a fraction.");
			expect(verdict.findings).toEqual(
				validate(settledCopyOf(structuredClone(verdict.nextDoc))),
			);
			expect(verdict.findings).toContainEqual(
				expect.objectContaining({
					code:
						first === "outcome"
							? "HIDDEN_VALUE_WRITER_TYPE_MISMATCH"
							: "CASE_OPERATION_EXPRESSION_TYPE",
				}),
			);
		},
	);

	it("admits a blank branch beside a date", () => {
		expect(
			validate(
				doc({
					register: [
						f({ uuid: uuid("d"), kind: "date", id: "d", label: "D" }),
						hidden(
							"maybe",
							{ calculate: "if(#form/flag = 'yes', '', #form/d)" },
							"visit_date",
						),
					],
					followUp: [visitDateQuestion],
				}),
			),
		).toEqual([]);
	});

	// cond gives one of its values as an if gives a branch, so its blank
	// value holds no opinion of the property's type either.
	it.each(["if(#form/flag = 'yes', 5, '')", "cond(#form/flag = 'yes', 5, '')"])(
		"types the property %s alone saves as a whole number",
		(calculate) => {
			const built = doc({
				register: [hidden("maybe", { calculate }, "score")],
			});
			expect(validate(built)).toEqual([]);
			const inferred = inferExpressionTypes(built);
			expect(inferred.hiddenTypes.get(uuid("maybe"))).toBe("int");
			expect(
				inferred.caseTypes
					.find((type) => type.name === "patient")
					?.properties.find((property) => property.name === "score")?.data_type,
			).toBe("int");
		},
	);

	it("names a declared type as the property's type source", () => {
		const errors = validate(
			doc({
				properties: [{ name: "visit_date", label: "Visit", data_type: "date" }],
				register: [
					hidden("stamp", { calculate: "concat('a', 'b')" }, "visit_date"),
				],
			}),
		);
		expect(errors).toEqual([
			expect.objectContaining({
				code: "HIDDEN_VALUE_WRITER_TYPE_MISMATCH",
				details: expect.objectContaining({ origin: "declared" }),
			}),
		]);
		expect(errors[0].message).toContain(
			"which holds a date (as the case type declares it)",
		);
	});

	it.each([
		{ calculate: "#form/a + 1", refused: false },
		{ calculate: "int(#form/a div 2)", refused: false },
		// Core sums whole numbers to a whole Double, which
		// Recalculate.wrapData stores as IntegerData.
		{ calculate: "sum(#form/a)", refused: false },
		{ calculate: "max(#form/a, 3)", refused: false },
		{ calculate: "coalesce(#form/a, 0) + 1", refused: false },
		{ calculate: "number(#form/flag)", refused: true },
		{ calculate: "#form/a * 1.5", refused: true },
		// cond's values agree as an if's branches do.
		{
			calculate: "cond(#form/a > 1, 1, #form/a > 2, 2, 3) + 1",
			refused: false,
		},
		{ calculate: "cond(#form/a > 1, 1, #form/a > 2, 1.5, 3)", refused: true },
		// Core parses a choice coded as an integer's text to a whole Double.
		{
			calculate: "number(#form/pick) + number(#form/pick)",
			refused: false,
		},
		{ calculate: "number(#form/letter)", refused: true },
	])(
		"judges $calculate saved to an integer property",
		({ calculate, refused }) => {
			const errors = validate(
				doc({
					properties: [{ name: "score", label: "Score", data_type: "int" }],
					register: [
						f({ uuid: uuid("a"), kind: "int", id: "a", label: "A" }),
						f({
							kind: "single_select",
							id: "pick",
							label: "Pick",
							options: [
								{ value: "1", label: "One" },
								{ value: "2", label: "Two" },
							],
						}),
						f({
							kind: "single_select",
							id: "letter",
							label: "Letter",
							options: [
								{ value: "a", label: "A" },
								{ value: "b", label: "B" },
							],
						}),
						hidden("total", { calculate }, "score"),
					],
				}),
			);
			expect(errors).toEqual(
				refused
					? [
							expect.objectContaining({
								code: "HIDDEN_VALUE_WRITER_TYPE_MISMATCH",
								details: expect.objectContaining({
									reason: "type",
									valueType: "decimal",
									propertyType: "int",
								}),
							}),
						]
					: [],
			);
		},
	);

	it("names a starting value as what to change", () => {
		const errors = validate(
			doc({
				properties: [{ name: "score", label: "Score", data_type: "int" }],
				register: [hidden("total", { default_value: "'high'" }, "score")],
			}),
		);
		expect(errors).toEqual([
			expect.objectContaining({
				code: "HIDDEN_VALUE_WRITER_TYPE_MISMATCH",
				location: expect.objectContaining({ field: "default_value" }),
			}),
		]);
		expect(errors[0].message).toContain("You can change the starting value");
	});
});

describe("one finding per writer, its consequence told by the property's type", () => {
	it("refuses a writer whose two results don't fit a date once, naming both paths, beside one that fits", () => {
		const errors = validate(
			doc({
				properties: [
					{ name: "visit_date", label: "Visit date", data_type: "date" },
				],
				register: [
					hidden(
						"when",
						{ calculate: "if(#form/flag = 'yes', 'soon', 'later')" },
						"visit_date",
					),
				],
				followUp: [visitDateQuestion],
			}),
		);
		expect(errors).toEqual([
			expect.objectContaining({
				code: "HIDDEN_VALUE_WRITER_TYPE_MISMATCH",
				location: expect.objectContaining({ fieldUuid: uuid("when") }),
				details: expect.objectContaining({
					reason: "type",
					valueType: "text",
					paths: JSON.stringify([
						["if", "then"],
						["if", "else"],
					]),
				}),
			}),
		]);
		expect(errors[0].message).toContain(
			'saves text to "visit_date" on "patient", which holds a date',
		);
		expect(
			validate(
				doc({
					register: [
						hidden(
							"when",
							{ calculate: "if(#form/flag = 'yes', today(), '')" },
							"visit_date",
						),
					],
					followUp: [visitDateQuestion],
				}),
			),
		).toEqual([]);
	});

	it("names several choices apart from text, and tells that a case keeps a list of choices", () => {
		const errors = validate(
			doc({
				properties: [
					{ name: "tags", label: "Tags", data_type: "multi_select" },
				],
				register: [hidden("tag", { calculate: "concat('a', 'b')" }, "tags")],
			}),
		);
		expect(errors).toEqual([
			expect.objectContaining({
				code: "HIDDEN_VALUE_WRITER_TYPE_MISMATCH",
				details: expect.objectContaining({
					reason: "type",
					valueType: "text",
					propertyType: "multi_select",
					consequence: "holds-choices",
				}),
			}),
		]);
		expect(errors[0].message).toBe(
			'Hidden value "tag" in "Register" saves text to "tags" on "patient", which holds several choices (as the case type declares it). Each case keeps "tags" as a list of choices, which can\'t hold text. You can change the calculation so it gives several choices, or save it to another property.',
		);
	});

	// A property a question casts, or a list of choices, holds every value a
	// Hidden Value can end with to its type. A text or single choice property
	// takes whatever text one branch gives, so it judges the whole value, as
	// a case operation's write of it is judged.
	it.each([
		{ calculate: "1 + 1", type: "single_select", refused: "wrong-kind" },
		// Text retains the spelling the untyped case leaf writes.
		{ calculate: "today()", type: "text", refused: undefined },
		{ calculate: "now()", type: "text", refused: undefined },
		{ calculate: "#form/tags", type: "text", refused: undefined },
		{
			calculate: "if(#form/flag = 'yes', 1, 'high')",
			type: "text",
			refused: undefined,
		},
		{
			calculate: "if(#form/flag = 'yes', 1, 'high')",
			type: "int",
			refused: "stops-form",
		},
		{ calculate: "1.5", type: "int", refused: "stops-form" },
		{ calculate: "'many'", type: "decimal", refused: "stops-form" },
		{ calculate: "'noon'", type: "time", refused: "stops-form" },
		{ calculate: "'here'", type: "geopoint", refused: "stops-form" },
		{ calculate: "'open'", type: "multi_select", refused: "holds-choices" },
	] satisfies {
		calculate: string;
		type: NonNullable<Properties[number]["data_type"]>;
		refused: "wrong-kind" | "stops-form" | "holds-choices" | undefined;
	}[])(
		"judges $calculate saved to a $type property: $refused",
		({ calculate, type, refused }) => {
			const errors = validate(
				doc({
					properties: [{ name: "kept", label: "Kept", data_type: type }],
					register: [
						f({
							kind: "multi_select",
							id: "tags",
							label: "Tags",
							options: [
								{ value: "vip", label: "VIP" },
								{ value: "urgent", label: "Urgent" },
							],
						}),
						hidden("value", { calculate }, "kept"),
					],
				}),
			);
			expect(errors).toEqual(
				refused === undefined
					? []
					: [
							expect.objectContaining({
								code: "HIDDEN_VALUE_WRITER_TYPE_MISMATCH",
								details: expect.objectContaining({
									reason: "type",
									propertyType: type,
									consequence: refused,
								}),
							}),
						],
			);
			if (refused === "stops-form")
				expect(errors[0].message).toContain(
					"would stop when it opens on a value that isn't",
				);
			if (refused === "wrong-kind")
				expect(errors[0].message).toContain(
					'Forms and case lists that read "kept" would get',
				);
		},
	);
});

describe("Hidden Values that alone type a property", () => {
	it("agrees an integer and a decimal on a decimal", () => {
		const built = doc({
			register: [hidden("whole", { calculate: "1" }, "amount")],
			followUp: [hidden("part", { calculate: "1.5" }, "amount")],
		});
		expect(validate(built)).toEqual([]);
		expect(
			inferExpressionTypes(built)
				.caseTypes.find((type) => type.name === "patient")
				?.properties.find((property) => property.name === "amount")?.data_type,
		).toBe("decimal");
	});

	it("agrees a choice copy and a text literal on text, which share storage", () => {
		const stage = f({
			kind: "single_select",
			id: "stage",
			label: "Stage",
			options: [
				{ value: "open", label: "Open" },
				{ value: "closed", label: "Closed" },
			],
		});
		const built = doc({
			register: [
				stage,
				hidden("copy", { calculate: "#form/stage" }, "stage_note"),
			],
			followUp: [hidden("words", { calculate: "'closed'" }, "stage_note")],
		});
		expect(
			inferExpressionTypes(built).hiddenOpinions.get(uuid("copy"))?.opinion,
		).toBe("single_select");
		expect(validate(built)).toEqual([]);
		expect(
			inferExpressionTypes(built)
				.caseTypes.find((type) => type.name === "patient")
				?.properties.find((property) => property.name === "stage_note")
				?.data_type,
		).toBe("text");
		expect(
			inferExpressionTypes(built)
				.writerOpinions.get("patient")
				?.get("stage_note"),
		).toEqual(new Set(["text"]));
		// One writer's own choice and text results agree the same way.
		const own = doc({
			register: [
				stage,
				hidden(
					"either",
					{ calculate: "if(#form/flag = 'yes', #form/stage, 'other')" },
					"stage_note",
				),
			],
		});
		expect(validate(own)).toEqual([]);
		expect(
			inferExpressionTypes(own).hiddenOpinions.get(uuid("either"))?.opinion,
		).toBe("text");
	});

	it("declares text for a shared property written from ordered choices and free text", () => {
		const tags = f({
			kind: "multi_select",
			id: "tags",
			label: "Tags",
			options: [
				{ value: "vip", label: "VIP" },
				{ value: "urgent", label: "Urgent" },
			],
		});
		const built = doc({
			register: [
				tags,
				hidden("copy", { calculate: "#form/tags" }, "stage_note"),
			],
			followUp: [hidden("words", { calculate: "'vip'" }, "stage_note")],
		});
		expect(validate(built)).toEqual([]);
		expect(
			inferExpressionTypes(built)
				.caseTypes.find((type) => type.name === "patient")
				?.properties.find((property) => property.name === "stage_note")
				?.data_type,
		).toBe("text");
		// One writer's own several-choice and text results, the same way.
		const own = doc({
			register: [
				tags,
				hidden(
					"either",
					{ calculate: "if(#form/flag = 'yes', #form/tags, 'none')" },
					"stage_note",
				),
			],
		});
		expect(validate(own)).toEqual([]);
	});

	it("lets a whole-number question open on the text two Hidden writers share", () => {
		const built = doc({
			register: [hidden("number", { calculate: "1" }, "score")],
			followUp: [hidden("words", { calculate: "'high'" }, "score")],
			checkIn: [
				f({
					kind: "int",
					id: "score_seen",
					label: "Score seen",
					default_value: "#patient/score",
				}),
			],
		});
		expect(validate(built)).toEqual([]);
		expect(
			inferExpressionTypes(built).propertyTypes.get("patient")?.get("score"),
		).toMatchObject({
			type: "text",
			origin: { kind: "joined", types: ["int", "text"] },
		});
	});

	it("saves Hidden writers that agree on no type as text where no question opens on the property, a whole number with text and a whole number with a date", () => {
		const others = doc({
			register: [hidden("number", { calculate: "1" }, "score")],
			followUp: [hidden("words", { calculate: "'high'" }, "score")],
		});
		expect(validate(others)).toEqual([]);
		const own = doc({
			register: [
				f({ kind: "int", id: "year", label: "Year" }),
				hidden(
					"harvest",
					{
						calculate:
							"if(#form/flag = 'yes', #form/year, if(#form/flag = 'no', date(concat(#form/year, '-01-01')), ''))",
					},
					"harvest_date",
				),
			],
		});
		expect(validate(own)).toEqual([]);
		const typeOf = (built: BlueprintDoc, name: string) =>
			inferExpressionTypes(built).propertyTypes.get("patient")?.get(name);
		expect(typeOf(others, "score")).toEqual({
			type: "text",
			origin: { kind: "joined", types: ["int", "text"] },
		});
		expect(typeOf(own, "harvest_date")).toEqual({
			type: "text",
			origin: { kind: "joined", types: ["date", "int"] },
		});
	});

	it("accepts visible and Hidden writers whose answers share text", () => {
		const errors = validate(
			doc({
				register: [
					f({
						kind: "text",
						id: "score_text",
						label: "Score",
						caseWrite: { caseType: "patient", property: "score" },
					}),
					hidden(
						"mixed",
						{ calculate: "if(#form/flag = 'yes', 1, 'high')" },
						"score",
					),
				],
				followUp: [
					f({
						kind: "int",
						id: "score_number",
						label: "Score",
						caseWrite: { caseType: "patient", property: "score" },
					}),
				],
			}),
		);
		expect(errors).toEqual([]);
	});

	it("retains numbers and clock values from the branches of one Hidden Value", () => {
		const built = doc({
			register: [
				hidden(
					"mixed",
					{ calculate: "if(#form/flag = 'yes', 1, now())" },
					"score",
				),
			],
		});
		expect(validate(built)).toEqual([]);
		expect(
			inferExpressionTypes(built).propertyTypes.get("patient")?.get("score")
				?.type,
		).toBe("text");
	});

	it("admits a writer copying the property it writes, which stays unknown", () => {
		const built = doc({
			followUp: [hidden("total", { calculate: "#patient/total + 1" }, "total")],
		});
		expect(validate(built)).toEqual([]);
		expect(
			inferExpressionTypes(built)
				.caseTypes.find((type) => type.name === "patient")
				?.properties.find((property) => property.name === "total")?.data_type,
		).toBeUndefined();
	});
});

// A date question reads its property's text back through `DateData.cast` →
// `DateUtils.parseDate`, which takes `YYYY-MM-DD`, so a date formatted with
// exactly `%Y-%m-%d` fits a date property; the value itself stays text.
describe("a date formatted as ISO text", () => {
	it("admits it into a date property, beside another pattern refused", () => {
		const iso = doc({
			register: [
				hidden(
					"stamp",
					{ calculate: "format-date(today(), '%Y-%m-%d')" },
					"visit_date",
				),
			],
			followUp: [visitDateQuestion],
		});
		expect(validate(iso)).toEqual([]);
		expect(inferExpressionTypes(iso).hiddenTypes.get(uuid("stamp"))).toBe(
			"text",
		);
		expect(
			inferExpressionTypes(iso)
				.writerOpinions.get("patient")
				?.get("visit_date"),
		).toEqual(new Set(["date"]));
		const slashed = validate(
			doc({
				properties: [
					{ name: "visit_date", label: "Visit date", data_type: "date" },
				],
				register: [
					hidden(
						"stamp",
						{ calculate: "format-date(today(), '%d/%m/%Y')" },
						"visit_date",
					),
				],
				followUp: [visitDateQuestion],
			}),
		);
		expect(slashed).toEqual([
			expect.objectContaining({
				code: "HIDDEN_VALUE_WRITER_TYPE_MISMATCH",
				details: expect.objectContaining({ reason: "type", valueType: "text" }),
			}),
		]);
	});

	it("admits a cond whose every value is ISO text or blank", () => {
		expect(
			validate(
				doc({
					register: [
						f({ uuid: uuid("d"), kind: "date", id: "d", label: "D" }),
						hidden(
							"stamp",
							{
								calculate:
									"cond(#form/flag = 'yes', format-date(#form/d, '%Y-%m-%d'), '')",
							},
							"visit_date",
						),
					],
					followUp: [visitDateQuestion],
				}),
			),
		).toEqual([]);
	});

	it("keeps a date-and-time property strict, where a day would save midnight", () => {
		expect(
			validate(
				doc({
					properties: [
						{ name: "seen_at", label: "Seen at", data_type: "datetime" },
					],
					register: [
						hidden(
							"stamp",
							{ calculate: "format-date(now(), '%Y-%m-%d')" },
							"seen_at",
						),
					],
				}),
			).map(({ code }) => code),
		).toEqual(["HIDDEN_VALUE_WRITER_TYPE_MISMATCH"]);
	});

	it("admits a case operation saving it to a date property, beside another pattern refused", () => {
		const withWrite = (pattern: string) => {
			const built = editDoc(
				doc({
					properties: [
						{ name: "visit_date", label: "Visit date", data_type: "date" },
					],
					followUp: [visitDateQuestion],
				}),
				(built) => {
					built.forms[CHECK_IN].caseOperations = [
						...ownArms(built.forms[CHECK_IN]),
						{
							uuid: uuid("operation"),
							id: "mark_visit",
							action: "update",
							caseType: "patient",
							target: { kind: "session" },
							writes: [
								{
									property: "visit_date",
									value: {
										kind: "format-date",
										date: { kind: "today" },
										pattern,
									},
								},
							],
						},
					];
				},
			);
			return built;
		};
		const iso = withWrite("%Y-%m-%d");
		expect(validate(iso)).toEqual([]);
		expect(
			inferExpressionTypes(iso)
				.writerOpinions.get("patient")
				?.get("visit_date"),
		).toEqual(new Set(["date"]));
		expect(validate(withWrite("%d/%m/%Y")).map(({ code }) => code)).toEqual([
			"CASE_OPERATION_EXPRESSION_TYPE",
			"CASE_OPERATION_EXPRESSION_TYPE",
		]);
	});
});

describe("a starting value on a follow-up", () => {
	// A starting value is what the Hidden Value saves: no preload runs after
	// it, since a preload is itself a starting value that reads the case.
	it("refuses a starting value that doesn't fit, as the same calculation is", () => {
		for (const source of [
			{ default_value: "'soon'" },
			{ calculate: "'soon'" },
		]) {
			const codes = validate(
				doc({
					properties: [
						{ name: "visit_date", label: "Visit date", data_type: "date" },
					],
					followUp: [visitDateQuestion],
					checkIn: [hidden("seed", source, "visit_date")],
				}),
			).map(({ code }) => code);
			expect(codes).toEqual(["HIDDEN_VALUE_WRITER_TYPE_MISMATCH"]);
		}
	});
});

describe("a date and time whose clock an earlier Hidden Value dropped", () => {
	const seenAt: Properties = [
		{ name: "seen_at", label: "Seen at", data_type: "datetime" },
	];

	it("refuses a copy of a string-bound now() saved to a date-and-time property", () => {
		const errors = validate(
			doc({
				properties: seenAt,
				register: [
					hidden("stamp", { calculate: "now()" }),
					hidden("copy", { calculate: "#form/stamp" }, "seen_at"),
				],
			}),
		);
		expect(errors).toEqual([
			expect.objectContaining({
				code: "HIDDEN_VALUE_WRITER_TYPE_MISMATCH",
				location: expect.objectContaining({ fieldUuid: uuid("copy") }),
				details: expect.objectContaining({
					reason: "clock-lost",
					propertyType: "datetime",
					clockSource: "stamp",
				}),
			}),
		]);
		expect(errors[0].message).toContain(
			'the value keeps only the day because "stamp" doesn\'t keep the time',
		);
		expect(errors[0].message).toContain(
			"You can save it from a question or from now() instead.",
		);
	});

	it("refuses a cond with the copy among its values, past a first value that keeps the clock", () => {
		expect(
			validate(
				doc({
					properties: seenAt,
					register: [
						hidden("stamp", { calculate: "now()" }),
						hidden(
							"copy",
							{ calculate: "cond(#form/flag = 'yes', now(), #form/stamp)" },
							"seen_at",
						),
					],
				}),
			),
		).toEqual([
			expect.objectContaining({
				code: "HIDDEN_VALUE_WRITER_TYPE_MISMATCH",
				location: expect.objectContaining({ fieldUuid: uuid("copy") }),
				details: expect.objectContaining({
					reason: "clock-lost",
					clockSource: "stamp",
				}),
			}),
		]);
	});

	it("refuses a case operation saving the same copy, beside one saving now()", () => {
		const stampTerm = {
			kind: "term",
			term: { kind: "field", uuid: uuid("stamp") },
		} as const;
		const stampBlank = { kind: "is-blank", left: stampTerm } as const;
		const withWrite = (value: "bare" | "copy" | "now" | "copy-or-text") => {
			const built = editDoc(
				doc({
					properties: seenAt,
					checkIn: [hidden("stamp", { calculate: "now()" })],
				}),
				(built) => {
					built.forms[CHECK_IN].caseOperations = [
						...ownArms(built.forms[CHECK_IN]),
						{
							uuid: uuid("operation"),
							id: "mark_seen",
							action: "update",
							caseType: "patient",
							target: { kind: "session" },
							writes: [
								{
									property: "seen_at",
									value:
										value === "bare"
											? stampTerm
											: value === "copy"
												? ifExpr(stampBlank, stampTerm, stampTerm)
												: value === "copy-or-text"
													? ifExpr(
															{
																kind: "is-blank",
																left: {
																	kind: "term",
																	term: {
																		kind: "field",
																		uuid: uuid("comment"),
																	},
																},
															},
															stampTerm,
															{
																kind: "term",
																term: { kind: "literal", value: "abc" },
															},
														)
													: { kind: "now" },
								},
							],
						},
					];
				},
			);
			return validate(built);
		};
		// Saving the Hidden Value's answer as it is makes it the property's
		// writer, so it is held as a date and time and keeps its clock.
		expect(withWrite("bare")).toEqual([]);
		// Saving a calculation over it does not: the Hidden Value, writing
		// nothing, holds only its day.
		expect(withWrite("copy")).toEqual([
			expect.objectContaining({
				code: "CASE_OPERATION_EXPRESSION_TYPE",
				location: expect.objectContaining({ field: uuid("operation") }),
				details: expect.objectContaining({ reason: "clock-lost" }),
			}),
		]);
		expect(withWrite("now")).toEqual([]);
		// Text beside the lost clock is the ordinary refusal, not the midnight one.
		const mixed = withWrite("copy-or-text");
		expect(mixed).toEqual([
			expect.objectContaining({
				code: "CASE_OPERATION_EXPRESSION_TYPE",
				details: expect.not.objectContaining({ reason: "clock-lost" }),
			}),
		]);
		expect(userFacingError(mixed[0])).toBe(
			"A value or condition in this case operation doesn't fit where it's used. Review the highlighted operation.",
		);
	});

	it("admits now() saved straight to the date-and-time property", () => {
		expect(
			validate(
				doc({
					properties: seenAt,
					register: [
						hidden("stamp", { calculate: "now()" }),
						hidden("copy", { calculate: "now()" }, "seen_at"),
					],
				}),
			),
		).toEqual([]);
	});
});
