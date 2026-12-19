// lib/domain/expression/__tests__/typeChecker.test.ts
//
// Acceptance tests for the schema-driven predicate type checker. Each
// `it` pins one operand-type rule by constructing a small predicate via
// the builders and asserting the type checker's verdict on it. The
// catalog is structural input to this checker. Carrier compatibility and
// complete document admission are separate gates, not established here.
//
// Coverage spans three concentric layers: (1) comparison-operator
// rules (resolution, ordering, compatibility), (2) recursion through
// logical wrappers (errors deep inside `and` / `or` / `not` /
// `when-input-present` still surface), (3) special-case widenings
// (numeric promotion both directions, select-to-text, null-as-universal,
// session-user / session-context refs, boolean literals).

import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
	parseFixtureExpression,
} from "@/lib/__tests__/docHelpers";
import { parseFormExpression } from "@/lib/commcare/xpath/expressionAst";
import {
	type BlueprintDoc,
	type CaseType,
	calculatedColumn,
	caseTypeSchema,
} from "@/lib/domain";
import type { CasePropertyDataType } from "@/lib/domain/casePropertyTypes";
import { advancedSearchInputDef } from "@/lib/domain/modules";
import { proseText } from "@/lib/domain/prose";
import {
	itextUnitTranslationId,
	translationUnitsById,
} from "@/lib/domain/translationUnits";
import {
	ancestorPath,
	and,
	anyRelationPath,
	arith,
	between,
	caseListSearchText,
	coalesce,
	concat,
	count,
	dateAdd,
	dateCoerce,
	dateLiteral,
	datetimeCoerce,
	double,
	eq,
	exists,
	fixedLocation,
	formatDate,
	formField,
	gt,
	gte,
	ifExpr,
	input,
	isBlank,
	isIn,
	literal,
	lt,
	match,
	matchAll,
	matchesPattern,
	matchNone,
	missing,
	multiSelectAll,
	multiSelectAny,
	neq,
	not,
	now,
	or,
	ownerLocationAtLevel,
	prop,
	qualifiedLiteral,
	relationStep,
	selfPath,
	sessionContext,
	sessionUser,
	subcasePath,
	switchCase,
	switchExpr,
	term,
	timeLiteral,
	today,
	whenInput,
	within,
} from "../builders";
import { recordQueryContext, slotContext } from "../context";
import {
	type CheckOutcome,
	caseAssignmentErrors,
	caseListSearchTextOffered,
	caseListSearchTextReachable,
	checkExpression,
	coreNumericOrdering,
	dayOnlyRefusalCopy,
	inferRecordQuery,
	scalarDataType,
	typeOf,
} from "../typeChecker";
import type { Expression, ExpressionSlotRef } from "../types";
import {
	calculate,
	instanceReadsDoc,
	reads,
	readsContext,
	searchResults,
} from "./instanceReadsFixture";
import {
	CHILD_HIDDEN,
	calculateOf,
	choiceSlot,
	connectSlot,
	linkSlot,
	OTHER_FORM,
	OTHER_HIDDEN,
	OTHER_INPUT,
	OTHER_MODULE,
	operationSlot,
	READS_HIDDEN,
	READS_INPUT,
	readsDoc,
	SURVEY_HIDDEN,
} from "./sessionReadsFixture";

type QueryFixture = Parameters<typeof recordQueryContext>[0] & {
	readonly ownerValues?: boolean;
	readonly patternMatching?: boolean;
};
const resultOf = (outcome: CheckOutcome) =>
	outcome.errors.length === 0
		? { ok: true as const }
		: { ok: false as const, errors: outcome.errors };
const SLOT_MODULE = testUuid("checker-slots-module");
const SLOT_FORM = testUuid("checker-slots-form");
const SLOT_OPERATION = testUuid("checker-slots-operation");
const SLOT_INPUT = testUuid("checker-slots-input");
function authoredSlot(
	options: QueryFixture,
	kind: "owner" | "assignment" | "pattern" | "default",
	expression: Expression,
	destination?: CasePropertyDataType,
) {
	const caseType =
		options.currentCaseType ?? options.caseTypes[0]?.name ?? "patient";
	const inputs = (options.knownInputs ?? []).map((input) =>
		advancedSearchInputDef(
			input.uuid,
			input.name,
			input.name,
			"text",
			matchAll(),
		),
	);
	if (!inputs.some((input) => input.uuid === SLOT_INPUT))
		inputs.push(
			advancedSearchInputDef(
				SLOT_INPUT,
				"answer",
				"Answer",
				kind === "default" && destination === "date" ? "date" : "text",
				matchAll(),
			),
		);
	const caseTypes = options.caseTypes.map((type) =>
		type.name === caseType && destination !== undefined
			? {
					...type,
					properties: [
						...type.properties,
						{
							name: "test_destination",
							data_type: destination,
							label: proseText("Destination"),
						},
					],
				}
			: type,
	);
	let doc = buildDoc({
		caseTypes: [...caseTypes],
		modules: [
			{
				uuid: SLOT_MODULE,
				name: "Records",
				caseType,
				caseListConfig: { ...caseListConfig([]), searchInputs: inputs },
				caseSearchConfig: {},
				forms: [
					{
						uuid: SLOT_FORM,
						name: "Visit",
						type: "followup",
						fields: [f({ kind: "text", id: "note", label: "Note" })],
					},
				],
			},
		],
	});
	doc = editDoc(doc, (draft) => {
		draft.organizationLevels = { ...options.organizationLevels };
		draft.forms[SLOT_FORM].caseOperations = [
			{
				uuid: SLOT_OPERATION,
				id: "save",
				action: "update",
				caseType,
				target: { kind: "session" },
				writes: [{ property: "test_destination", value: expression }],
			},
		];
	});
	const slot =
		kind === "owner"
			? {
					entity: "form" as const,
					uuid: SLOT_FORM,
					slot: "case_operation_owner" as const,
					member: { operationUuid: SLOT_OPERATION },
				}
			: kind === "assignment"
				? {
						entity: "form" as const,
						uuid: SLOT_FORM,
						slot: "case_operation_write_value" as const,
						member: {
							operationUuid: SLOT_OPERATION,
							property: "test_destination",
						},
					}
				: {
						entity: "module" as const,
						uuid: SLOT_MODULE,
						slot:
							kind === "pattern"
								? ("search_input_required_when" as const)
								: ("search_input_default" as const),
						member: { searchInputUuid: SLOT_INPUT },
					};
	const ctx = slotContext(doc, slot, new Map());
	if (ctx === undefined)
		throw new Error("The checker fixture has no real owning slot.");
	return ctx;
}
function conditionVerdict(expression: Expression, options: QueryFixture) {
	return resultOf(
		options.patternMatching
			? checkExpression(
					expression,
					authoredSlot(options, "pattern", expression),
				)
			: inferRecordQuery(expression, recordQueryContext(options), "condition"),
	);
}
function valueVerdict(
	expression: Expression,
	options: QueryFixture,
	expected?: CasePropertyDataType,
) {
	return resultOf(
		options.ownerValues || expected !== undefined
			? checkExpression(
					expression,
					authoredSlot(
						options,
						options.ownerValues ? "owner" : "default",
						expression,
						expected,
					),
				)
			: inferRecordQuery(expression, recordQueryContext(options)),
	);
}
function assignmentVerdict(
	expression: Expression,
	options: QueryFixture,
	destinations: readonly CasePropertyDataType[],
) {
	const errors = destinations.flatMap(
		(destination) =>
			checkExpression(
				expression,
				authoredSlot(options, "assignment", expression, destination),
			).errors,
	);
	return resultOf({ type: undefined, errors });
}

import { MATCH_MODES, MULTI_SELECT_QUANTIFIERS } from "../types";

// Single fixture reused across every test. Includes one property of
// each data-type family exercised by the type-rule matrix: text
// (unordered), int (ordered numeric), decimal (numeric promotion
// counterpart), date / datetime / time (three temporal kinds — used to
// verify they don't widen across each other and to exercise each
// ordered-temporal arm of `ORDERED_TYPES`), single_select and
// multi_select (string-coerced, with options — covers both arms of the
// match text-shaped allow-list and the select-to-text widening).
const PATIENT = caseTypeSchema.parse({
	name: "patient",
	properties: [
		{ name: "case_name", label: proseText("Case name"), data_type: "text" },
		{ name: "age", label: proseText("Age"), data_type: "int" },
		{ name: "weight_kg", label: proseText("Weight"), data_type: "decimal" },
		{ name: "dob", label: proseText("DOB"), data_type: "date" },
		{ name: "last_seen", label: proseText("Last seen"), data_type: "datetime" },
		{
			name: "appointment_time",
			label: proseText("Appointment time"),
			data_type: "time",
		},
		{
			name: "status",
			label: proseText("Status"),
			data_type: "single_select",
			options: [
				{ value: "open", label: proseText("Open") },
				{ value: "closed", label: proseText("Closed") },
			],
		},
		{
			name: "tags",
			label: proseText("Tags"),
			data_type: "multi_select",
			options: [
				{ value: "vip", label: proseText("VIP") },
				{ value: "urgent", label: proseText("Urgent") },
			],
		},
	],
});

// Default context — no declared search inputs. Tests that exercise
// input-ref behavior shadow `knownInputs` locally so the default fixture
// stays readable.
const ctx = {
	caseTypes: [PATIENT],
	knownInputs: [],
};

// Geopoint-extended fixture used by the within-distance describe block.
// The base PATIENT fixture omits a geopoint property because the
// comparison-operator tests don't exercise geo, and adding one to the
// shared fixture would force every comparison test to acknowledge it.
// `ctxWithGeo` derives from `ctx` so the within-distance tests share
// the rest of the property set without divergence from the base.
const ctxWithGeo = {
	...ctx,
	caseTypes: [
		{
			...PATIENT,
			properties: [
				...PATIENT.properties,
				{
					name: "location",
					label: proseText("Location"),
					data_type: "geopoint" as const,
				},
			],
		},
	],
};

describe("conditionVerdict — comparison operators", () => {
	it("accepts int = int", () => {
		const p = eq(prop("patient", "age"), literal(42));
		const result = conditionVerdict(p, ctx);
		expect(result.ok).toBe(true);
	});

	it("accepts text = text", () => {
		const p = eq(prop("patient", "case_name"), literal("Alice"));
		const result = conditionVerdict(p, ctx);
		expect(result.ok).toBe(true);
	});

	it("accepts only the canonical built-in case status values", () => {
		expect(
			conditionVerdict(eq(prop("patient", "status"), literal("open")), ctx).ok,
		).toBe(true);
		expect(
			conditionVerdict(eq(literal("closed"), prop("patient", "status")), ctx)
				.ok,
		).toBe(true);

		const result = conditionVerdict(
			eq(prop("patient", "status"), literal("active")),
			ctx,
		);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors).toContainEqual({
				path: ["right"],
				code: "case-status-value",
				message: expect.stringMatching(
					/only be compared with 'open' or 'closed'/,
				),
			});
		}
	});

	it("rejects noncanonical built-in case status membership values", () => {
		const result = conditionVerdict(
			isIn(prop("patient", "status"), literal("open"), literal("active")),
			ctx,
		);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors).toContainEqual({
				path: ["values", 1],
				code: "case-status-value",
				message: expect.stringMatching(/only be 'open' or 'closed'/),
			});
		}
	});

	it("rejects int = string-literal mismatch", () => {
		const p = eq(prop("patient", "age"), literal("forty-two"));
		const result = conditionVerdict(p, ctx);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0].message).toMatch(/type mismatch/i);
			expect(result.errors[0].code).toBe("incompatible-values");
		}
	});

	it("accepts gt on int", () => {
		const p = gt(prop("patient", "age"), literal(18));
		expect(conditionVerdict(p, ctx).ok).toBe(true);
	});

	it("rejects gt on text (strings aren't ordered)", () => {
		const p = gt(prop("patient", "case_name"), literal("M"));
		const result = conditionVerdict(p, ctx);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0].message).toMatch(/not ordered/i);
			expect(result.errors[0].code).toBe("ordered-values");
			// Pin the path-tracking contract for the comparison-level
			// verdict: ordered-types rejection attaches to the predicate's
			// own path (not the operand's), so a top-level `gt(...)` with
			// no parent emits an empty-path error. The path shape is
			// architecturally meaningful — the editor highlights the
			// comparison card itself, not one of its operand cards.
			expect(result.errors[0].path).toEqual([]);
		}
	});

	// The ordered-types check is `!leftOrdered || !rightOrdered`. The
	// previous test's left operand is text and short-circuits the `||`
	// before the right side is evaluated; pinning the right-side branch
	// requires an int (ordered) left operand and a text (unordered) right
	// operand. Without this test, a regression that dropped the
	// `!rightOrdered` half of the conjunction would slip through.
	it("rejects gt with text on the right side (right-side ordered check)", () => {
		const p = gt(prop("patient", "age"), literal("M"));
		const result = conditionVerdict(p, ctx);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0].message).toMatch(/not ordered/i);
		}
	});

	it("accepts lt on date with a typed dateLiteral", () => {
		const p = lt(prop("patient", "dob"), dateLiteral("2000-01-01"));
		expect(conditionVerdict(p, ctx).ok).toBe(true);
	});

	// A time of day has no order on a device: Core compares an ordering as
	// numbers and a time is NaN. The refusal has its own code, and the date
	// beside it is accepted.
	it("refuses lt on time with a typed timeLiteral under time-ordering", () => {
		const p = lt(prop("patient", "appointment_time"), timeLiteral("12:00:00"));
		const result = conditionVerdict(p, ctx);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors).toHaveLength(1);
			expect(result.errors[0].code).toBe("time-ordering");
			expect(result.errors[0].path).toEqual([]);
			expect(result.errors[0].message).toMatch(/A date can be compared/);
		}
		expect(
			conditionVerdict(
				lt(prop("patient", "dob"), dateLiteral("2000-01-01")),
				ctx,
			).ok,
		).toBe(true);
	});

	it("refuses a time on the right side of an ordering under time-ordering", () => {
		const p = gt(literal(null), prop("patient", "appointment_time"));
		const result = conditionVerdict(p, ctx);
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.errors[0].code).toBe("time-ordering");
	});

	it("still accepts eq on a time", () => {
		const p = eq(prop("patient", "appointment_time"), timeLiteral("12:00:00"));
		expect(conditionVerdict(p, ctx).ok).toBe(true);
	});

	it("refuses an ordering on two text values under ordered-values, naming no time", () => {
		const p = gt(prop("patient", "case_name"), literal("M"));
		const result = conditionVerdict(p, ctx);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0].code).toBe("ordered-values");
			expect(result.errors[0].message).toBe(
				"Operator 'gt' requires ordered types (int, decimal, date, datetime); got 'text' and 'text'. Strings are not ordered.",
			);
		}
	});

	it("rejects an unknown property reference", () => {
		const p = eq(prop("patient", "bogus"), literal("x"));
		const result = conditionVerdict(p, ctx);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0].message).toMatch(/unknown property/i);
			expect(result.errors[0].code).toBe("unknown-property");
			// Operand-resolution errors carry the operand's own path so
			// the editor highlights the failing operand card. Top-level
			// `eq`'s left operand resolves at `["left"]`.
			expect(result.errors[0].path).toEqual(["left"]);
		}
	});

	it("rejects an unknown case type reference", () => {
		const p = eq(prop("alien_type", "x"), literal("y"));
		const result = conditionVerdict(p, ctx);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0].message).toMatch(/unknown case type/i);
		}
	});

	it("accepts input ref against int prop when input is declared", () => {
		const ctxWithInput = {
			...ctx,
			knownInputs: [
				{
					uuid: testUuid("min_age"),
					name: "min_age",
					data_type: "int" as const,
				},
			],
		};
		const p = gt(prop("patient", "age"), input(testUuid("min_age")));
		expect(conditionVerdict(p, ctxWithInput).ok).toBe(true);
	});

	it("rejects input ref when input isn't declared", () => {
		const p = gt(prop("patient", "age"), input(testUuid("undeclared")));
		const result = conditionVerdict(p, ctx);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0].code).toBe("unknown-search-input");
			// The message is for a person: it must not hand back the uuid the
			// rule stored, because nobody can act on one.
			expect(result.errors[0].message).not.toMatch(
				/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/,
			);
			expect(result.errors[0].code).toBe("unknown-search-input");
		}
	});

	// Multi-error accumulation. The walker collects errors across the
	// whole predicate rather than short-circuiting on the first
	// failure, so an `eq` with two unresolvable operands surfaces both
	// problems in one pass. The editor relies on this behavior to
	// highlight every failing card simultaneously.
	it("accumulates errors from both operands when both fail to resolve", () => {
		const p = eq(prop("patient", "bogus"), input(testUuid("undeclared")));
		const result = conditionVerdict(p, ctx);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors).toHaveLength(2);
			expect(result.errors[0].path).toEqual(["left"]);
			expect(result.errors[1].path).toEqual(["right"]);
		}
	});

	// Numeric-promotion symmetry. The widening rule between int and
	// decimal applies regardless of which side the int- vs
	// decimal-typed value sits on; restating both directions guards
	// against a one-sided regression in `typesCompatible`.
	it("accepts int prop = decimal literal (int prop, decimal value)", () => {
		const p = eq(prop("patient", "age"), literal(3.14));
		expect(conditionVerdict(p, ctx).ok).toBe(true);
	});

	it("accepts decimal prop = int literal (decimal prop, int value)", () => {
		const p = eq(prop("patient", "weight_kg"), literal(70));
		expect(conditionVerdict(p, ctx).ok).toBe(true);
	});

	// Date-kind isolation. `date`, `datetime`, and `time` are all
	// "ordered temporal" types but each has distinct wire semantics —
	// a `date` and a `datetime` can't be compared without lossy
	// coercion, so the type checker rejects the comparison rather
	// than papering over the ambiguity.
	it("rejects eq across distinct date kinds (date prop = datetime prop)", () => {
		const p = eq(prop("patient", "dob"), prop("patient", "last_seen"));
		const result = conditionVerdict(p, ctx);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0].message).toMatch(/type mismatch/i);
		}
	});

	// Session-user refs (open-namespace `/session/user/data/<field>`)
	// always resolve to text — `addUserProperties` at
	// `commcare-core/src/main/java/org/commcare/session/SessionInstanceBuilder.java`
	// writes a Hashtable's string values, so every custom user-data
	// field comes back as a string regardless of project semantics.
	// Comparing a text-typed property against a session-user reference
	// is the canonical shape; pinning it locks the resolution rule.
	it("accepts text prop = session-user field (both resolve to text)", () => {
		const p = eq(
			prop("patient", "case_name"),
			sessionUser("commcare_first_name"),
		);
		expect(conditionVerdict(p, ctx).ok).toBe(true);
	});

	// HQ's restore holds a session key only for a field the project space
	// defines (`user_data.py::UserData.to_dict`) and the keys CommCare writes
	// itself (`models.py::get_user_session_data`); Core refuses a read of any
	// other key (`XPathNodeset.unpack`). The setup list a publish shows names
	// only the worker properties the app declares, and a declared
	// property is read by its identity, so a rename keeps the read: a read of
	// a field the app never declares is refused, and so is a read of a
	// declared slug by its name, from the session or the worker's record; a
	// built-in key and any other read of the worker's record are admitted.
	describe("a worker field read by its name", () => {
		const declared = {
			...ctx,
			userPropertySlugs: new Map([[testUuid("region-property"), "region"]]),
		};
		const read = (
			term: ReturnType<typeof sessionUser>,
			context: typeof ctx = ctx,
		) => conditionVerdict(eq(prop("patient", "case_name"), term), context);
		const codes = (result: ReturnType<typeof read>) =>
			result.ok ? [] : result.errors.map((error) => error.code);
		it("refuses a field the app never declares, naming it", () => {
			const result = read(sessionUser("region"));
			expect(codes(result)).toEqual(["undeclared-worker-field"]);
			if (!result.ok) expect(result.errors[0].message).toContain("“region”");
		});
		it("admits a key CommCare gives every worker", () => {
			expect(read(sessionUser("commcare_location_id")).ok).toBe(true);
			expect(read(sessionUser("user_type")).ok).toBe(true);
		});
		it("refuses a declared slug read by its name, from the session and from the worker's record", () => {
			const result = read(sessionUser("region"), declared);
			expect(codes(result)).toEqual(["worker-property-read-by-name"]);
			if (!result.ok) expect(result.errors[0].message).toContain("“region”");
			expect(
				codes(
					read(
						{ kind: "session-user", field: "region", source: "worker-record" },
						declared,
					),
				),
			).toEqual(["worker-property-read-by-name"]);
		});
		it("admits the declared property read by its identity", () => {
			expect(
				conditionVerdict(
					eq(prop("patient", "case_name"), {
						kind: "session-user-property",
						userPropertyUuid: testUuid("region-property"),
					}),
					declared,
				).ok,
			).toBe(true);
		});
		it("admits an undeclared field read from the worker's record, which reads blank where unset", () => {
			expect(
				read({ kind: "session-user", field: "region", source: "worker-record" })
					.ok,
			).toBe(true);
		});
	});

	// Session-context refs (closed-enum `/session/context/<field>`)
	// also resolve to text for v1's four-field set — `userid` /
	// `username` / `deviceid` / `appversion` are all wire strings at
	// `/session/context/<field>`. The type checker's job here is to
	// resolve the term's wire type, not to police semantic-version
	// gating semantics on `appversion` (lex compare disagrees with
	// semver once digit counts diverge — see the `session-context`
	// arm comment in `typeChecker.ts` for the detail). A comparison
	// against a text-typed property is well-typed under the
	// text-shaped rule regardless.
	it("accepts text prop = session-context field (both resolve to text)", () => {
		const p = eq(prop("patient", "case_name"), sessionContext("username"));
		expect(conditionVerdict(p, ctx).ok).toBe(true);
	});

	// Boolean literals resolve to text, so a comparison against a
	// text-typed property is well-typed. The same literal compared
	// against a numeric or date property would fail the compatibility
	// check; this test pins only the well-typed direction.
	it("accepts text prop = boolean literal (boolean resolves to text)", () => {
		const p = eq(prop("patient", "case_name"), literal(true));
		expect(conditionVerdict(p, ctx).ok).toBe(true);
	});

	// Null-as-universal. `null` is the structural sentinel for "this
	// property is unset" and must be comparable against any declared
	// property type — otherwise authors couldn't write the is-unset
	// filter without inventing per-type null-equivalents.
	it("accepts null literal compared against any typed property (is-unset filter)", () => {
		const p = eq(prop("patient", "age"), literal(null));
		expect(conditionVerdict(p, ctx).ok).toBe(true);
	});
});

