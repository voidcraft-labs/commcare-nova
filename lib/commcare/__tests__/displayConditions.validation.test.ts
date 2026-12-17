import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import { userFacingError } from "@/lib/doc/userFacingErrors";
import { blueprintDocSchema } from "@/lib/domain";
import {
	actingUser,
	ancestorPath,
	and,
	count,
	dateAdd,
	type Expression,
	eq,
	formField,
	gt,
	idOf,
	input,
	literal,
	match,
	matchAll,
	matchNone,
	prop,
	relationStep,
	selfPath,
	sessionUser,
	tableColumn,
	tableLookup,
	term,
	unowned,
} from "@/lib/domain/expression";
import type { LookupColumnId, LookupTableId } from "@/lib/domain/lookupIds";
import {
	lookupColumnIdSchema,
	lookupTableIdSchema,
} from "@/lib/domain/lookupIds";
import { proseText } from "@/lib/domain/prose";
import { parseLookupRevision } from "@/lib/lookup/schema";
import { runValidation } from "../validator/runner";

const TABLE = lookupTableIdSchema.parse("00000000-0000-7000-8000-000000000001");
const VALUE = lookupColumnIdSchema.parse(
		"10000000-0000-7000-8000-000000000001",
	),
	WHEN = lookupColumnIdSchema.parse("10000000-0000-7000-8000-000000000002");
const lookupContext = {
	kind: "available" as const,
	projectId: "p",
	projectRevision: parseLookupRevision("1"),
	definitions: [
		{
			id: TABLE,
			name: "Regions",
			tag: "regions",
			definitionRevision: parseLookupRevision("1"),
			columns: [
				{
					id: VALUE,
					wireName: "value",
					label: "Value",
					dataType: "text" as const,
				},
				{
					id: WHEN,
					wireName: "when",
					label: "When",
					dataType: "datetime" as const,
				},
			],
		},
	],
};
function admitted(doc: Parameters<typeof runValidation>[0]) {
	blueprintDocSchema.parse(toPersistableDoc(doc));
	expect(runValidation(doc, lookupContext)).toEqual([]);
}

function validateModule(
	condition: Expression,
	options: { readonly hiddenFromMenu?: true } = {},
) {
	return validateModuleFindings(condition, options).map((error) => error.code);
}

function validateModuleFindings(
	condition: Expression,
	options: { readonly hiddenFromMenu?: true } = {},
) {
	const doc = buildDoc({
		appName: "Display",
		modules: [
			{
				name: "Visits",
				forms: [
					{
						name: "Survey",
						type: "survey",
						fields: [f({ kind: "text", id: "answer" })],
					},
				],
			},
		],
	});
	const moduleUuid = doc.moduleOrder[0];
	admitted(doc);
	const edited = editDoc(doc, (doc) => {
		doc.modules[moduleUuid].displayCondition = condition;
		if (options.hiddenFromMenu) doc.modules[moduleUuid].hiddenFromMenu = true;
	});
	return runValidation(edited, lookupContext);
}

function validateForm(
	condition: Expression,
	formType: "followup" | "survey" = "followup",
) {
	return validateFormFindings(condition, formType).map((error) => error.code);
}

function validateFormFindings(
	condition: Expression,
	formType: "followup" | "survey" = "followup",
) {
	const doc = buildDoc({
		appName: "Display",
		modules: [
			{
				name: "Visits",
				caseType: "patient",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						name: "Visit",
						type: formType,
						fields: [f({ kind: "text", id: "answer" })],
					},
				],
			},
		],
		caseTypes: [
			{
				name: "household",
				properties: [{ name: "family_name", label: proseText("Family name") }],
			},
			{
				name: "patient",
				parent_type: "household",
				properties: [
					{ name: "status", label: proseText("Status") },
					{ name: "age", label: proseText("Age"), data_type: "int" },
					{
						name: "visited_on",
						label: proseText("Visited on"),
						data_type: "date",
					},
					{
						name: "visited_at",
						label: proseText("Visited at"),
						data_type: "datetime",
					},
				],
			},
		],
	});
	const moduleUuid = doc.moduleOrder[0];
	const formUuid = doc.formOrder[moduleUuid][0];
	admitted(doc);
	const edited = editDoc(doc, (doc) => {
		doc.forms[formUuid].displayCondition = condition;
	});
	return runValidation(edited, lookupContext);
}

const CASE_OPERATION_ONLY_CONDITIONS: readonly (readonly [
	string,
	Expression,
])[] = [
	[
		"form field",
		eq(
			formField(testUuid("11111111-1111-4111-8111-111111111111")),
			literal("value"),
		),
	],
	[
		"operation id",
		eq(
			idOf(testUuid("22222222-2222-4222-8222-222222222222")),
			literal("case-id"),
		),
	],
	["acting user", eq(actingUser(), literal("user-id"))],
	["unowned owner", eq(unowned(), literal("-"))],
];

