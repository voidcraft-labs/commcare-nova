import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
	parseFixtureExpression,
} from "@/lib/__tests__/docHelpers";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { userFacingError } from "@/lib/doc/userFacingErrors";
import { type BlueprintDocShape, NEW_APP_SETTINGS } from "@/lib/domain";
import { slotContext, typeOf } from "@/lib/domain/expression";
import {
	formFixture,
	ids,
	requireContext,
} from "@/lib/domain/expression/__tests__/formFixture";
import {
	instanceReadsDoc,
	reads,
	searchResults,
	withCalculate,
	withLinkCondition,
} from "@/lib/domain/expression/__tests__/instanceReadsFixture";
import {
	CHILD_HIDDEN,
	calculateOf,
	linkSlot,
	OTHER_HIDDEN,
	OTHER_INPUT,
	READS_HIDDEN,
	READS_INPUT,
	readsDoc,
	SURVEY_HIDDEN,
} from "@/lib/domain/expression/__tests__/sessionReadsFixture";
import {
	caseListSearchText,
	count,
	dateCoerce,
	eq,
	gt,
	gte,
	input,
	literal,
	prop,
	sessionContext,
	term,
	today,
} from "@/lib/domain/expression/builders";
import { checkExpression } from "@/lib/domain/expression/typeChecker";
import type {
	Expression,
	FieldExpressionSlotRef,
} from "@/lib/domain/expression/types";
import { proseText } from "@/lib/domain/prose";
import {
	checkFormLogicSlot,
	formLogicFindings,
	withFormChildren,
} from "../formLogicFindings";
import { lookupTypeIndex } from "../lookupTypeContext";
import { runValidation } from "../runner";

const field = (uuid: typeof ids.time): Expression => ({
	kind: "term",
	term: { kind: "field", uuid },
});
const value = (text: string): Expression => ({
	kind: "term",
	term: { kind: "literal", value: text },
});

it("checks the shared companion slot when accepting a stored expression", () => {
	const opening = testUuid("shared-computed-opening-value");
	const answer = testUuid("shared-companion-count-answer");
	const doc = buildDoc(
		{
			appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "android" },
			caseTypes: [{ name: "person", properties: [] }],
			modules: [
				{
					name: "People",
					caseType: "person",
					caseListConfig: {
						...caseListConfig([{ field: "case_name", header: "Name" }]),
						deviceLookup: {
							action: "org.example.LOOKUP",
							label: "Find a record",
							extras: [{ name: "mode", value: "visit" }],
							responses: ["key"],
						},
					},
					forms: [
						{
							name: "Visit",
							type: "followup",
							fields: [f({ kind: "hidden", id: "details", uuid: answer })],
						},
					],
				},
			],
		},
		(doc) => {
			const [menu] = doc.moduleOrder;
			const [form] = doc.formOrder[menu];
			doc.forms[form].computedDatums = [
				{
					uuid: opening,
					key: "fingerprintquery",
					value: value("Clinic A"),
				},
			];
		},
	);
	const slot = { entity: "field", uuid: answer, slot: "calculate" } as const;
	const counts = { kind: "case-list-lookup-counts" } as const;
	for (const exclusive of [
		{ kind: "count", via: counts },
		term({
			kind: "session-datum",
			datum: { kind: "entry-value", datum: opening },
		}),
	] satisfies Expression[]) {
		expect(checkFormLogicSlot(doc, slot, exclusive)).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					code: "SESSION_DATUM_NOT_SUPPLIED",
					message: expect.stringContaining("case-list-lookup-values()"),
				}),
			]),
		);
	}
	expect(
		checkFormLogicSlot(doc, slot, {
			kind: "count",
			via: { ...counts, includesOpeningValue: true },
		}),
	).toEqual([]);
});