describe("case-owner location terms", () => {
	const REGION = testUuid("owner-region-level");
	const FACILITY = testUuid("owner-facility-level");
	const BUCKET = testUuid("owner-bucket-level");
	const ownerContext = {
		...ctx,
		ownerValues: true,
		caseTypes: [
			{
				...PATIENT,
				properties: [
					...PATIENT.properties,
					{
						name: "owner_id",
						label: proseText("Owner"),
						data_type: "text" as const,
					},
				],
			},
		],
		organizationLevels: {
			[REGION]: {
				uuid: REGION,
				code: "region",
				name: "Region",
				caseFlow: { workers: "none" as const, ownsCases: false },
				addressBook: { reach: "own-branch" as const },
			},
			[FACILITY]: {
				uuid: FACILITY,
				code: "facility",
				name: "Facility",
				parentLevelUuid: REGION,
				caseFlow: { workers: "none" as const, ownsCases: true },
				addressBook: { reach: "own-branch" as const },
			},
			[BUCKET]: {
				uuid: BUCKET,
				code: "facility_data",
				name: "Facility data",
				parentLevelUuid: FACILITY,
				caseFlow: { workers: "none" as const, ownsCases: true },
				addressBook: { reach: "own-branch" as const },
			},
		},
	};

	it("admits both typed terms only in a case-owner value slot", () => {
		const fixed = term(fixedLocation(testUuid("fixed-place")));
		expect(valueVerdict(fixed, ownerContext).ok).toBe(true);
		expect(valueVerdict(fixed, ctx).ok).toBe(false);

		const reverse = term(ownerLocationAtLevel(BUCKET, "patient"));
		expect(valueVerdict(reverse, ownerContext).ok).toBe(true);
		expect(valueVerdict(reverse, ctx).ok).toBe(false);
	});

	it("refuses a reverse hop without a case-owning ancestor", () => {
		const result = valueVerdict(
			term(ownerLocationAtLevel(FACILITY, "patient")),
			{
				...ownerContext,
				organizationLevels: {
					...ownerContext.organizationLevels,
					[FACILITY]: {
						...ownerContext.organizationLevels[FACILITY],
						caseFlow: { workers: "none", ownsCases: true },
					},
				},
			},
		);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors.map((error) => error.message).join(" ")).toContain(
				"no case-owning level above",
			);
		}
	});
});

describe("conditionVerdict — recursion through logical wrappers", () => {
	// The walker descends into every logical wrapper so a comparison
	// violation buried inside an `and` / `or` / `not` /
	// `when-input-present` still surfaces with a precise path. Without
	// this, an author could nest a broken comparison under a logical
	// wrapper and the type checker would silently approve the entire
	// predicate.
	it("flags errors inside logical wrappers (and/or/not)", () => {
		const badComparison = eq(prop("patient", "age"), literal("forty-two"));
		const wrapped = and(
			badComparison,
			eq(prop("patient", "case_name"), literal("Alice")),
		);
		const result = conditionVerdict(wrapped, ctx);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0].message).toMatch(/type mismatch/i);
			// Path convention: `and` wrapper, then array index of the
			// failing clause. The kind segment disambiguates a clause
			// inside `and(...)` from a clause inside a sibling `or(...)`.
			expect(result.errors[0].path).toEqual(["and", 0]);
		}
	});

	// `not` uses the unary-wrapper path convention (`[operator-name,
	// field-name]`), parallel to `when-input-present`. Pinning the
	// `["not", "clause"]` shape locks the convention against a regression
	// to the old operator-name-only form (`["not"]`), which would have
	// made `not` the only wrapping operator emitting a path that didn't
	// also identify which slot inside the operator the error came from.
	it("propagates errors from inside not(...) with a clause-segmented path", () => {
		const p = not(eq(prop("patient", "age"), literal("forty-two")));
		const result = conditionVerdict(p, ctx);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0].message).toMatch(/type mismatch/i);
			expect(result.errors[0].path).toEqual(["not", "clause"]);
		}
	});

	// `or` shares the multi-clause path convention with `and`; pinning
	// the `["or", N]` shape on a non-zero index locks both halves of the
	// convention — the operator-name segment and the array index — for
	// the second multi-clause arm. The failing clause is at index 1, so
	// a regression that mis-indexed (e.g. always emitted 0) would be
	// visible here.
	it("propagates errors from inside or(...) with index-segmented paths", () => {
		const goodComparison = eq(prop("patient", "case_name"), literal("Alice"));
		const badComparison = eq(prop("patient", "age"), literal("forty-two"));
		const wrapped = or(goodComparison, badComparison);
		const result = conditionVerdict(wrapped, ctx);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0].path).toEqual(["or", 1]);
			expect(result.errors[0].message).toMatch(/type mismatch/i);
		}
	});

	// `when-input-present` recurses into its wrapped clause under the
	// unary-wrapper convention `[operator-name, "clause"]`. Pinning the
	// path here parallels the `not` test above and locks the second of
	// the two unary wrappers.
	it("propagates errors from inside when-input-present's clause", () => {
		const ctxWithInput = {
			...ctx,
			knownInputs: [{ uuid: testUuid("phone"), name: "phone" }],
		};
		const p = whenInput(
			input(testUuid("phone")),
			eq(prop("patient", "age"), literal("forty-two")),
		);
		const result = conditionVerdict(p, ctxWithInput);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0].path).toEqual(["when-input-present", "clause"]);
			expect(result.errors[0].message).toMatch(/type mismatch/i);
		}
	});

	// `when-input-present`'s trigger input must itself be declared in
	// `ctx.knownInputs`. Without this check, an undeclared trigger
	// silently passes — the wrapped clause type-checks fine, the
	// trigger never resolves at runtime, and the predicate becomes a
	// permanent no-op. The error path mirrors the wrapped-clause
	// convention but identifies the operator's `input` slot rather
	// than its `clause` slot.
	it("rejects when-input-present with an undeclared trigger input", () => {
		const p = whenInput(
			input(testUuid("undeclared")),
			eq(prop("patient", "case_name"), literal("Alice")),
		);
		const result = conditionVerdict(p, ctx);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0].path).toEqual(["when-input-present", "input"]);
			expect(result.errors[0].code).toBe("unknown-search-input");
			// The message is for a person: it must not hand back the uuid the
			// rule stored, because nobody can act on one.
			expect(result.errors[0].message).not.toMatch(
				/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/,
			);
		}
	});
});

describe("conditionVerdict — operand resolution on in / within-distance / match / multi-select-contains", () => {
	// `in`, `within-distance`, `match`, and `multi-select-contains`
	// resolve their term operands uniformly with comparison operators so
	// unknown-property / unknown-case-type / unknown-input errors surface
	// the same way no matter which operator the bad term sits under. The
	// per-operator semantic checks (membership-value compatibility on
	// `in`, geopoint-property requirement on `within-distance`, text-
	// property requirement on `match`, multi_select-only requirement on
	// `multi-select-contains`) are separate concerns and not covered here.
	it("rejects in(...) with an unknown property reference", () => {
		const p = isIn(prop("patient", "bogus"), literal("x"));
		const result = conditionVerdict(p, ctx);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0].path).toEqual(["left"]);
			expect(result.errors[0].message).toMatch(/unknown property/i);
		}
	});

	// `within-distance` carries two term operands (`property` and
	// `center`). Pinning the path on each lets the editor highlight
	// either operand independently, and the multi-error count locks the
	// "errors accumulate across operands" contract.
	it("rejects within-distance(...) with an unknown property and unknown input", () => {
		const p = within(
			prop("alien_type", "loc"),
			input(testUuid("undeclared")),
			50,
			"miles",
		);
		const result = conditionVerdict(p, ctx);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors).toHaveLength(2);
			expect(result.errors.map((e) => e.path)).toEqual([
				["property"],
				["center"],
			]);
		}
	});

	it("rejects match(...) with an unknown property reference", () => {
		const p = match(prop("patient", "bogus"), "alice", "fuzzy");
		const result = conditionVerdict(p, ctx);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0].path).toEqual(["property"]);
			expect(result.errors[0].message).toMatch(/unknown property/i);
		}
	});

	it("rejects multi-select-contains(...) with an unknown property reference", () => {
		const p = multiSelectAny(prop("patient", "bogus"), literal("vip"));
		const result = conditionVerdict(p, ctx);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0].path).toEqual(["property"]);
			expect(result.errors[0].message).toMatch(/unknown property/i);
		}
	});
});

describe("conditionVerdict — in operator membership compatibility", () => {
	// `in` requires every literal in `values` to be type-compatible with
	// `left`'s resolved type. The check reuses the same `typesCompatible`
	// table that comparison operators use, so the widenings (numeric
	// promotion, select-to-text, null-as-universal) carry over and
	// authors don't have to relearn the rule per operator.

	it("accepts isIn with type-compatible string literals on a single_select property", () => {
		const p = isIn(
			prop("patient", "status"),
			literal("open"),
			literal("closed"),
		);
		expect(conditionVerdict(p, ctx).ok).toBe(true);
	});

	it("accepts isIn with int literals on an int property", () => {
		const p = isIn(prop("patient", "age"), literal(18), literal(21));
		expect(conditionVerdict(p, ctx).ok).toBe(true);
	});

	// The first literal mismatches (string against int); the second
	// matches. The error path identifies the offending value's index so
	// the editor highlights the bad chip without flagging the whole
	// `in(...)` card. Pinning the index also locks the convention that
	// one error per offending value accumulates rather than a single
	// "first-bad" error short-circuiting the rest.
	it("rejects isIn when a literal's type doesn't match the property", () => {
		const p = isIn(prop("patient", "age"), literal("eighteen"), literal(42));
		const result = conditionVerdict(p, ctx);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors).toHaveLength(1);
			expect(result.errors[0].path).toEqual(["values", 0]);
			expect(result.errors[0].message).toMatch(/type mismatch/i);
		}
	});

	// Null-as-universal carries over from comparison: a `null` literal
	// in the values list is the structural is-unset filter and must
	// compare-compatible against every property type. Without this,
	// authors writing `isIn(prop, [literal(null), literal("active")])`
	// to express "unset OR active" would see a spurious mismatch.
	it("accepts a null literal in the values list against a typed property", () => {
		const p = isIn(prop("patient", "age"), literal(null), literal(42));
		expect(conditionVerdict(p, ctx).ok).toBe(true);
	});
});

describe("conditionVerdict — within-distance geopoint requirement", () => {
	// `within-distance` resolves to CCHQ's `case_property_geo_distance`
	// (`corehq/apps/es/case_search.py::case_property_geo_distance`),
	// which queries the `PROPERTY_GEOPOINT_VALUE` field — only properties
	// stored as a geopoint participate. The center may be a wire-form
	// coordinate string (`"lat lon altitude accuracy"` per
	// `corehq/apps/case_search/xpath_functions/query_functions.py::within_distance`,
	// where CCHQ parses the center via `GeoPoint.from_string(...,
	// flexible=True)`) or a typed-geopoint search input, so the
	// allow-list for the center slot is `geopoint | text`.

	it("accepts within-distance with a geopoint property and a text-literal center", () => {
		const p = within(
			prop("patient", "location"),
			literal("40.7 -74.0 0 0"),
			50,
			"miles",
		);
		expect(conditionVerdict(p, ctxWithGeo).ok).toBe(true);
	});

	it("accepts within-distance with a geopoint property and a typed-geopoint search input as center", () => {
		const ctxWithGeoInput = {
			...ctxWithGeo,
			knownInputs: [
				{
					uuid: testUuid("user_loc"),
					name: "user_loc",
					data_type: "geopoint" as const,
				},
			],
		};
		const p = within(
			prop("patient", "location"),
			input(testUuid("user_loc")),
			50,
			"miles",
		);
		expect(conditionVerdict(p, ctxWithGeoInput).ok).toBe(true);
	});

	// Property-side rejection: a non-geopoint property cannot back the
	// geo-distance query. The error path identifies the property slot
	// so the editor highlights the operand card directly. The operator
	// resolves the term first (no unknown-property error here — `name`
	// exists), then the semantic check rejects the type mismatch.
	it("rejects within-distance when the property is not geopoint", () => {
		const p = within(
			prop("patient", "case_name"),
			literal("40.7 -74.0 0 0"),
			50,
			"miles",
		);
		const result = conditionVerdict(p, ctx);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors).toHaveLength(1);
			expect(result.errors[0].path).toEqual(["property"]);
			expect(result.errors[0].message).toMatch(/geopoint/i);
		}
	});

	// Center-side rejection: a numeric literal isn't a wire-form
	// coordinate string and isn't a geopoint, so the center slot's
	// allow-list rejects it. Property-side stays valid (geopoint), so
	// only the center slot emits an error and the path identifies it
	// independently.
	it("rejects within-distance when the center isn't geopoint or text", () => {
		const p = within(prop("patient", "location"), literal(42), 50, "miles");
		const result = conditionVerdict(p, ctxWithGeo);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors).toHaveLength(1);
			expect(result.errors[0].path).toEqual(["center"]);
			expect(result.errors[0].message).toMatch(/geopoint|text/i);
		}
	});
});

describe("conditionVerdict — match property-shape requirement", () => {
	// `match` carries a `mode` discriminator across four CCHQ wire forms
	// — `fuzzy-match`, `phonetic-match`, `fuzzy-date`, `starts-with` —
	// each landing on a different CCHQ ES path. Three of the four modes
	// share a text-shaped allow-list (text / single_select /
	// multi_select); the fourth, `fuzzy-date`, widens to additionally
	// accept date / datetime. The branching rationale lives on the
	// allow-list constants in `typeChecker.ts`; tests below pin the
	// per-mode acceptance / rejection matrix.

	// Three text-shaped accepts × three text-shaped property kinds
	// (text / single_select / multi_select). `fuzzy-date` is exercised
	// separately below because its allow-list is wider.
	const TEXT_SHAPED_MATCH_MODES = ["fuzzy", "phonetic", "starts-with"] as const;

	it.each(TEXT_SHAPED_MATCH_MODES)(
		"accepts match on a text property (mode: %s)",
		(mode) => {
			const p = match(prop("patient", "case_name"), "alice", mode);
			expect(conditionVerdict(p, ctx).ok).toBe(true);
		},
	);

	it.each(TEXT_SHAPED_MATCH_MODES)(
		"accepts match on a single_select property (mode: %s)",
		(mode) => {
			const p = match(prop("patient", "status"), "ope", mode);
			expect(conditionVerdict(p, ctx).ok).toBe(true);
		},
	);

	// `multi_select` is stored as text and structurally indistinguishable
	// from `single_select` at the wire — pinning both arms of the
	// text-shaped allow-list locks the rule against a regression that
	// dropped one without breaking the other.
	it.each(TEXT_SHAPED_MATCH_MODES)(
		"accepts match on a multi_select property (mode: %s)",
		(mode) => {
			const p = match(prop("patient", "tags"), "vip", mode);
			expect(conditionVerdict(p, ctx).ok).toBe(true);
		},
	);

	it("accepts a pure derived text expression as the match value", () => {
		const p = match(
			prop("patient", "case_name"),
			concat(term(literal("Al")), term(literal("ice"))),
			"starts-with",
		);
		expect(conditionVerdict(p, ctx)).toEqual({ ok: true });
	});

	// `fuzzy-date` widens the allow-list to additionally accept date /
	// datetime properties. CCHQ's `fuzzy_date` (verified at
	// `commcare-hq/corehq/apps/case_search/xpath_functions/query_functions.py::fuzzy_date`)
	// is specifically designed to recover from transposed YYYY-MM-DD
	// inputs, so authors targeting a `date`-typed property must be able
	// to use the operator without re-declaring the property as text —
	// otherwise the typed-property model the blueprint already
	// establishes (typed `dateLiteral` / `datetimeLiteral` builders)
	// breaks down at the predicate layer. The text-shaped trio also
	// passes `fuzzy-date` because the underlying ES match runs against
	// the shared `PROPERTY_VALUE` text field for every property type.
	it("accepts fuzzy-date match on a date property", () => {
		const p = match(prop("patient", "dob"), "2024-12-03", "fuzzy-date");
		expect(conditionVerdict(p, ctx).ok).toBe(true);
	});

	it("accepts fuzzy-date match on a datetime property", () => {
		const p = match(prop("patient", "last_seen"), "2024-12-03", "fuzzy-date");
		expect(conditionVerdict(p, ctx).ok).toBe(true);
	});

	it("classifies an empty match value as a completeness finding", () => {
		const p = match(prop("patient", "case_name"), "", "fuzzy");
		const result = conditionVerdict(p, ctx);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors).toHaveLength(1);
			expect(result.errors[0]).toMatchObject({
				code: "match-value-empty",
				path: ["value"],
			});
		}
	});

	it("classifies a null match value, which prints as the empty one, as the same finding", () => {
		const p = match(prop("patient", "case_name"), literal(null), "starts-with");
		const result = conditionVerdict(p, ctx);
		expect(result.ok).toBe(false);
		if (!result.ok)
			expect(result.errors.map((error) => error.code)).toEqual([
				"match-value-empty",
			]);
	});

	it.each(["case_name", "status", "tags"] as const)(
		"accepts fuzzy-date match on a text-shaped property (%s)",
		(propName) => {
			const p = match(prop("patient", propName), "2024-12-03", "fuzzy-date");
			expect(conditionVerdict(p, ctx).ok).toBe(true);
		},
	);

	// Parameterized rejection across every property type that does NOT
	// pass the text-shaped trio (excluding `geopoint`, which lives on
	// the `ctxWithGeo` fixture and is exercised separately below).
	// `fuzzy-date` is excluded from this rejection pass for `date` /
	// `datetime` because its allow-list widens to include them — the
	// rejection table below carves date / datetime out of `fuzzy-date`'s
	// row while still rejecting them for the other three modes.
	const REJECTED_NON_TEXT_PROPS = [
		{ propName: "age", dataType: "int" },
		{ propName: "weight_kg", dataType: "decimal" },
		{ propName: "dob", dataType: "date" },
		{ propName: "last_seen", dataType: "datetime" },
		{ propName: "appointment_time", dataType: "time" },
	] as const;

	// Helper: a (mode, property) row is rejected unless `fuzzy-date`
	// would accept the date/datetime. Every other combination rejects.
	const isAccepted = (mode: (typeof MATCH_MODES)[number], dataType: string) =>
		mode === "fuzzy-date" && (dataType === "date" || dataType === "datetime");

	it.each(
		REJECTED_NON_TEXT_PROPS.flatMap((prop) =>
			MATCH_MODES.filter((mode) => !isAccepted(mode, prop.dataType)).map(
				(mode) => ({ ...prop, mode }),
			),
		),
	)(
		"rejects match on a $dataType property (mode: $mode)",
		({ propName, mode }) => {
			const p = match(prop("patient", propName), "alice", mode);
			const result = conditionVerdict(p, ctx);
			expect(result.ok).toBe(false);
			if (!result.ok) {
				expect(result.errors).toHaveLength(1);
				expect(result.errors[0].path).toEqual(["property"]);
				expect(result.errors[0].code).toBe("match-value");
				// Error message names the offending mode and the
				// allow-list contents — both load-bearing for the
				// editor's per-mode highlighting.
				expect(result.errors[0].message).toMatch(new RegExp(`mode='${mode}'`));
			}
		},
	);

	// `geopoint` lives on the `ctxWithGeo` fixture (the base PATIENT
	// fixture deliberately omits a geopoint to keep the comparison-rule
	// matrix unaffected by it). Tested separately rather than in the
	// table above so the fixture switch is visible in the test name.
	// A match against the wire-form `"lat lon"` coordinate string is
	// meaningless — none of the four match metrics is defined on a
	// structured pair of floats. Pinning the rejection here locks the
	// rule against a regression that widened the allow-list to "anything
	// stored as text on the wire." `fuzzy-date` rejects geopoint too —
	// its widening covers date / datetime only.
	it.each(MATCH_MODES)(
		"rejects match on a geopoint property (mode: %s)",
		(mode) => {
			const p = match(prop("patient", "location"), "40.7 -74.0", mode);
			const result = conditionVerdict(p, ctxWithGeo);
			expect(result.ok).toBe(false);
			if (!result.ok) {
				expect(result.errors).toHaveLength(1);
				expect(result.errors[0].path).toEqual(["property"]);
				expect(result.errors[0].message).toMatch(new RegExp(`mode='${mode}'`));
			}
		},
	);
});

