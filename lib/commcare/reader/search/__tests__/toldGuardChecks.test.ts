/**
 * Contract: a Search field's check whose message names Nova's guard sentence (alone, or after the
 * field's own message) is Nova's guard only where Nova's publish guards that field
 * (`index.ts::settleToldChecks`). Nova guards no field of a project search, whose answers CommCare
 * HQ sends as they are, and no field of a menu's own Search whose answer the search's query never
 * quotes. There CommCare runs the stored check whole (Web Apps refuses an answer it fails before
 * searching, `RemoteQuerySessionManager.validateUserAnswers`; Android runs no Search check), so
 * the reading holds the whole test as the field's rule with the whole message where Nova types
 * it, and otherwise names the check's own reason, as the same check whose message names no guard
 * reads.
 *
 * The failure it catches: the reading split the guard off by its sentence wherever a message
 * named it, the publish then printed the rule alone, and the reading stopped as `unrecognized`
 * at `schema:Assertion.test` (or `schema:CaseSearchProperty.validations` for the guard alone):
 * an app that runs in CommCare could not be brought in, with nothing said about why.
 */
import { describe, expect, it } from "vitest";
import { localizationWireFixture } from "@/lib/commcare/__tests__/localizationWireFixture";
import { targetWireIdentity } from "@/lib/commcare/wireIdentity";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import type { BlueprintDoc } from "@/lib/domain";
import { projectSearchOf } from "@/lib/domain/modules";
import { runValidation } from "../../../validator/runner";
import { exportedBody, inputFor } from "../../__tests__/novaExport";
import { readHqApp } from "../../index";

type JsonObject = Record<string, unknown>;

const PROMPTS = localizationWireFixture("prompts");
const OUTSIDE =
	"case-search/required-or-validation-test-outside-what-nova-types";
const GUARD = {
	en: "This search can't use both single and double quotation marks. Remove one kind and try again",
	es: "Quite las comillas.",
};
const OWN = {
	en: "Use lowercase letters only.",
	es: "Use solo letras minúsculas.",
};
const joined = {
	en: `${OWN.en} ${GUARD.en}`,
	es: `${OWN.es} ${GUARD.es}`,
};

function promptsOf(body: JsonObject): JsonObject[] {
	const config = (body.modules as JsonObject[])[0]?.search_config as JsonObject;
	return config.properties as JsonObject[];
}

/** `name`'s answer as Nova's Search checks read it. */
const answer = (name: string) =>
	`if(count(instance('search-input:results')/input/field) > 0, instance('search-input:results')/input/field[@name = '${name}'], '')`;
const field = (name: string) =>
	`instance('search-input:results')/input/field[@name = '${name}']`;
const pattern = (name: string) => `regex(${answer(name)}, '^[a-z]+$')`;
/** Nova's quote guard over `name`, as its publish joins it after a rule. */
const quoteGuard = (name: string) =>
	`not(count(${field(name)}) and contains(${field(name)}, "'") and contains(${field(name)}, '"'))`;
const longEnough = (name: string) => `string-length(${answer(name)}) > 3`;

/** The prompts fixture's export, its menu's Search sent to a project search where `project`. */
function body(project: boolean): JsonObject {
	const exported = exportedBody(PROMPTS);
	if (project)
		Object.assign(
			(exported.modules as JsonObject[])[0]?.search_config as JsonObject,
			// The fixture's own case filter counts cases, which a project search's request
			// can't carry.
			{ case_search_endpoint_id: 17, default_properties: [] },
		);
	return exported;
}

/** `body` with the prompt at `at` checked by `test` under `text`. */
function checked(
	exported: JsonObject,
	at: number,
	test: string,
	text: Readonly<Record<string, string>>,
): JsonObject {
	const prompt = promptsOf(exported)[at] as JsonObject;
	prompt.validations = [{ test, text: { ...text } }];
	return exported;
}

async function read(exported: JsonObject) {
	const outcome = readHqApp(await inputFor(exported));
	expect(outcome.defects).toEqual([]);
	return outcome;
}