describe("time-of-day ordering at an authored slot", () => {
	it.each(["gt", "gte", "lt", "lte"] as const)(
		"refuses %s but retains equality",
		(kind) => {
			const ctx = requireContext(formFixture(), {
				entity: "field",
				uuid: ids.text,
				slot: "relevant",
			});
			expect(
				formLogicFindings(
					{ kind, left: field(ids.time), right: field(ids.time) },
					ctx,
				),
			).toEqual([
				expect.objectContaining({
					code: "XPATH_TIME_ORDERING",
					checkCode: "time-ordering",
					path: [],
				}),
			]);
			expect(
				checkExpression(
					{ kind: "eq", left: field(ids.time), right: value("12:00") },
					ctx,
				).errors,
			).toEqual([]);
		},
	);
	it.each(["relevant", "required", "validate", "default_value"] as const)(
		"keeps the owner of a %s finding",
		(slot) => {
			const ref: FieldExpressionSlotRef = {
				entity: "field",
				uuid: ids.text,
				slot,
			};
			const ctx = requireContext(formFixture(), ref);
			expect(
				formLogicFindings(
					{ kind: "gt", left: field(ids.time), right: field(ids.time) },
					ctx,
				),
			).toContainEqual(
				expect.objectContaining({ code: "XPATH_TIME_ORDERING", slot: ref }),
			);
		},
	);
	it("keeps date ordering and follows a nested time comparison", () => {
		const ctx = requireContext(formFixture(), {
			entity: "field",
			uuid: ids.text,
			slot: "relevant",
		});
		expect(
			checkExpression(
				{ kind: "gt", left: field(ids.date), right: { kind: "today" } },
				ctx,
			).errors,
		).toEqual([]);
		expect(
			checkExpression(
				{
					kind: "not",
					clause: { kind: "gt", left: field(ids.time), right: field(ids.time) },
				},
				ctx,
			).errors,
		).toContainEqual(
			expect.objectContaining({
				code: "time-ordering",
				path: ["not", "clause"],
			}),
		);
	});
});

describe("time ordering findings through the complete validator", () => {
	it.each(["field", "form-link", "connect"] as const)(
		"keeps the %s carrier and its accepted equality neighbour",
		(carrier) => {
			const run = (kind: "gt" | "eq") => {
				const appointment = caseRead("appointment");
				return atCarrier(carrier, {
					kind,
					left: appointment,
					right: appointment,
				});
			};
			const refused = run("gt");
			expect(refused).toHaveLength(1);
			expect(refused[0]).toMatchObject({
				code: "XPATH_TIME_ORDERING",
				location: { formUuid: ids.form },
				details: { checkCode: "time-ordering" },
			});
			expect(refused[0].location.field).toBe(
				carrier === "field"
					? "relevant"
					: carrier === "form-link"
						? "form_link_condition"
						: "deliver_entity_id",
			);
			expect(run("eq")).toEqual([]);
		},
	);
});

type Carrier = "field" | "form-link" | "connect";
const CARRIERS = ["field", "form-link", "connect"] as const;

/** The complete validator over the fixture with `expression` in one carrier:
 * a question's display condition, an after-submit link's condition, or a
 * Connect delivery's entity id. */
function atCarrier(
	carrier: Carrier,
	expression: Expression,
	configure?: (doc: BlueprintDocShape) => void,
) {
	const doc = editDoc(formFixture(), (doc) => {
		configure?.(doc);
		if (carrier === "field") {
			const text = doc.fields[ids.text];
			if (text.kind !== "text")
				throw new Error("The text question fixture is missing.");
			text.relevant = expression;
		} else if (carrier === "form-link") {
			const link = doc.forms[ids.form].formLinks?.[0];
			if (link === undefined) throw new Error("The link fixture is missing.");
			link.condition = expression;
		} else {
			const uuid = testUuid("form-logic-delivery");
			doc.connectRoles = ["deliver"];
			doc.appSettings = { ...doc.appSettings, runsOnlyOn: "android" };
			doc.fields[uuid] = {
				uuid,
				id: "visit",
				kind: "connect_activity",
				activity: { kind: "delivery", name: "Visit", entityId: expression },
			};
			doc.fieldParent[uuid] = ids.form;
			doc.fieldOrder[ids.form].push(uuid);
		}
	});
	return runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE);
}
const carrierSlot = (carrier: Carrier) =>
	carrier === "field"
		? "relevant"
		: carrier === "form-link"
			? "form_link_condition"
			: "deliver_entity_id";
const now: Expression = { kind: "now" };
/** `true()` as the form parser stores it opposite an answer. */
const trueValue = (() => {
	const parsed = parseFixtureExpression(
		formFixture(),
		{ entity: "field", uuid: ids.text, slot: "relevant" },
		"#form/text = true()",
	);
	if (parsed.kind !== "eq") throw new Error("Expected an equality.");
	return parsed.right;
})();
/** A read of the opened case's property, which every carrier can make. */
const caseRead = (property: string): Expression => ({
	kind: "term",
	term: { kind: "form-case", caseType: "patient", property },
});
/** The fixture's case type with a date, a date-and-time, a number and a
 * text property. */
function withCaseProperties(doc: BlueprintDocShape): void {
	const patient = doc.caseTypes?.find((type) => type.name === "patient");
	if (patient === undefined)
		throw new Error("The patient case type fixture is missing.");
	patient.properties.push(
		{ name: "due", label: proseText("Due"), data_type: "date" },
		{ name: "seen_at", label: proseText("Seen at"), data_type: "datetime" },
		{ name: "visits", label: proseText("Visits"), data_type: "int" },
		{ name: "consent", label: proseText("Consent"), data_type: "text" },
	);
}