describe("conditionVerdict — multi-select-contains property requirement", () => {
	// `multi-select-contains` is the typed structural shape lowered to
	// per-value `selected(prop, 'v')` calls joined by OR / AND on every
	// wire path. CCHQ's `selected` whitelist entry at
	// `commcare-hq/corehq/apps/case_search/xpath_functions/__init__.py::XPATH_QUERY_FUNCTIONS`
	// dispatches through `case_property_query` and accepts text /
	// single_select / multi_select properties uniformly, but the *Nova*
	// authoring-time policy is stricter: only a multi_select property
	// has the structural notion of "contains" (multi-token storage,
	// per-token containment). Routing single_select or text through
	// `multi-select-contains` is virtually always an authoring bug
	// (e.g. the author meant `match` or `eq`), so the type checker
	// rejects everything but multi_select. Authors who genuinely want
	// "field contains a value" against a non-multi_select property use
	// `match(..., starts-with)` or a comparison.

	it.each(MULTI_SELECT_QUANTIFIERS)(
		"accepts multi-select-contains on a multi_select property (quantifier: %s)",
		(quantifier) => {
			const p =
				quantifier === "any"
					? multiSelectAny(prop("patient", "tags"), literal("vip"))
					: multiSelectAll(prop("patient", "tags"), literal("vip"));
			expect(conditionVerdict(p, ctx).ok).toBe(true);
		},
	);

	// Parameterized rejection across every non-multi_select data type
	// (text, single_select, ordered numerics, temporals, geopoint).
	// Without iterating the full set, a regression that loosened the
	// allow-list to "anything text-shaped" (the looser allow-list `match`
	// uses) would slip through — text and single_select would silently
	// pass while int / decimal / date would still fail. The table closes
	// that gap.
	const REJECTED_NON_MULTI_SELECT = [
		{ propName: "case_name", dataType: "text" },
		{ propName: "status", dataType: "single_select" },
		{ propName: "age", dataType: "int" },
		{ propName: "weight_kg", dataType: "decimal" },
		{ propName: "dob", dataType: "date" },
		{ propName: "last_seen", dataType: "datetime" },
		{ propName: "appointment_time", dataType: "time" },
	] as const;
	it.each(REJECTED_NON_MULTI_SELECT)(
		"rejects multi-select-contains on a $dataType property",
		({ propName }) => {
			const p = multiSelectAny(prop("patient", propName), literal("x"));
			const result = conditionVerdict(p, ctx);
			expect(result.ok).toBe(false);
			if (!result.ok) {
				// Property-rule errors attach to the operator's `property`
				// path, parallel to `match` and `within-distance`.
				expect(result.errors[0].path).toEqual(["property"]);
				expect(result.errors[0].message).toMatch(/multi_select/i);
			}
		},
	);

	it("rejects multi-select-contains on a geopoint property", () => {
		const p = multiSelectAny(
			prop("patient", "location"),
			literal("40.7 -74.0"),
		);
		const result = conditionVerdict(p, ctxWithGeo);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0].path).toEqual(["property"]);
			expect(result.errors[0].message).toMatch(/multi_select/i);
		}
	});

	// Each value in `values` is type-checked against the property's
	// resolved type. The membership-compatibility table reuses
	// `typesCompatible` so the same widenings apply (null-as-universal,
	// select-to-text). Pinning a per-value mismatch locks the per-value
	// path-tracking convention, parallel to `in`.
	it("rejects multi-select-contains when a value's type doesn't match the property", () => {
		const p = multiSelectAny(
			prop("patient", "tags"),
			literal(42), // numeric literal against multi_select (string-coerced)
		);
		const result = conditionVerdict(p, ctx);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			// One error, on `values[0]`. Property-side stays valid (the
			// property exists and is multi_select).
			expect(result.errors).toHaveLength(1);
			expect(result.errors[0].path).toEqual(["values", 0]);
			expect(result.errors[0].message).toMatch(/type mismatch/i);
		}
	});

	it("accepts a null literal in the values list (null-as-universal carries over)", () => {
		// Null literals resolve to the internal `_any` sentinel and are
		// compatible with every property type — the same widening that
		// applies to `in` and to comparison operators.
		const p = multiSelectAny(
			prop("patient", "tags"),
			literal(null),
			literal("vip"),
		);
		expect(conditionVerdict(p, ctx).ok).toBe(true);
	});
});

// `match-all` and `match-none` are nullary discriminator-only
// sentinels — by construction well-typed, no operands and no
// operator-specific semantic rule. The walker accepts them silently
// and recurses no further. The composition test is the load-bearing
// one: a sentinel embedded inside `and(...)` must not crash the walk
// when the recursion reaches the sentinel arm. Without the dedicated
// arm in `walk`, the grouped throwing fall-through would turn every
// composed predicate that includes a sentinel into a runtime crash.
describe("conditionVerdict — sentinel predicates", () => {
	it("accepts match-all standalone", () => {
		expect(conditionVerdict(matchAll(), ctx).ok).toBe(true);
	});

	it("accepts match-none standalone", () => {
		expect(conditionVerdict(matchNone(), ctx).ok).toBe(true);
	});

	it("accepts match-all composed inside an and", () => {
		// The composition path is the bug-prevention case: the walker
		// recurses through `and` into the sentinel arm, so a throwing
		// arm here would surface as a crash on every composed
		// predicate that includes the identity element.
		const p = and(
			matchAll(),
			eq(prop("patient", "case_name"), literal("Alice")),
		);
		expect(conditionVerdict(p, ctx).ok).toBe(true);
	});

	it("accepts match-none composed inside an or", () => {
		// Symmetric to the and-with-match-all case: the absorbing
		// element appears as a clause inside `or`, the walker recurses
		// through `or` into the sentinel arm. Pinning the symmetric
		// case keeps the per-sentinel handling explicit rather than
		// implied by the match-all test.
		const p = or(
			matchNone(),
			eq(prop("patient", "case_name"), literal("Alice")),
		);
		expect(conditionVerdict(p, ctx).ok).toBe(true);
	});

	it("accepts match-all wrapped in not", () => {
		// `not(matchAll)` is a recursion through the unary wrapper —
		// the walker re-enters `walk` on the wrapped clause, which
		// dispatches into the sentinel arm. Without the dedicated
		// sentinel arm, this would crash inside `not`.
		const p = not(matchAll());
		expect(conditionVerdict(p, ctx).ok).toBe(true);
	});
});

// `between` is the structural range predicate — bounded interval on
// `left` with optional lower / upper bounds and per-bound inclusivity
// flags. The type checker enforces three rules:
//   1. `left` must resolve to an ordered type (int / decimal / date /
//      datetime) — the same `ORDERED_TYPES` set comparison
//      operators reuse for the `gt` / `gte` / `lt` / `lte` family.
//   2. Each provided bound (`lower` / `upper`) must resolve to a type
//      compatible with `left` — same `typesCompatible` widenings
//      comparison operators use, so numeric promotion / null-as-
//      universal carry over.
//   3. When both bounds are typed-literal Terms and `lower > upper`,
//      the predicate is identically false at every wire target. The
//      schema admits this shape because bounds may be Term refs whose
//      values aren't known at parse time; the checker is the right
//      place to catch the literal-pair case — it has the type context
//      to recognise a typed-literal pair, which the schema layer does
//      not.
describe("conditionVerdict — between operator rules", () => {
	it("accepts between on an int property with int bounds", () => {
		// Canonical positive case: `age` is int, both bounds are int
		// literals, the predicate type-checks cleanly. Pins the happy
		// path through the ordered-type + per-bound resolution +
		// per-bound compatibility cascade.
		const p = between(prop("patient", "age"), {
			lower: literal(18),
			upper: literal(65),
		});
		expect(conditionVerdict(p, ctx).ok).toBe(true);
	});

	it("accepts between on a date property with typed dateLiteral bounds", () => {
		// Date kinds are ordered; typed-date literals carry their
		// `data_type` explicitly so the comparator resolves them as
		// `date` rather than the generic JS-string fallback.
		const p = between(prop("patient", "dob"), {
			lower: dateLiteral("2000-01-01"),
			upper: dateLiteral("2024-12-31"),
		});
		expect(conditionVerdict(p, ctx).ok).toBe(true);
	});

	it("accepts between with only a lower bound (open-upper interval)", () => {
		// The schema admits the half-open interval shape. The checker
		// resolves the present bound and skips the absent one — pinning
		// the absence-tolerant resolution rule.
		const p = between(prop("patient", "age"), { lower: literal(18) });
		expect(conditionVerdict(p, ctx).ok).toBe(true);
	});

	it("accepts between with only an upper bound (open-lower interval)", () => {
		// Symmetric to the lower-only case — locks both halves of the
		// optional-bound resolution against a one-sided regression.
		const p = between(prop("patient", "age"), { upper: literal(65) });
		expect(conditionVerdict(p, ctx).ok).toBe(true);
	});

	it("rejects between on a text property (text is not ordered)", () => {
		// Text is intentionally excluded from `ORDERED_TYPES` — locale-
		// dependent string ordering rarely produces meaningful filters,
		// and routing authors to a different operator (`match` /
		// `starts-with`) is the deliberate UX. The error attaches to
		// the predicate's own path (parallel to comparison operators'
		// ordered-type rejection).
		const p = between(prop("patient", "case_name"), {
			lower: literal("a"),
			upper: literal("m"),
		});
		const result = conditionVerdict(p, ctx);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0].path).toEqual([]);
			expect(result.errors[0].message).toMatch(/ordered|not ordered/i);
		}
	});

	it("rejects between when a bound's type is incompatible with left", () => {
		// `age` is int, the literal `"forty-two"` resolves to text —
		// the per-bound compatibility check rejects with the same
		// "type mismatch" framing comparison operators use, on the
		// failing bound's own path so the editor highlights the
		// offending operand directly.
		const p = between(prop("patient", "age"), {
			lower: literal("forty-two"),
			upper: literal(65),
		});
		const result = conditionVerdict(p, ctx);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors).toHaveLength(1);
			expect(result.errors[0].path).toEqual(["lower"]);
			expect(result.errors[0].message).toMatch(/type mismatch/i);
		}
	});

	it("rejects between when literal bounds are inverted (lower > upper)", () => {
		// Both bounds are typed-literal Terms with comparable values:
		// `100 > 18`, so the interval `[100, 18]` is empty by
		// construction. The checker rejects with a dedicated message
		// naming the impossibility — the schema admits the shape
		// because bounds may be Term refs whose values aren't known
		// at parse time, but the literal-pair case is statically
		// decidable here.
		const p = between(prop("patient", "age"), {
			lower: literal(100),
			upper: literal(18),
		});
		const result = conditionVerdict(p, ctx);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0].message).toMatch(
				/lower.*greater|inverted|empty/i,
			);
		}
	});

	it("accepts between with mixed numeric promotion (int prop, decimal bounds)", () => {
		// Numeric promotion (`int` ↔ `decimal`) carries over from the
		// comparison checker's compatibility table — locks the rule
		// that bounds reuse `typesCompatible` rather than enforcing
		// strict type identity.
		const p = between(prop("patient", "age"), {
			lower: literal(18.5),
			upper: literal(65.0),
		});
		expect(conditionVerdict(p, ctx).ok).toBe(true);
	});

	it("accepts between directly on a decimal property", () => {
		// Decimal is in `ORDERED_TYPES`. Direct decimal-to-decimal bound
		// pairing exercises the path that numeric promotion (above) only
		// reaches transitively — locks the rule that decimal is a
		// first-class ordered type, not just a target for int-promotion.
		const p = between(prop("patient", "weight_kg"), {
			lower: literal(40.0),
			upper: literal(120.0),
		});
		expect(conditionVerdict(p, ctx).ok).toBe(true);
	});

	it("refuses between anchored on a time property under time-ordering", () => {
		const p = between(prop("patient", "appointment_time"), {
			lower: timeLiteral("09:00:00"),
			upper: timeLiteral("17:00:00"),
		});
		const result = conditionVerdict(p, ctx);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors).toHaveLength(1);
			expect(result.errors[0].code).toBe("time-ordering");
		}
		expect(
			conditionVerdict(
				between(prop("patient", "dob"), {
					lower: dateLiteral("2000-01-01"),
					upper: dateLiteral("2001-01-01"),
				}),
				ctx,
			).ok,
		).toBe(true);
	});

	it("refuses between on text under ordered-values, naming no time", () => {
		const result = conditionVerdict(
			between(prop("patient", "case_name"), { lower: literal("a") }),
			ctx,
		);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0].code).toBe("ordered-values");
			expect(result.errors[0].message).toBe(
				"Operator 'between' requires an ordered left operand (int, decimal, date, datetime); got 'text'. Strings are not ordered.",
			);
		}
	});

	it("propagates errors through wrapper recursion (between inside and)", () => {
		// Pins the wrapper-recursion contract: a `between` violation
		// nested inside `and` surfaces with a path that threads the
		// wrapper's `kind` and clause index. The regression target is
		// "the real between rule fires inside wrappers."
		const p = and(
			eq(prop("patient", "case_name"), literal("Alice")),
			between(prop("patient", "case_name"), {
				lower: literal("a"),
				upper: literal("m"),
			}),
		);
		const result = conditionVerdict(p, ctx);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0].message).toMatch(/ordered|not ordered/i);
			expect(result.errors[0].path).toEqual(["and", 1]);
		}
	});
});

// `exists` and `missing` are the relational quantifiers — "at least
// one related case along `via` satisfies `where`" / "no related case
// along `via` satisfies `where`." The type checker enforces:
//   1. `via` resolves to a destination case type via `checkRelationPath`
//      (walks `parent_type` for ancestors; reverse-walks for subcase /
//      any-relation). The destination must exist in `ctx.caseTypes`.
//   2. `where` (if present) is type-checked recursively in the
//      destination scope — `prop` references inside `where` resolve
//      against the destination case type, not the originating one.
//   3. `via.kind === "self"` at the top-level (no parent destination
//      to anchor on) is a meaningless self-relation and emits an
//      error; inside a `where` clause `self` is the explicit no-
//      traversal form and routes through to the current scope.
//
// Fixtures below model a small relationship graph: visit → patient →
// household. Visit is a child of patient; patient is a child of
// household. Subcase / any-relation walks reverse the direction.
const HOUSEHOLD: CaseType = {
	name: "household",
	properties: [
		{ name: "region", label: proseText("Region"), data_type: "text" },
		{ name: "size", label: proseText("Size"), data_type: "int" },
	],
};

const PATIENT_WITH_PARENT: CaseType = {
	...PATIENT,
	parent_type: "household",
};

const VISIT: CaseType = {
	name: "visit",
	properties: [
		{ name: "kind", label: proseText("Kind"), data_type: "text" },
		{ name: "completed", label: proseText("Completed"), data_type: "text" },
	],
	parent_type: "patient",
};

// Sibling subcase under patient — used to exercise ambiguity rejection
// when both `visit` and `lab_result` carry `parent_type === "patient"`
// and the author hasn't disambiguated via `ofCaseType`.
const LAB_RESULT: CaseType = {
	name: "lab_result",
	properties: [
		{ name: "value", label: proseText("Value"), data_type: "decimal" },
	],
	parent_type: "patient",
};

const ctxRelations = {
	caseTypes: [HOUSEHOLD, PATIENT_WITH_PARENT, VISIT, LAB_RESULT],
	knownInputs: [],
};

describe("conditionVerdict — exists / missing relation-path resolution", () => {
	it("accepts exists with an ancestor walk (single hop) and no where clause", () => {
		// From `patient`, the ancestor walk via `parent` lands on
		// `household` (patient's `parent_type`). No where-clause means
		// the predicate degenerates to "any household ancestor exists,"
		// which is structurally well-typed regardless of household's
		// properties.
		const p = exists(ancestorPath(relationStep("parent")));
		const result = conditionVerdict(p, {
			...ctxRelations,
			currentCaseType: "patient",
		});
		expect(result.ok).toBe(true);
	});

	it("accepts exists with an ancestor walk and a destination-scope where clause", () => {
		// From `patient`, walking the parent index reaches `household`;
		// the where-clause filters that destination by `household.region`.
		// The where-clause's `prop` references explicitly name
		// `household` as the originating scope — the case type
		// qualifier names the predicate's "self" position, which
		// inside a where-clause is the destination of the outer
		// `via`.
		const p = exists(
			ancestorPath(relationStep("parent")),
			eq(prop("household", "region"), literal("north")),
		);
		const result = conditionVerdict(p, {
			...ctxRelations,
			currentCaseType: "patient",
		});
		expect(result.ok).toBe(true);
	});

	it("accepts exists with a multi-hop ancestor walk (visit → patient → household)", () => {
		// Two-step walk — locks the chained-resolution rule. From
		// `visit`, the first hop's destination is `patient`
		// (visit.parent_type), and the second hop's destination is
		// `household` (patient.parent_type). The where-clause names
		// `household` as its originating scope.
		const p = exists(
			ancestorPath(relationStep("parent"), relationStep("parent")),
			eq(prop("household", "region"), literal("north")),
		);
		const result = conditionVerdict(p, {
			...ctxRelations,
			currentCaseType: "visit",
		});
		expect(result.ok).toBe(true);
	});

	it("accepts ancestor step with a matching throughCaseType qualifier", () => {
		// The qualifier validates `origin.parent_type ===
		// step.throughCaseType` at each hop. From `patient`, the
		// expected destination is `household`, and the step explicitly
		// names that — locking the rule that valid qualifiers pass
		// through transparently.
		const p = exists(
			ancestorPath(relationStep("parent", "household")),
			eq(prop("household", "region"), literal("north")),
		);
		const result = conditionVerdict(p, {
			...ctxRelations,
			currentCaseType: "patient",
		});
		expect(result.ok).toBe(true);
	});

	it("rejects ancestor step when throughCaseType disagrees with the actual parent_type", () => {
		// From `patient`, the actual `parent_type` is `household`. A
		// step that claims to walk `through visit` is a structural
		// mismatch the type-checker catches — the qualifier exists to
		// pin authoring intent against the schema, not to override it.
		const p = exists(
			ancestorPath(relationStep("parent", "visit")),
			eq(prop("visit", "kind"), literal("intake")),
		);
		const result = conditionVerdict(p, {
			...ctxRelations,
			currentCaseType: "patient",
		});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0].message).toMatch(
				/throughCaseType|parent_type|household/i,
			);
			expect(result.errors[0].code).toBe("relation-path");
		}
	});

	it("rejects ancestor walk when origin has no parent_type", () => {
		// `household` is the root of the relationship graph — no
		// `parent_type` field. An ancestor walk from `household`
		// resolves to nothing; the checker emits an error rather than
		// returning a silent undefined.
		const p = exists(ancestorPath(relationStep("parent")));
		const result = conditionVerdict(p, {
			...ctxRelations,
			currentCaseType: "household",
		});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0].message).toMatch(/no parent|household.*parent/i);
		}
	});

	it("accepts subcase walk with ofCaseType disambiguation", () => {
		// Both `visit` and `lab_result` are subcases of `patient`. The
		// `ofCaseType` qualifier picks the destination unambiguously —
		// pinning the disambiguation rule that resolves the multi-
		// candidate case at authoring time rather than letting the
		// emitter / runtime guess.
		const p = exists(
			subcasePath("parent", "visit"),
			eq(prop("visit", "kind"), literal("intake")),
		);
		const result = conditionVerdict(p, {
			...ctxRelations,
			currentCaseType: "patient",
		});
		expect(result.ok).toBe(true);
	});

	it("accepts subcase walk when only one candidate exists (no ofCaseType needed)", () => {
		// Modify the fixture so only `visit` carries `parent_type ===
		// "patient"`; resolution is unambiguous and `ofCaseType` is
		// unnecessary. Locks the single-candidate happy path.
		const ctxOneSubcase = {
			caseTypes: [HOUSEHOLD, PATIENT_WITH_PARENT, VISIT],
			knownInputs: [],
			currentCaseType: "patient" as const,
		};
		const p = exists(
			subcasePath("parent"),
			eq(prop("visit", "kind"), literal("intake")),
		);
		expect(conditionVerdict(p, ctxOneSubcase).ok).toBe(true);
	});

	it("rejects subcase walk when multiple candidates exist and ofCaseType is omitted", () => {
		// Both `visit` and `lab_result` carry `parent_type === "patient"`,
		// so the destination is ambiguous. Without `ofCaseType`, the
		// type-checker rejects rather than picking one silently.
		const p = exists(
			subcasePath("parent"),
			eq(prop("visit", "kind"), literal("intake")),
		);
		const result = conditionVerdict(p, {
			...ctxRelations,
			currentCaseType: "patient",
		});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0].message).toMatch(
				/ambiguous|ofCaseType|multiple/i,
			);
			expect(result.errors[0].code).toBe("relation-ambiguous");
		}
	});

	it("rejects subcase walk when ofCaseType names a non-existent case type", () => {
		// `ghost` isn't in `ctx.caseTypes`. The walk fails with an
		// unknown-case-type error, parallel to the comparison
		// checker's unknown-case-type message.
		const p = exists(subcasePath("parent", "ghost"));
		const result = conditionVerdict(p, {
			...ctxRelations,
			currentCaseType: "patient",
		});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0].message).toMatch(/unknown case type|ghost/i);
			expect(result.errors[0].code).toBe("relation-destination");
		}
	});

	it("rejects subcase walk when ofCaseType names a declared but non-subcase type", () => {
		// `household` is a real case type but not a subcase of
		// `patient` (the relationship runs the other way: `patient`
		// is a subcase of `household`). Locks the second of the two
		// `ofCaseType` failure modes — the known-but-wrong-subcase
		// case — distinct from the unknown-case-type message.
		const p = exists(subcasePath("parent", "household"));
		const result = conditionVerdict(p, {
			...ctxRelations,
			currentCaseType: "patient",
		});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0].message).toMatch(/not a subcase|parent_type/i);
		}
	});

	it("rejects subcase walk when zero candidates declare the origin as parent_type", () => {
		// `lab_result` has no case types declaring `parent_type ===
		// "lab_result"` (the schema models lab_result as a leaf in the
		// fixture). The walk produces a distinct error message from
		// "ambiguous" (which fires on multiple candidates) and from
		// "not a subcase" (which fires when ofCaseType names a wrong
		// type). Locks the third reverse-walk failure mode — the
		// no-candidates case — so the editor surfaces the right hint.
		const p = exists(subcasePath("parent"));
		const result = conditionVerdict(p, {
			...ctxRelations,
			currentCaseType: "lab_result",
		});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0].message).toMatch(
				/no.*subcase|no case type.*parent_type|no candidate/i,
			);
		}
	});

	it("accepts an either-direction walk explicitly targeting a child", () => {
		const p = exists(
			anyRelationPath("parent", "visit"),
			eq(prop("visit", "kind"), literal("intake")),
		);
		const result = conditionVerdict(p, {
			...ctxRelations,
			currentCaseType: "patient",
		});
		expect(result.ok).toBe(true);
	});

	it("accepts an either-direction walk explicitly targeting the parent", () => {
		const p = exists(
			anyRelationPath("parent", "household"),
			eq(prop("household", "region"), literal("north")),
		);
		expect(
			conditionVerdict(p, {
				...ctxRelations,
				currentCaseType: "patient",
			}).ok,
		).toBe(true);
	});

	it("infers the parent when it is the only either-direction target", () => {
		const p = exists(
			anyRelationPath("parent"),
			eq(prop("patient", "case_name"), literal("Alice")),
		);
		expect(
			conditionVerdict(p, {
				...ctxRelations,
				currentCaseType: "visit",
			}).ok,
		).toBe(true);
	});

	it("infers the child when it is the only either-direction target", () => {
		const p = exists(
			anyRelationPath("parent"),
			eq(prop("patient", "case_name"), literal("Alice")),
		);
		expect(
			conditionVerdict(p, {
				caseTypes: [HOUSEHOLD, PATIENT_WITH_PARENT],
				knownInputs: [],
				currentCaseType: "household",
			}).ok,
		).toBe(true);
	});

	it("deduplicates a recursive case type in the either-direction union", () => {
		const node: CaseType = {
			name: "node",
			parent_type: "node",
			properties: [
				{ name: "label", label: proseText("Label"), data_type: "text" },
			],
		};
		const p = exists(
			anyRelationPath("parent"),
			eq(prop("node", "label"), literal("Root")),
		);
		expect(
			conditionVerdict(p, {
				caseTypes: [node],
				knownInputs: [],
				currentCaseType: "node",
			}).ok,
		).toBe(true);
	});

	it("requires a case-type choice when either direction reaches different types", () => {
		const result = conditionVerdict(exists(anyRelationPath("parent")), {
			...ctxRelations,
			currentCaseType: "patient",
		});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ code: "relation-ambiguous" }),
				]),
			);
		}
	});

	it("requires an explicit destination for a custom index", () => {
		const result = conditionVerdict(
			exists(ancestorPath(relationStep("guardian_link"))),
			{ ...ctxRelations, currentCaseType: "patient" },
		);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0]).toMatchObject({
				code: "relation-destination",
			});
			expect(result.errors[0].message).toMatch(/custom|throughCaseType/i);
		}
	});

	it("accepts an explicit custom destination outside the parent graph", () => {
		const p = exists(
			ancestorPath(relationStep("guardian_link", "visit")),
			eq(prop("visit", "kind"), literal("intake")),
		);
		expect(
			conditionVerdict(p, {
				...ctxRelations,
				currentCaseType: "patient",
			}).ok,
		).toBe(true);
	});

	it("rejects exists at top-level with via: self (meaningless self-relation)", () => {
		// `exists(selfPath())` asks "does the current case have itself,"
		// which is always true and almost certainly an authoring bug.
		// At the top level there's no destination to anchor on, so the
		// kind is rejected. (Inside a where-clause, `selfPath()` is
		// the explicit no-traversal form and routes through to the
		// current scope — see the nested-self test below.)
		const p = exists(selfPath());
		const result = conditionVerdict(p, {
			...ctxRelations,
			currentCaseType: "patient",
		});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0].message).toMatch(/self|meaningless|relation/i);
		}
	});

	it("rejects exists when the originating case type is not provided", () => {
		// The checker has no top-level `currentCaseType` to anchor
		// from — the relation walk has no origin. The case-list config
		// UI supplies the field when invoking the checker; the error
		// here pins the requirement so a programmatic source that
		// omits the field fails loudly rather than silently bypassing
		// the walk.
		const p = exists(ancestorPath(relationStep("parent")));
		const result = conditionVerdict(p, ctxRelations); // no currentCaseType
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0].message).toMatch(
				/originating|case type|currentCaseType/i,
			);
		}
	});

	it("rejects when prop.caseType inside where-clause disagrees with the destination", () => {
		// The where-clause's `prop` references must name the
		// destination case type as their originating scope. From
		// `patient`, the parent walk lands on `household`, but the
		// where-clause names `patient` — the constraint catches this
		// at the destination-scope check.
		const p = exists(
			ancestorPath(relationStep("parent")),
			eq(prop("patient", "case_name"), literal("Alice")),
		);
		const result = conditionVerdict(p, {
			...ctxRelations,
			currentCaseType: "patient",
		});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0].message).toMatch(
				/destination|household|patient.*scope/i,
			);
		}
	});

	it("rebinds the originating scope across nested exists (chained relation walks)", () => {
		// Outer `exists` walks visit → patient. The where-clause
		// itself contains another `exists` walking patient → household.
		// The inner exists's relation walk anchors on the outer's
		// destination (`patient`) via the `currentCaseType`
		// rebinding inside `checkInDestinationScope`. The innermost
		// where-clause references `household.region` after the second
		// walk lands. Pins the scope-rebinding contract across
		// arbitrarily-nested walks rather than implying it from the
		// single-walk tests alone.
		const p = exists(
			ancestorPath(relationStep("parent")),
			exists(
				ancestorPath(relationStep("parent")),
				eq(prop("household", "region"), literal("north")),
			),
		);
		const result = conditionVerdict(p, {
			...ctxRelations,
			currentCaseType: "visit",
		});
		expect(result.ok).toBe(true);
	});

	it("missing operates symmetrically with exists (parallel rule shape)", () => {
		// `missing` is sugar for `not(exists(...))` at the wire layer
		// but carries the same type-checker rule shape — locking the
		// symmetry pins the rule reuse (both kinds dispatch through
		// the same helper) rather than relying on `missing`'s
		// non-coverage to imply `exists`'s coverage.
		const p = missing(
			ancestorPath(relationStep("parent")),
			eq(prop("household", "region"), literal("north")),
		);
		const result = conditionVerdict(p, {
			...ctxRelations,
			currentCaseType: "patient",
		});
		expect(result.ok).toBe(true);
	});

	it("propagates errors from inside the where-clause through wrapper recursion", () => {
		// A type-mismatch deep inside the where-clause surfaces with a
		// path that threads the outer operator's `kind`, the `where`
		// slot name, and the comparison-operator's own per-side
		// segment. Pinning the full path locks the kind-segment
		// threading the relational arms add — without it, a
		// regression that dropped `["exists", "where"]` from the
		// recursion would leave the message shape intact and slip
		// past the message-only assertion.
		const p = exists(
			ancestorPath(relationStep("parent")),
			eq(prop("household", "size"), literal("not-a-number")),
		);
		const result = conditionVerdict(p, {
			...ctxRelations,
			currentCaseType: "patient",
		});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0].path).toEqual(["exists", "where"]);
			expect(result.errors[0].message).toMatch(/type mismatch/i);
		}
	});
});

