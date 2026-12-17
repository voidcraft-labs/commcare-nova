/**
 * The forms of a menu that opens on Search reading what the search found
 * (`targeted-inline-search-reads`).
 *
 * "Find patient" opens on Search and its forms read the search
 * (`formsReadSearch`, CommCare's inline search: HQ's query step stays in the
 * form's entry, `suite_xml/sections/entries.py`, so the form reads its
 * results at `instance('results:inline')`). Its "Check in" form counts the
 * patients the search found and reads the chosen patient's district from its
 * own search result, both behind the related-case exclusion HQ's own results
 * filter writes (`case_search/const.py::EXCLUDE_RELATED_CASES_FILTER`); its
 * after-submit link reads the same count in its condition, which the suite
 * evaluates on the form's entry, and whose otherwise is the menu, the shape
 * `lib/doc/formLinkSemanticsMap.ts::mapFormLinkSemantics` gives a stored
 * `postSubmit` beside a conditional link (L3). "Check in" also starts a hidden value from
 * the search answer (`#search/patient_name`), which a form of a module that
 * opens on its search reads from `search-input:results:inline`, and "Find
 * patient"'s list shows the same answer in a search-only calculated column. "Register
 * patient", the menu's case list registration form, opens only when the
 * search found nothing and starts its name from the search answer too.
 *
 * Fixed values: Core's evaluate opens a form with no search behind it, so
 * the hand-fixed value is the plain "Visit" form's answer; the reads of what
 * the search found, and of the search answer, run on every walk of the
 * document, and the readers' records hold the searched name.
 */

import { buildDoc, editDoc, f } from "@/lib/__tests__/docHelpers";
import { parseFormExpression } from "@/lib/commcare/xpath/expressionAst";
import {
	type BlueprintDoc,
	calculatedColumn,
	NEW_APP_SETTINGS,
	plainColumn,
	proseText,
	simpleSearchInputDef,
	type Uuid,
} from "@/lib/domain";
import { input, literal, term } from "@/lib/domain/expression";
import type {
	Expression,
	ExpressionSlotRef,
} from "@/lib/domain/expression/types";
import { caseListOf, targetedDocument, targetedUuid } from "../build";
import { answerHeld } from "./echo";

const ID = "targeted-inline-search-reads";
const uuid = (name: string) => targetedUuid(ID, name);

const FOUND =
	"instance('results:inline')/results/case[not(commcare_is_related_case = true())]";

/** `source` as the slot's parser binds it, or a refusal naming why it can't. */
function parsed(
	doc: BlueprintDoc,
	slot: ExpressionSlotRef,
	source: string,
): Expression {
	const result = parseFormExpression(source, {
		doc,
		slot,
		lookup: new Map(),
	});
	if (!result.ok || result.expression === undefined)
		throw new Error(
			`${ID} reads ${source}, which its slot does not bind: ${
				result.ok
					? "it is empty"
					: result.issues.map((issue) => issue.message).join(" ")
			}`,
		);
	return result.expression;
}

/** `doc` with the hidden value `field` calculated by `source`, as its slot's
 *  parser binds it over `doc`. */
function calculated(
	doc: BlueprintDoc,
	field: Uuid,
	source: string,
): BlueprintDoc {
	if (doc.fields[field]?.kind !== "hidden")
		throw new Error(`${ID} has no hidden value ${field}.`);
	const calculate = parsed(
		doc,
		{ entity: "field", uuid: field, slot: "calculate" },
		source,
	);
	return editDoc(doc, (doc) => {
		const held = doc.fields[field];
		if (held?.kind === "hidden") held.calculate = calculate;
	});
}

export function inlineSearchReads() {
	const module = uuid("module");
	const checkIn = uuid("check-in");
	const visit = uuid("visit");
	const found = uuid("found");
	const district = uuid("district");
	const link = uuid("found-link");
	const nameInput = uuid("name-input");
	const built = buildDoc({
		appId: ID,
		appName: "Patient search",
		// Forms that read the search run in Web Apps alone (`forms-read-search`).
		appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "web-apps" },
		caseTypes: [
			{
				name: "patient",
				properties: [
					{ name: "case_name", label: proseText("Name") },
					{ name: "district", label: proseText("District") },
				],
			},
		],
		modules: [
			{
				uuid: module,
				name: "Find patient",
				caseType: "patient",
				caseSearchConfig: { formsReadSearch: true },
				caseListRegistrationForm: { formUuid: uuid("register") },
				caseListConfig: caseListOf(
					[
						plainColumn(uuid("name-column"), "case_name", "Name"),
						// The list shows only what the search found, so a column over the
						// search answer is its search-only result calculation
						// (`canonicalSearchAnswerColumn`).
						{
							...calculatedColumn(
								uuid("searched-column"),
								"Searched for",
								term(literal("")),
							),
							searchResultCalculation: {
								expression: term(input(nameInput)),
								searchOnly: true,
							},
						},
					],
					{
						searchInputs: [
							simpleSearchInputDef(
								nameInput,
								"patient_name",
								"Name",
								"text",
								"case_name",
							),
						],
					},
				),
				forms: [
					{
						uuid: checkIn,
						name: "Check in",
						type: "followup",
						fields: [
							// Placeholders the parser's reads replace below.
							f({
								kind: "hidden",
								uuid: found,
								id: "found",
								calculate: term(literal(0)),
							}),
							f({
								kind: "hidden",
								uuid: district,
								id: "district",
								calculate: term(literal("")),
							}),
							f({
								kind: "hidden",
								uuid: uuid("searched"),
								id: "searched",
								default_value: term(input(nameInput)),
							}),
						],
						formLinks: [
							{
								uuid: link,
								condition: term(literal(true)),
								target: { type: "form", moduleUuid: module, formUuid: visit },
							},
						],
					},
					{
						uuid: visit,
						name: "Visit",
						type: "followup",
						fields: [
							f({
								kind: "text",
								uuid: uuid("note"),
								id: "note",
								label: proseText("Note"),
							}),
						],
					},
					{
						uuid: uuid("register"),
						name: "Register patient",
						type: "registration",
						fields: [
							f({
								kind: "text",
								uuid: uuid("name"),
								id: "case_name",
								label: proseText("Name"),
								caseWrite: { caseType: "patient", property: "case_name" },
								default_value: term(input(nameInput)),
							}),
						],
					},
				],
			},
		],
	});
	const counted = calculated(built, found, `count(${FOUND})`);
	const read = calculated(
		counted,
		district,
		`${FOUND}[@case_id = instance('commcaresession')/session/data/case_id]/district`,
	);
	const first = read.forms[checkIn]?.formLinks?.[0];
	if (first === undefined) throw new Error(`${ID} has no link from Check in.`);
	const condition = parsed(
		read,
		{
			entity: "form",
			uuid: checkIn,
			slot: "form_link_condition",
			member: { linkUuid: link },
		},
		`count(${FOUND}) > 1`,
	);
	const doc = editDoc(read, (doc) => {
		const checkInForm = doc.forms[checkIn];
		if (checkInForm?.formLinks === undefined)
			throw new Error(`${ID} has no Check in.`);
		checkInForm.formLinks[0] = { ...first, condition };
		checkInForm.otherwise = { kind: "destination", destination: "module" };
	});
	return targetedDocument({
		id: ID,
		rows: ["search-results-read", "no-matches-search-answer"],
		doc,
		expected: {
			intent: [
				answerHeld("note-held", visit, "/data/note", "seen", "A", {
					command: "m0-f1",
					caseId: "targeted-patient",
				}),
			],
		},
	});
}