describe("comparisons whose values don't line up, at every carrier", () => {
	it.each(CARRIERS)(
		"refuses a date against a date and time in a %s, beside the day comparison",
		(carrier) => {
			const refused = atCarrier(
				carrier,
				{ kind: "eq", left: caseRead("due"), right: caseRead("seen_at") },
				withCaseProperties,
			);
			expect(refused).toEqual([
				expect.objectContaining({
					code: "XPATH_INCOMPATIBLE_VALUES",
					location: expect.objectContaining({
						formUuid: ids.form,
						field: carrierSlot(carrier),
					}),
					details: expect.objectContaining({
						reason: "date-datetime",
						checkCode: "incompatible-values",
					}),
				}),
			]);
			expect(refused[0].message).toContain(
				"compares a date with a date and time",
			);
			expect(
				atCarrier(
					carrier,
					{
						kind: "eq",
						left: { kind: "date-coerce", value: caseRead("seen_at") },
						right: caseRead("due"),
					},
					withCaseProperties,
				),
			).toEqual([]);
		},
	);

	it.each(CARRIERS)(
		"refuses a date and time ordered against a number in a %s, beside two dates and times",
		(carrier) => {
			const refused = atCarrier(
				carrier,
				{ kind: "lt", left: caseRead("seen_at"), right: caseRead("visits") },
				withCaseProperties,
			);
			expect(refused).toEqual([
				expect.objectContaining({
					code: "XPATH_INCOMPATIBLE_VALUES",
					details: expect.objectContaining({
						reason: "datetime-ordering",
						otherType: "int",
					}),
				}),
			]);
			expect(refused[0].message).toContain(
				"orders a date and time against a whole number",
			);
			expect(
				atCarrier(
					carrier,
					{ kind: "lt", left: caseRead("seen_at"), right: now },
					withCaseProperties,
				),
			).toEqual([]);
		},
	);

	// Core compares as booleans when either side is one
	// (`XPathEqExpr.testEquality`), so the bare `=` Nova prints is Core's.
	it.each(CARRIERS)(
		"holds true() compared with an answer in a %s, beside the choice's value",
		(carrier) => {
			expect(
				atCarrier(
					carrier,
					{
						kind: "eq",
						left: caseRead("consent"),
						right: trueValue,
					},
					withCaseProperties,
				),
			).toEqual([]);
			expect(
				atCarrier(
					carrier,
					{ kind: "eq", left: caseRead("consent"), right: value("yes") },
					withCaseProperties,
				),
			).toEqual([]);
		},
	);
});

describe("comparisons a device can't run between two moments", () => {
	it.each(CARRIERS)(
		"refuses when the case was opened ordered against a moment in a %s, beside two system dates",
		(carrier) => {
			const refused = atCarrier(carrier, {
				kind: "gt",
				left: caseRead("date_opened"),
				right: now,
			});
			expect(refused).toEqual([
				expect.objectContaining({
					code: "XPATH_INCOMPATIBLE_VALUES",
					location: expect.objectContaining({ field: carrierSlot(carrier) }),
					details: expect.objectContaining({
						reason: "day-only-on-device",
						comparison: "ordering",
						systemDate: "date_opened",
						checkCode: "incompatible-values",
					}),
				}),
			]);
			expect(refused[0]?.message).toContain(
				"compares when the case was opened with a moment",
			);
			expect(refused[0]?.message).toContain(
				"On a device CommCare keeps only the day a case was opened, so it can't tell. You can wrap both sides in date() to compare days.",
			);
			expect(userFacingError(refused[0])).toContain(
				"compares when the case was opened with a moment. On a device CommCare keeps only the day a case was opened, so it can't tell. You can wrap both sides in date() to compare days.",
			);
			expect(
				atCarrier(carrier, {
					kind: "gt",
					left: caseRead("last_modified"),
					right: caseRead("date_opened"),
				}),
			).toEqual([]);
		},
	);

	it("refuses when the case was last changed compared by equality with a moment", () => {
		const refused = atCarrier(
			"field",
			{
				kind: "eq",
				left: caseRead("last_modified"),
				right: caseRead("seen_at"),
			},
			withCaseProperties,
		);
		expect(refused).toEqual([
			expect.objectContaining({
				details: expect.objectContaining({
					reason: "day-only-on-device",
					comparison: "equality",
					systemDate: "last_modified",
				}),
			}),
		]);
		expect(refused[0]?.message).toBe(
			'"text" checks whether the case was last changed at an exact moment in its display condition. On a device CommCare keeps only the day a case was last changed, so the two never match. You can wrap both sides in date() to compare days.',
		);
	});

	it("names the Hidden Value whose clock is gone, beside date() on both sides", () => {
		const keepsNow = (doc: BlueprintDocShape) => {
			const hidden = doc.fields[ids.hidden];
			if (hidden.kind !== "hidden")
				throw new Error("The hidden value fixture is missing.");
			hidden.calculate = now;
		};
		const refused = atCarrier(
			"field",
			{ kind: "lt", left: field(ids.hidden), right: now },
			keepsNow,
		);
		expect(refused).toEqual([
			expect.objectContaining({
				code: "XPATH_INCOMPATIBLE_VALUES",
				details: expect.objectContaining({
					reason: "clock-lost",
					comparison: "ordering",
					clockSource: "hidden",
				}),
			}),
		]);
		expect(refused[0]?.message).toBe(
			'"text" compares "hidden", which has kept only the day of a date and time, with a moment in its display condition, so CommCare can\'t line the two up. You can compare the date and time from the question or value that first recorded it, or wrap both sides in date() to compare days.',
		);
		expect(
			atCarrier(
				"field",
				{
					kind: "lt",
					left: { kind: "date-coerce", value: field(ids.hidden) },
					right: { kind: "date-coerce", value: now },
				},
				keepsNow,
			),
		).toEqual([]);
	});
});