describe("conditionVerdict — matches-pattern admission", () => {
	const inputCtx = {
		...ctx,
		knownInputs: [{ uuid: testUuid("ssn"), name: "ssn" }],
	};

	it("is refused wherever the slot does not run on the device's Pattern engine", () => {
		// The strict default: a context that says nothing about pattern
		// matching cannot offer a leaf its wire cannot lower (CSQL has no
		// regex, the case store is PostgreSQL).
		const p = matchesPattern(input(testUuid("ssn")), "^[0-9]{9}$");
		const result = conditionVerdict(p, inputCtx);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors).toHaveLength(1);
			expect(result.errors[0].code).toBe("pattern-match-unavailable");
			expect(result.errors[0].path).toEqual([]);
			expect(result.errors[0].message).toMatch(/required condition or check/);
		}
	});

	it("is accepted where the context runs the device's Pattern engine", () => {
		const p = matchesPattern(input(testUuid("ssn")), "^[0-9]{9}$");
		expect(conditionVerdict(p, { ...inputCtx, patternMatching: true }).ok).toBe(
			true,
		);
	});

	it("accepts a session read and a computed subject", () => {
		const pmCtx: QueryFixture = { ...inputCtx, patternMatching: true };
		expect(
			conditionVerdict(
				matchesPattern(sessionUser("commcare_location_id"), "^[A-Z]"),
				pmCtx,
			).ok,
		).toBe(true);
		expect(
			conditionVerdict(
				matchesPattern(sessionContext("username"), "^[a-z]+$"),
				pmCtx,
			).ok,
		).toBe(true);
	});

	it("propagates an unresolved input from the subject at ['left']", () => {
		const p = matchesPattern(input(testUuid("missing")), "^x");
		const result = conditionVerdict(p, { ...ctx, patternMatching: true });
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0].path).toEqual(["left"]);
		}
	});
});

describe("conditionVerdict — is-blank operand-shape rules", () => {
	it("checks for a missing node only on a node reference", () => {
		expect(
			conditionVerdict(
				{
					...isBlank(prop("patient", "case_name")),
					spelling: "present-and-not-empty",
				},
				ctx,
			).ok,
		).toBe(true);
		const calculated = concat(
			term(literal("Value ")),
			term(prop("patient", "case_name")),
		);
		expect(conditionVerdict(isBlank(calculated), ctx).ok).toBe(true);
		expect(
			conditionVerdict(
				{
					...isBlank(calculated),
					spelling: "present-and-not-empty",
				},
				ctx,
			),
		).toMatchObject({
			ok: false,
			errors: [
				expect.objectContaining({ code: "expected-value", path: ["left"] }),
			],
		});
	});

	it("accepts is-blank on a property reference", () => {
		// Mirrors `is-null`'s acceptance — same operand-shape rule,
		// different wire-emission semantic. The type checker does not
		// narrow on "absent vs absent-or-empty"; both operators
		// resolve the term and accept any non-literal shape.
		const p = isBlank(prop("patient", "case_name"));
		expect(conditionVerdict(p, ctx).ok).toBe(true);
	});

	it("accepts is-blank on a search-input reference", () => {
		const ctxWithInput = {
			...ctx,
			knownInputs: [{ uuid: testUuid("phone"), name: "phone" }],
		};
		const p = isBlank(input(testUuid("phone")));
		expect(conditionVerdict(p, ctxWithInput).ok).toBe(true);
	});

	it("accepts is-blank on a session-user reference", () => {
		const p = isBlank(sessionUser("commcare_location_id"));
		expect(conditionVerdict(p, ctx).ok).toBe(true);
	});

	it("accepts is-blank on a session-context reference", () => {
		const p = isBlank(sessionContext("userid"));
		expect(conditionVerdict(p, ctx).ok).toBe(true);
	});

	it("propagates unresolved-input errors from is-blank's left", () => {
		// An undeclared input emits the same shape of error a comparison's
		// input operand would.
		const p = isBlank(input(testUuid("phone")));
		const result = conditionVerdict(p, ctx);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0].path).toEqual(["left"]);
			expect(result.errors[0].code).toBe("unknown-search-input");
		}
	});
});

// `prop.via` carries a relation walk whose resolution rule —
// "look up `property` on the destination case type, not on
// `caseType`" — is the destination-scope check. The originating-
// scope check (does `property` exist on `caseType`?) is
// structural and runs unconditionally when `via` is absent or
// `self`; with a non-self `via`, the resolution flips: `caseType`
// names the originating scope (the predicate's "self" position),
// the walk resolves to a destination case type, and `property` is
// looked up on the destination. This is the originating-scope
// contract locked by the JSDoc on `propertyRefSchema.caseType`.
describe("conditionVerdict — prop.via destination-scope resolution", () => {
	it("resolves prop with an ancestor via on the destination case type", () => {
		// From `patient`, the ancestor walk via `parent` reaches
		// `household`. The property `region` is read on `household`
		// (the destination), not on `patient` (the originating scope).
		// The comparison's compatibility check confirms `region`
		// resolved to text, matching the text literal on the right.
		const p = eq(
			prop("patient", "region", ancestorPath(relationStep("parent"))),
			literal("north"),
		);
		expect(conditionVerdict(p, ctxRelations).ok).toBe(true);
	});

	it("resolves prop with multi-hop ancestor via on the final destination", () => {
		// From `visit`, the two-hop walk lands on `household`. The
		// property `region` is read on `household` — locks the chained-
		// resolution rule for property terms (parallel to the chained
		// rule `exists` uses for relation paths).
		const p = eq(
			prop(
				"visit",
				"region",
				ancestorPath(relationStep("parent"), relationStep("parent")),
			),
			literal("north"),
		);
		expect(conditionVerdict(p, ctxRelations).ok).toBe(true);
	});

	it("resolves prop with a subcase via on the destination case type", () => {
		// From `patient`, the subcase walk to `visit` (disambiguated
		// via `ofCaseType`) puts `kind` on the destination. The
		// originating scope stays `patient`; the destination scope
		// is where `kind` is resolved.
		const p = eq(
			prop("patient", "kind", subcasePath("parent", "visit")),
			literal("intake"),
		);
		expect(conditionVerdict(p, ctxRelations).ok).toBe(true);
	});

	it("rejects prop.via when the property is unknown on the destination", () => {
		// `region` exists on `household` but not on `visit`. The
		// destination-scope lookup fails — the error message names
		// the destination case type so the editor can highlight the
		// real cause rather than steering the author back to
		// `patient`'s property surface.
		const p = eq(
			prop("patient", "region", subcasePath("parent", "visit")),
			literal("x"),
		);
		const result = conditionVerdict(p, ctxRelations);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0].path).toEqual(["left"]);
			expect(result.errors[0].message).toMatch(
				/unknown property.*region.*visit|region.*visit/i,
			);
		}
	});

	it("rejects prop.via when the relation-path resolution itself fails", () => {
		// `household` has no `parent_type`, so the ancestor walk from
		// `household` resolves to nothing. The property lookup never
		// runs; the relation-path error surfaces alone (no cascading
		// "unknown property" message piled on top, matching the
		// resolution-failure short-circuit pattern that comparison
		// operators use).
		const p = eq(
			prop("household", "size", ancestorPath(relationStep("parent"))),
			literal(10),
		);
		const result = conditionVerdict(p, ctxRelations);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors).toHaveLength(1);
			expect(result.errors[0].path).toEqual(["left"]);
		}
	});

	it("accepts prop with via: self (no-traversal form, originating-scope lookup)", () => {
		// `selfPath()` is the explicit no-traversal kind; the arm
		// passes through to the originating-scope check (looks up
		// `name` on `patient` directly). Pinning the positive case
		// keeps the no-traversal shape distinct from the cross-type
		// traversal kinds.
		const p = eq(prop("patient", "case_name", selfPath()), literal("Alice"));
		expect(conditionVerdict(p, ctx).ok).toBe(true);
	});

	it("accepts prop without via (originating-scope lookup, baseline)", () => {
		// Sanity-check the absent-via shape continues to resolve on
		// the originating scope after the destination-scope code path
		// landed. Locks the no-`via` regression target — a refactor
		// that rerouted absent-via through the destination-scope code
		// would silently break every existing predicate.
		const p = eq(prop("patient", "case_name"), literal("Alice"));
		expect(conditionVerdict(p, ctx).ok).toBe(true);
	});

	it("rejects prop.via when the originating case type itself is unknown", () => {
		// `phantom_origin` is not in `ctx.caseTypes`. Combined with a
		// non-self `via`, the relation walk's first hop fails on the
		// origin lookup — distinct from the "destination case type
		// not found" failure that fires on later hops. Locks the
		// originating-side error message ("Unknown originating case
		// type") so the editor surfaces the right hint when the author
		// typo's the originating case-type name.
		const p = eq(
			prop("phantom_origin", "x", ancestorPath(relationStep("parent"))),
			literal("anything"),
		);
		const result = conditionVerdict(p, ctxRelations);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0].message).toMatch(
				/unknown originating|phantom_origin/i,
			);
		}
	});
});
// Record-query inference retains the existing scalar operator rules. The
// examples below pin resolved data types and refusal paths independently of
// a slot's root expectation.

function resolve(expr: ExpressionLike, contextOverride: QueryFixture = ctx) {
	const outcome = inferRecordQuery(expr, recordQueryContext(contextOverride));
	return { type: scalarDataType(outcome.type?.data), errors: outcome.errors };
}

type ExpressionLike = Parameters<typeof checkExpression>[0];

describe("checkExpression — leaf arms", () => {
	it("infers a property reference term", () => {
		const { type, errors } = resolve(term(prop("patient", "age")));
		expect(type).toBe("int");
		expect(errors).toEqual([]);
	});

	it("term arm surfaces unknown-property errors via resolveTermType", () => {
		const { type, errors } = resolve(term(prop("patient", "phantom")));
		expect(type).toBeUndefined();
		expect(errors[0].message).toMatch(/Unknown property 'phantom'/);
	});

	it("today / now resolve to date / datetime", () => {
		expect(resolve(today()).type).toBe("date");
		expect(resolve(now()).type).toBe("datetime");
	});
});

describe("checkExpression — date / coercion arms", () => {
	it("date-add returns the date operand's type and accepts numeric quantity", () => {
		const v = dateAdd(today(), "days", term(literal(7)));
		const { type, errors } = resolve(v);
		expect(type).toBe("date");
		expect(errors).toEqual([]);
	});

	it("date-add rejects a non-numeric quantity", () => {
		const v = dateAdd(today(), "days", term(literal("seven")));
		const { errors } = resolve(v);
		expect(errors.some((e) => /numeric quantity/.test(e.message))).toBe(true);
	});

	it("date-add rejects a non-date operand", () => {
		const v = dateAdd(term(literal(42)), "days", term(literal(1)));
		const { errors } = resolve(v);
		expect(
			errors.some((e) => /requires a date or datetime/.test(e.message)),
		).toBe(true);
	});

	it("date-coerce accepts text-shaped and returns date", () => {
		const v = dateCoerce(term(prop("patient", "case_name")));
		const { type, errors } = resolve(v);
		expect(type).toBe("date");
		expect(errors).toEqual([]);
	});

	it("date-coerce reads a number as days since 1970 and rejects a time", () => {
		// HQ's `value_to_date` and Core's `date(n)` both count days from
		// 1 January 1970.
		const days = resolve(dateCoerce(term(prop("patient", "age"))));
		expect(days.type).toBe("date");
		expect(days.errors).toEqual([]);
		const time = resolve(dateCoerce(term(prop("patient", "appointment_time"))));
		expect(time.type).toBe("date");
		expect(time.errors.map((error) => error.code)).toEqual([
			"text-or-date-value",
		]);
	});

	it("date-coerce accepts a date operand — identity coercion is legal", () => {
		// An expression authored while a property read as text may wrap
		// it in an explicit coerce; the property RESOLVING to date under
		// derived typing must not turn that sound shape into a finding.
		const v = dateCoerce(term(prop("patient", "dob")));
		const { type, errors } = resolve(v);
		expect(type).toBe("date");
		expect(errors).toEqual([]);
	});

	it("datetime-coerce returns datetime", () => {
		const v = datetimeCoerce(term(prop("patient", "case_name")));
		expect(resolve(v).type).toBe("datetime");
	});

	it("double accepts text or numeric and returns decimal", () => {
		expect(resolve(double(term(prop("patient", "case_name")))).type).toBe(
			"decimal",
		);
		expect(resolve(double(term(prop("patient", "age")))).type).toBe("decimal");
	});

	it("double rejects a date operand", () => {
		const v = double(term(prop("patient", "dob")));
		const { errors } = resolve(v);
		expect(errors.some((e) => /text-shaped or numeric/.test(e.message))).toBe(
			true,
		);
	});
});

describe("checkExpression — arith arm + numeric promotion", () => {
	it("int + int = int", () => {
		const v = arith("+", term(literal(1)), term(literal(2)));
		expect(resolve(v).type).toBe("int");
	});

	it("int + decimal = decimal", () => {
		const v = arith("+", term(literal(1)), term(literal(1.5)));
		expect(resolve(v).type).toBe("decimal");
	});

	it("decimal + decimal = decimal", () => {
		const v = arith("*", term(literal(1.5)), term(literal(2.5)));
		expect(resolve(v).type).toBe("decimal");
	});

	it.each(["+", "-", "*", "mod", "quotient"] as const)(
		"arith(%s) accepts both operands as int",
		(op) => {
			const v = arith(op, term(literal(1)), term(literal(2)));
			const { type, errors } = resolve(v);
			expect(type).toBe("int");
			expect(errors).toEqual([]);
		},
	);

	it("quotient refuses a decimal operand, which the record dialect reads only as a whole number", () => {
		const v = arith("quotient", term(literal(7.5)), term(literal(2)));
		const { errors } = resolve(v);
		expect(errors.map((error) => [error.code, error.reason])).toEqual([
			["number-value", "whole-number-quotient"],
		]);
	});

	it("int div int = decimal, since division is real division", () => {
		const v = arith("div", term(literal(1)), term(literal(2)));
		const { type, errors } = resolve(v);
		expect(type).toBe("decimal");
		expect(errors).toEqual([]);
	});

	it("arith rejects a non-numeric left operand", () => {
		const v = arith("+", term(prop("patient", "case_name")), term(literal(1)));
		const { errors } = resolve(v);
		expect(
			errors.some((e) => /arith requires numeric.*left/.test(e.message)),
		).toBe(true);
	});

	it("arith rejects a non-numeric right operand", () => {
		const v = arith("+", term(literal(1)), term(prop("patient", "dob")));
		const { errors } = resolve(v);
		expect(
			errors.some((e) => /arith requires numeric.*right/.test(e.message)),
		).toBe(true);
	});
});

describe("checkExpression — concat / coalesce arms", () => {
	it("concat resolves to text regardless of part types", () => {
		const v = concat(term(prop("patient", "case_name")), term(literal(42)));
		expect(resolve(v).type).toBe("text");
	});

	it("coalesce resolves to the agreed type across compatible values", () => {
		// All-int → int; null literals widen to anything.
		const v = coalesce(
			term(prop("patient", "age")),
			term(literal(null)),
			term(literal(0)),
		);
		expect(resolve(v).type).toBe("int");
	});

	it("coalesce flags type mismatch between values", () => {
		const v = coalesce(
			term(prop("patient", "age")),
			term(prop("patient", "case_name")),
		);
		const { errors } = resolve(v);
		expect(
			errors.some((e) => /values must agree on type/.test(e.message)),
		).toBe(true);
	});
});

describe("checkExpression — if / switch arms", () => {
	it("if walks cond as a condition and returns the branches' agreed type", () => {
		const v = ifExpr(
			isBlank(prop("patient", "case_name")),
			term(literal("(empty)")),
			term(prop("patient", "case_name")),
		);
		expect(resolve(v).type).toBe("text");
	});

	it("if surfaces a condition error inside cond", () => {
		const v = ifExpr(
			eq(prop("patient", "phantom"), literal(0)),
			term(literal("a")),
			term(literal("b")),
		);
		const { errors } = resolve(v);
		expect(
			errors.some((e) => /Unknown property 'phantom'/.test(e.message)),
		).toBe(true);
	});

	it("if flags branch-type disagreement", () => {
		const v = ifExpr(
			matchAll(),
			term(prop("patient", "age")),
			term(prop("patient", "case_name")),
		);
		const { errors } = resolve(v);
		expect(errors.some((e) => /branches must agree/.test(e.message))).toBe(
			true,
		);
	});

	it("switch checks each case.when against on's type", () => {
		const v = switchExpr(
			term(prop("patient", "status")),
			[
				switchCase(literal("open"), term(literal(1))),
				switchCase(literal("closed"), term(literal(0))),
			],
			term(literal(-1)),
		);
		expect(resolve(v).type).toBe("int");
	});

	it("switch flags a case.when literal incompatible with on", () => {
		const v = switchExpr(
			term(prop("patient", "age")),
			[switchCase(literal("not-a-number"), term(literal(0)))],
			term(literal(-1)),
		);
		const { errors } = resolve(v);
		expect(
			errors.some((e) =>
				/'when' literal.*not comparable with switch.on/.test(e.message),
			),
		).toBe(true);
	});

	it("switch flags case.then incompatible with the established branch type", () => {
		const v = switchExpr(
			term(prop("patient", "status")),
			[
				switchCase(literal("open"), term(literal(1))),
				switchCase(literal("closed"), term(literal("two"))),
			],
			term(literal(-1)),
		);
		const { errors } = resolve(v);
		expect(
			errors.some((e) => /'then' type.*not comparable/.test(e.message)),
		).toBe(true);
	});
});

