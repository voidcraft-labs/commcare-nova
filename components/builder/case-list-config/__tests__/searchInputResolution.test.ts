import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig } from "@/lib/__tests__/docHelpers";
import { assertAdmittedDoc } from "@/lib/doc/__tests__/admittedDoc";
import {
	type AddressSearchInput,
	advancedSearchInputDef,
	type CaseType,
	type SearchAddressReceiver,
	type SearchInputDef,
	type SimpleSearchInputDef,
	searchForBlankRefusal,
	simpleSearchInputDef,
} from "@/lib/domain";
import {
	ancestorPath,
	anyRelationPath,
	checkExpression,
	eq,
	input,
	prop,
	relationStep,
	slotContext,
	subcasePath,
} from "@/lib/domain/expression";
import type { LookupColumnId, LookupTableId } from "@/lib/domain/lookupIds";
import { proseTemplateText, proseText } from "@/lib/domain/prose";
import {
	canSeedCustomConditionFaithfully,
	modeCandidate,
	recoverAnchoredProperty,
	resolveDestinationCaseType,
	resolveProperty,
	resolveRows,
	searchFieldBlankRefusal,
	searchFieldCandidateRefusal,
	searchInputDecls,
	seedCustomCondition,
	typeCandidate,
	withAddressPickerChange,
	withAddressReceiver,
	withSearchForBlankItCanCarry,
} from "../searchInputResolution";
import { admittedWorkspace, commitWorkspace } from "./admittedWorkspace";

const caseTypes: CaseType[] = [
	{
		name: "patient",
		parent_type: "household",
		properties: [
			{ name: "case_name", label: proseText("Name"), data_type: "text" },
			{ name: "dob", label: proseText("Birth date"), data_type: "date" },
		],
	},
	{
		name: "household",
		properties: [
			{ name: "region", label: proseText("Region"), data_type: "text" },
			{ name: "opened", label: proseText("Opened"), data_type: "date" },
		],
	},
];
function workspace(row: SimpleSearchInputDef) {
	const config = caseListConfig([{ field: "case_name", header: "Name" }]);
	config.searchInputs = [row];
	return admittedWorkspace(caseTypes, config, "patient");
}