describe("the operand a comparison refusal names, typed as the checker typed it", () => {
	const relevant = {
		entity: "field",
		uuid: ids.text,
		slot: "relevant",
	} as const;
	const findingsOf = (source: string) => {
		const doc = formFixture();
		return formLogicFindings(
			parseFixtureExpression(doc, relevant, source),
			requireContext(doc, relevant),
		);
	};

	it("names a number, not text, against a date-and-time literal, beside a date-and-time question", () => {
		const refused = findingsOf("'2026-01-01T10:00' > #form/number");
		expect(refused).toEqual([
			expect.objectContaining({
				code: "XPATH_INCOMPATIBLE_VALUES",
				details: { reason: "datetime-ordering", otherType: "int" },
			}),
		]);
		expect(refused[0]?.message).toContain(
			"orders a date and time against a whole number",
		);
		expect(findingsOf("'2026-01-01T10:00' > now()")).toEqual([]);
	});

	it("admits the true-or-false result on its own, against a number, and against text", () => {
		expect(findingsOf("selected(#form/choice, 'yes')")).toEqual([]);
		// A number is true when it isn't zero, so 1 and 0 mean true and false.
		expect(findingsOf("(#form/number > 3) = 1")).toEqual([]);
		// Core turns the text into true or false (`FunctionUtils.toBoolean`:
		// true unless blank) and compares the two, as the bare `=` prints.
		expect(findingsOf("selected(#form/choice, 'yes') = 'yes'")).toEqual([]);
		expect(findingsOf("(#form/number > 3) = 'no'")).toEqual([]);
	});
});

