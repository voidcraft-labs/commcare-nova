import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { simpleArmNeedsXPathQueryEmission } from "@/lib/commcare/suite/case-search/simpleArmDerivation";
import {
	type SearchAddressReceiver,
	type SearchInputDef,
	type SearchInputMode,
	type SimpleSearchInputDef,
	searchForBlankRefusal,
	searchInputDefSchema,
	simpleSearchInputDef,
} from "@/lib/domain";
import { ancestorPath, relationStep } from "@/lib/domain/expression";
import type { LookupColumnId, LookupTableId } from "@/lib/domain/lookupIds";
import { proseText } from "@/lib/domain/prose";
import {
	admittedCaseListDoc,
	findings,
	withSearchInputs,
} from "./caseListRuleFixture";

const base = () =>
	admittedCaseListDoc({
		caseTypes: [
			{
				name: "patient",
				parent_type: "household",
				properties: [
					{ name: "day", label: proseText("Day"), data_type: "date" },
				],
			},
			{
				name: "household",
				properties: [
					{ name: "day", label: proseText("Day"), data_type: "date" },
				],
			},
		],
	});
describe("search range direct-match admission", () => {
	it.each([false, true])(
		"checks both range identity constraints with explicit mode %s",
		(explicit) => {
			for (const cross of [false, true])
				for (const renamed of [false, true]) {
					const prompt = simpleSearchInputDef(
						testUuid("p"),
						renamed ? "window" : "day",
						"Day",
						"date-range",
						"day",
						{
							...(explicit ? { mode: { kind: "range" } as const } : {}),
							...(cross ? { via: ancestorPath(relationStep("parent")) } : {}),
						},
					);
					const errors = findings(withSearchInputs(base(), [prompt]));
					expect(errors.map((error) => error.code)).toEqual(
						cross || renamed
							? ["CASE_LIST_SIMPLE_INPUT_VIA_INCOMPATIBLE_MODE"]
							: [],
					);
					if (errors.length)
						expect(errors[0].details).toMatchObject({
							inputUuid: prompt.uuid,
							nameDiverges: String(renamed),
							viaKind: cross ? "ancestor" : "absent",
						});
				}
		},
	);
	it.each([
		"exact",
		"fuzzy",
		"starts-with",
		"phonetic",
		"fuzzy-date",
	] satisfies SearchInputMode["kind"][])(
		"admits %s across a real parent link",
		(kind) => {
			const prompt = simpleSearchInputDef(
				testUuid("p"),
				"parent_name",
				"Parent name",
				"text",
				"case_name",
				{ mode: { kind }, via: ancestorPath(relationStep("parent")) },
			);
			expect(findings(withSearchInputs(base(), [prompt]))).toEqual([]);
		},
	);
});