describe("Search custom-condition conversion", () => {
	it.each([
		["exact", "text", "region"],
		["fuzzy", "text", "region"],
		["starts-with", "text", "region"],
		["phonetic", "text", "region"],
		["fuzzy-date", "date", "opened"],
	] as const)(
		"commits %s conversion with the parent binding and input envelope intact",
		(kind, type, property) => {
			const via = ancestorPath(relationStep("parent"));
			const row = simpleSearchInputDef(
				testUuid(`convert-${kind}`),
				"query",
				"Query",
				type,
				property,
				{ via, mode: { kind } },
			);
			const { doc, moduleUuid } = workspace(row);
			expect(canSeedCustomConditionFaithfully(row)).toBe(true);
			const predicate = seedCustomCondition(row, "patient");
			expect(predicate).toMatchObject({
				kind: "when-input-present",
				input: { kind: "input", searchInputUuid: row.uuid },
			});
			const advanced = advancedSearchInputDef(
				row.uuid,
				row.name,
				row.label,
				row.type,
				predicate,
			);
			const { uuid, ...searchInput } = advanced;
			const next = commitWorkspace(doc, [
				{ kind: "updateSearchInput", moduleUuid, uuid, searchInput },
			]);
			const saved = next.modules[moduleUuid].caseListConfig?.searchInputs[0];
			expect(saved).toEqual(advanced);
			if (predicate.kind !== "when-input-present")
				throw new Error("missing envelope");
			if (predicate.clause.kind === "eq")
				expect(predicate.clause.left).toMatchObject({
					kind: "term",
					term: { kind: "prop", caseType: "patient", property, via },
				});
			if (predicate.clause.kind === "match")
				expect(predicate.clause.property).toEqual({
					kind: "prop",
					caseType: "patient",
					property,
					via,
				});
			expect(predicate.clause.kind).toBe(kind === "exact" ? "eq" : "match");
			if (predicate.clause.kind === "match")
				expect(predicate.clause.mode).toBe(kind);
			expect(recoverAnchoredProperty(predicate)).toBeUndefined();
		},
	);
	it("commits a self-bound conversion and includes its own declaration in editor scope", () => {
		const row = simpleSearchInputDef(
			testUuid("self-query"),
			"by_name",
			"Client name",
			"text",
			"case_name",
		);
		const { doc, moduleUuid } = workspace(row);
		const predicate = seedCustomCondition(row, "patient");
		const { uuid, ...searchInput } = advancedSearchInputDef(
			row.uuid,
			row.name,
			row.label,
			row.type,
			predicate,
		);
		const next = commitWorkspace(doc, [
			{ kind: "updateSearchInput", moduleUuid, uuid, searchInput },
		]);
		const decls = searchInputDecls(
			next.modules[moduleUuid].caseListConfig?.searchInputs ?? [],
		);
		expect(decls).toEqual([
			{
				uuid: row.uuid,
				name: "by_name",
				label: "Client name",
				data_type: "text",
			},
		]);
		const context = slotContext(
			next,
			{
				entity: "module",
				uuid: moduleUuid,
				slot: "search_input_predicate",
				member: { searchInputUuid: row.uuid },
			},
			new Map(),
		);
		if (context === undefined)
			throw new Error("Missing saved search input context");
		expect(checkExpression(predicate, context).errors).toEqual([]);
		expect(
			checkExpression(
				eq(
					prop("patient", "case_name"),
					input(testUuid("missing-search-answer")),
				),
				context,
			).errors.length,
		).toBeGreaterThan(0);
		expect(recoverAnchoredProperty(predicate)).toBe("case_name");
	});
	it.each([undefined, { kind: "range" }] as const)(
		"requires a consequence review for date-range conversion (%j)",
		(mode) => {
			const row = simpleSearchInputDef(
				testUuid("range-query"),
				"dob",
				"Date range",
				"date-range",
				"dob",
				mode ? { mode } : {},
			);
			workspace(row);
			expect(canSeedCustomConditionFaithfully(row)).toBe(false);
		},
	);
	it("offers only referable answers when Search also matches a parent field", () => {
		const config = caseListConfig([{ field: "case_name", header: "Name" }]);
		const key = ancestorPath(relationStep("parent"));
		const local = simpleSearchInputDef(
			testUuid("local-parent-region"),
			"local_region",
			"Local region",
			"text",
			"region",
			{ via: key },
		);
		const native = simpleSearchInputDef(
			testUuid("native-parent-region"),
			"remote_region",
			"Remote region",
			"text",
			"region",
			{ via: key, matching: "project-space" },
		);
		config.searchInputs = [native, local];
		admittedWorkspace(caseTypes, config, "patient");
		expect(searchInputDecls(config.searchInputs)).toEqual([
			{
				uuid: local.uuid,
				name: local.name,
				label: local.label,
				data_type: "text",
			},
		]);
	});
	it("derives date and date-range runtime declarations from admitted widgets", () => {
		const config = caseListConfig([{ field: "case_name", header: "Name" }]);
		const date = simpleSearchInputDef(
			testUuid("date-query"),
			"by_date",
			"Date",
			"date",
			"dob",
		);
		const range = simpleSearchInputDef(
			testUuid("range-query"),
			"dob",
			"Range",
			"date-range",
			"dob",
		);
		config.searchInputs = [date, range];
		admittedWorkspace(caseTypes, config, "patient");
		expect(searchInputDecls(config.searchInputs)).toEqual([
			{ uuid: date.uuid, name: "by_date", label: "Date", data_type: "date" },
			{ uuid: range.uuid, name: "dob", label: "Range", data_type: "text" },
		]);
	});
});

// Recovery is a lower-level AST shape projection; this deliberately bare input
// predicate is not asserted to be an admissible app condition.
it("recovers a bare self-bound property's identity", () => {
	expect(
		recoverAnchoredProperty(
			eq(prop("patient", "case_name"), input(testUuid("bare-query"))),
		),
	).toBe("case_name");
});