describe("a read of every entry of a repeat where one value is needed", () => {
	const inside = field(ids.inside);
	// An after-submit link runs after the form closes and reads no answer.
	it.each(["field", "connect"] as const)(
		"refuses it in a %s, beside a count of the entries",
		(carrier) => {
			const refused = atCarrier(carrier, {
				kind: "eq",
				left: inside,
				right: value("yes"),
			});
			expect(refused).toEqual([
				expect.objectContaining({
					code: "XPATH_MANY_VALUES",
					location: expect.objectContaining({ field: carrierSlot(carrier) }),
					details: expect.objectContaining({
						reason: "repeat",
						repeatUuid: ids.repeat,
						repeatId: "rows",
					}),
				}),
			]);
			expect(refused[0].message).toContain(
				'reads an answer from every entry of the repeat "rows"',
			);
			expect(
				atCarrier(carrier, {
					kind: "gt",
					left: { kind: "count", via: inside },
					right: { kind: "term", term: { kind: "literal", value: 0 } },
				}),
			).toEqual([]);
		},
	);

	it("admits the read from a question inside the repeat", () => {
		const sibling = testUuid("expression-form-sibling");
		const doc = editDoc(formFixture(), (doc) => {
			const row = doc.fields[ids.inside];
			if (row.kind !== "text")
				throw new Error("The repeat question fixture is missing.");
			doc.fields[sibling] = {
				...row,
				uuid: sibling,
				id: "sibling",
				relevant: { kind: "eq", left: inside, right: value("yes") },
			};
			doc.fieldOrder[ids.repeat] = [
				...(doc.fieldOrder[ids.repeat] ?? []),
				sibling,
			];
			doc.fieldParent[sibling] = ids.repeat;
		});
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	});

	it("refuses it in a label and a validation message, beside the same text inside the repeat", () => {
		const reading = {
			parts: [{ kind: "field-ref" as const, uuid: ids.inside }],
		};
		const withProse = (owner: typeof ids.text) => {
			return editDoc(formFixture(), (doc) => {
				const question = doc.fields[owner];
				if (question.kind !== "text")
					throw new Error("The prose owner fixture is missing.");
				doc.fields[owner] = {
					...question,
					label: reading,
					validate: { kind: "eq", left: field(owner), right: field(owner) },
					validate_msg: reading,
				};
			});
		};
		const refused = runValidation(
			withProse(ids.text),
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(refused).toEqual(
			["label", "validate_msg"].map((slot) =>
				expect.objectContaining({
					code: "XPATH_MANY_VALUES",
					location: expect.objectContaining({ fieldId: "text", field: slot }),
					details: expect.objectContaining({
						reason: "repeat",
						repeatUuid: ids.repeat,
						prose: "true",
					}),
				}),
			),
		);
		// Text can't count or join, so its sentence offers what text can do.
		for (const finding of refused) {
			expect(finding.message).toContain("move this question into the repeat");
			expect(userFacingError(finding)).toContain(
				"move the question into the repeat",
			);
		}
		expect(
			runValidation(withProse(ids.inside), LOOKUP_CONTEXT_UNAVAILABLE),
		).toEqual([]);
	});
});

describe("a time finer than a millisecond", () => {
	it.each(CARRIERS)(
		"refuses it in a %s, beside a millisecond and a minute",
		(carrier) => {
			const at = (text: string): Expression => ({
				kind: "lt",
				left: caseRead("seen_at"),
				right: value(text),
			});
			expect(
				atCarrier(carrier, at("2026-01-01T10:00:00.1234"), withCaseProperties),
			).toEqual([
				expect.objectContaining({
					code: "TYPE_ERROR",
					details: expect.objectContaining({
						reason: "datetime-literal-precision",
						checkCode: "datetime-literal-precision",
					}),
				}),
			]);
			expect(
				atCarrier(carrier, at("2026-01-01T10:00:00.123"), withCaseProperties),
			).toEqual([]);
			expect(
				atCarrier(carrier, at("2026-01-01T10:00"), withCaseProperties),
			).toEqual([]);
		},
	);
});

describe("functions a form can't run", () => {
	it.each(CARRIERS)("refuses here() in a %s", (carrier) => {
		const refused = atCarrier(carrier, {
			kind: "eq",
			left: { kind: "here" },
			right: value("x"),
		});
		expect(refused).toEqual([
			expect.objectContaining({
				code: "XPATH_FUNCTION_CONTEXT_UNAVAILABLE",
				details: expect.objectContaining({ reason: "here" }),
			}),
		]);
		expect(refused[0].message).toContain("uses here(), the worker's location");
	});

	it("offers a location question where a slot reads answers, and the calculated column where it reads none", () => {
		const here: Expression = {
			kind: "eq",
			left: { kind: "here" },
			right: value("x"),
		};
		const inForm = formLogicFindings(
			here,
			requireContext(formFixture(), {
				entity: "field",
				uuid: ids.text,
				slot: "relevant",
			}),
		);
		expect(inForm).toEqual([
			expect.objectContaining({
				details: { reason: "here", hereSurface: "form" },
			}),
		]);
		expect(inForm[0].message).toContain("You can add a location question");
		const inFilter = formLogicFindings(
			here,
			requireContext(formFixture(), {
				entity: "module",
				uuid: ids.module,
				slot: "case_list_filter",
			}),
		);
		expect(inFilter).toEqual([
			expect.objectContaining({
				details: { reason: "here", hereSurface: "record" },
			}),
		]);
		expect(inFilter[0].message).toContain(
			"which only a case list's calculated column can read. You can show it in a calculated column instead.",
		);
	});

	it("names the question whose choice label a formula asks for", () => {
		const label: Expression = {
			kind: "eq",
			left: {
				kind: "choice-name",
				field: ids.choice,
				value: field(ids.choice),
			},
			right: value("Yes"),
		};
		const fromCases = atCarrier("field", label, (doc) => {
			const choice = doc.fields[ids.choice];
			if (choice.kind !== "single_select")
				throw new Error("The choice fixture is missing.");
			choice.optionsSource = {
				kind: "cases",
				caseType: "patient",
				labelProperty: "case_name",
			};
		});
		expect(fromCases).toContainEqual(
			expect.objectContaining({
				code: "XPATH_FUNCTION_CONTEXT_UNAVAILABLE",
				details: expect.objectContaining({
					reason: "choice-name-dynamic",
					choiceFieldId: "choice",
				}),
			}),
		);
	});
});

describe("what a search found, in the forms of its module", () => {
	const findings = (doc: ReturnType<typeof instanceReadsDoc>) =>
		runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE);
	const searchCodes = (doc: ReturnType<typeof instanceReadsDoc>) =>
		findings(doc).filter((finding) =>
			finding.code.startsWith("SEARCH_RESULTS_"),
		);
	const results = (...where: Expression[]) => searchResults(...where);
	const found = (expression: Expression) =>
		withCalculate(instanceReadsDoc(), reads.found, expression);
	const district = term(prop("patient", "district"));

	it("admits a count in the module's follow-up form and in its link's condition", () => {
		expect(findings(found(count(results())))).toEqual([]);
		const linked = withLinkCondition(
			instanceReadsDoc(),
			gt(count(results()), literal(1)),
		);
		expect(findings(linked)).toEqual([]);
	});

	it("refuses it once the menu's forms no longer read the search", () => {
		const searched = found(count(results()));
		const { caseListRegistrationForm: _, ...find } =
			searched.modules[reads.find];
		const doc = editDoc(searched, (doc) => {
			doc.modules[reads.find] = { ...find, caseSearchConfig: {} };
			doc.formOrder[reads.find] = [reads.checkIn, reads.note];
			delete doc.forms[reads.register];
		});
		const refused = searchCodes(doc);
		expect(refused).toMatchObject([
			{
				code: "SEARCH_RESULTS_NOT_SUPPLIED",
				location: { fieldId: "found", field: "calculate" },
				details: {
					slot: "calculate",
					carrier: "field",
					reason: "not-forms-read-search",
				},
			},
		]);
		expect(userFacingError(refused[0])).toBe(
			'"found" reads what "Find patient"\'s search found, but "Find patient"\'s forms no longer read its search, so "Check in" has no search results. You can turn Forms read the search back on, or read the case the worker chose instead.',
		);
	});

	it("refuses it in the no-matches form, which opens only when the search finds nothing", () => {
		const doc = withCalculate(
			instanceReadsDoc(),
			reads.registerProbe,
			count(results()),
		);
		expect(searchCodes(doc)).toMatchObject([
			{
				code: "SEARCH_RESULTS_NOT_SUPPLIED",
				details: { reason: "no-matches-form" },
			},
		]);
	});

	it("refuses it in a link whose source form doesn't open after a search", () => {
		const doc = editDoc(instanceReadsDoc(), (doc) => {
			doc.forms[reads.visit].formLinks = [
				{
					uuid: testUuid("instance-reads-visit-link"),
					target: { type: "module", moduleUuid: reads.households },
					condition: gt(count(results()), literal(0)),
				},
			];
		});
		const refused = searchCodes(doc);
		expect(refused).toMatchObject([
			{
				code: "SEARCH_RESULTS_NOT_SUPPLIED",
				location: { formName: "Visit", field: "form_link_condition" },
				details: { carrier: "form-link", reason: "link-source" },
			},
		]);
		expect(userFacingError(refused[0])).toBe(
			'A link from "Visit" reads what a search found, but "Visit" doesn\'t open after a search. You can read a case property instead.',
		);
	});

	it.each<[string, Expression]>([
		[
			"a positional step",
			{
				kind: "project",
				of: results(term(literal(1))),
				value: prop("patient", "district"),
			},
		],
		[
			"position() inside the query",
			count(
				results(eq({ kind: "call", fn: "position", args: [] }, literal(2))),
			),
		],
		[
			"join over its node-set",
			{
				kind: "call",
				fn: "join",
				args: [
					term(literal(" ")),
					{
						kind: "project",
						of: results(),
						value: prop("patient", "district"),
					},
				],
			},
		],
	])(
		"refuses a read that depends on the search's order: %s",
		(_label, expression) => {
			const refused = searchCodes(found(expression));
			expect(refused).toMatchObject([
				{ code: "SEARCH_RESULTS_READ_INVALID", details: { reason: "order" } },
			]);
			expect(userFacingError(refused[0])).toBe(
				'A formula on "found" in "Check in" reads what the search found by its order. CommCare\'s search returns its cases in no fixed order, so the first or last result can change from one search to the next. You can count the results, or read a value of the case the worker chose.',
			);
		},
	);

	it("admits order-free reads: a count of a filter, and one case by its id", () => {
		expect(
			findings(found(count(results(eq(district, literal("north")))))),
		).toEqual([]);
		expect(
			findings(
				found({
					kind: "project",
					of: results(eq(term(prop("patient", "case_id")), literal("abc"))),
					value: prop("patient", "district"),
				}),
			),
		).toEqual([]);
	});

	it("refuses a case type the search cannot return, beside the searched type", () => {
		const typed = (caseType: string) =>
			found(
				count(
					results(
						eq(
							{ kind: "term", term: { kind: "case-row-type" } },
							{ kind: "term", term: { kind: "case-type", caseType } },
						),
					),
				),
			);
		const refused = searchCodes(typed("household"));
		expect(refused).toMatchObject([
			{
				code: "SEARCH_RESULTS_READ_INVALID",
				details: {
					reason: "other-type",
					caseType: "patient",
					otherCaseType: "household",
				},
			},
		]);
		expect(userFacingError(refused[0])).toBe(
			'A formula on "found" in "Check in" looks for household cases in what the search found, but this search only finds patient cases, so no result is one. You can remove that case type from the formula.',
		);
		expect(findings(typed("patient"))).toEqual([]);
	});

	it("holds a result's opened day as a day, and its last change as a moment", () => {
		const opened = term(prop("patient", "date_opened"));
		const changed = term(prop("patient", "last_modified"));
		expect(
			findings(found(count(results(gte(opened, now))))).map((finding) => [
				finding.code,
				finding.details?.reason,
				finding.details?.systemDate,
			]),
		).toEqual([
			["XPATH_INCOMPATIBLE_VALUES", "day-only-on-device", "date_opened"],
		]);
		expect(
			findings(found(count(results(eq(opened, now))))).map(
				(finding) => finding.details?.reason,
			),
		).toEqual(["day-only-on-device"]);
		expect(
			findings(found(count(results(gte(dateCoerce(opened), today()))))),
		).toEqual([]);
		expect(findings(found(count(results(gt(changed, now)))))).toEqual([]);
	});
});