describe("checkExpression — count + format-date", () => {
	const ctxRel = {
		caseTypes: [
			{
				name: "household",
				properties: [
					{
						name: "region",
						label: proseText("Region"),
						data_type: "text" as const,
					},
				],
			},
			{
				name: "patient",
				parent_type: "household",
				properties: [
					{ name: "age", label: proseText("Age"), data_type: "int" as const },
					{
						name: "case_name",
						label: proseText("Name"),
						data_type: "text" as const,
					},
					{ name: "dob", label: proseText("DOB"), data_type: "date" as const },
				],
			},
		],
		knownInputs: [],
		currentCaseType: "household",
	};

	it("count returns int for a relation walk", () => {
		const v = count(subcasePath("parent", "patient"));
		expect(resolve(v, ctxRel).type).toBe("int");
	});

	it("count walks `where` in the destination scope", () => {
		const v = count(
			subcasePath("parent", "patient"),
			eq(prop("patient", "age"), literal(18)),
		);
		const { type, errors } = resolve(v, ctxRel);
		expect(type).toBe("int");
		expect(errors).toEqual([]);
	});

	it("count surfaces a where-clause violation in destination scope", () => {
		const v = count(
			subcasePath("parent", "patient"),
			eq(prop("patient", "phantom"), literal(0)),
		);
		const { errors } = resolve(v, ctxRel);
		expect(
			errors.some((e) => /Unknown property 'phantom'/.test(e.message)),
		).toBe(true);
	});

	it("count surfaces missing originating scope", () => {
		const v = count(subcasePath("parent", "patient"));
		const { errors } = resolve(v); // ctx has no currentCaseType
		expect(
			errors.some((e) => /originating scope must be set/.test(e.message)),
		).toBe(true);
	});

	it("format-date resolves to text given a date or datetime", () => {
		expect(resolve(formatDate(today(), "iso")).type).toBe("text");
		expect(resolve(formatDate(now(), "long")).type).toBe("text");
	});

	it("format-date rejects a numeric operand", () => {
		const v = formatDate(term(literal(42)), "iso");
		const { errors } = resolve(v);
		expect(
			errors.some((e) => /requires a date or datetime/.test(e.message)),
		).toBe(true);
	});
});

// Root expectations use actual authored search-default slots; intrinsic
// expression errors are also checked so they do not gain a redundant mismatch.

describe("valueVerdict — top-level entry", () => {
	it("returns ok for a well-typed expression with no expectedType", () => {
		const result = valueVerdict(term(prop("patient", "age")), ctx);
		expect(result.ok).toBe(true);
	});

	it("propagates a walker-side error onto the result", () => {
		const result = valueVerdict(term(prop("patient", "phantom")), ctx);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors[0].message).toMatch(/Unknown property/);
		}
	});

	it("adds a root-path error when expectedType disagrees with the resolved type", () => {
		const result = valueVerdict(term(literal(42)), ctx, "date");
		expect(result.ok).toBe(false);
		if (!result.ok) {
			const rootErr = result.errors.find((e) => e.path.length === 0);
			expect(rootErr).toBeDefined();
			expect(rootErr?.message).toMatch(/resolves to 'int'.*expected 'date'/);
		}
	});

	it("accepts a date expression as a Search date or as its displayed text", () => {
		expect(valueVerdict(today(), ctx, "date").ok).toBe(true);
		expect(valueVerdict(today(), ctx, "text").ok).toBe(true);
	});

	it("accepts the null-as-universal sentinel against any expectedType", () => {
		// `term(literal(null))` resolves to `_any`; the sentinel widens
		// against every concrete type via `typesCompatible`.
		const result = valueVerdict(term(literal(null)), ctx, "date");
		expect(result.ok).toBe(true);
	});

	it("reports unavailable case data before a search default expectation", () => {
		const result = valueVerdict(term(prop("patient", "phantom")), ctx, "text");
		expect(result.ok).toBe(false);
		if (!result.ok)
			expect(result.errors).toEqual([
				expect.objectContaining({ code: "case-data-unavailable" }),
			]);
	});
});

describe("assignmentVerdict — directional storage compatibility", () => {
	it.each([8, 64])(
		"checks the result paths of %i numeric fallbacks in linear work",
		(count) => {
			const note = testUuid("assignment-note");
			const context = recordQueryContext({
				caseTypes: [],
				formFieldTypes: new Map([[note, "text"]]),
			});
			const value = coalesce(
				term(formField(note)),
				...Array.from({ length: count }, (_, i) => term(literal(i))),
			);
			const { errors } = inferRecordQuery(value, context);
			expect(errors).toHaveLength(count);
			// Each disagreement is at ["values", index]. Counting reads of
			// that index catches a fresh scan of all earlier results per error.
			let reads = 0;
			const measured = errors.map((error) => {
				const path = [...error.path];
				Object.defineProperty(path, 1, {
					get() {
						reads++;
						return error.path[1];
					},
				});
				return { ...error, path };
			});
			expect(caseAssignmentErrors(value, measured)).toEqual([]);
			expect(reads).toBeLessThanOrEqual(2 * count);
		},
	);

	it("keeps disagreements inside the test and inside a returned operand", () => {
		const mixed = coalesce(term(literal("saved")), term(literal(1)));
		const value = ifExpr(isBlank(mixed), term(literal(2)), concat(mixed));
		const { errors } = inferRecordQuery(value, recordQueryContext(ctx));
		expect(errors.map(({ path }) => path)).toEqual([
			["if", "cond", "left", "values", 1],
			["if", "else", "parts", 0, "values", 1],
			["if"],
		]);
		expect(caseAssignmentErrors(value, errors)).toEqual(errors.slice(0, 2));
	});

	it("distinguishes storage assignment from symmetric comparison compatibility", () => {
		expect(
			assignmentVerdict(term(literal("vip")), ctx, ["multi_select"]).ok,
		).toBe(false);
		expect(assignmentVerdict(term(literal(1.5)), ctx, ["int"]).ok).toBe(false);
		expect(assignmentVerdict(term(literal(1)), ctx, ["decimal"]).ok).toBe(true);
		expect(
			assignmentVerdict(term(prop("patient", "status")), ctx, ["text"]).ok,
		).toBe(true);
		// A native case write stores a multiple-choice value in a text leaf
		// as its space-separated codes. The "vip" control above checks that
		// arbitrary text still cannot supply a multiple-choice destination.
		expect(
			assignmentVerdict(term(prop("patient", "tags")), ctx, ["text"]).ok,
		).toBe(true);
	});

	// Core reads a date property's text back through `DateData.cast` →
	// `DateUtils.parseDate`, which takes `YYYY-MM-DD`; the value stays text.
	it("saves an ISO date text to a date property, and no other date text or destination", () => {
		const iso = formatDate(today(), "%Y-%m-%d");
		expect(assignmentVerdict(iso, ctx, ["date"]).ok).toBe(true);
		expect(
			assignmentVerdict(formatDate(today(), "iso"), ctx, ["date"]).ok,
		).toBe(true);
		expect(
			assignmentVerdict(
				ifExpr(matchAll(), iso, formatDate(now(), "%Y-%m-%d")),
				ctx,
				["date"],
			).ok,
		).toBe(true);
		expect(
			assignmentVerdict(formatDate(today(), "%d/%m/%Y"), ctx, ["date"]).ok,
		).toBe(false);
		expect(assignmentVerdict(iso, ctx, ["datetime"]).ok).toBe(false);
		expect(
			assignmentVerdict(concat(term(literal("2026-10-20"))), ctx, ["date"]).ok,
		).toBe(false);
		expect(resultOf(inferRecordQuery(iso, recordQueryContext(ctx))).ok).toBe(
			true,
		);
		expect(scalarDataType(typeOf(iso, recordQueryContext(ctx))?.data)).toBe(
			"text",
		);
		const ordered = conditionVerdict(lt(iso, prop("patient", "dob")), ctx);
		expect(ordered.ok).toBe(false);
		if (!ordered.ok) expect(ordered.errors[0].code).toBe("ordered-values");
	});

	it("checks every reachable branch representation", () => {
		expect(
			assignmentVerdict(
				ifExpr(matchAll(), term(literal(1)), term(literal(1.5))),
				ctx,
				["int"],
			).ok,
		).toBe(false);
		expect(
			assignmentVerdict(
				ifExpr(matchAll(), term(prop("patient", "tags")), term(literal("vip"))),
				ctx,
				["multi_select"],
			).ok,
		).toBe(false);
	});

	it("rejects implicit null clears and primitive booleans", () => {
		for (const expression of [
			term(literal(null)),
			ifExpr(matchAll(), term(literal("yes")), term(literal(null))),
			term(literal(true)),
		]) {
			expect(assignmentVerdict(expression, ctx, ["text"]).ok).toBe(false);
		}
		expect(
			assignmentVerdict(concat(term(literal(true))), ctx, ["text"]).ok,
		).toBe(true);
		expect(
			assignmentVerdict(concat(term(literal(null))), ctx, ["text"]).ok,
		).toBe(true);
	});

	it("does not let scalar wrappers hide multi-select arrays or booleans", () => {
		const wrappedMulti = assignmentVerdict(
			concat(term(prop("patient", "tags"))),
			ctx,
			["text"],
		);
		expect(wrappedMulti.ok).toBe(false);
		if (!wrappedMulti.ok) {
			expect(
				wrappedMulti.errors.map((error) => error.message).join(" "),
			).toContain("multi-select value cannot flow through scalar");
		}
		for (const expression of [
			double(term(literal(true))),
			dateCoerce(term(literal(true))),
			datetimeCoerce(term(literal(true))),
		]) {
			const result = assignmentVerdict(expression, ctx, [
				expression.kind === "double"
					? "decimal"
					: expression.kind === "date-coerce"
						? "date"
						: "datetime",
			]);
			expect(result.ok).toBe(false);
			if (!result.ok) {
				expect(result.errors.map((error) => error.message).join(" ")).toContain(
					"boolean primitive",
				);
			}
		}

		const nullBeforeConcat = assignmentVerdict(
			concat(double(term(literal(null)))),
			ctx,
			["text"],
		);
		expect(nullBeforeConcat.ok).toBe(false);
		if (!nullBeforeConcat.ok) {
			expect(
				nullBeforeConcat.errors.map((error) => error.message).join(" "),
			).toContain("Null is not a portable assignment value");
		}

		const branchBeforeConcat = assignmentVerdict(
			concat(
				ifExpr(matchAll(), term(literal(true)), term(literal("fallback"))),
			),
			ctx,
			["text"],
		);
		expect(branchBeforeConcat.ok).toBe(false);
		if (!branchBeforeConcat.ok) {
			expect(
				branchBeforeConcat.errors.map((error) => error.message).join(" "),
			).toContain("boolean primitive");
		}

		const emptyDate = assignmentVerdict(
			term({ kind: "literal", value: "", data_type: "date" }),
			ctx,
			["date"],
		);
		expect(emptyDate.ok).toBe(false);
		if (!emptyDate.ok) {
			expect(
				emptyDate.errors.map((error) => error.message).join(" "),
			).toContain("empty typed temporal literal");
		}
	});
});

// ── The form rule set and the slot facts ─────────────────────────────
//
// One follow-up form whose fields cover each operand kind the form rules
// read, a repeat with answers inside it, and a calculated case-list column.
// Each case parses its source in the slot that stores it and checks it there.

const RULES = Object.fromEntries(
	[
		"module",
		"form",
		"consent",
		"score",
		"mixed",
		"edge",
		"wide",
		"tally",
		"n",
		"t",
		"d",
		"dt",
		"probe",
		"timeHidden",
		"intHidden",
		"stamp",
		"rep",
		"q",
		"w",
		"inside",
		"members",
		"column",
		"operation",
	].map((name) => [name, testUuid(`form-rules-${name}`)]),
) as Record<string, ReturnType<typeof testUuid>>;

function rulesDoc(
	columnExpression: Expression = term(literal("x")),
): BlueprintDoc {
	return buildDoc({
		caseTypes: [
			{
				name: "patient",
				properties: [
					{ name: "seen_at", label: "Seen", data_type: "datetime" },
					{ name: "note", label: "Note", data_type: "text" },
					{ name: "visits", label: "Visits", data_type: "int" },
				],
			},
		],
		modules: [
			{
				uuid: RULES.module,
				name: "Patients",
				caseType: "patient",
				caseListConfig: {
					...caseListConfig([{ field: "case_name", header: "Name" }]),
					columns: [calculatedColumn(RULES.column, "Here", columnExpression)],
					listColumnOrder: [RULES.column],
					detailColumnOrder: [RULES.column],
				},
				forms: [
					{
						uuid: RULES.form,
						name: "Visit",
						type: "followup",
						fields: [
							f({
								uuid: RULES.consent,
								id: "consent",
								kind: "single_select",
								label: "Consent",
								options: [
									{ value: "yes", label: "Yes" },
									{ value: "no", label: "No" },
								],
							}),
							f({
								uuid: RULES.score,
								id: "score",
								kind: "single_select",
								label: "Score",
								options: [
									{ value: "1", label: "One" },
									{ value: "-2", label: "Minus two" },
									{ value: "10", label: "Ten" },
								],
							}),
							f({
								uuid: RULES.mixed,
								id: "mixed",
								kind: "single_select",
								label: "Mixed",
								options: [
									{ value: "1", label: "One" },
									{ value: "a", label: "A" },
								],
							}),
							f({
								uuid: RULES.edge,
								id: "edge",
								kind: "single_select",
								label: "Edge",
								options: [
									{ value: "2147483647", label: "Largest" },
									{ value: "-2147483648", label: "Smallest" },
									{ value: "0002147483647", label: "Padded" },
								],
							}),
							f({
								uuid: RULES.wide,
								id: "wide",
								kind: "single_select",
								label: "Wide",
								options: [
									{ value: "1001", label: "Small" },
									{ value: "5000000000", label: "Too large" },
								],
							}),
							f({
								uuid: RULES.tally,
								id: "tally",
								kind: "multi_select",
								label: "Tally",
								options: [
									{ value: "1", label: "One" },
									{ value: "2", label: "Two" },
								],
							}),
							f({ uuid: RULES.n, id: "n", kind: "int", label: "N" }),
							f({ uuid: RULES.t, id: "t", kind: "time", label: "T" }),
							f({ uuid: RULES.d, id: "d", kind: "date", label: "D" }),
							f({ uuid: RULES.dt, id: "dt", kind: "datetime", label: "DT" }),
							f({ uuid: RULES.probe, id: "probe", kind: "hidden" }),
							f({
								uuid: RULES.timeHidden,
								id: "time_hidden",
								kind: "hidden",
								default_value: "#form/t",
							}),
							f({
								uuid: RULES.intHidden,
								id: "int_hidden",
								kind: "hidden",
								default_value: "#form/n",
							}),
							f({
								uuid: RULES.stamp,
								id: "stamp",
								kind: "hidden",
								calculate: "now()",
							}),
							f({
								uuid: RULES.members,
								id: "members",
								kind: "single_select",
								label: "Member",
								optionsSource: {
									kind: "cases",
									caseType: "patient",
									labelProperty: "case_name",
								},
							}),
							f({
								uuid: RULES.rep,
								id: "rep",
								kind: "repeat",
								children: [
									f({ uuid: RULES.q, id: "q", kind: "text", label: "Q" }),
									f({ uuid: RULES.w, id: "w", kind: "int", label: "W" }),
									f({ uuid: RULES.inside, id: "inside", kind: "hidden" }),
								],
							}),
						],
					},
				],
			},
		],
	});
}

function fieldSlot(
	uuid: string,
	slot: "calculate" | "relevant" | "default_value" = "calculate",
): ExpressionSlotRef {
	return { entity: "field", uuid: uuid as never, slot };
}
function slotOutcome(
	doc: BlueprintDoc,
	slot: ExpressionSlotRef,
	expression: Expression,
) {
	const ctx = slotContext(doc, slot, new Map());
	if (ctx === undefined) throw new Error("The rules fixture has no such slot.");
	return checkExpression(expression, ctx);
}
/** Parse form XPath in a slot and check it there. */
function formErrors(source: string, slot = fieldSlot(RULES.probe)) {
	const doc = rulesDoc();
	return slotOutcome(doc, slot, parseFixtureExpression(doc, slot, source))
		.errors;
}
const codes = (errors: readonly { code: string; reason?: string }[]) =>
	errors.map((error) =>
		error.reason === undefined ? error.code : `${error.code}:${error.reason}`,
	);

describe("form comparisons", () => {
	it.each([
		["#form/t < '10:00'", ["time-ordering"]],
		["'09:30' < #form/n", ["time-ordering"]],
		["#form/time_hidden < 5", ["time-ordering"]],
		["#form/d = '2024-01-01T10:00:00'", ["incompatible-values:date-datetime"]],
		["#form/n < 'a:b'", ["number-value"]],
		// An author's number leaves Nova's typed ordering, which compares
		// moments, and a number names none.
		["#form/dt < 5", ["incompatible-values:datetime-ordering"]],
	])("refuses %s, one finding per comparison", (source, expected) => {
		expect(codes(formErrors(source))).toEqual(expected);
	});
	// Core answers each of these by its own coercion, and Nova prints the
	// bare operator Core runs: an equality compares a date and a date and
	// time by their ISO days, and a yes or no against the other side turned
	// into one (`XPathEqExpr.testEquality`); an ordering of a date and time
	// against a value of another kind compares day numbers
	// (`XPathCmpExpr.evalRaw`, `FunctionUtils.toNumeric`).
	it.each([
		["#form/d = now()", false],
		["today() != #form/dt", false],
		["date(#form/d) = now()", false],
		["date(#form/dt) < now()", true],
		["#form/d > #form/dt", true],
		// A literal's date shape types it as a date, which Core reads as its
		// day number.
		["#form/dt < '2026-01-01'", true],
		["now() > #form/consent", true],
		["#form/consent = true()", false],
		["false() != #form/d", false],
	])("holds %s as Core's own comparison", (source, numeric) => {
		const doc = rulesDoc();
		const slot = fieldSlot(RULES.probe);
		const parsed = parseFixtureExpression(doc, slot, source);
		expect(slotOutcome(doc, slot, parsed).errors).toEqual([]);
		const ctx = slotContext(doc, slot, new Map());
		if (ctx === undefined) throw new Error("The rules fixture has the slot.");
		expect(coreNumericOrdering(parsed, ctx)).toBe(numeric);
		// An author's text stores no ordering of its own: the operands' types
		// say which ordering it is wherever it is read.
		expect(JSON.stringify(parsed)).not.toContain("heldCoreOrdering");
	});
	it("keeps Nova's comparison of moments for two dates and times, whatever a reading held", () => {
		// `heldCoreOrdering` counts only while Core's ordering applies to the
		// operands' types: two dates and times are Nova's comparison of
		// moments, so a stale mark is no refusal and no bare print.
		const doc = rulesDoc();
		const slot = fieldSlot(RULES.probe);
		const parsed = parseFixtureExpression(doc, slot, "#form/dt < now()");
		if (parsed.kind !== "lt") throw new Error("The ordering did not parse.");
		const held: Expression = { ...parsed, heldCoreOrdering: true };
		const ctx = slotContext(doc, slot, new Map());
		if (ctx === undefined) throw new Error("The rules fixture has the slot.");
		expect(coreNumericOrdering(held, ctx)).toBe(false);
		expect(slotOutcome(doc, slot, held).errors).toEqual([]);
	});
	it("holds a reading's ordering of a number literal against a date and time as Core's", () => {
		// An author's `#form/dt < 5` is Nova's typed ordering and refused (a
		// number names no moment); a reading keeps Core's ordering by day,
		// the one fact the operands' types cannot give.
		const doc = rulesDoc();
		const slot = fieldSlot(RULES.probe);
		const parsed = parseFixtureExpression(doc, slot, "#form/dt < 5");
		if (parsed.kind !== "lt") throw new Error("The ordering did not parse.");
		const held: Expression = { ...parsed, heldCoreOrdering: true };
		const ctx = slotContext(doc, slot, new Map());
		if (ctx === undefined) throw new Error("The rules fixture has the slot.");
		expect(coreNumericOrdering(parsed, ctx)).toBe(false);
		expect(coreNumericOrdering(held, ctx)).toBe(true);
		expect(slotOutcome(doc, slot, held).errors).toEqual([]);
	});
	it("refuses a device date comparison marker on ordinary numbers", () => {
		const doc = rulesDoc();
		const slot = fieldSlot(RULES.probe);
		const test: Expression = {
			kind: "eq",
			left: term(literal(7)),
			right: term(literal(5)),
		};
		expect(slotOutcome(doc, slot, test).errors).toEqual([]);
		expect(
			codes(
				slotOutcome(doc, slot, { ...test, heldCoreComparison: true }).errors,
			),
		).toContain("arm-unavailable:held-core-comparison");
	});
	it("refuses a held Core ordering in a record slot, which has no form runtime", () => {
		// A reading stores `heldCoreOrdering` only on a form ordering; in a
		// case list filter it would mean nothing, so the tree is refused
		// rather than carried as a silent mark.
		const filter: ExpressionSlotRef = {
			entity: "module",
			uuid: RULES.module,
			slot: "case_list_filter",
		};
		const ordering: Expression = {
			kind: "gt",
			left: term(literal(7)),
			right: term(literal(5)),
		};
		const doc = rulesDoc();
		expect(codes(slotOutcome(doc, filter, ordering).errors)).not.toContain(
			"arm-unavailable:held-core-ordering",
		);
		expect(
			codes(
				slotOutcome(doc, filter, { ...ordering, heldCoreOrdering: true })
					.errors,
			),
		).toContain("arm-unavailable:held-core-ordering");
	});
	it.each([
		["the same text", "#form/dt < 5", ["lt"]],
		["a new clause beside it", "#form/dt < 5 or #form/n > 2", ["or", 0]],
		["a wrapper around it", "not(#form/dt < 5)", ["not", "clause"]],
	] as const)(
		"keeps a reading's Core ordering when the slot's text is edited around it (%s)",
		(_, text, at) => {
			// The ordering an author's text cannot restate stays with the
			// comparison it was read on, as a choice stays with its answer:
			// an edit elsewhere in the slot is no reason to refuse it.
			const doc = rulesDoc();
			const slot = fieldSlot(RULES.probe);
			const read = parseFixtureExpression(doc, slot, "#form/dt < 5");
			if (read.kind !== "lt") throw new Error("The ordering did not parse.");
			const current: Expression = { ...read, heldCoreOrdering: true };
			const parsed = parseFormExpression(text, {
				doc,
				slot,
				lookup: "unavailable",
				current,
			});
			if (!parsed.ok || parsed.expression === undefined)
				throw new Error(JSON.stringify(parsed));
			let node: unknown = parsed.expression;
			for (const step of at.slice(1)) {
				const holder = node as Record<string | number, unknown>;
				node =
					typeof step === "number"
						? (holder.clauses as unknown[])[step]
						: holder[step];
			}
			expect(node).toMatchObject({ kind: "lt", heldCoreOrdering: true });
			expect(slotOutcome(doc, slot, parsed.expression).errors).toEqual([]);
		},
	);
	it("binds an author's new ordering beside a held one as the author's own", () => {
		const doc = rulesDoc();
		const slot = fieldSlot(RULES.probe);
		const read = parseFixtureExpression(doc, slot, "#form/dt < 5");
		if (read.kind !== "lt") throw new Error("The ordering did not parse.");
		const parsed = parseFormExpression("#form/dt < 5 or #form/dt < 6", {
			doc,
			slot,
			lookup: "unavailable",
			current: { ...read, heldCoreOrdering: true },
		});
		if (!parsed.ok || parsed.expression?.kind !== "or")
			throw new Error(JSON.stringify(parsed));
		expect(parsed.expression.clauses[1]).not.toHaveProperty("heldCoreOrdering");
		expect(codes(slotOutcome(doc, slot, parsed.expression).errors)).toEqual([
			"incompatible-values:datetime-ordering",
		]);
	});
	it.each([
		"#form/t = #form/t",
		"#form/n < '10'",
		"#form/int_hidden < 5",
		"date(now()) = #form/d",
		"date(#form/dt) < date(now())",
		"#form/dt < now()",
		"#form/d < '2026-01-01'",
		"#form/dt < '2026-01-01T10:00:00'",
		"#form/dt = ''",
		"#form/consent = 'yes'",
		"(#form/n > 1) = true()",
		// A number reads as true when it isn't zero, so 1 and 0 mean true and false.
		"(#form/n > 18) = 1",
		"false() != #form/n",
		"true() + 1",
		"#form/probe < now()",
	])("admits %s", (source) => {
		expect(formErrors(source)).toEqual([]);
	});
	it("refuses a date-and-time literal finer than a millisecond", () => {
		expect(codes(formErrors("#form/dt < '2026-01-01T10:00:00.1234'"))).toEqual([
			"datetime-literal-precision:datetime-literal-precision",
		]);
		expect(formErrors("#form/dt < '2026-01-01T10:00:00.123'")).toEqual([]);
	});
	it("refuses a typed date-and-time literal in a form comparison once, as a literal a form can't spell", () => {
		const doc = rulesDoc();
		const slot = fieldSlot(RULES.probe);
		const parsed = parseFixtureExpression(doc, slot, "#form/dt = '2026'");
		if (parsed.kind !== "eq") throw new Error("The comparison did not parse.");
		const typed: Expression = {
			...parsed,
			right: term(qualifiedLiteral("2026-01-01T10:00:00.1234", "datetime")),
		};
		expect(codes(slotOutcome(doc, slot, typed).errors)).toEqual([
			"arm-unavailable:literal-not-spellable",
		]);
		const ordered: Expression = { ...typed, kind: "lt" } as Expression;
		expect(codes(slotOutcome(doc, slot, ordered).errors)).toEqual([
			"arm-unavailable:literal-not-spellable",
		]);
	});
});