describe("Search property resolution follows the admitted relationship", () => {
	const caseTypes: CaseType[] = [
		{
			name: "patient",
			parent_type: "household",
			properties: [
				{ name: "code", label: proseText("Patient code"), data_type: "text" },
			],
		},
		{
			name: "household",
			parent_type: "district",
			properties: [
				{ name: "code", label: proseText("Household code"), data_type: "text" },
			],
		},
		{
			name: "district",
			properties: [
				{ name: "code", label: proseText("District date"), data_type: "date" },
			],
		},
		{
			name: "visit",
			parent_type: "patient",
			properties: [
				{ name: "code", label: proseText("Visit date"), data_type: "date" },
			],
		},
	];
	it.each([
		[
			"grandparent",
			ancestorPath(relationStep("parent"), relationStep("parent")),
			"district",
		],
		["child", subcasePath("parent", "visit"), "visit"],
		["related child", anyRelationPath("parent", "visit"), "visit"],
		[
			"custom parent",
			ancestorPath(relationStep("referral", "district")),
			"district",
		],
	] as const)(
		"uses the %s property's actual type, not a same-name origin property",
		(_name, via, destination) => {
			const row = simpleSearchInputDef(
				testUuid(`resolve-${destination}`),
				"query",
				"Date",
				"date",
				"code",
				{ via },
			);
			const config = caseListConfig([{ field: "case_name", header: "Name" }]);
			config.searchInputs = [row];
			admittedWorkspace(caseTypes, config, "patient");
			expect(resolveProperty(caseTypes, row, "patient")).toEqual(
				caseTypes.find((c) => c.name === destination)?.properties[0],
			);
			expect(
				resolveRows([row], caseTypes, "patient", (label) =>
					label.parts
						.flatMap((p) => (p.kind === "text" ? [p.text] : []))
						.join(""),
				)[0].typeCouplingErrors,
			).toEqual([]);
		},
	);
});

it("leaves malformed or ambiguous walks unresolved instead of borrowing origin properties", () => {
	expect(
		resolveDestinationCaseType(
			caseTypes,
			ancestorPath(relationStep("parent", "patient")),
			"patient",
		),
	).toBeUndefined();
	expect(
		resolveDestinationCaseType(
			caseTypes,
			ancestorPath(relationStep("parent")),
			"household",
		),
	).toBeUndefined();
	const ambiguous = [
		...caseTypes,
		{ name: "visit", parent_type: "patient", properties: [] },
		{ name: "referral", parent_type: "patient", properties: [] },
	];
	expect(
		resolveDestinationCaseType(ambiguous, subcasePath("parent"), "patient"),
	).toBeUndefined();
	const row = simpleSearchInputDef(
		testUuid("invalid-walk"),
		"query",
		"Name",
		"text",
		"case_name",
		{ via: subcasePath("parent") },
	);
	expect(resolveProperty(ambiguous, row, "patient")).toBeUndefined();
	expect(
		resolveRows([row], ambiguous, "patient", proseTemplateText)[0]
			.propertyState,
	).toEqual({ kind: "dangling", destination: undefined });
});

// The Builder's type check agrees with the gate: a date range over text is
// refused under Nova's own matching and admitted under the project space's,
// which matches the answer its own way over any type.
it("holds a date range over text to the gate's verdict for each matching", () => {
	const range = (matching?: "project-space") =>
		simpleSearchInputDef(
			testUuid("range-name"),
			"case_name",
			"Name",
			"date-range",
			"case_name",
			{ mode: { kind: "range" }, ...(matching && { matching }) },
		);
	const errors = (row: SimpleSearchInputDef) =>
		resolveRows([row], caseTypes, "patient", proseTemplateText)[0]
			.typeCouplingErrors;
	expect(errors(range())).not.toEqual([]);
	expect(errors(range("project-space"))).toEqual([]);
	// Admitted by the gate with the project space's matching.
	workspace(range("project-space"));
});

