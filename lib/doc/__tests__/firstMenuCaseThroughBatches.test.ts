/**
 * A form of a submenu that keeps its screen under a menu above is offered
 * its own menu after submit only while the forms listed above share no one
 * case (`menu-opens-with-first-menu-case`). A batch can turn that, and the
 * reducer then carries each such form's destination across the turn. What
 * is held here, through the commit gate: a batch planned one step at a time
 * lands on the document its steps reach one batch each, whichever step turns
 * the fact; a destination written where the form is not offered it is
 * refused, whether or not a turn follows; and a batch that leaves the fact
 * as it found it moves nothing a form held before it.
 */

import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { diffDocsToMutations } from "@/lib/doc/diffDocsToMutations";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import type { Mutation } from "@/lib/doc/types";
import {
	type BlueprintDoc,
	POST_SUBMIT_DESTINATIONS,
	type PostSubmitDestination,
	postSubmitDestinationChoices,
} from "@/lib/domain";
import { formCaseSelections } from "@/lib/domain/advancedEntryDatums";
import { firstMenuOpensOneCase } from "@/lib/domain/menuScreens";
import { proseText } from "@/lib/domain/prose";
import { assertAdmittedDoc } from "./admittedDoc";

const HOUSEHOLDS = testUuid("turn-households");
const MEMBERS = testUuid("turn-members");
const REPORTS = testUuid("turn-reports");
const REGISTER = testUuid("turn-register");
const VISIT = testUuid("turn-visit");
const CHECK = testUuid("turn-check");

const note = () => f({ kind: "text", id: "note", label: proseText("Note") });

/** A household menu that shows its forms on the app's first menu, where its
 *  registration keeps the forms listed there from sharing one case; a
 *  members submenu that keeps its own screen under it; and a survey menu. */
function app(): BlueprintDoc {
	const doc = editDoc(
		buildDoc({
			caseTypes: [
				{ name: "household", properties: [] },
				{ name: "member", properties: [] },
			],
			modules: [
				{
					uuid: "turn-households",
					name: "Households",
					caseType: "household",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							uuid: "turn-register",
							name: "Register household",
							type: "registration",
							fields: [
								f({
									kind: "text",
									id: "case_name",
									label: proseText("Name"),
									caseWrite: { caseType: "household", property: "case_name" },
								}),
							],
						},
						{
							uuid: "turn-visit",
							name: "Visit household",
							type: "followup",
							fields: [note()],
						},
						{
							uuid: "turn-close",
							name: "Close household",
							type: "followup",
							fields: [note()],
						},
					],
				},
				{
					uuid: "turn-members",
					name: "Members",
					caseType: "member",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							uuid: "turn-check",
							name: "Check member",
							type: "followup",
							fields: [note()],
						},
					],
				},
				{
					uuid: "turn-reports",
					name: "Reports",
					forms: [
						{
							uuid: "turn-weekly",
							name: "Weekly report",
							type: "survey",
							fields: [note()],
						},
					],
				},
			],
		}),
		(doc) => {
			doc.modules[MEMBERS].parentModuleUuid = HOUSEHOLDS;
			doc.modules[HOUSEHOLDS].formsInMenuAbove = true;
		},
	);
	assertAdmittedDoc(doc);
	return doc;
}

function commit(doc: BlueprintDoc, mutations: readonly Mutation[]) {
	return mutationCommitVerdict(doc, [...mutations], LOOKUP_CONTEXT_UNAVAILABLE);
}

function landed(doc: BlueprintDoc, mutations: readonly Mutation[]) {
	const verdict = commit(doc, mutations);
	if (!verdict.ok)
		throw new Error(
			`The gate refused ${mutations.map((mutation) => mutation.kind).join(", ")}.`,
		);
	return verdict.nextDoc;
}

const goTo = (destination: PostSubmitDestination): Mutation => ({
	kind: "updateForm",
	uuid: CHECK,
	patch: { postSubmit: destination },
});
const removeRegistration: Mutation = { kind: "removeForm", uuid: REGISTER };