async function findingsOf(exported: JsonObject) {
	const outcome = await read(exported);
	if (outcome.kind !== "account")
		throw new Error("The check read to a document, with no finding.");
	return outcome.findings.map((one) => [
		one.code,
		one.detail.name,
		one.detail.reason,
	]);
}

/** HQ's export of `doc`, a project search's endpoint as the reading bound it. */
function published(doc: BlueprintDoc): JsonObject {
	const searches = Object.values(doc.modules).flatMap((module) => {
		const search = projectSearchOf(module);
		return search === undefined
			? []
			: [{ searchUuid: search.searchUuid, endpointId: 17 }];
	});
	return exportedBody(doc, {
		expand: { identity: targetWireIdentity([], [], searches) },
	});
}

function inputNamed(doc: BlueprintDoc, name: string) {
	return Object.values(doc.modules)
		.flatMap((module) => module.caseListConfig?.searchInputs ?? [])
		.find((one) => one.name === name);
}

// Prompt 1 is `phone`, a simple field HQ matches by its own key, whose answer the menu's query
// never quotes; prompt 2 is `status`, whose condition the menu's query quotes, so Nova guards it
// there and nowhere on a project search.
describe.each([
	{ search: "a project search", project: true, at: 2, name: "status" },
	{ search: "a menu's own Search", project: false, at: 1, name: "phone" },
])(
	"a check naming Nova's guard on a field Nova doesn't guard, on $search",
	({ project, at, name }) => {
		const whole = `${pattern(name)} and ${quoteGuard(name)}`;

		it("names the quote clause's own reason, as the check with its own message does", async () => {
			const told = await findingsOf(checked(body(project), at, whole, joined));
			expect(told).toEqual([[OUTSIDE, name, "count"]]);
			// The same check whose message names no guard reads the same.
			expect(await findingsOf(checked(body(project), at, whole, OWN))).toEqual(
				told,
			);
			// So does Nova's guard alone, under its own sentence.
			expect(
				await findingsOf(checked(body(project), at, quoteGuard(name), GUARD)),
			).toEqual(told);
		});

		it("holds a check Nova types whole, with its whole message, and publishes it as stored", async () => {
			const test = `${pattern(name)} and ${longEnough(name)}`;
			const outcome = await read(checked(body(project), at, test, joined));
			if (outcome.kind !== "read")
				throw new Error(JSON.stringify(outcome.findings));
			const doc = outcome.draft.doc;
			expect(inputNamed(doc, name)).toMatchObject({
				validation: {
					rule: {
						kind: "and",
						clauses: [{ kind: "matches-pattern" }, { kind: "gt" }],
					},
					message: joined.en,
				},
			});
			expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
			const prompt = promptsOf(published(doc))[at] as JsonObject;
			expect(prompt.validations).toEqual([{ test, text: joined }]);
		});
	},
);

describe("a project search's pattern check as Nova publishes it", () => {
	it("reads back the same, beside the fixture's other conditions", async () => {
		const stored = checked(body(true), 2, pattern("status"), OWN);
		const outcome = await read(stored);
		if (outcome.kind !== "read")
			throw new Error(JSON.stringify(outcome.findings));
		const doc = outcome.draft.doc;
		expect(inputNamed(doc, "status")).toMatchObject({
			kind: "parameter",
			validation: {
				rule: { kind: "matches-pattern", pattern: "^[a-z]+$" },
				message: OWN.en,
			},
		});
		expect(inputNamed(doc, "phone")).toMatchObject({
			kind: "parameter",
			required: { when: { kind: "is-blank" } },
		});
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		const publish = published(doc);
		expect(promptsOf(publish)).toEqual(promptsOf(stored));
		const again = await read(publish);
		if (again.kind !== "read") throw new Error(JSON.stringify(again.findings));
		// The second reading mints its own identities; the field reads the same otherwise.
		const reread = inputNamed(again.draft.doc, "status");
		const uuid = reread?.uuid ?? "";
		expect(
			JSON.parse(
				JSON.stringify(inputNamed(doc, "status")).replaceAll(
					inputNamed(doc, "status")?.uuid ?? "",
					uuid,
				),
			),
		).toEqual(reread);
	});
});