// A custom condition keeps Also find blank (an advanced field may carry it),
// and picking a standard match turns it back into a simple field: the
// replacement keeps the search for blank only where the gate admits it.
describe("search for blank across a Match change", () => {
	const village = (slots: Parameters<typeof simpleSearchInputDef>[5]) =>
		simpleSearchInputDef(
			testUuid("blank-village"),
			"village",
			"Village",
			"text",
			"village",
			{ allowBlank: true, ...slots },
		);

	it("keeps it on an exact match of the field's own property", () => {
		const row = village({});
		expect(withSearchForBlankItCanCarry(row, [row])).toEqual({
			row,
			removed: false,
		});
	});

	it.each([
		["a similar-spelling match", village({ mode: { kind: "fuzzy" } })],
		[
			"another property than the field's name",
			simpleSearchInputDef(
				testUuid("blank-village"),
				"village",
				"Village",
				"text",
				"region",
				{ allowBlank: true },
			),
		],
	])("turns it off for %s, and says so", (_label, row) => {
		const { row: next, removed } = withSearchForBlankItCanCarry(row, [row]);
		expect(removed).toBe(true);
		expect(next.allowBlank).toBeUndefined();
		const { allowBlank: _dropped, ...rest } = row;
		expect(next).toEqual(rest);
	});

	// A hidden field sends a blank only where a shown picker's own box ticks it
	// and its choices draw again (`hiddenSearchFieldSendsBlank`); the Builder
	// sees the menu's pickers as the gate does.
	it("turns it off on a hidden choice field a picker ticks, which the gate refuses", () => {
		const picker = {
			kind: "address",
			type: "address",
			uuid: testUuid("blank-home"),
			name: "home",
			label: "Home",
			allowBlank: true,
		} as const;
		const row = simpleSearchInputDef(
			testUuid("blank-owner"),
			"owner_id",
			"Owner",
			"select",
			"owner_id",
			{
				options: OWNER_CHOICES,
				allowBlank: true,
				hidden: true,
				matching: "project-space",
				addressReceiver: {
					kind: "address-events",
					subscriptions: [
						{ before: "", event: { kind: "picker", source: picker.uuid } },
					],
					trailingSpace: "",
					parts: ["city"],
				},
			},
		);
		const { allowBlank: _dropped, ...rest } = row;
		expect(withSearchForBlankItCanCarry(row, [picker, row])).toEqual({
			row: rest,
			removed: true,
		});
	});
});

const OWNER_CHOICES = {
	kind: "lookup",
	tableId: "01890000-0000-7000-8000-000000000301" as LookupTableId,
	valueColumnId: "01890000-0000-7000-8000-000000000302" as LookupColumnId,
	labelColumnId: "01890000-0000-7000-8000-000000000303" as LookupColumnId,
} as const;

// Choosing an address picker for a hidden field lets the picker's own box
// tick the field's search for blank in Web Apps, which sends it only for a
// field whose choices draw again after each answer: a hidden text field's
// box never shows the tick. A choice field whose search can't carry a blank
// (the owner, matched by the project space) loses Also find blank in the same
// edit, and says so; any other field keeps it.
describe("filling a hidden field from an address picker", () => {
	const picker = {
		kind: "address",
		type: "address",
		uuid: testUuid("fill-home"),
		name: "home",
		label: "Home",
		allowBlank: true,
	} as const;
	const receiver: SearchAddressReceiver = {
		kind: "address",
		source: picker.uuid,
		parts: ["city"],
	};
	const hiddenRow = (name: string, matching?: "project-space") =>
		simpleSearchInputDef(testUuid(`fill-${name}`), name, name, "text", name, {
			allowBlank: true,
			hidden: true,
			...(matching !== undefined && { matching }),
		});
	const hiddenChoice = () =>
		simpleSearchInputDef(
			testUuid("fill-owner-choice"),
			"owner_id",
			"Owner",
			"select",
			"owner_id",
			{
				options: OWNER_CHOICES,
				allowBlank: true,
				hidden: true,
				matching: "project-space",
			},
		);

	it("turns Also find blank off where the field can't search for blank", () => {
		const row = hiddenChoice();
		// Nothing ticks the box yet, so the row stands as it is.
		expect(searchForBlankRefusal(row, [picker, row])).toBeUndefined();
		const { row: next, searchForBlankRemoved } = withAddressReceiver(
			row,
			receiver,
			[picker, row],
		);
		expect(searchForBlankRemoved).toBe(true);
		expect(next.allowBlank).toBeUndefined();
		expect(next.addressReceiver).toEqual(receiver);
		// The gate asks this of the row only while it searches for blank.
		if (next.kind !== "simple") throw new Error("The row stays simple.");
		expect(searchForBlankRefusal(next, [picker, next])).toBeDefined();
	});

	it.each([
		[
			"a hidden text owner, whose box never shows the tick",
			() => hiddenRow("owner_id", "project-space"),
		],
		["a hidden field that can search for blank", () => hiddenRow("village")],
	] as const)("keeps Also find blank on %s", (_, make) => {
		const row = make();
		const { row: next, searchForBlankRemoved } = withAddressReceiver(
			row,
			receiver,
			[picker, row],
		);
		expect(searchForBlankRemoved).toBe(false);
		expect(next).toEqual({ ...row, addressReceiver: receiver });
	});

	it("keeps Also find blank where the picker offers no box of its own", () => {
		const { allowBlank: _none, ...boxless } = picker;
		const row = hiddenChoice();
		const { row: next, searchForBlankRemoved } = withAddressReceiver(
			row,
			receiver,
			[boxless, row],
		);
		expect(searchForBlankRemoved).toBe(false);
		expect(next).toEqual({ ...row, addressReceiver: receiver });
	});
});