describe("a choice's label and a question's wording", () => {
	it("admits a written choice's label", () => {
		const label: Expression = eq(
			{ kind: "choice-name", field: ids.choice, value: field(ids.choice) },
			value("Yes"),
		);
		expect(atCarrier("field", label)).toEqual([]);
	});

	it("refuses wording that shows an answer, beside the same wording as plain text", () => {
		const wording = (shows: boolean) => {
			const labelled = editDoc(instanceReadsDoc(), (doc) => {
				const name = doc.fields[reads.name];
				if (name.kind !== "text")
					throw new Error("The name question is missing.");
				name.label = shows
					? {
							parts: [
								{ kind: "text", text: "Name of " },
								{ kind: "field-ref", uuid: reads.choice },
							],
						}
					: proseText("Name");
			});
			const doc = withCalculate(labelled, reads.greeting, {
				kind: "itext",
				unit: { field: reads.name, role: "field-label" },
			});
			return runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE);
		};
		const refused = wording(true);
		expect(refused).toMatchObject([
			{
				code: "XPATH_FUNCTION_CONTEXT_UNAVAILABLE",
				details: {
					reason: "itext-reference",
					wordingKind: "question",
					wordingFieldId: "name",
				},
			},
		]);
		expect(userFacingError(refused[0])).toBe(
			'A formula on "greeting" in "Check in" reads the wording of "name", which shows an answer. CommCare would show a placeholder there instead of the answer. You can read the answer itself instead.',
		);
		expect(wording(false)).toEqual([]);
	});

	it("refuses a choice's label where a label of the question's choices shows an answer", () => {
		const labelled = editDoc(instanceReadsDoc(), (doc) => {
			const choice = doc.fields[reads.choice];
			if (
				choice.kind !== "single_select" ||
				choice.optionsSource.kind !== "inline"
			)
				throw new Error("The choice question is missing.");
			choice.optionsSource.options[1] = {
				...choice.optionsSource.options[1],
				label: {
					parts: [
						{ kind: "text", text: "Not " },
						{ kind: "field-ref", uuid: reads.name },
					],
				},
			};
		});
		const doc = withCalculate(labelled, reads.greeting, {
			kind: "choice-name",
			field: reads.choice,
			value: term(literal("yes")),
		});
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toMatchObject([
			{
				code: "XPATH_FUNCTION_CONTEXT_UNAVAILABLE",
				details: { reason: "itext-reference", wordingKind: "choice" },
			},
		]);
	});
});