describe("record comparisons", () => {
	it("names a date against a date and time, keeping the refusal", () => {
		expect(
			conditionVerdict(
				eq(term(prop("patient", "dob")), term(prop("patient", "last_seen"))),
				ctx,
			),
		).toEqual({
			ok: false,
			errors: [
				expect.objectContaining({
					code: "incompatible-values",
					reason: "date-datetime",
				}),
			],
		});
		expect(
			conditionVerdict(
				gt(
					term(prop("patient", "last_seen")),
					datetimeCoerce(term(literal("2026-01-01"))),
				),
				ctx,
			).ok,
		).toBe(true);
	});
	it("refuses a microsecond literal beside a millisecond and a minute", () => {
		const at = (value: string) =>
			gt(
				term(prop("patient", "last_seen")),
				term(qualifiedLiteral(value, "datetime")),
			);
		expect(
			conditionVerdict(at("2026-01-01T10:00:00.1234Z"), ctx),
		).toMatchObject({
			ok: false,
			errors: [{ code: "datetime-literal-precision", path: ["right"] }],
		});
		expect(conditionVerdict(at("2026-01-01T10:00:00.123Z"), ctx).ok).toBe(true);
		expect(conditionVerdict(at("2026-01-01T10:00"), ctx).ok).toBe(true);
		expect(
			conditionVerdict(
				gt(
					term(prop("patient", "last_seen")),
					datetimeCoerce(term(literal("2026-01-01T10:00:00.000001Z"))),
				),
				ctx,
			),
		).toMatchObject({
			ok: false,
			errors: [
				{ code: "datetime-literal-precision", path: ["right", "value"] },
			],
		});
	});
});

describe("several values where one is needed", () => {
	const repeatSlot = fieldSlot(RULES.inside);
	it.each([
		"#form/rep/q = 'yes'",
		"concat(#form/rep/q, 'x')",
		"boolean(#form/rep/q)",
		"string(#form/rep/q)",
		"max(#form/rep/w, 1)",
		"join(' ', #form/rep/q, 'x')",
		"checklist(1, -1, #form/rep/q, 'x')",
		"weighted-checklist(0, 5, #form/rep/q, 2)",
		"coalesce(#form/rep/q, 'x')",
		"coalesce('', #form/rep/q)",
		"if(true(), #form/rep/q, '')",
		"#form/rep/q",
		"selected(#form/rep/q, 'a')",
	])("refuses %s outside the repeat", (source) => {
		expect(formErrors(source)).toContainEqual(
			expect.objectContaining({ code: "many-values", reason: "repeat" }),
		);
	});
	it.each([
		"count(#form/rep/q)",
		"join(' ', #form/rep/q)",
		"sum(#form/rep/w)",
		"max(#form/rep/w)",
		"concat(#form/rep/q)",
		"index-of(#form/rep/q, 'x')",
		"depend(#form/n, #form/rep/q)",
		"checklist(1, -1, #form/rep/q)",
		"weighted-checklist(0, 5, #form/rep/q, #form/rep/w)",
		"#form/rep[1]/q = 'yes'",
		"#form/rep[q = 'yes']/q = 'yes'",
		"count(#form/rep[#form/rep/q = 'yes'])",
		"instance('casedb')/casedb/case[@case_type = 'patient']/case_name = 'x'",
	])("admits %s outside the repeat", (source) => {
		expect(formErrors(source)).toEqual([]);
	});
	it.each(["#form/rep/q = 'yes'", "../q = 'yes'", "current()/../q"])(
		"admits %s inside the repeat",
		(source) => {
			expect(formErrors(source, repeatSlot)).toEqual([]);
		},
	);
	it("names the repeat in its finding", () => {
		expect(formErrors("#form/rep/q = 'yes'")).toEqual([
			expect.objectContaining({
				path: ["left"],
				message: expect.stringContaining('the repeat "rep"'),
			}),
		]);
	});
	it.each([
		[term(literal(0)), undefined, []],
		[term(literal(1)), undefined, []],
		[term(literal(2)), undefined, ["many-values:repeat"]],
		[term(literal(1)), term(literal(2)), ["many-values:repeat"]],
	] as const)(
		"uses the bounded row count even when it comes from a Hidden Value (%j, %j)",
		(calculate, initial, expected) => {
			const doc = editDoc(rulesDoc(), (draft) => {
				const repeat = draft.fields[RULES.rep];
				const hidden = draft.fields[RULES.intHidden];
				if (repeat.kind !== "repeat" || hidden.kind !== "hidden")
					throw new Error("The fixture needs a repeat and Hidden Value.");
				draft.fields[RULES.rep] = {
					...repeat,
					repeat_mode: "count_bound",
					repeat_count: term(formField(RULES.intHidden)),
				};
				draft.fields[RULES.intHidden] = {
					...hidden,
					calculate,
					default_value: initial,
				};
			});
			const slot = fieldSlot(RULES.probe);
			const expression = parseFixtureExpression(
				doc,
				slot,
				"#form/rep/q = 'yes'",
			);
			expect(codes(slotOutcome(doc, slot, expression).errors)).toEqual(
				expected,
			);
		},
	);
	it("refuses an answer from every entry as a label part outside the repeat", () => {
		const doc = rulesDoc();
		const read: Expression = term({ kind: "field", uuid: RULES.q });
		const outside = slotContext(
			doc,
			{ entity: "field", uuid: RULES.consent, slot: "label" },
			new Map(),
		);
		const inside = slotContext(
			doc,
			{ entity: "field", uuid: RULES.w, slot: "label" },
			new Map(),
		);
		if (outside === undefined || inside === undefined)
			throw new Error("The rules fixture has no label slot.");
		expect(codes(checkExpression(read, outside).errors)).toEqual([
			"many-values:repeat",
		]);
		expect(checkExpression(read, inside).errors).toEqual([]);
	});
	it("reads a repeated case operation's own entry, and every entry without one", () => {
		const base = rulesDoc();
		const operation = (forEach: boolean): BlueprintDoc =>
			editDoc(base, (draft) => {
				draft.forms[RULES.form].caseOperations = [
					{
						uuid: RULES.operation,
						id: "visit",
						action: "update",
						caseType: "patient",
						target: { kind: "session" },
						...(forEach ? { forEach: { repeat: RULES.rep } } : {}),
						writes: [
							{
								property: "note",
								value: term({ kind: "field", uuid: RULES.q }),
							},
						],
					},
				];
			});
		const slot: ExpressionSlotRef = {
			entity: "form",
			uuid: RULES.form,
			slot: "case_operation_write_value",
			member: { operationUuid: RULES.operation, property: "note" },
		};
		const value = term({ kind: "field", uuid: RULES.q });
		expect(slotOutcome(operation(true), slot, value).errors).toEqual([]);
		expect(codes(slotOutcome(operation(false), slot, value).errors)).toEqual([
			"many-values:repeat",
		]);
		const numeric = arith("+", term({ kind: "field", uuid: RULES.n }), {
			kind: "call",
			fn: "number",
			args: [value],
		});
		expect(slotOutcome(operation(true), slot, numeric).errors).toEqual([]);
		expect(codes(slotOutcome(operation(false), slot, numeric).errors)).toEqual([
			"many-values:repeat",
		]);
		const nested: Expression = {
			kind: "call",
			fn: "number",
			args: [arith("mod", { kind: "negate", value }, term(literal(3)))],
		};
		expect(slotOutcome(operation(true), slot, nested).errors).toEqual([]);
		expect(slotOutcome(operation(false), slot, nested).errors).toMatchObject([
			{
				path: ["call", "args", 0, "left", "negate", "value"],
				code: "many-values",
				reason: "repeat",
			},
		]);
	});
});

it("keeps answer conversions inside a complete text property calculation", () => {
	const base = rulesDoc();
	const doc = editDoc(base, (draft) => {
		draft.forms[RULES.form].caseOperations = [
			{
				uuid: RULES.operation,
				id: "visit",
				action: "update",
				caseType: "patient",
				target: { kind: "session" },
				forEach: { repeat: RULES.rep },
				writes: [
					{ property: "note", value: term(formField(RULES.q)) },
					{ property: "visits", value: term(formField(RULES.n)) },
				],
			},
		];
	});
	const slot = (property: string): ExpressionSlotRef => ({
		entity: "form",
		uuid: RULES.form,
		slot: "case_operation_write_value",
		member: { operationUuid: RULES.operation, property },
	});
	const numeric = (...args: Expression[]): Expression => ({
		kind: "call",
		fn: "number",
		args,
	});
	const amount = term(formField(RULES.q));
	const count = term(formField(RULES.n));
	const mixed = arith("-", amount, numeric(count));
	const outcome = slotOutcome(doc, slot("note"), mixed);
	expect(outcome.errors).toEqual([]);
	expect(outcome.type).toMatchObject({ data: "text", held: "number" });
	expect(codes(slotOutcome(doc, slot("visits"), mixed).errors)).toContain(
		"expected-value",
	);
	const rejected = (value: Expression) =>
		codes(slotOutcome(doc, slot("note"), value).errors);
	expect(rejected(numeric(amount, count))).toContain(
		"arm-unavailable:function-arity",
	);
	expect(rejected(conditionalValue(mixed))).toContain("arm-unavailable:call");
	expect(rejected(arith("quotient", amount, count))).toContain("number-value");
	expect(
		rejected(arith("*", amount, term(prop("patient", "visits")))),
	).toContain("number-value");
	for (const nonNumeric of [
		RULES.d,
		RULES.dt,
		RULES.t,
		RULES.tally,
		RULES.score,
	])
		expect(rejected(numeric(term(formField(nonNumeric))))).toContain(
			"arm-unavailable:call",
		);
	expect(
		codes(
			slotOutcome(
				doc,
				{
					entity: "form",
					uuid: RULES.form,
					slot: "case_operation_modified_by",
					member: { operationUuid: RULES.operation },
				},
				mixed,
			).errors,
		),
	).toContain("arm-unavailable:call");
	const unrelated = inferRecordQuery(
		arith("+", count, amount),
		recordQueryContext({
			caseTypes: doc.caseTypes ?? [],
			formFieldTypes: new Map([
				[RULES.n, "int"],
				[RULES.q, "text"],
			]),
		}),
	);
	expect(codes(unrelated.errors)).toEqual(["number-value"]);

	function conditionalValue(yes: Expression) {
		return ifExpr(
			gt(formField(RULES.n), literal(1)),
			yes,
			term(literal("skip")),
		);
	}
});

it("checks writes against each known type a case-change formula can reach, holding text beside a number", () => {
	const property = "visit_total";
	const numeric = term(formField(RULES.n));
	const text = term(literal("blue"));
	const types = [
		caseTypeSchema.parse({
			name: "visit",
			properties: [
				{ name: property, label: proseText("Total"), data_type: "int" },
			],
		}),
		caseTypeSchema.parse({
			name: "household",
			properties: [
				{ name: property, label: proseText("Total"), data_type: "text" },
			],
		}),
	];
	const base = rulesDoc();
	const makeDoc = (condition?: Expression): BlueprintDoc =>
		editDoc(base, (draft) => {
			draft.caseTypes = [...(draft.caseTypes ?? []), ...types];
			draft.forms[RULES.form].caseOperations = [
				{
					uuid: RULES.operation,
					id: "visit",
					action: "create",
					caseType: "household",
					target: { kind: "new" },
					name: term(literal("Visit")),
					retypeExpression: term(literal("visit")),
					...(condition !== undefined && { retypeCondition: condition }),
					writes: [{ property, value: numeric }],
				},
			];
		});
	const slot: ExpressionSlotRef = {
		entity: "form",
		uuid: RULES.form,
		slot: "case_operation_write_value",
		member: { operationUuid: RULES.operation, property },
	};
	const conditional = makeDoc(gt(formField(RULES.n), literal(4)));
	const context = slotContext(conditional, slot, new Map());
	// The case may end under `visit`, which declares the total a number, or
	// stay `household`, which holds it as text: a text value keeps its text
	// on each (`caseTypeFormula.ts::textHeldBesideNumber`), and a value that
	// is neither stays refused where a type cannot store it.
	expect(context?.profile.expectation).toEqual({
		kind: "assignment",
		destinations: ["text", "int"],
		textBesideNumber: true,
	});
	expect(slotOutcome(conditional, slot, numeric).errors).toEqual([]);
	expect(slotOutcome(conditional, slot, text).errors).toEqual([]);
	expect(
		codes(
			slotOutcome(conditional, slot, term(dateLiteral("2026-01-01"))).errors,
		),
	).toContain("expected-value");
	expect(slotOutcome(makeDoc(matchNone()), slot, text).errors).toEqual([]);
	// An unconditional type change leaves one type, which types the write.
	const unconditional = makeDoc();
	expect(
		slotContext(unconditional, slot, new Map())?.profile.expectation,
	).toEqual({ kind: "assignment", destinations: ["int"] });
	expect(codes(slotOutcome(unconditional, slot, text).errors)).toContain(
		"expected-value",
	);
});

describe("a Hidden Value read", () => {
	it("keeps an untyped Hidden Value's held class with no type opinion", () => {
		const doc = rulesDoc();
		const ctx = slotContext(doc, fieldSlot(RULES.n, "relevant"), new Map());
		if (ctx === undefined) throw new Error("The rules fixture has no slot.");
		expect(typeOf(term({ kind: "field", uuid: RULES.probe }), ctx)).toEqual({
			data: { nodes: "_any", cardinality: "one" },
			held: { nodes: "string" },
		});
		expect(
			typeOf(term({ kind: "field", uuid: RULES.stamp }), ctx),
		).toMatchObject({
			data: { nodes: "datetime" },
			held: { nodes: "date" },
			clockLost: true,
		});
		// depend() returns its first argument as it was held
		// (XPathDependFunc.evalBody), so the lost clock comes through.
		const depend = parseFixtureExpression(
			doc,
			fieldSlot(RULES.n, "relevant"),
			"depend(#form/stamp, #form/n)",
		);
		expect(typeOf(depend, ctx)).toMatchObject({ clockLost: true });
		const fresh = parseFixtureExpression(
			doc,
			fieldSlot(RULES.n, "relevant"),
			"depend(now(), #form/n)",
		);
		expect(typeOf(fresh, ctx)?.clockLost).toBeUndefined();
		// A branch nothing types yet holds no opinion of the result's type.
		const branches = parseFixtureExpression(
			doc,
			fieldSlot(RULES.n, "relevant"),
			"if(#form/n > 1, #form/probe, #form/n)",
		);
		expect(scalarDataType(typeOf(branches, ctx)?.data)).toBe("int");
	});
	it("refuses a lost clock written into a date-and-time property", () => {
		const base = rulesDoc();
		const write = (value: Expression): BlueprintDoc =>
			editDoc(base, (draft) => {
				draft.forms[RULES.form].caseOperations = [
					{
						uuid: RULES.operation,
						id: "visit",
						action: "update",
						caseType: "patient",
						target: { kind: "session" },
						writes: [{ property: "seen_at", value }],
					},
				];
			});
		const slot: ExpressionSlotRef = {
			entity: "form",
			uuid: RULES.form,
			slot: "case_operation_write_value",
			member: { operationUuid: RULES.operation, property: "seen_at" },
		};
		const copy = term({ kind: "field", uuid: RULES.stamp });
		// Saved as it is, the stamp is the write's own question, whose bind
		// takes the property's date-and-time type and keeps its clock.
		expect(slotOutcome(write(copy), slot, copy).errors).toEqual([]);
		expect(slotOutcome(write(now()), slot, now()).errors).toEqual([]);
		// Core's coalesce returns its first non-empty argument as it held it,
		// so a lost clock in any argument reaches the result.
		const shifted = dateAdd(coalesce(copy, now()), "days", term(literal(1)));
		expect(codes(slotOutcome(write(shifted), slot, shifted).errors)).toEqual([
			"expected-value:clock-lost",
		]);
		const kept = dateAdd(coalesce(now(), now()), "days", term(literal(1)));
		expect(slotOutcome(write(kept), slot, kept).errors).toEqual([]);
	});
	it("checks a date-and-time write whose value selects from a Hidden Value that copies the write itself", () => {
		// The write's moment tests a choice of the Hidden Value, and the Hidden
		// Value copies the write's own case node. Checking the choice follows
		// the copy to the write, which saves a formatted moment, so it asks
		// for the write's instant operand (`checkSelectionOperand`); typing
		// that operand's one leaf checks the whole moment, which tests the
		// choice again and asks for the same operand while it is worked out.
		const write: ExpressionSlotRef = {
			entity: "form",
			uuid: RULES.form,
			slot: "case_operation_write_value",
			member: { operationUuid: RULES.operation, property: "seen_at" },
		};
		const relevant = fieldSlot(RULES.n, "relevant");
		const choice: Expression = {
			kind: "multi-select-contains",
			property: term(formField(RULES.probe)),
			values: [literal("1")],
			quantifier: "any",
		};
		const moment = dateAdd(
			ifExpr(choice, now(), now()),
			"days",
			term(literal(1)),
		);
		const doc = () =>
			editDoc(rulesDoc(), (draft) => {
				const probe = draft.fields[RULES.probe];
				if (probe.kind !== "hidden") throw new Error("The probe is hidden.");
				probe.answerType = "multi_select";
				probe.calculate = term({
					kind: "form-node",
					node: {
						kind: "form-case-effect",
						operation: RULES.operation,
						facet: { role: "property", name: "seen_at" },
					},
					spelling: "absolute",
				});
				draft.forms[RULES.form].caseOperations = [
					{
						uuid: RULES.operation,
						id: "visit",
						action: "update",
						caseType: "patient",
						target: { kind: "session" },
						writes: [{ property: "seen_at", value: moment }],
					},
				];
			});
		const outcomes = (first: ExpressionSlotRef) => {
			const checked = doc();
			const second = first === write ? relevant : write;
			const value = (slot: ExpressionSlotRef) =>
				slot === write ? moment : choice;
			const firstOutcome = slotOutcome(checked, first, value(first));
			const secondOutcome = slotOutcome(checked, second, value(second));
			return first === write
				? { write: firstOutcome, relevant: secondOutcome }
				: { write: secondOutcome, relevant: firstOutcome };
		};
		const writeFirst = outcomes(write);
		expect(codes(writeFirst.write.errors)).toEqual([]);
		expect(codes(writeFirst.relevant.errors)).toEqual([]);
		expect(outcomes(relevant)).toEqual(writeFirst);
	});
});

function probeType(source: string) {
	const doc = rulesDoc();
	const slot = fieldSlot(RULES.probe);
	const ctx = slotContext(doc, slot, new Map());
	if (ctx === undefined) throw new Error("The rules fixture has no slot.");
	return scalarDataType(
		typeOf(parseFixtureExpression(doc, slot, source), ctx)?.data,
	);
}