// Showing an address picker, or its blank checkbox, lets the box tick each
// hidden choice field that receives its address. A field whose search can't
// carry a blank then loses Also find blank in the same edit, which the
// confirmation names, so the picker's own toggles never make the gate refuse
// another field; every other field keeps it.
describe("showing an address picker's blank checkbox", () => {
	const picker: AddressSearchInput = {
		kind: "address",
		type: "address",
		uuid: testUuid("show-home"),
		name: "home",
		label: "Home",
	};
	const receiver: SearchAddressReceiver = {
		kind: "address",
		source: picker.uuid,
		parts: ["region"],
	};
	const hiddenOwner = (type: "text" | "select") =>
		type === "text"
			? simpleSearchInputDef(
					testUuid("show-owner-text"),
					"owner_id",
					"Owner",
					"text",
					"owner_id",
					{
						allowBlank: true,
						hidden: true,
						matching: "project-space",
						addressReceiver: receiver,
					},
				)
			: simpleSearchInputDef(
					testUuid("show-owner"),
					"owner_id",
					"Owner",
					"select",
					"owner_id",
					{
						options: OWNER_CHOICES,
						allowBlank: true,
						hidden: true,
						matching: "project-space",
						addressReceiver: receiver,
					},
				);
	const projectOwner = {
		kind: "parameter",
		uuid: testUuid("show-project-owner"),
		name: "owner_id",
		label: "Project owner",
		type: "select",
		options: OWNER_CHOICES,
		sendAnswer: true,
		allowBlank: true,
		hidden: true,
		addressReceiver: receiver,
	} as const satisfies SearchInputDef;
	const refusedAfter = (
		inputs: readonly SearchInputDef[],
		change: ReturnType<typeof withAddressPickerChange>,
	) => {
		const replaced = new Map<string, SearchInputDef>(
			[change.picker, ...change.turnedOff.map(({ row }) => row)].map((row) => [
				row.uuid,
				row,
			]),
		);
		const after = inputs.map((input) => replaced.get(input.uuid) ?? input);
		return after.flatMap((input) =>
			(input.kind === "simple" || input.kind === "parameter") &&
			input.allowBlank === true &&
			searchFieldBlankRefusal(input, after) !== undefined
				? [input.name]
				: [],
		);
	};

	it.each([
		[
			"shows its blank checkbox",
			{ ...picker, allowBlank: true as const },
			picker,
		],
		[
			"shows a picker that has the box",
			{ ...picker, allowBlank: true as const },
			{ ...picker, allowBlank: true as const, hidden: true as const },
		],
	])(
		"turns Also find blank off on a hidden choice owner when it %s",
		(_, next, before) => {
			const owner = hiddenOwner("select");
			const inputs = [before, owner, projectOwner];
			expect(refusedAfter(inputs, { picker: before, turnedOff: [] })).toEqual(
				[],
			);
			// Without the turned-off fields, the gate would refuse them.
			expect(refusedAfter(inputs, { picker: next, turnedOff: [] })).toEqual([
				"owner_id",
				"owner_id",
			]);
			const change = withAddressPickerChange(next, inputs);
			expect(change.picker).toEqual(next);
			const { allowBlank: _owner, ...ownerOff } = owner;
			const { allowBlank: _project, ...projectOff } = projectOwner;
			expect(change.turnedOff).toEqual([
				{ row: ownerOff, reason: searchForBlankRefusal(owner, [next, owner]) },
				{
					row: projectOff,
					reason: searchFieldBlankRefusal(projectOwner, [next, projectOwner]),
				},
			]);
			expect(refusedAfter(inputs, change)).toEqual([]);
		},
	);

	it("leaves a hidden text owner, whose box never shows the tick, as it is", () => {
		const owner = hiddenOwner("text");
		const next = { ...picker, allowBlank: true as const };
		expect(withAddressPickerChange(next, [picker, owner])).toEqual({
			picker: next,
			turnedOff: [],
		});
	});

	it("leaves every field as it is when the picker hides or drops its box", () => {
		const shown = { ...picker, allowBlank: true as const };
		const { allowBlank: _box, ...boxless } = shown;
		const owner = { ...hiddenOwner("select") };
		const { allowBlank: _owner, ...unticked } = owner;
		for (const next of [{ ...shown, hidden: true as const }, boxless])
			expect(
				withAddressPickerChange(next, [shown, unticked]).turnedOff,
			).toEqual([]);
	});
});