describe("the session and search reads a form makes", () => {
	const findings = (
		slot: Parameters<typeof checkFormLogicSlot>[1],
		expression: Expression,
		runsOnlyOn: "web-apps" | "android" = "web-apps",
	) => checkFormLogicSlot(readsDoc(runsOnlyOn), slot, expression);
	const shape = (errors: ReturnType<typeof findings>) =>
		errors.map((error) => ({
			code: error.code,
			reason: error.details?.reason,
			message: error.message,
		}));

	it("names a link's read of the case list's search text, which only a form's questions and Connect settings can make", () => {
		expect(
			shape(findings(linkSlot, eq(caseListSearchText(), literal("a")))),
		).toEqual([
			{
				code: "XPATH_FUNCTION_CONTEXT_UNAVAILABLE",
				reason: "case-list-search-text-slot",
				message:
					"This after-submit link condition reads what the worker typed into a case list's search box, which only a form's questions and Connect settings can read. You can read it in one of the form's questions instead.",
			},
		]);
	});

	it("names a form that opens after no case list, and one that opens after two", () => {
		const none = findings(
			calculateOf(SURVEY_HIDDEN),
			caseListSearchText(),
			"android",
		);
		expect(shape(none)).toEqual([
			{
				code: "SESSION_DATUM_NOT_SUPPLIED",
				reason: "case-list-search-text",
				message: `"value"'s calculated value reads what the worker typed into a case list's search box, but this form doesn't open after a case list. You can read a question or a case property instead.`,
			},
		]);
		expect(none[0]?.details?.caseLists).toBe("0");
		const two = findings(
			calculateOf(CHILD_HIDDEN),
			caseListSearchText(),
			"android",
		);
		expect(shape(two)).toEqual([
			{
				code: "SESSION_DATUM_NOT_SUPPLIED",
				reason: "case-list-search-text",
				message: `"value"'s calculated value reads what the worker typed into a case list's search box, but this form opens after 2 case lists, so CommCare can't tell which search it means. You can read it in a form that opens after one case list.`,
			},
		]);
		expect(two[0]?.details?.caseLists).toBe("2");
	});

	it("names the search text a declared platform lacks, in the agent's voice", () => {
		const refused = findings(calculateOf(OTHER_HIDDEN), caseListSearchText());
		expect(shape(refused)).toEqual([
			{
				code: "XPATH_FUNCTION_CONTEXT_UNAVAILABLE",
				reason: "platform-unavailable",
				message: `"value"'s calculated value reads the case list's search text, and the app runs only in Web Apps. Web Apps keeps no case list search text, so the read is always blank there. You can take the read out, or, if workers use only the CommCare app on Android, set the app to run only on Android (updateApp/update_app, runs_only_on "android").`,
			},
		]);
		expect(refused[0]?.details).toMatchObject({
			feature: "case-list-search-text",
			platform: "web-apps",
		});
		expect(
			findings(calculateOf(OTHER_HIDDEN), caseListSearchText(), "android"),
		).toEqual([]);
	});

	it("names a form's read of the window width, which a form can't rely on", () => {
		expect(
			shape(
				findings(
					calculateOf(READS_HIDDEN),
					term(sessionContext("window_width")),
				),
			),
		).toEqual([
			{
				code: "XPATH_FUNCTION_CONTEXT_UNAVAILABLE",
				reason: "window-width",
				message: `"value"'s calculated value reads the window width, which CommCare sends only while a menu or a list loads, so a form can't rely on it. You can use it in a display condition or a case list instead.`,
			},
		]);
	});

	it("names why a form can't reach its menu's Search answers", () => {
		expect(
			shape(findings(linkSlot, eq(term(input(READS_INPUT)), literal("a")))),
		).toEqual([
			expect.objectContaining({
				code: "INVALID_SEARCH_REF",
				reason: "form-link",
			}),
		]);
		expect(
			shape(findings(calculateOf(OTHER_HIDDEN), term(input(OTHER_INPUT)))),
		).toEqual([
			expect.objectContaining({
				code: "INVALID_SEARCH_REF",
				reason: "not-forms-read-search",
			}),
		]);
		expect(
			findings(calculateOf(READS_HIDDEN), term(input(READS_INPUT))),
		).toEqual([]);
	});
});

it("checks the same saved calculation only once per reading across repeated validation", () => {
	const doc = formFixture();
	const field = doc.fields[ids.hidden];
	if (field.kind !== "hidden" || !field.calculate)
		throw new Error("Missing saved calculation.");
	const contexts = new Set();
	const types = new Set();
	for (let i = 0; i < 20; i++) {
		const ctx = slotContext(
			doc,
			{ entity: "field", uuid: ids.hidden, slot: "calculate" },
			lookupTypeIndex(LOOKUP_CONTEXT_UNAVAILABLE),
		);
		if (!ctx) throw new Error("Missing calculation context.");
		const reading = withFormChildren(doc, ctx);
		contexts.add(reading);
		types.add(typeOf(field.calculate, reading));
	}
	expect(contexts.size).toBe(1);
	expect(types.size).toBe(1);
	expect(types.has(undefined)).toBe(false);
});