describe("module display-condition validation", () => {
	it("allows user/session values and rejects case reads", () => {
		expect(
			validateModule(eq(sessionUser("user_type"), literal("supervisor"))),
		).toEqual([]);
		expect(
			validateModule(eq(prop("patient", "status"), literal("open"))),
		).toContain("MODULE_DISPLAY_CONDITION_CASE_DATA_UNAVAILABLE");
	});

	it("rejects Search answers", () => {
		expect(
			validateModule(eq(input(testUuid("name")), literal("Ada"))),
		).toContain("DISPLAY_CONDITION_SEARCH_INPUT_UNAVAILABLE");
		expect(validateModule(matchAll())).toEqual([]);
	});
});

describe("one value read from a query on a menu", () => {
	const rows: Expression = { kind: "table-rows", tableId: TABLE, where: [] };
	const devicePatients: Expression = {
		kind: "cases",
		source: "casedb",
		where: [],
	};
	const regionOf = (of: Expression): Expression => ({
		kind: "project",
		of,
		value: tableColumn(TABLE, VALUE),
	});

	it("refuses a table row's value in a menu condition, and admits the table's count", () => {
		expect(
			validateModuleFindings(eq(regionOf(rows), literal("North")))[0]?.message,
		).toContain("stops the whole menu");
		expect(validateModule(gt(count(rows), literal(0)))).toEqual([]);
	});

	it("refuses a device record's value in a form condition once a case is chosen", () => {
		const statusOf: Expression = {
			kind: "project",
			of: devicePatients,
			value: prop("patient", "status"),
		};
		expect(
			validateFormFindings(eq(statusOf, literal("open")))[0]?.message,
		).toContain("stops the whole menu");
		expect(validateForm(gt(count(devicePatients), literal(0)))).toEqual([]);
	});

	it("refuses a table row's value as a menu badge", () => {
		const doc = buildDoc({
			appName: "Display",
			modules: [
				{
					name: "Visits",
					forms: [
						{
							name: "Survey",
							type: "survey",
							fields: [f({ kind: "text", id: "answer" })],
						},
					],
				},
			],
		});
		const moduleUuid = doc.moduleOrder[0];
		admitted(doc);
		const valueBadge = editDoc(doc, (doc) => {
			doc.modules[moduleUuid].badge = {
				kind: "calculation",
				expression: regionOf(rows),
			};
		});
		expect(runValidation(valueBadge, lookupContext)[0]?.message).toContain(
			"stops the whole menu",
		);
		const countBadge = editDoc(valueBadge, (doc) => {
			doc.modules[moduleUuid].badge = {
				kind: "calculation",
				expression: count(rows),
			};
		});
		expect(runValidation(countBadge, lookupContext)).toEqual([]);
	});
});

describe("a display condition that spells off the menu", () => {
	const supervisor = eq(sessionUser("user_type"), literal("supervisor"));

	it("refuses never and never and x on a module, naming the flag", () => {
		for (const condition of [matchNone(), and(matchNone(), supervisor)]) {
			const findings = validateModuleFindings(condition);
			expect(findings.map((finding) => finding.code)).toEqual([
				"DISPLAY_CONDITION_USE_HIDDEN_FROM_MENU",
			]);
			expect(findings[0].message).toBe(
				'"Visits" has a display condition that starts with "never". To keep it off the menu, set hiddenFromMenu to true and keep the rest of the condition.',
			);
			expect(userFacingError(findings[0])).toBe(
				'"Visits" has a display condition that starts with "never". To keep it off the menu, turn off "Show on the menu" and keep the rest of the condition.',
			);
		}
	});

	it("refuses the same on a form", () => {
		expect(validateForm(and(matchNone(), supervisor))).toEqual([
			"DISPLAY_CONDITION_USE_HIDDEN_FROM_MENU",
		]);
	});

	it("admits never in any other position as an ordinary condition", () => {
		expect(validateModule(and(supervisor, matchNone()))).toEqual([]);
		expect(validateForm(and(supervisor, matchNone()))).toEqual([]);
	});

	it("admits a module off the menu with a condition for when it is back", () => {
		expect(validateModule(supervisor, { hiddenFromMenu: true })).toEqual([]);
	});
});

describe("case-operation-only display-condition values", () => {
	it.each(CASE_OPERATION_ONLY_CONDITIONS)(
		"rejects %s values on both modules and forms",
		(_label, condition) => {
			expect(validateModule(condition)).toContain(
				"MODULE_DISPLAY_CONDITION_TYPE_ERROR",
			);
			expect(validateForm(condition)).toContain(
				"FORM_DISPLAY_CONDITION_TYPE_ERROR",
			);
		},
	);
});