// The Field type and match pickers disable a choice exactly where the gate
// would refuse the row it makes: a widget over a property its type doesn't
// fit is offered under the project space's matching, which matches any
// type, and a field Web Apps hides keeps to what it can hide.
describe("the Field type and match pickers offer what the gate admits", () => {
	const text = (slots: Parameters<typeof simpleSearchInputDef>[5] = {}) =>
		simpleSearchInputDef(
			testUuid("picker-name"),
			"case_name",
			"Name",
			"text",
			"case_name",
			slots,
		);
	const gateRefuses = (row: SimpleSearchInputDef) => {
		const config = caseListConfig([{ field: "case_name", header: "Name" }]);
		config.searchInputs = [row];
		expect(() =>
			assertAdmittedDoc(
				buildDoc({
					caseTypes,
					modules: [
						{
							name: "Clients",
							caseType: "patient",
							caseListMenuItem: {},
							caseListConfig: config,
						},
					],
				}),
			),
		).toThrow();
	};

	it("offers a date range over text under the project space's matching alone", () => {
		expect(
			searchFieldCandidateRefusal(
				typeCandidate(text({ matching: "project-space" }), "date-range"),
				"text",
			),
		).toBeUndefined();
		workspace(
			simpleSearchInputDef(
				testUuid("picker-name"),
				"case_name",
				"Name",
				"date-range",
				"case_name",
				{ mode: { kind: "range" }, matching: "project-space" },
			),
		);
		expect(
			searchFieldCandidateRefusal(typeCandidate(text(), "date-range"), "text"),
		).toBe(
			"This works with this information through project space matching. Turn it on first.",
		);
		gateRefuses(
			simpleSearchInputDef(
				testUuid("picker-name"),
				"case_name",
				"Name",
				"date-range",
				"case_name",
				{ mode: { kind: "range" } },
			),
		);
	});

	it("keeps a hidden text field on the property of its own name, matched exactly", () => {
		const hidden = text({ hidden: true });
		workspace(hidden);
		expect(
			searchFieldCandidateRefusal(modeCandidate(hidden, "exact"), "text"),
		).toBeUndefined();
		const sentence =
			"A hidden text field can only search the property of its own name exactly. Change how it matches, or use a hidden value that a condition reads.";
		expect(
			searchFieldCandidateRefusal(modeCandidate(hidden, "starts-with"), "text"),
		).toBe(sentence);
		gateRefuses(text({ hidden: true, mode: { kind: "starts-with" } }));
	});

	it("offers a hidden matching field whose hint supplies another caption", () => {
		const hidden = text({ hidden: true, hint: "District details" });
		const exact = modeCandidate(hidden, "exact");
		expect(searchFieldCandidateRefusal(exact, "text", true)).toBeUndefined();
		expect(searchFieldCandidateRefusal(exact, "text", false)).toContain(
			"can't show a hint",
		);
		const inexact = modeCandidate(hidden, "starts-with");
		expect(searchFieldCandidateRefusal(inexact, "text", true)).toContain(
			"property of its own name exactly",
		);
	});
});