// Searching for blank rides the bare prompt: the gate refuses a simple field
// with it exactly where the field is matched through `_xpath_query`, where the
// blank reads as part of the answer.
describe("search for blank admission", () => {
	it("refuses a search for blank exactly where the field leaves the bare prompt", () => {
		const types = ["text", "date", "date-range"] as const;
		const modes: (SearchInputMode | undefined)[] = [
			undefined,
			{ kind: "exact" },
			{ kind: "fuzzy" },
		];
		let refused = 0;
		let admitted = 0;
		for (const type of types)
			for (const mode of type === "date-range" ? [undefined] : modes)
				for (const projectSpace of [false, true])
					for (const cross of [false, true])
						for (const renamed of [false, true]) {
							const prompt = searchInputDefSchema.parse({
								uuid: testUuid("p"),
								kind: "simple",
								name: renamed ? "window" : "day",
								label: "Day",
								type,
								property: "day",
								allowBlank: true,
								...(type === "date-range"
									? { mode: { kind: "range" } }
									: mode !== undefined && { mode }),
								...(projectSpace && { matching: "project-space" }),
								...(cross && { via: ancestorPath(relationStep("parent")) }),
							}) as SimpleSearchInputDef;
							const blank = findings(withSearchInputs(base(), [prompt])).filter(
								(error) =>
									error.code ===
									"CASE_LIST_SEARCH_FOR_BLANK_NEEDS_OWN_PROPERTY",
							);
							const reason = searchForBlankRefusal(prompt, [prompt]);
							expect(blank.length, JSON.stringify(prompt)).toBe(
								reason === undefined ? 0 : 1,
							);
							if (reason === undefined) {
								admitted += 1;
								expect(simpleArmNeedsXPathQueryEmission(prompt)).toBe(false);
							} else {
								refused += 1;
								expect(blank[0]?.details).toMatchObject({
									inputUuid: prompt.uuid,
									reason,
								});
							}
						}
		expect(admitted).toBeGreaterThan(0);
		expect(refused).toBeGreaterThan(0);
	});

	// A field with the project space's matching rides the bare key HQ matches by
	// its own rule, the blank beside the answer included
	// (`case_search/utils.py::_apply_filter`), except the owner, beside which
	// HQ refuses a second value (`SearchCriteria._validate_multiple_terms`).
	it.each([
		["name", "case_name", true],
		["case_id", "case_id", true],
		["status", "status", true],
		["owner_id", "owner_id", false],
	] as const)(
		"with the project space's matching, a search for blank on %s is admitted: %s",
		(name, property, admitted) => {
			const prompt = simpleSearchInputDef(
				testUuid("p"),
				name,
				"Key",
				"text",
				property,
				{ allowBlank: true, matching: "project-space" },
			);
			const blank = findings(withSearchInputs(base(), [prompt])).filter(
				(error) =>
					error.code === "CASE_LIST_SEARCH_FOR_BLANK_NEEDS_OWN_PROPERTY",
			);
			expect(blank).toHaveLength(admitted ? 0 : 1);
			expect(searchForBlankRefusal(prompt, [prompt]) === undefined).toBe(
				admitted,
			);
		},
	);

	// A field Web Apps hides sends a blank only where a shown address picker's
	// own box ticks it (`query.js::toggleBlankSearch` ticks every field whose
	// receive topic is the picker's name) and the field draws again, which only
	// a field with choices does (`notifyFieldChange`): the request sends what
	// the drawn box shows (`getEncodedValue`). The Web Apps walk
	// `test_address_blank_reaches_a_hidden_owner_only_when_its_choices_redraw`
	// shows both: the text owner sends its value alone and HQ searches, the
	// choice owner sends `#,#` before it and HQ refuses the owner's second value.
	describe("on a hidden field an address picker fills", () => {
		const picker = {
			kind: "address",
			type: "address",
			uuid: testUuid("home"),
			name: "home",
			label: "Home",
			allowBlank: true,
		} as const;
		const choices = {
			kind: "lookup",
			tableId: "01890000-0000-7000-8000-000000000301" as LookupTableId,
			valueColumnId: "01890000-0000-7000-8000-000000000302" as LookupColumnId,
			labelColumnId: "01890000-0000-7000-8000-000000000303" as LookupColumnId,
		} as const;
		const owner = (
			addressReceiver: SimpleSearchInputDef["addressReceiver"],
			widget: "text" | "select",
		): SimpleSearchInputDef => {
			const slots = {
				allowBlank: true,
				hidden: true,
				matching: "project-space",
				...(addressReceiver !== undefined && { addressReceiver }),
			} as const;
			return widget === "text"
				? simpleSearchInputDef(
						testUuid("owner"),
						"owner_id",
						"Owner",
						"text",
						"owner_id",
						slots,
					)
				: simpleSearchInputDef(
						testUuid("owner"),
						"owner_id",
						"Owner",
						"select",
						"owner_id",
						{ ...slots, options: choices },
					);
		};
		const blankFindings = (
			field: SimpleSearchInputDef,
			inputs: readonly SearchInputDef[] = [picker, field],
		) =>
			findings(withSearchInputs(base(), [...inputs])).filter(
				(error) =>
					error.code === "CASE_LIST_SEARCH_FOR_BLANK_NEEDS_OWN_PROPERTY",
			);
		const agree = (
			field: SimpleSearchInputDef,
			inputs: readonly SearchInputDef[] = [picker, field],
		) => {
			const reason = searchForBlankRefusal(field, inputs);
			expect(blankFindings(field, inputs)).toEqual(
				reason === undefined
					? []
					: [
							expect.objectContaining({
								details: expect.objectContaining({ reason }),
							}),
						],
			);
			return reason;
		};

		const receivers: [string, SearchAddressReceiver][] = [
			["its parts", { kind: "address", source: picker.uuid, parts: ["city"] }],
			[
				"a part it clears",
				{ kind: "address-clear", source: picker.uuid, component: "landmark" },
			],
			[
				"its events",
				{
					kind: "address-events",
					subscriptions: [
						{ before: "", event: { kind: "picker", source: picker.uuid } },
					],
					trailingSpace: "",
					parts: ["city"],
				},
			],
		];
		// A part a picker clears fills a text field alone (the domain holds no
		// choice field that receives one).
		it.each(
			receivers.filter(([, receiver]) => receiver.kind !== "address-clear"),
		)(
			"refuses a choice owner that cannot carry the blank when it receives %s",
			(_, receiver) => {
				expect(agree(owner(receiver, "select"))).toBeDefined();
			},
		);
		it.each(receivers)(
			"admits a text owner, whose box never shows the tick, when it receives %s",
			(_, receiver) => {
				expect(agree(owner(receiver, "text"))).toBeUndefined();
			},
		);

		it("admits it on a hidden field nothing ticks", () => {
			expect(agree(owner(undefined, "select"))).toBeUndefined();
		});

		it("admits it where the picker offers no box a worker can tick", () => {
			const receiver = receivers[0][1];
			const { allowBlank: _none, ...boxless } = picker;
			const hiddenPicker = { ...picker, hidden: true } as const;
			for (const source of [boxless, hiddenPicker]) {
				const field = owner(receiver, "select");
				expect(agree(field, [source, field])).toBeUndefined();
			}
		});
	});

	it("refuses a search for blank on case information stored as an attribute, matched by Nova's own rule", () => {
		const prompt = simpleSearchInputDef(
			testUuid("p"),
			"status",
			"Status",
			"text",
			"status",
			{ allowBlank: true },
		);
		expect(searchForBlankRefusal(prompt, [prompt])).toBeDefined();
	});
});
