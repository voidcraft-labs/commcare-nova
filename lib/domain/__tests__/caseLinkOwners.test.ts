import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	appCaseRelationCatalog,
	caseRelationsForReadBack,
} from "../appCaseRelations";
import { literal, term } from "../expression/builders";
import { implicitFormSelectionId } from "../formEntryCases";
import { chosen, chosenCaseDoc } from "./chosenCaseFixture";

const referral = {
	identifier: "referral",
	targetType: "village",
	relationship: "child",
} as const;

it.each([
	["lookup with a property", true],
	["guard with a property", false],
	["lookup with an implicit type", false],
	["index only", true],
] as const)(
	"follows one selected ID from the own update to a later explicit choice after %s",
	(shape, staysHousehold) => {
		const doc = chosenCaseDoc();
		const form = chosen.memberForm;
		const entry = testUuid("household-route");
		const selection = implicitFormSelectionId(form, chosen.members);
		doc.forms[entry] = {
			uuid: entry,
			id: "household_route",
			name: "Visit a household",
			type: "followup",
			shadowOf: {
				form,
				selections: [
					{
						kind: "replace",
						selection,
						caseType: "household",
						source: { kind: "choose", module: chosen.households },
					},
				],
			},
		};
		doc.formOrder[chosen.members].push(entry);
		doc.fieldOrder[entry] = [];
		const target = {
			kind: "expression" as const,
			expr: term(literal("village-1")),
		};
		doc.forms[form].caseOperations = [
			{
				uuid: testUuid("save-visit"),
				id: "save",
				action: "own",
				placement: {
					kind: "save-to-case",
					path: ["nova_operations", "save"],
					...(shape === "index only" && { noImplicitUpdate: true as const }),
				},
				...((shape === "lookup with a property" ||
					shape === "guard with a property") && {
					writes: [{ property: "note", value: term(literal("visited")) }],
				}),
				links: [
					{
						...referral,
						identifier: "visited",
						target,
						...(shape !== "guard with a property" && {
							nativeIndex: "lookup" as const,
						}),
					},
				],
			},
			{
				uuid: testUuid("save-referral"),
				id: "refer",
				action: "update",
				caseType: "member",
				target: {
					kind: "expression",
					expr: term({
						kind: "session-datum",
						datum: { kind: "form-selection", selection },
					}),
				},
				placement: {
					kind: "save-to-case",
					path: ["nova_operations", "refer"],
					directSelectionId: true,
					noImplicitUpdate: true,
				},
				links: [{ ...referral, target, nativeIndex: "lookup" }],
			},
		];
		const graph = appCaseRelationCatalog(doc);
		expect(graph.edges("member", "referral")).toEqual([referral]);
		expect(graph.edges("household", "referral")).toEqual(
			staysHousehold ? [referral] : [],
		);

		// Only a declaration the saved form itself cannot supply should
		// survive if the link disappears in CommCare HQ.
		const household = doc.caseTypes?.find((type) => type.name === "household");
		if (!household) throw new Error("Missing the household declaration.");
		household.relations = [referral];
		expect(
			caseRelationsForReadBack(doc).edges("household", "referral"),
		).toEqual(staysHousehold ? [] : [referral]);
	},
);