describe("integral functions", () => {
	it.each(["int(#form/n div 2)", "round(1.5)", "string-length('ab')"])(
		"types %s as an integer",
		(source) => {
			expect(probeType(source)).toBe("int");
		},
	);
	// Core returns a whole Double for whole-number and yes/no arguments
	// (FunctionUtils.toNumeric), which Recalculate.wrapData stores as
	// IntegerData.
	it.each([
		"sum(#form/rep/w)",
		"min(#form/n, #patient/visits)",
		"max(#form/n, #form/n > 1)",
		"number(#patient/visits)",
	])("types %s over whole numbers as an integer", (source) => {
		expect(probeType(source)).toBe("int");
	});
	it.each([
		"number(#patient/note)",
		"min(#form/n, 1.5)",
		"sum(#form/rep/q)",
		"#form/n div 2",
	])("keeps %s a decimal", (source) => {
		expect(probeType(source)).toBe("decimal");
	});
	// Core reads a select's answer through toNumeric's Double.parseDouble, so
	// a choice coded as an integer's text gives a whole Double.
	it.each([
		"number(#form/score)",
		"#form/score + 1",
		"number(#form/score) + number(#form/score)",
		"number(#form/edge)",
	])("types %s over an integer-coded select as an integer", (source) => {
		expect(probeType(source)).toBe("int");
	});
	// A whole number past a Java int's range is stored as LongData
	// (Recalculate.wrapData), which an integer question's IntegerData.cast
	// refuses through Integer.parseInt.
	it.each([
		"number(#form/mixed)",
		"#form/mixed + 1",
		"number(#form/tally)",
		"number(#form/wide)",
	])("keeps %s a decimal", (source) => {
		expect(probeType(source)).toBe("decimal");
	});
});

describe("form branch agreement", () => {
	// A case property read is a node-set and a literal a scalar; the branches
	// agree on the value they give.
	it.each([
		["coalesce(#patient/visits, 0) + 1", "int"],
		["if(#form/n > 1, #patient/visits, 0)", "int"],
		["if(#form/n > 1, #patient/visits, 1.5)", "decimal"],
		["coalesce(#patient/visits, 0.5) + 1", "decimal"],
	])("types %s as %s", (source, type) => {
		expect(probeType(source)).toBe(type);
	});
	it("holds no agreed type when a number branch meets text", () => {
		expect(probeType("if(#form/n > 1, #patient/visits, #patient/note)")).toBe(
			undefined,
		);
	});
	// cond is the n-ary if: its values (each second argument, and the last)
	// agree as an if's branches do.
	it.each([
		["cond(#form/n > 1, 1, #form/n > 2, 2, 3)", "int"],
		[
			"cond(#form/n > 1, if(#form/n > 3, 4, 5), #form/n > 2, #form/n, 1)",
			"int",
		],
		["cond(#form/n > 1, 1, #form/n > 2, 1.5, 3) + 1", "decimal"],
	])("types %s as %s", (source, type) => {
		expect(probeType(source)).toBe(type);
	});
	it("holds no agreed cond type when a number value meets text", () => {
		expect(probeType("cond(#form/n > 1, 1, #form/n > 2, 'two', 3)")).toBe(
			undefined,
		);
	});
});

describe("slot facts", () => {
	const columnSlot: ExpressionSlotRef = {
		entity: "module",
		uuid: RULES.module,
		slot: "case_list_column_expression",
		member: { columnUuid: RULES.column },
	};
	it("admits here() in a calculated column only", () => {
		const here: Expression = { kind: "here" };
		const doc = rulesDoc(here);
		const column = slotContext(doc, columnSlot, new Map());
		if (column === undefined) throw new Error("The column slot is missing.");
		expect(checkExpression(here, column)).toEqual({
			type: { data: "geopoint", held: "string" },
			errors: [],
		});
		expect(codes(formErrors("here()"))).toEqual(["arm-unavailable:here"]);
		expect(
			codes(
				slotOutcome(
					doc,
					{
						entity: "module",
						uuid: RULES.module,
						slot: "module_display_condition",
					},
					eq(here, term(literal("x"))),
				).errors,
			),
		).toContain("arm-unavailable:here");
	});
	// CommCare holds these and fails them when they run
	// (`XPathCountSelectedFunc.java::evalBody`,
	// `XPathSelectedFunc.java::multiSelected`, `FunctionUtils.java::getSequence`),
	// so the gate holds them too and every evaluator fails the run as Core does.
	it("holds a number, a yes or no or a date where CommCare reads text", () => {
		const call = (
			fn: Extract<Expression, { kind: "call" }>["fn"],
			...args: Expression[]
		): Expression => ({ kind: "call", fn, args });
		const five = term(literal(5));
		for (const expression of [
			call("count-selected", five),
			call("count-selected", arith("div", term(literal(0)), term(literal(0)))),
			call("is-selected", term(literal("a b")), five),
			call("selected-at", five, term(literal(0))),
			call("index-of", five, term(literal("5"))),
		]) {
			const doc = rulesDoc(expression);
			expect(slotOutcome(doc, columnSlot, expression).errors).toEqual([]);
		}
		for (const source of [
			"count-selected(5)",
			"count-selected(true())",
			"count-selected(today())",
			"is-selected(12, '12')",
			"selected-at(5, 0)",
			"index-of(5, '5')",
		])
			expect(formErrors(source), source).toEqual([]);
	});
	it("admits a choice label read over written choices, and names one over choices that are not written in the form", () => {
		const read = (field: string): Expression => ({
			kind: "choice-name",
			field: field as never,
			value: term(literal("yes")),
		});
		const doc = rulesDoc();
		expect(
			codes(
				slotOutcome(doc, fieldSlot(RULES.probe), read(RULES.members)).errors,
			),
		).toEqual(["arm-unavailable:choice-name-dynamic"]);
		// A written select's label is Core's own: `FormDef.initEvalContext`
		// reads the question's static choices.
		expect(
			slotOutcome(doc, fieldSlot(RULES.probe), read(RULES.consent)).errors,
		).toEqual([]);
	});
	it("refuses a date format the case store cannot fix before it reads a row", () => {
		const computed = formatDate(
			today(),
			concat(term(literal("%")), term(literal("Y"))),
		);
		const doc = rulesDoc(computed);
		expect(slotOutcome(doc, columnSlot, computed).errors).toMatchObject([
			{
				code: "format-date-pattern-not-fixed",
				message:
					"This date format needs to be a fixed one of CommCare's formats here, because Nova's case store works it out before the expression runs. You can choose a fixed format.",
			},
		]);
		const unknownToken = formatDate(
			today(),
			term(qualifiedLiteral("%Q", "text")),
		);
		expect(
			slotOutcome(rulesDoc(unknownToken), columnSlot, unknownToken).errors,
		).toMatchObject([
			{
				code: "format-date-pattern-not-fixed",
				message:
					"This date format isn't one of CommCare's formats, and Nova's case store needs one to work it out before the expression runs. You can choose one of CommCare's formats.",
			},
		]);
		const fixed = formatDate(today(), term(qualifiedLiteral("%Y", "text")));
		expect(slotOutcome(rulesDoc(fixed), columnSlot, fixed).errors).toEqual([]);
		expect(formErrors("format-date(today(), concat('%', 'Y'))")).toEqual([]);
	});
	it("splits a multiple choice default on spaces alone", () => {
		const multi = editDoc(rulesDoc(), (draft) => {
			const field = draft.fields[RULES.consent];
			if (field.kind !== "single_select")
				throw new Error("The fixture needs a single choice to widen.");
			draft.appSettings.runsOnlyOn = "web-apps";
			// A multiple choice holds neither a single choice's received value
			// nor its layout.
			const { receiveFrom: _received, choiceLayout: _layout, ...rest } = field;
			draft.fields[RULES.consent] = { ...rest, kind: "multi_select" };
		});
		const slot = fieldSlot(RULES.consent, "default_value");
		expect(
			codes(slotOutcome(multi, slot, term(literal("yes\tno"))).errors),
		).toEqual(["default-not-a-choice"]);
		expect(slotOutcome(multi, slot, term(literal("yes  no"))).errors).toEqual(
			[],
		);
	});
});

// ── Comparisons a device runs between two moments ────────────────────
//
// The on-device emitter lowers a date-and-time comparison to integer
// microseconds (`instantOperand.ts::comparisonPlan`). A casedb system date is
// a day on a device and a lost clock has no moment, so a slot a device
// evaluates refuses such a comparison here, where the emitter would have no
// instant text to print.

describe("comparisons a device runs between two moments", () => {
	const FILTER: ExpressionSlotRef = {
		entity: "module",
		uuid: RULES.module,
		slot: "case_list_filter",
	};
	const SEARCH_INPUT = testUuid("form-rules-advanced-input");
	const PREDICATE: ExpressionSlotRef = {
		entity: "module",
		uuid: RULES.module,
		slot: "search_input_predicate",
		member: { searchInputUuid: SEARCH_INPUT },
	};
	/** The rules doc with an advanced Search field, whose predicate only
	 * CommCare's server search and Nova's case store read. */
	function searchDoc(): BlueprintDoc {
		return editDoc(rulesDoc(), (draft) => {
			const module = draft.modules[RULES.module];
			const config = module.caseListConfig;
			if (config === undefined)
				throw new Error("The rules module has no list.");
			module.caseSearchConfig = {};
			config.searchInputs = [
				advancedSearchInputDef(
					SEARCH_INPUT,
					"opened",
					"Opened",
					"text",
					matchAll(),
				),
			];
		});
	}
	const opened = term(prop("patient", "date_opened"));
	const changed = term(prop("patient", "last_modified"));
	const seen = term(prop("patient", "seen_at"));
	const day = datetimeCoerce(term(dateLiteral("2026-01-01")));
	const filterErrors = (expression: Expression) =>
		slotOutcome(rulesDoc(), FILTER, expression).errors;

	it("keeps device child counts out of server search even when a case is in scope", () => {
		const children = count(
			term({ kind: "choice-row-node", detail: "children" }),
		);
		const expression = gt(children, literal(5));
		expect(filterErrors(expression)).toEqual([]);
		expect(
			slotOutcome(searchDoc(), PREDICATE, expression).errors,
		).toContainEqual(
			expect.objectContaining({ reason: "count-needs-list-row" }),
		);
	});

	it("refuses a casedb system date ordered against a moment in a case list filter", () => {
		expect(filterErrors(gte(opened, now()))).toMatchObject([
			{
				code: "incompatible-values",
				reason: "day-only-on-device",
				path: [],
				instant: { comparison: "ordering", property: "date_opened" },
			},
		]);
		expect(filterErrors(lt(changed, seen))).toMatchObject([
			{
				reason: "day-only-on-device",
				instant: { comparison: "ordering", property: "last_modified" },
			},
		]);
		expect(filterErrors(gte(opened, now()))[0]?.message).toBe(
			"This compares when the case was opened with a moment. On a device CommCare keeps only the day a case was opened, so it can't tell. You can wrap both sides in date() to compare days.",
		);
	});
	it("refuses an ordering against a blank, which no device and no search answers yes to", () => {
		const blank = term(literal(null));
		expect(codes(filterErrors(lt(blank, seen)))).toEqual([
			"ordered-values:blank",
		]);
		expect(codes(filterErrors(gte(blank, now())))).toEqual([
			"ordered-values:blank",
		]);
		expect(codes(filterErrors(gt(term(literal(3)), blank)))).toEqual([
			"ordered-values:blank",
		]);
		expect(codes(filterErrors(gt(now(), coalesce(blank))))).toEqual([
			"ordered-values:blank",
		]);
		// A blank branch orders the rows it is chosen for as no value.
		expect(
			filterErrors(
				lt(
					seen,
					ifExpr(eq(term(literal("b")), term(literal("a"))), blank, now()),
				),
			),
		).toEqual([]);
	});
	it("refuses, on a device, a coercion of a branch node that gives a day in one branch and a moment in another", () => {
		// A device prints the coercion of each branch: `date(last_modified)`, a
		// day, beside `now()`, as `if(c, date(x), now())`, which the checker
		// refuses for its branches.
		const choose = eq(term(literal("b")), term(literal("a")));
		expect(
			codes(
				filterErrors(isBlank(datetimeCoerce(ifExpr(choose, changed, now())))),
			),
		).toEqual(["branch-values"]);
		expect(
			codes(
				filterErrors(
					isBlank(
						datetimeCoerce(
							switchExpr(
								term(literal("b")),
								[switchCase(literal("a"), changed)],
								now(),
							),
						),
					),
				),
			),
		).toEqual(["branch-values"]);
		// A branch node of such a coercion beside a moment prints so too.
		expect(
			codes(filterErrors(isBlank(coalesce(now(), datetimeCoerce(changed))))),
		).toEqual(["branch-values"]);
		expect(
			codes(
				filterErrors(isBlank(ifExpr(choose, datetimeCoerce(opened), now()))),
			),
		).toEqual(["branch-values"]);
		// Two days, or two moments, agree.
		expect(
			filterErrors(isBlank(datetimeCoerce(ifExpr(choose, changed, opened)))),
		).toEqual([]);
		expect(
			filterErrors(
				isBlank(
					ifExpr(choose, datetimeCoerce(changed), datetimeCoerce(opened)),
				),
			),
		).toEqual([]);
		expect(
			filterErrors(isBlank(datetimeCoerce(ifExpr(choose, seen, now())))),
		).toEqual([]);
	});
	it("admits a casedb system date ordered against a day, and two system dates under any operator", () => {
		expect(filterErrors(gte(opened, day))).toEqual([]);
		expect(filterErrors(lt(datetimeCoerce(today()), changed))).toEqual([]);
		expect(filterErrors(gt(changed, opened))).toEqual([]);
		expect(filterErrors(eq(changed, opened))).toEqual([]);
	});
	it("refuses a casedb system date compared by equality with any moment, a day included", () => {
		for (const other of [day, now(), seen])
			expect(codes(filterErrors(eq(opened, other)))).toEqual([
				"incompatible-values:day-only-on-device",
			]);
		expect(filterErrors(neq(changed, day))).toMatchObject([
			{
				instant: { comparison: "equality", property: "last_modified" },
				message:
					"This checks whether the case was last changed at an exact moment. On a device CommCare keeps only the day a case was last changed, so the two never match. You can wrap both sides in date() to compare days.",
			},
		]);
	});
	it("refuses each lowered member of in, bound of between and case of switch", () => {
		expect(
			filterErrors(
				isIn(
					opened,
					qualifiedLiteral("2026-01-01T00:00:00Z", "datetime"),
					qualifiedLiteral("2026-01-02T00:00:00Z", "datetime"),
				),
			),
		).toMatchObject([
			{ reason: "day-only-on-device", path: ["values", 0] },
			{ reason: "day-only-on-device", path: ["values", 1] },
		]);
		expect(
			filterErrors(between(opened, { lower: day, upper: now() })),
		).toMatchObject([{ reason: "day-only-on-device", path: ["upper"] }]);
		expect(filterErrors(between(opened, { lower: day, upper: day }))).toEqual(
			[],
		);
		const label = switchExpr(
			opened,
			[
				switchCase(
					qualifiedLiteral("2026-01-01T00:00:00Z", "datetime"),
					term(literal("new year")),
				),
			],
			term(literal("other")),
		);
		expect(
			slotOutcome(
				rulesDoc(label),
				{
					entity: "module",
					uuid: RULES.module,
					slot: "case_list_column_expression",
					member: { columnUuid: RULES.column },
				},
				label,
			).errors,
		).toMatchObject([
			{
				reason: "day-only-on-device",
				path: ["switch", "cases", 0, "when"],
				instant: { comparison: "equality", property: "date_opened" },
			},
		]);
	});
	it("refuses a branch that is a casedb system date, whatever its other branches hold", () => {
		const mixed = ifExpr(
			eq(term(prop("patient", "note")), term(literal("x"))),
			opened,
			now(),
		);
		expect(codes(filterErrors(lt(mixed, now())))).toEqual([
			"incompatible-values:day-only-on-device",
		]);
	});
	it("admits the same comparisons where the server search makes them itself", () => {
		const doc = searchDoc();
		expect(slotOutcome(doc, PREDICATE, gte(opened, now())).errors).toEqual([]);
		expect(slotOutcome(doc, PREDICATE, eq(opened, day)).errors).toEqual([]);
		expect(codes(slotOutcome(doc, FILTER, gte(opened, now())).errors)).toEqual([
			"incompatible-values:day-only-on-device",
		]);
	});
	it("refuses a casedb system date against a moment in form logic, beside two system dates", () => {
		expect(formErrors("#patient/last_modified > now()")).toMatchObject([
			{
				reason: "day-only-on-device",
				instant: { comparison: "ordering", property: "last_modified" },
			},
		]);
		expect(codes(formErrors("#patient/date_opened = #form/dt"))).toEqual([
			"incompatible-values:day-only-on-device",
		]);
		expect(
			codes(formErrors("if(#form/n > 1, #patient/date_opened, now()) < now()")),
		).toEqual(["incompatible-values:day-only-on-device"]);
		expect(formErrors("#patient/last_modified > #patient/date_opened")).toEqual(
			[],
		);
		// A blank test names no moment, so it stays the text test it is.
		expect(formErrors("#patient/date_opened = ''")).toEqual([]);
		expect(formErrors("date(#patient/date_opened) < today()")).toEqual([]);
	});
	it("refuses a copy of now() under an xsd:string bind compared with now(), beside date() on both sides", () => {
		// "stamp" calculates now() and writes nothing, so its bind is
		// xsd:string and Core holds the value as DateData, its day.
		expect(formErrors("#form/stamp < now()")).toMatchObject([
			{
				code: "incompatible-values",
				reason: "clock-lost",
				path: [],
				instant: { comparison: "ordering", field: RULES.stamp },
			},
		]);
		expect(codes(formErrors("now() = #form/stamp"))).toEqual([
			"incompatible-values:clock-lost",
		]);
		expect(
			codes(formErrors("if(#form/n > 1, #form/stamp, now()) >= #form/dt")),
		).toEqual(["incompatible-values:clock-lost"]);
		expect(formErrors("date(#form/stamp) < date(now())")).toEqual([]);
		expect(formErrors("#form/stamp = ''")).toEqual([]);
		expect(formErrors("#form/dt < now()")).toEqual([]);
	});
	it("refuses a date branch in a comparison of moments", () => {
		expect(
			codes(formErrors("if(#form/n > 1, today(), now()) < now()")),
		).toEqual(["incompatible-values:date-datetime"]);
		expect(
			codes(formErrors("if(#form/n > 1, #form/d, #form/dt) = now()")),
		).toEqual(["incompatible-values:date-datetime"]);
		// A branch of another kind reads as no moment, as it does directly.
		expect(
			codes(formErrors("if(#form/n > 1, #form/n, now()) < now()")),
		).toEqual(["incompatible-values:datetime-ordering"]);
		expect(
			codes(formErrors("if(#form/n > 1, #form/consent, now()) = now()")),
		).toEqual(["incompatible-values:datetime-equality"]);
		// Mixed held representations of moments each keep their own text.
		expect(formErrors("if(#form/n > 1, now(), #form/dt) < #form/dt")).toEqual(
			[],
		);
		expect(formErrors("if(#form/n > 1, '', #form/dt) < now()")).toEqual([]);
	});
	it("compares a value of unknown type with a moment as a moment, under = as under <", () => {
		// The untyped Hidden Value "probe" holds text, so it takes the text row
		// and the equality is lowered, as the ordering already is.
		expect(formErrors("#form/probe = now()")).toEqual([]);
		expect(formErrors("#form/dt != #form/probe")).toEqual([]);
		expect(formErrors("#form/probe = #form/probe")).toEqual([]);
		// Lowered, an equality meets the day-only rule an ordering already does.
		expect(codes(formErrors("#patient/date_opened = #form/probe"))).toEqual([
			"incompatible-values:day-only-on-device",
		]);
		expect(codes(formErrors("#patient/date_opened < #form/probe"))).toEqual([
			"incompatible-values:day-only-on-device",
		]);
		expect(formErrors("#form/probe = ''")).toEqual([]);
	});
	it("orders between's date-and-time bounds by the moments they name", () => {
		// 10:00 at +05:30 is 04:30Z, before 05:00Z, though its text sorts after.
		expect(
			filterErrors(
				between(seen, {
					lower: qualifiedLiteral("2026-01-02T10:00:00+05:30", "datetime"),
					upper: qualifiedLiteral("2026-01-02T05:00:00Z", "datetime"),
				}),
			),
		).toEqual([]);
		// 09:30 at +05:30 is 04:00Z, before the lower bound, though its text sorts after.
		expect(
			codes(
				filterErrors(
					between(seen, {
						lower: qualifiedLiteral("2026-01-02T04:30:00Z", "datetime"),
						upper: qualifiedLiteral("2026-01-02T09:30:00+05:30", "datetime"),
					}),
				),
			),
		).toEqual(["range-order"]);
	});
	it("refuses a date-and-time literal no spelling reads, where it is compared as a moment", () => {
		expect(formErrors("#form/dt < '2026-02-30T10:00:00'")).toMatchObject([
			{ code: "incompatible-values", reason: "unreadable-datetime" },
		]);
		expect(formErrors("#form/dt < '2026-01-02T10:00:00+05:30'")).toEqual([]);
		expect(
			codes(
				filterErrors(gt(seen, term(qualifiedLiteral("tomorrow", "datetime")))),
			),
		).toEqual(["incompatible-values:unreadable-datetime"]);
		expect(
			filterErrors(
				gt(seen, term(qualifiedLiteral("2026-01-02 10:00:00z", "datetime"))),
			),
		).toEqual([]);
	});
	it("admits a date-and-time literal with a four-digit year in any offset, wherever it is", () => {
		// The UTC moments of these fall in the years 10000 and -1; each is
		// printed in its own offset, keeping its own year.
		expect(formErrors("#form/dt < '9999-12-31T23:59:59-05:00'")).toEqual([]);
		expect(
			formErrors(
				"#form/dt > if(#form/n = 1, '0000-01-01T00:00:00+01:00', now())",
			),
		).toEqual([]);
		const late = term(
			qualifiedLiteral("9999-12-31T23:00:00-05:00", "datetime"),
		);
		expect(filterErrors(lt(seen, late))).toEqual([]);
		expect(filterErrors(lt(seen, coalesce(seen, late)))).toEqual([]);
		expect(filterErrors(isBlank(datetimeCoerce(late)))).toEqual([]);
		// Core adds an offset's hours and minutes to the clock, however large.
		expect(formErrors("#form/dt < '2026-01-03T04:30:00+24:00'")).toEqual([]);
		expect(
			filterErrors(
				lt(
					seen,
					coalesce(
						seen,
						term(qualifiedLiteral("2026-01-02T10:45:00+05:75", "datetime")),
					),
				),
			),
		).toEqual([]);
	});
	it("refuses a date-and-time literal without a four-digit year, naming what Nova reads", () => {
		const errors = filterErrors(
			lt(
				seen,
				coalesce(
					seen,
					term(qualifiedLiteral("10000-01-01T00:00:00Z", "datetime")),
				),
			),
		);
		expect(errors).toMatchObject([
			{
				code: "incompatible-values",
				reason: "unreadable-datetime",
				message:
					"This uses '10000-01-01T00:00:00Z', which Nova can't read as a date and time. You can write it like 2026-01-02T10:30:00Z, with a four-digit year and a day and time that exist.",
			},
		]);
	});
	it("types a form literal branch as a direct literal of its comparison", () => {
		// Ordered, a branch shaped as a date and time is one, and is folded.
		expect(
			formErrors("#form/dt < if(#form/n = 1, '2026-01-02T10:00Z', now())"),
		).toEqual([]);
		expect(
			formErrors("coalesce(#form/dt, '2030-01-01T09:00') > now()"),
		).toEqual([]);
		// Against a typed side, a date shape is a date, refused as directly.
		expect(
			codes(formErrors("#form/dt = if(#form/n = 1, now(), '2026-01-02')")),
		).toEqual(["incompatible-values:date-datetime"]);
		// Text that spells no moment reads as none.
		expect(
			codes(formErrors("#form/dt < if(#form/n = 1, 'nope', now())")),
		).toEqual(["incompatible-values:datetime-ordering"]);
		expect(
			codes(formErrors("#form/dt = if(#form/n = 1, 'nope', now())")),
		).toEqual(["incompatible-values:datetime-equality"]);
		expect(
			codes(
				formErrors("#form/dt < if(#form/n = 1, '2026-02-30T10:00', now())"),
			),
		).toEqual(["incompatible-values:unreadable-datetime"]);
		expect(
			codes(
				formErrors(
					"#form/dt < coalesce(#form/dt, '2026-01-02T10:00:00.1234Z')",
				),
			),
		).toEqual(["datetime-literal-precision:datetime-literal-precision"]);
		// A blank branch names no moment and reads as none.
		expect(formErrors("coalesce(#form/dt, '') < now()")).toEqual([]);
	});
	it("refuses a datetime-coerce of a literal that names no moment, where a device prints it as a value", () => {
		for (const value of [
			literal("2026-02-30"),
			dateLiteral("2026-02-30"),
			qualifiedLiteral("2026-01-02T25:00:00Z", "datetime"),
			qualifiedLiteral("10000-01-01T00:00:00Z", "datetime"),
		])
			expect(filterErrors(isBlank(datetimeCoerce(term(value))))).toMatchObject([
				{
					code: "incompatible-values",
					reason: "unreadable-datetime",
					path: ["left", "value"],
				},
			]);
		expect(
			codes(
				filterErrors(
					isBlank(
						datetimeCoerce(
							ifExpr(
								eq(term(prop("patient", "note")), term(literal("x"))),
								term(qualifiedLiteral("2026-01-02T25:00:00Z", "datetime")),
								now(),
							),
						),
					),
				),
			),
		).toEqual(["incompatible-values:unreadable-datetime"]);
		expect(
			filterErrors(isBlank(datetimeCoerce(term(dateLiteral("2026-01-02"))))),
		).toEqual([]);
		// The server works out a datetime-coerce on a search comparison itself.
		expect(
			slotOutcome(
				searchDoc(),
				PREDICATE,
				gte(seen, datetimeCoerce(term(dateLiteral("2026-02-30")))),
			).errors,
		).toEqual([]);
	});
	it("applies the device's rules to a value of a Search condition a device works out first", () => {
		const doc = searchDoc();
		const note = term(prop("patient", "note"));
		const chosen = (condition: Expression) =>
			eq(note, ifExpr(condition, term(literal("a")), term(literal("b"))));
		const unreadable = term(
			qualifiedLiteral("2026-02-30T10:00:00", "datetime"),
		);
		expect(
			slotOutcome(doc, PREDICATE, chosen(lt(seen, unreadable))).errors,
		).toMatchObject([
			{ reason: "unreadable-datetime", path: ["right", "if", "cond"] },
		]);
		expect(
			codes(
				slotOutcome(
					doc,
					PREDICATE,
					eq(
						note,
						formatDate(datetimeCoerce(term(dateLiteral("2026-02-30"))), "%Y"),
					),
				).errors,
			),
		).toEqual(["incompatible-values:unreadable-datetime"]);
		// A comparison the server makes itself, and one a device can print.
		expect(slotOutcome(doc, PREDICATE, lt(seen, unreadable)).errors).toEqual(
			[],
		);
		expect(
			slotOutcome(doc, PREDICATE, chosen(gte(seen, now()))).errors,
		).toEqual([]);
	});
	it("admits each rewrite a day-only refusal suggests", () => {
		// "You can wrap both sides in date() to compare days."
		expect(filterErrors(lt(dateCoerce(opened), dateCoerce(now())))).toEqual([]);
		expect(filterErrors(eq(dateCoerce(changed), dateCoerce(seen)))).toEqual([]);
		expect(formErrors("date(#patient/date_opened) = date(now())")).toEqual([]);
		expect(formErrors("date(#patient/last_modified) < date(#form/dt)")).toEqual(
			[],
		);
		// An ordering against a date turned into a date and time compares days.
		expect(filterErrors(gte(opened, day))).toEqual([]);
		for (const comparison of ["ordering", "equality"] as const)
			expect(
				dayOnlyRefusalCopy({ comparison, property: "date_opened" }).next,
			).toBe("You can wrap both sides in date() to compare days.");
	});
	it("refuses each comparison on its own, whatever a sibling holds", () => {
		expect(
			codes(
				formErrors(
					"#form/n < 'a:b' and #patient/date_opened < now() and #form/dt = if(#form/n = 1, 'nope', now())",
				),
			),
		).toEqual([
			"number-value",
			"incompatible-values:day-only-on-device",
			"incompatible-values:datetime-equality",
		]);
	});
});