describe("a batch that turns whether the forms listed above open one case", () => {
	it("starts from an app where the registration keeps the member form its own menu", () => {
		const doc = app();
		expect(firstMenuOpensOneCase(doc)).toBe(false);
		expect(postSubmitDestinationChoices(doc, CHECK)).toContain("module");
		const without = landed(doc, [removeRegistration]);
		expect(firstMenuOpensOneCase(without)).toBe(true);
		expect(postSubmitDestinationChoices(without, CHECK)).not.toContain(
			"module",
		);
	});

	it("moves a destination the batch wrote ahead of the turn, as its steps do one batch each", () => {
		const doc = app();
		const stepped = landed(landed(doc, [goTo("module")]), [removeRegistration]);
		expect(stepped.forms[CHECK]?.postSubmit).toBe("firstMenu");
		const together = landed(doc, [goTo("module"), removeRegistration]);
		expect(together).toEqual(stepped);
	});

	it("refuses a destination written after the turn that withholds it, as its steps do", () => {
		const doc = app();
		const turned = landed(doc, [removeRegistration]);
		expect(commit(turned, [goTo("module")]).ok).toBe(false);
		expect(commit(doc, [removeRegistration, goTo("module")]).ok).toBe(false);
	});

	it("moves a destination written between a turn and the turn back, from the fact it was written under", () => {
		const withRegistration = app();
		const doc = landed(withRegistration, [removeRegistration]);
		const there = diffDocsToMutations(doc, withRegistration);
		expect(firstMenuOpensOneCase(landed(doc, there))).toBe(false);
		const stepped = landed(landed(landed(doc, there), [goTo("module")]), [
			removeRegistration,
		]);
		expect(stepped.forms[CHECK]?.postSubmit).toBe("firstMenu");
		const together = landed(doc, [
			...there,
			goTo("module"),
			removeRegistration,
		]);
		expect(together).toEqual(stepped);
	});

	it("refuses a destination the form is offered neither as the batch found the app nor as it leaves it", () => {
		const doc = app();
		const turned = landed(doc, [removeRegistration]);
		const never = POST_SUBMIT_DESTINATIONS.filter(
			(destination) =>
				!postSubmitDestinationChoices(doc, CHECK).includes(destination) &&
				!postSubmitDestinationChoices(turned, CHECK).includes(destination),
		);
		expect(never.length).toBeGreaterThan(0);
		for (const destination of never) {
			expect(commit(doc, [goTo(destination), removeRegistration]).ok).toBe(
				false,
			);
			expect(commit(doc, [removeRegistration, goTo(destination)]).ok).toBe(
				false,
			);
		}
	});

	it("moves a destination the batch never wrote when the batch turns the fact", () => {
		const held = landed(app(), [goTo("module")]);
		const turned = landed(held, [removeRegistration]);
		expect(turned.forms[CHECK]?.postSubmit).toBe("firstMenu");
	});

	it("moves nothing in a batch that leaves the fact as it found it", () => {
		const held = landed(app(), [goTo("module")]);
		const there: Mutation = {
			kind: "moveForm",
			uuid: REGISTER,
			toModuleUuid: REPORTS,
			after: null,
		};
		const back: Mutation = {
			kind: "moveForm",
			uuid: REGISTER,
			toModuleUuid: HOUSEHOLDS,
			after: null,
		};
		const result = landed(held, [there, back]);
		expect(result.forms[CHECK]?.postSubmit).toBe("module");
		expect(result).toEqual(held);
	});

	it("moves a destination when a form's own choice of case turns what the first menu opens", () => {
		// With the registration gone the two forms above share the household
		// the menu chooses. Naming one form's choice apart splits them, and
		// handing it back to the menu's choice joins them again.
		const shared = landed(app(), [removeRegistration]);
		expect(firstMenuOpensOneCase(shared)).toBe(true);
		const [choice] = formCaseSelections(shared, VISIT);
		const apart = landed(shared, [
			{
				kind: "updateForm",
				uuid: VISIT,
				patch: {},
				entryChange: {
					operation: "edit-choice",
					uuid: choice.uuid,
					patch: { tag: "other_household" },
				},
			},
		]);
		expect(firstMenuOpensOneCase(apart)).toBe(false);
		const held = landed(apart, [goTo("module")]);
		const joined = landed(held, [
			{
				kind: "updateForm",
				uuid: VISIT,
				patch: {},
				entryChange: { operation: "use-menu-choices" },
			},
		]);
		expect(firstMenuOpensOneCase(joined)).toBe(true);
		expect(joined.forms[CHECK].postSubmit).toBe("firstMenu");
	});
});