describe("form display-condition validation", () => {
	it("keeps a followup's selected-case condition when its module has a case list registration form", () => {
		const doc = buildDoc({
			caseTypes: [{ name: "patient", properties: [] }],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					caseSearchConfig: { formsReadSearch: true },
					caseListRegistrationForm: { formUuid: "dc-register-patient" },
					forms: [
						{
							uuid: "dc-register-patient",
							name: "Register patient",
							type: "registration",
							fields: [
								f({
									id: "patient_name",
									kind: "text",
									label: "Name",
									caseWrite: { caseType: "patient", property: "case_name" },
								}),
							],
						},
						{
							name: "Visit",
							type: "followup",
							displayCondition: eq(prop("patient", "status"), literal("open")),
							fields: [f({ id: "note", kind: "text", label: "Note" })],
						},
					],
				},
			],
		});
		admitted(doc);
	});

	it("allows a direct selected-case read in a case-first module", () => {
		expect(
			validateForm(eq(prop("patient", "status"), literal("open"))),
		).toEqual([]);
	});

	it("rejects case reads when the module is forms-first", () => {
		expect(
			validateForm(eq(prop("patient", "status"), literal("open")), "survey"),
		).toContain("FORM_DISPLAY_CONDITION_CASE_DATA_UNAVAILABLE");
	});

	it("admits related reads and counts once the module has chosen the case", () => {
		const parent = ancestorPath(relationStep("parent", "household"));
		expect(
			validateFormFindings(
				eq(prop("patient", "family_name", parent), literal("Smith")),
			).map((error) => [error.code, error.message]),
		).toEqual([]);
		expect(validateForm(gt(count(selfPath()), literal(0)))).toEqual([]);
	});

	it("refuses related reads and device queries before a case is chosen", () => {
		const parent = ancestorPath(relationStep("parent", "household"));
		expect(
			validateForm(
				eq(prop("patient", "family_name", parent), literal("Smith")),
				"survey",
			),
		).toContain("FORM_DISPLAY_CONDITION_CASE_DATA_UNAVAILABLE");
	});

	it("rejects non-portable on-device operators", () => {
		expect(
			validateForm(match(prop("patient", "status"), literal("open"), "fuzzy")),
		).toContain("DISPLAY_CONDITION_NOT_ON_DEVICE");
	});

	it("rejects date arithmetic that would discard a property's time", () => {
		const finding = validateFormFindings(
			eq(
				dateAdd(term(prop("patient", "visited_at")), "days", term(literal(1))),
				term(prop("patient", "visited_at")),
			),
		).find((error) => error.code === "DISPLAY_CONDITION_NOT_ON_DEVICE");
		expect(finding).toEqual(
			expect.objectContaining({
				details: expect.objectContaining({ reason: "datetime-base" }),
			}),
		);
	});

	it("allows fixed-duration arithmetic over a whole-date property", () => {
		expect(
			validateForm(
				eq(
					dateAdd(
						term(prop("patient", "visited_on")),
						"weeks",
						term(literal(1)),
					),
					term(prop("patient", "visited_on")),
				),
			),
		).toEqual([]);
	});

	it("accepts a table lookup as an on-device navigation condition", () => {
		const tableId = "00000000-0000-7000-8000-000000000001" as LookupTableId;
		const columnId = "10000000-0000-7000-8000-000000000001" as LookupColumnId;
		const findings = validateFormFindings(
			eq(tableLookup(tableId, columnId, matchAll()), literal("North")),
		);

		// The actual table/column definitions are provided to the complete gate.
		// Native lookup proof owns scalar first-row execution behavior.
		expect(findings).toEqual([]);
	});

	it("checks date arithmetic inside a lookup row's filter", () => {
		const tableId = "00000000-0000-7000-8000-000000000001" as LookupTableId;
		const resultColumnId =
			"10000000-0000-7000-8000-000000000001" as LookupColumnId;
		const datetimeColumnId =
			"10000000-0000-7000-8000-000000000002" as LookupColumnId;
		const condition = eq(
			tableLookup(
				tableId,
				resultColumnId,
				eq(
					dateAdd(
						term(tableColumn(tableId, datetimeColumnId)),
						"days",
						term(literal(1)),
					),
					term(tableColumn(tableId, datetimeColumnId)),
				),
			),
			literal("North"),
		);

		expect(
			validateFormFindings(condition, "followup").map((error) => error.code),
		).toContain("DISPLAY_CONDITION_NOT_ON_DEVICE");
	});

	it("reports type errors independently of context availability", () => {
		expect(
			validateForm(eq(prop("patient", "age"), literal("not a number"))),
		).toContain("FORM_DISPLAY_CONDITION_TYPE_ERROR");
	});
});