describe("instance reads", () => {
	const opened = term(prop("patient", "date_opened"));
	const changed = term(prop("patient", "last_modified"));
	const found = () => readsContext(instanceReadsDoc(), calculate(reads.found));
	const close = () =>
		readsContext(instanceReadsDoc(), calculate(reads.closeProbe));
	const selected: Expression = { kind: "selected-cases", module: reads.batch };

	it("types a search's rows as the searched case type, whatever case type a property also names elsewhere", () => {
		// `district` is declared on both `patient` and `household`; the rows
		// of Find patient's search are patients.
		const district: Expression = {
			kind: "project",
			of: searchResults(),
			value: prop("patient", "district"),
		};
		expect(checkExpression(district, found()).errors).toEqual([]);
		expect(
			codes(
				checkExpression(
					{
						kind: "project",
						of: searchResults(),
						value: prop("household", "district"),
					},
					found(),
				).errors,
			),
		).toEqual(["property-scope"]);
	});

	it("refuses a result's opened day against a moment, and admits its last change against one", () => {
		const day = (expression: Expression) =>
			checkExpression(count(searchResults(expression)), found()).errors;
		expect(day(gte(opened, now()))).toMatchObject([
			{
				code: "incompatible-values",
				reason: "day-only-on-device",
				instant: { comparison: "ordering", property: "date_opened" },
			},
		]);
		expect(codes(day(eq(opened, now())))).toEqual([
			"incompatible-values:day-only-on-device",
		]);
		expect(day(gt(changed, now()))).toEqual([]);
		expect(day(gte(dateCoerce(opened), today()))).toEqual([]);
		// The same read as one value carries its day into the comparison.
		const projected: Expression = {
			kind: "project",
			of: searchResults(eq(term(prop("patient", "case_id")), literal("a"))),
			value: prop("patient", "date_opened"),
		};
		expect(
			codes(checkExpression(lt(projected, now()), found()).errors),
		).toEqual(["incompatible-values:day-only-on-device"]);
	});

	it("keeps a casedb row's system dates as days and a search's last change as text", () => {
		const casedb = (property: string): Expression => ({
			kind: "project",
			of: {
				kind: "cases",
				source: "casedb",
				where: [
					eq(
						{ kind: "term", term: { kind: "case-row-type" } },
						{ kind: "term", term: { kind: "case-type", caseType: "patient" } },
					),
				],
			},
			value: prop("patient", property),
		});
		expect(typeOf(casedb("last_modified"), found())?.held).toEqual({
			nodes: "date",
		});
		expect(
			typeOf(
				{
					kind: "project",
					of: searchResults(),
					value: prop("patient", "last_modified"),
				},
				found(),
			),
		).toEqual({
			data: { nodes: "datetime", cardinality: "many" },
			held: { nodes: "string" },
		});
	});

	it("refuses places in every menu, case list and display setting, beside the same read in a question", () => {
		const doc = instanceReadsDoc({ organization: true });
		const places: Expression = { kind: "locations", where: [] };
		const names: Expression = {
			kind: "project",
			of: places,
			value: { kind: "location-field", field: "name" },
		};
		const anyPlace = gt(count(places), literal(0));
		for (const slot of [
			{
				entity: "module",
				uuid: reads.households,
				slot: "module_display_condition",
			},
			{ entity: "module", uuid: reads.households, slot: "case_list_filter" },
			{
				entity: "module",
				uuid: reads.households,
				slot: "case_list_action_condition",
			},
			{
				entity: "form",
				uuid: reads.visit,
				slot: "form_display_condition",
			},
		] as const satisfies readonly ExpressionSlotRef[])
			for (const read of [anyPlace, names])
				expect(
					checkExpression(read, readsContext(doc, slot)).errors,
				).toMatchObject([
					{ code: "arm-unavailable", reason: "places-unavailable" },
				]);
		expect(
			checkExpression(anyPlace, readsContext(doc, calculate(reads.visitProbe)))
				.errors,
		).toEqual([]);
	});

	it("refuses a several-case form's chosen cases as one value, beside a count of them", () => {
		expect(
			checkExpression(eq(selected, literal("a")), close()).errors,
		).toMatchObject([{ code: "many-values", reason: "selected-cases" }]);
		expect(checkExpression(count(selected), close()).errors).toEqual([]);
	});

	it("refuses the chosen cases where the form doesn't work on several cases, and in a link", () => {
		expect(codes(checkExpression(count(selected), found()).errors)).toEqual([
			"datum-not-supplied:selected-cases",
		]);
		const doc = editDoc(instanceReadsDoc(), (doc) => {
			doc.forms[reads.close].formLinks = [
				{
					uuid: testUuid("instance-reads-close-link"),
					target: { type: "module", moduleUuid: reads.batch },
				},
			];
		});
		expect(
			codes(
				checkExpression(
					gt(count(selected), literal(1)),
					readsContext(doc, {
						entity: "form",
						uuid: reads.close,
						slot: "form_link_condition",
						member: { linkUuid: testUuid("instance-reads-close-link") },
					}),
				).errors,
			),
		).toEqual(["datum-not-supplied:selected-cases-carrier"]);
	});

	it("refuses wording that shows an answer in each language, beside the same wording as plain text", () => {
		const itext: Expression = {
			kind: "itext",
			unit: { field: reads.name, role: "field-label" },
		};
		const twoLanguages = (shows: boolean) => {
			const reference = { kind: "field-ref" as const, uuid: reads.choice };
			const labelled = editDoc(instanceReadsDoc(), (doc) => {
				const name = doc.fields[reads.name];
				if (name.kind !== "text")
					throw new Error("The name question is missing.");
				name.label = shows
					? { parts: [{ kind: "text", text: "Name for " }, reference] }
					: proseText("Name");
				doc.localization = {
					sourceLanguage: "eng",
					defaultLanguage: "eng",
					languageOrder: ["eng", "fra"],
					wireCodes: { eng: "en", fra: "fr" },
					translations: { fra: {} },
				};
			});
			const unit = translationUnitsById(labelled).get(
				itextUnitTranslationId({ field: reads.name, role: "field-label" }),
			);
			if (unit === undefined) throw new Error("The label's unit is missing.");
			const doc = editDoc(labelled, (doc) => {
				const translations = doc.localization?.translations.fra;
				if (translations === undefined) throw new Error("No French overlay.");
				translations[unit.id] = {
					value: shows
						? { parts: [{ kind: "text", text: "Nom pour " }, reference] }
						: proseText("Nom"),
					sourceFingerprint: unit.sourceFingerprint,
					origin: "human",
					review: "reviewed",
					translatedFrom: "eng",
				};
			});
			return checkExpression(
				itext,
				readsContext(doc, calculate(reads.greeting)),
			).errors;
		};
		expect(codes(twoLanguages(true))).toEqual([
			"arm-unavailable:itext-reference",
		]);
		expect(twoLanguages(false)).toEqual([]);
	});

	it("refuses wording a question no longer has, as a dangling identity", () => {
		expect(
			codes(
				checkExpression(
					{ kind: "itext", unit: { field: reads.name, role: "field-hint" } },
					readsContext(instanceReadsDoc(), calculate(reads.greeting)),
				).errors,
			),
		).toEqual(["unknown-form-field:itext-unit"]);
	});
});

describe("typing rule R2: the clock-keeping date", () => {
	const typeOfIn = (source: string) => {
		const doc = rulesDoc();
		const slot = fieldSlot(RULES.probe);
		const outcome = slotOutcome(
			doc,
			slot,
			parseFixtureExpression(doc, slot, source),
		);
		return { type: outcome.type, errors: outcome.errors };
	};
	it("types date() of instant text in form logic as a date and time Core holds as a Date", () => {
		// Core's `toDate` parses text with its clock and does not round it
		// (`FunctionUtils.java::toDate`), so the result keeps its time of day.
		expect(
			typeOfIn("date(format-date(#form/dt, '%Y-%m-%dT%H:%M:%S.%3%Z'))"),
		).toEqual({ type: { data: "datetime", held: "date" }, errors: [] });
		expect(
			typeOfIn(
				"date(format-date(if(#form/d = '' or #form/t = '', '', concat(#form/d, 'T', #form/t)), '%Y-%m-%dT%H:%M:%S.%3%Z'))",
			),
		).toEqual({ type: { data: "datetime", held: "date" }, errors: [] });
	});
	it("keeps date() of any other format, a preset among them, a date", () => {
		expect(typeOfIn("date(format-date(#form/dt, '%Y-%m-%d'))").type).toEqual({
			data: "date",
			held: "date",
		});
		const doc = rulesDoc();
		const preset = dateCoerce(formatDate(term(formField(RULES.dt)), "iso"));
		expect(slotOutcome(doc, fieldSlot(RULES.probe), preset).type).toEqual({
			data: "date",
			held: "date",
		});
	});
	it("leaves the record rule set's date() a date, since a record slot has datetime-coerce", () => {
		expect(
			resolve(dateCoerce(formatDate(now(), "%Y-%m-%dT%H:%M:%S.%3%Z"))).type,
		).toBe("date");
	});
});

// ── Pull request 10's reads: Search answers in the forms of a menu whose forms read the search,
// the case list's search text, and the session context fields. ──
describe("the reads a form and a menu make of the session and the search", () => {
	const errorsIn = (slot: ExpressionSlotRef, expression: Expression) => {
		const ctx = slotContext(readsDoc(), slot, new Map());
		if (ctx === undefined) throw new Error("The slot has no context.");
		return checkExpression(expression, ctx).errors;
	};
	const reasons = (errors: ReturnType<typeof errorsIn>) =>
		errors.map((error) => [error.code, error.reason]);

	describe("a Search answer", () => {
		const answer = term(input(READS_INPUT));
		it("is admitted in a question and a Connect setting of a form of a menu whose forms read the search", () => {
			expect(errorsIn(calculateOf(READS_HIDDEN), answer)).toEqual([]);
			expect(errorsIn(connectSlot, answer)).toEqual([]);
		});
		it("is refused in that form's link, which runs after the form closes", () => {
			expect(reasons(errorsIn(linkSlot, eq(answer, literal("a"))))).toEqual([
				["search-answer-unavailable", "form-link"],
			]);
		});
		it("is refused in a form whose menu's forms don't read the search, a child menu's included", () => {
			expect(
				reasons(errorsIn(calculateOf(OTHER_HIDDEN), term(input(OTHER_INPUT)))),
			).toEqual([["search-answer-unavailable", "not-forms-read-search"]]);
			expect(
				reasons(errorsIn(calculateOf(CHILD_HIDDEN), term(input(OTHER_INPUT)))),
			).toEqual([["search-answer-unavailable", "not-forms-read-search"]]);
		});
	});

	describe("the case list's search text", () => {
		const text = caseListSearchText();
		it("is admitted in a form that opens after exactly one case list, as text", () => {
			const doc = readsDoc("android");
			const ctx = slotContext(doc, calculateOf(OTHER_HIDDEN), new Map());
			if (ctx === undefined) throw new Error("The slot has no context.");
			const outcome = checkExpression(text, ctx);
			expect(outcome.errors).toEqual([]);
			expect(scalarDataType(typeOf(text, ctx)?.data)).toBe("text");
		});
		it("is reached where Web Apps is declared, so the card editor offers it disabled with the platform", () => {
			const ctx = slotContext(
				readsDoc("web-apps"),
				calculateOf(OTHER_HIDDEN),
				new Map(),
			);
			if (ctx === undefined) throw new Error("The slot has no context.");
			expect(caseListSearchTextReachable(ctx)).toBe(true);
			expect(caseListSearchTextOffered(ctx)).toBe(false);
			const [error] = checkExpression(text, ctx).errors;
			expect(error?.platform).toEqual({
				feature: "case-list-search-text",
				platform: "web-apps",
			});
		});
		it("is refused in a form that opens after no case list, or after two", () => {
			const none = errorsIn(calculateOf(SURVEY_HIDDEN), text);
			expect(reasons(none)).toEqual([
				["datum-not-supplied", "case-list-search-text"],
			]);
			expect(none[0]?.caseLists).toBe(0);
			const two = errorsIn(calculateOf(CHILD_HIDDEN), text);
			expect(reasons(two)).toEqual([
				["datum-not-supplied", "case-list-search-text"],
			]);
			expect(two[0]?.caseLists).toBe(2);
		});
		it("is refused in a record setting", () => {
			expect(
				reasons(
					errorsIn(
						{
							entity: "module",
							uuid: OTHER_MODULE,
							slot: "module_display_condition",
						},
						eq(text, literal("a")),
					),
				),
			).toEqual([["arm-unavailable", "case-list-search-text-slot"]]);
		});
	});

	describe("the session context fields", () => {
		const width = term(sessionContext("window_width"));
		it.each([
			["a question", calculateOf(READS_HIDDEN)],
			["a Connect setting", connectSlot],
			["a case operation", operationSlot],
			["a form link", linkSlot],
			["a case choice's filter", choiceSlot],
		] as const)("refuses the window width in %s", (_name, slot) => {
			expect(reasons(errorsIn(slot, gt(width, literal(0))))).toContainEqual([
				"arm-unavailable",
				"window-width-in-form",
			]);
		});
		it("admits the window width in a module's and a form's display condition", () => {
			expect(
				errorsIn(
					{
						entity: "module",
						uuid: OTHER_MODULE,
						slot: "module_display_condition",
					},
					gt(width, literal(0)),
				),
			).toEqual([]);
			expect(
				errorsIn(
					{ entity: "form", uuid: OTHER_FORM, slot: "form_display_condition" },
					gt(width, literal(0)),
				),
			).toEqual([]);
		});
		it("types drift and the window width as whole numbers and the others as text", () => {
			const doc = readsDoc();
			const ctx = slotContext(
				doc,
				{
					entity: "module",
					uuid: OTHER_MODULE,
					slot: "module_display_condition",
				},
				new Map(),
			);
			if (ctx === undefined) throw new Error("The slot has no context.");
			const typeOfField = (field: Parameters<typeof sessionContext>[0]) =>
				scalarDataType(typeOf(term(sessionContext(field)), ctx)?.data);
			expect(typeOfField("drift")).toBe("int");
			expect(typeOfField("window_width")).toBe("int");
			expect(typeOfField("applanguage")).toBe("text");
			expect(typeOfField("userid")).toBe("text");
		});
	});
});

// ── A call testing each case row of a list the device filters ────────
//
// Core evaluates a case list filter once per case, so a numeric call over the
// case's own value stands as part of that case's test wherever an operator
// reads it: the left of `=` and of every other operator a filter writes.

describe("a call in a case list filter the device evaluates", () => {
	const FILTER: ExpressionSlotRef = {
		entity: "module",
		uuid: RULES.module,
		slot: "case_list_filter",
	};
	const visits = term(prop("patient", "visits"));
	const absVisits: Expression = { kind: "call", fn: "abs", args: [visits] };
	const filterErrors = (expression: Expression) =>
		slotOutcome(rulesDoc(), FILTER, expression).errors;

	it.each([
		["=", eq(absVisits, term(literal(3)))],
		["in", isIn(absVisits, literal(3), literal(4))],
		[
			"between",
			between(absVisits, { lower: term(literal(1)), upper: term(literal(5)) }),
		],
		["is-blank", isBlank(absVisits)],
		["not is-blank", not(isBlank(absVisits))],
	])("holds the call as each case's test under %s", (_operator, expression) => {
		expect(codes(filterErrors(expression))).toEqual([]);
	});

	// A draw is held there as CommCare runs it: the wire prints the left side
	// in each arm and the device draws again in each, as the case store does
	// (`compilePredicate.ts::compileArmsReadingLeft`).
	it.each([
		[
			"between",
			between(
				{ kind: "call", fn: "random", args: [] },
				{ lower: term(literal(0.4)), upper: term(literal(0.6)) },
			),
		],
		[
			"in",
			isIn(
				{ kind: "call", fn: "uuid", args: [term(literal(1))] },
				literal("A"),
				literal("B"),
			),
		],
	] satisfies [string, Expression][])(
		"holds a draw as the left side of %s",
		(_operator, expression) => {
			expect(codes(filterErrors(expression))).toEqual([]);
		},
	);
});
