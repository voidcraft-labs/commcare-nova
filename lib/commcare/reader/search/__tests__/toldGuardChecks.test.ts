/**
 * Contract: a Search field's check whose message names a guard sentence of Nova's (alone, or after
 * the field's own message) is Nova's guard only where it is the guard Nova's publish joins to that
 * field: the stored test ends with that guard's clauses and the sentence is that guard's
 * (`index.ts::settleToldChecks`). Nova guards no field of a project search, whose answers CommCare
 * HQ sends as they are, and no field of a menu's own Search whose answer the search's query never
 * quotes. Wherever the message's word is not borne out, CommCare runs the stored check whole (Web
 * Apps refuses an answer it fails before searching, `RemoteQuerySessionManager.validateUserAnswers`;
 * Android submits even when the check fails), so the reading holds the field's rule where
 * Nova types them, the guard's clauses where the field has them, and the stored text, and otherwise
 * names the check's own reason, as the same check whose message names no guard reads.
 *
 * The failure it catches: the reading split the guard off by its sentence wherever a message
 * named one, the publish then printed another check, and the reading stopped as `unrecognized`
 * at `schema:Assertion.test` (or `schema:CaseSearchProperty.validations` for the guard alone, or
 * `schema:Assertion.text` where the stored text kept a space the split dropped): an app that runs
 * in CommCare could not be brought in, with nothing said about why.
 */
import { describe, expect, it, vi } from "vitest";
import { buildDoc, f } from "@/lib/__tests__/docHelpers";
import { recordDialectRoundTrip } from "@/lib/agent/authoring/recordRoundTrip";
import { localizationWireFixture } from "@/lib/commcare/__tests__/localizationWireFixture";
import {
	promptLookupNaming,
	searchPromptFixture,
} from "@/lib/commcare/__tests__/searchPromptFixture";
import { targetWireIdentity } from "@/lib/commcare/wireIdentity";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import {
	searchInputRemovalDependencies,
	searchInputUpdateMutation,
} from "@/lib/doc/searchInputMutations";
import type { BlueprintDoc } from "@/lib/domain";
import {
	plainColumn,
	projectSearchOf,
	simpleSearchInputDef,
} from "@/lib/domain/modules";
import { runValidation } from "../../../validator/runner";
import { exportedBody, inputFor } from "../../__tests__/novaExport";
import { patients, uuid } from "../../caseList/__tests__/fixtures";
import { closedCodes, readLists } from "../../caseList/__tests__/listReading";
import * as expressions from "../../expressions";
import { readHqApp } from "../../index";
import { sameXPathText } from "../../syntaxCompare";
import type { ReadRewrite } from "../../types";

type JsonObject = Record<string, unknown>;

const PROMPTS = localizationWireFixture("prompts");
const BAD_ARITY =
	"expressions-and-data/an-expression-core-cannot-evaluate-as-its-author-meant";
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
/** Another of Nova's guard sentences, alone: the whole-number guard's. */
const WHOLE_NUMBER = {
	en: "Enter a whole number",
	es: "Escriba un número entero.",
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
const digits = (name: string) => `regex(${answer(name)}, '^[0-9]+$')`;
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
	const outcome = readHqApp(
		await inputFor(exported, { recordDialect: recordDialectRoundTrip }),
	);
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

/** The pointer of the first check of the prompt at `at`. */
const checkAt = (at: number) =>
	`/modules/0/search_config/properties/${at}/validations`;

/** `stored` read to a document Nova's gate admits, with the reading's facts, whose publish reads
 *  back with field `name` the same, apart from the identity the second reading mints. */
async function readsBack(stored: JsonObject, name: string) {
	const outcome = await read(stored);
	if (outcome.kind !== "read")
		throw new Error(JSON.stringify(outcome.findings));
	const { doc, facts } = outcome.draft;
	expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	const again = await read(published(doc));
	if (again.kind !== "read") throw new Error(JSON.stringify(again.findings));
	// The second reading mints its own identities: each field's, matched by name.
	const inputs = (one: BlueprintDoc) =>
		Object.values(one.modules).flatMap(
			(module) => module.caseListConfig?.searchInputs ?? [],
		);
	let first = JSON.stringify(inputNamed(doc, name));
	for (const input of inputs(doc)) {
		const minted = inputNamed(again.draft.doc, input.name)?.uuid;
		if (minted !== undefined) first = first.replaceAll(input.uuid, minted);
	}
	expect(JSON.parse(first)).toEqual(inputNamed(again.draft.doc, name));
	return { doc, facts };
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

		it.each([
			{ test: whole, text: joined },
			{ test: whole, text: OWN },
			{ test: quoteGuard(name), text: GUARD },
		])("keeps the quote check under $text.en", async ({ test, text }) => {
			const { doc, facts } = await readsBack(
				checked(body(project), at, test, text),
				name,
			);
			const field = inputNamed(doc, name);
			const answer = {
				kind: "term",
				term: { kind: "input", searchInputUuid: field?.uuid },
			};
			const guard = {
				kind: "not",
				clause: {
					kind: "and",
					clauses: [
						{ kind: "count", via: answer },
						{ kind: "call", fn: "contains", args: [answer, {}] },
						{ kind: "call", fn: "contains", args: [answer, {}] },
					],
				},
			};
			expect(field).toMatchObject({
				validation: {
					rule:
						test === whole
							? { kind: "and", clauses: [{ kind: "matches-pattern" }, guard] }
							: guard,
					message: text.en,
				},
			});
			expect(promptsOf(published(doc))[at]?.validations).toEqual([
				{ test, text },
			]);
			expect(facts.rewrites.some((row) => row.pointer === checkAt(at))).toBe(
				false,
			);
		});

		it("keeps a numeric clause that only makes sense in the complete test", async () => {
			const test = `count(${field(name)}) and ${quoteGuard(name)}`;
			const { doc } = await readsBack(
				checked(body(project), at, test, joined),
				name,
			);
			expect(inputNamed(doc, name)).toMatchObject({
				validation: {
					rule: { kind: "and", clauses: [{ kind: "count" }, { kind: "not" }] },
					message: joined.en,
				},
			});
			expect(promptsOf(published(doc))[at]?.validations).toEqual([
				{ test, text: joined },
			]);
		});

		it("keeps Core's join and its message in the field's own rule", async () => {
			const test = "join(' ', 'a', 'b') = 'a b'";
			const { doc } = await readsBack(
				checked(body(project), at, test, OWN),
				name,
			);
			expect(inputNamed(doc, name)).toMatchObject({
				validation: {
					rule: { kind: "eq", left: { kind: "call", fn: "join" } },
					message: OWN.en,
				},
			});
			expect(promptsOf(published(doc))[at]?.validations).toEqual([
				{ test, text: OWN },
			]);
		});

		it("holds a check Nova types whole, with its whole message, and publishes it as stored", async () => {
			const test = `${pattern(name)} and ${longEnough(name)}`;
			const { doc } = await readsBack(
				checked(body(project), at, test, joined),
				name,
			);
			expect(inputNamed(doc, name)).toMatchObject({
				validation: {
					rule: {
						kind: "and",
						clauses: [{ kind: "matches-pattern" }, { kind: "gt" }],
					},
					message: joined.en,
				},
			});
			const prompt = promptsOf(published(doc))[at] as JsonObject;
			expect(prompt.validations).toEqual([{ test, text: joined }]);
		});

		it("holds a whole message with two spaces before the guard's sentence as stored, and records no dropped space", async () => {
			const test = `${pattern(name)} and ${longEnough(name)}`;
			const text = { ...joined, en: `${OWN.en}  ${GUARD.en}` };
			const { doc, facts } = await readsBack(
				checked(body(project), at, test, text),
				name,
			);
			expect(inputNamed(doc, name)).toMatchObject({
				validation: { message: text.en },
			});
			const prompt = promptsOf(published(doc))[at] as JsonObject;
			expect(prompt.validations).toEqual([{ test, text }]);
			// Workers read the stored text after the publish, so no record says otherwise.
			expect(
				facts.sameStateRewrites.filter(
					(record) => record.path === `${checkAt(at)}/0/text`,
				),
			).toEqual([]);
		});

		it("holds another guard's sentence alone over a test Nova types, as the field's own check", async () => {
			const test = digits(name);
			const { doc } = await readsBack(
				checked(body(project), at, test, WHOLE_NUMBER),
				name,
			);
			expect(inputNamed(doc, name)).toMatchObject({
				validation: {
					rule: { kind: "matches-pattern", pattern: "^[0-9]+$" },
					message: WHOLE_NUMBER.en,
				},
			});
			const prompt = promptsOf(published(doc))[at] as JsonObject;
			expect(prompt.validations).toEqual([{ test, text: WHOLE_NUMBER }]);
		});
	},
);

it("reports a lost query row once the complete Search check binds", async () => {
	const doc = patients([plainColumn(uuid(1), "case_name", "Name")], {
		searchInputs: [
			simpleSearchInputDef(uuid(2), "phone", "Phone", "text", "phone"),
		],
		search: {},
	});
	const stored = (prefix: string, rows: string[]) => {
		const test = `${prefix} and ${quoteGuard("phone")}`;
		const edited = checked(exportedBody(doc), 0, test, { en: joined.en });
		const config = (edited.modules as JsonObject[])[0]
			.search_config as JsonObject;
		config.default_properties = rows.map((defaultValue) => ({
			property: "_xpath_query",
			defaultValue,
		}));
		return edited;
	};
	// Either row prints on its own. Together the emitter simplifies the
	// request to match-none(), so it cannot reproduce the Village row.
	const none = "'match-none()'";
	const village = `"village = 'north'"`;
	const count = `count(${field("phone")})`;
	for (const row of [none, village])
		expect((await read(stored(count, [row]))).kind).toBe("read");
	expect(await findingsOf(stored(count, [none, village]))).toEqual([
		[
			"unrecognized",
			"schema:DefaultCaseSearchProperty.defaultValue",
			undefined,
		],
	]);
	// A refusal that still stands at this Search already accounts for it.
	expect(await findingsOf(stored("join() = ''", [none, village]))).toEqual([
		[BAD_ARITY, "phone", "parse:arity"],
	]);
});

it("visits provisional rewrites once and keeps replacements at the same pointers", async () => {
	const names = ["case_name", "phone", "notes"];
	const doc = patients([plainColumn(uuid(1), "case_name", "Name")], {
		searchInputs: names.map((name, index) =>
			simpleSearchInputDef(uuid(2 + index), name, name, "text", name),
		),
		search: {},
	});
	let visits = 0;
	const original = new Set<ReadRewrite>();
	const reading = await readLists(doc, {
		edit(app) {
			// Every bare read needs a rewrite. The first stays as read. Both
			// other fields rebind their whole checks after the provisional split.
			names.forEach((name, index) => {
				const test = `${field(name)} != 'x'`;
				if (index === 0) checked(app, index, test, { en: OWN.en });
				else
					checked(app, index, `${test} and ${quoteGuard(name)}`, {
						en: joined.en,
					});
			});
		},
		afterBinding(ctx) {
			ctx.facts.rewrites = ctx.facts.rewrites.map((row) => {
				if (row.key !== "schema:Assertion.test") return row;
				const observed = {
					...row,
					get pointer() {
						visits++;
						return row.pointer;
					},
				};
				original.add(observed);
				return observed;
			});
		},
	});
	expect(closedCodes(reading)).toEqual([]);
	expect(original.size).toBe(names.length);
	expect(visits).toBeLessThanOrEqual(names.length);
	const checks = reading.ctx.facts.rewrites.filter(
		(row) => row.key === "schema:Assertion.test",
	);
	expect(checks.map((row) => [row.id, row.pointer, original.has(row)])).toEqual(
		names.map((_, index) => [
			"empty-rows-guard",
			`${checkAt(index)}/0/test`,
			index === 0,
		]),
	);
});

it("keeps each custom Search check while binding their prefixes in a bounded number of passes", async () => {
	// Each alias makes the request quote the answer. A pattern is a valid
	// check alone. A sibling count is only a condition in the conjunction.
	// Both checks have their own wording, with no guard sentence to split.
	async function passes(size: number) {
		const fields = Array.from({ length: size }, (_, i) => ({
			name: `code_${i}`,
			property: `reference_${i}`,
			message: `Check reference ${i}.`,
		}));
		const doc = buildDoc({
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseListConfig: {
						columns: [plainColumn(uuid(1), "case_name", "Name")],
						searchInputs: fields.map(({ name, property }, i) =>
							simpleSearchInputDef(uuid(2 + i), name, name, "text", property),
						),
					},
					caseSearchConfig: {},
					forms: [
						{
							name: "Register",
							type: "registration",
							fields: [
								"case_name",
								...fields.map(({ property }) => property),
							].map((property) =>
								f({
									kind: "text",
									id: property,
									caseWrite: { caseType: "patient", property },
								}),
							),
						},
					],
				},
			],
		});
		const stored = exportedBody(doc);
		const checks = fields.map(({ name, message }, i) => {
			const prefix =
				i % 2 === 0 ? pattern(name) : `count(${field(fields[i - 1].name)})`;
			const test = `${prefix} and ${quoteGuard(name)}`;
			const text = { en: message };
			checked(stored, i, test, text);
			return [{ test, text }];
		});
		// The heading occupies an HQ row but is not an input.
		const prompts = promptsOf(stored);
		for (const prompt of prompts) prompt.group_key = "codes";
		prompts.unshift({
			name: "codes",
			label: { en: "Codes" },
			is_group: true,
			group_key: "codes",
		});
		// A pass builds the full property index even when asked to read
		// just one check. Count those passes without replacing the binder.
		const binder = vi.spyOn(expressions, "readExpressions");
		try {
			const outcome = await read(stored);
			if (outcome.kind !== "read")
				throw new Error(JSON.stringify(outcome.findings));
			const readDoc = outcome.draft.doc;
			const inputs =
				readDoc.modules[readDoc.moduleOrder[0]].caseListConfig?.searchInputs;
			expect(inputs).toMatchObject(
				fields.map(({ name, message }, i) => ({
					name,
					validation: {
						message,
						keepMessage: true,
						rule:
							i % 2 === 0
								? { kind: "matches-pattern" }
								: {
										kind: "and",
										clauses: [{ kind: "count" }, { kind: "not" }],
									},
					},
				})),
			);
			const [heading, ...publishedInputs] = promptsOf(published(readDoc));
			expect(heading).toMatchObject({ is_group: true, label: { en: "Codes" } });
			expect(publishedInputs.map((prompt) => prompt.validations)).toEqual(
				checks,
			);
			const passes = binder.mock.calls.length;
			if (size === 4) {
				// The heading precedes the fields. Replace one middle rule
				// with an unsupported one. Its finding belongs to that field
				// alone, even when its neighbors bind on different passes.
				const bad = fields[2];
				const test = `join() = '' and ${quoteGuard(bad.name)}`;
				expect(
					await findingsOf(checked(stored, 3, test, { en: bad.message })),
				).toEqual([[BAD_ARITY, bad.name, "parse:arity"]]);
			}
			return passes;
		} finally {
			binder.mockRestore();
		}
	}
	const small = await passes(4);
	expect(await passes(8)).toBeLessThanOrEqual(small);
});

// Prompt 2, `status`, on the menu's own Search: its condition quotes the answer, so Nova's publish
// joins the quote guard to its check. A check there is that guard as its message tells only where
// the stored test ends with the guard's clauses and the sentence is the guard's.
describe("a check naming a guard sentence on a field Nova guards", () => {
	const at = 2;
	const name = "status";
	const guarded = `${pattern(name)} and ${quoteGuard(name)}`;
	const ownTest = `${pattern(name)} and ${longEnough(name)}`;

	it.each([
		{ text: joined, message: OWN.en, keep: false },
		{ text: OWN, message: OWN.en, keep: true },
		{ text: WHOLE_NUMBER, message: WHOLE_NUMBER.en, keep: true },
	])(
		"keeps the sibling count and the guard together under $text.en",
		async ({ text, message, keep }) => {
			const test = `count(${field("phone")}) and ${quoteGuard(name)}`;
			const { doc, facts } = await readsBack(
				checked(body(false), at, test, text),
				name,
			);
			const input = inputNamed(doc, name);
			const phone = inputNamed(doc, "phone");
			const via = {
				kind: "term",
				term: { kind: "input", searchInputUuid: phone?.uuid },
			};
			expect(input).toMatchObject({
				validation: {
					rule: {
						kind: "and",
						clauses: [{ kind: "count", via }, { kind: "not" }],
					},
					message,
				},
			});
			if (keep) expect(input).toHaveProperty("validation.keepMessage", true);
			else expect(input).not.toHaveProperty("validation.keepMessage");
			expect(promptsOf(published(doc))[at]?.validations).toEqual([
				{ test, text },
			]);
			expect(facts.rewrites.some((row) => row.pointer === checkAt(at))).toBe(
				false,
			);
		},
	);

	it("keeps a join under its own message and publishes the guard once", async () => {
		const test = `join(' ', 'a', 'b') = 'a b' and ${quoteGuard(name)}`;
		const { doc } = await readsBack(
			checked(body(false), at, test, joined),
			name,
		);
		expect(inputNamed(doc, name)).toMatchObject({
			validation: {
				rule: { kind: "eq", left: { kind: "call", fn: "join" } },
				message: OWN.en,
			},
		});
		expect(promptsOf(published(doc))[at]?.validations).toEqual([
			{ test, text: joined },
		]);
	});

	it("reports one refusal if both readings fail", async () => {
		const test = `join() = '' and ${quoteGuard(name)}`;
		expect(await findingsOf(checked(body(false), at, test, joined))).toEqual([
			[BAD_ARITY, name, "parse:arity"],
		]);
	});

	it("keeps a lookalike check over another field and its own wording", async () => {
		const test = quoteGuard("phone");
		const { doc } = await readsBack(checked(body(false), at, test, OWN), name);
		expect(inputNamed(doc, name)).toMatchObject({
			validation: { rule: { kind: "not" }, message: OWN.en, keepMessage: true },
		});
		expect(promptsOf(published(doc))[at]?.validations).toEqual([
			{ test: `${test} and ${quoteGuard(name)}`, text: OWN },
		]);
	});

	it("reads Nova's own join as the field's rule and message, the guard Nova's", async () => {
		const { doc } = await readsBack(
			checked(body(false), at, guarded, joined),
			name,
		);
		const input = inputNamed(doc, name);
		expect(input).toMatchObject({
			validation: { rule: { kind: "matches-pattern" }, message: OWN.en },
		});
		expect(input).not.toHaveProperty("validation.keepMessage");
		expect(promptsOf(published(doc))[at]?.validations).toEqual([
			{ test: guarded, text: joined },
		]);
	});

	it.each([
		{
			check:
				"a rule of its own in place of the guard, under the guard's own sentence",
			test: ownTest,
			text: joined,
			validation: {
				rule: { kind: "and", clauses: [{}, { kind: "gt" }] },
				message: OWN.en,
			},
		},
		{
			check: "a rule of its own under another guard's sentence alone",
			test: digits(name),
			text: WHOLE_NUMBER,
			validation: {
				rule: { kind: "matches-pattern", pattern: "^[0-9]+$" },
				message: WHOLE_NUMBER.en,
				keepMessage: true,
			},
		},
	])(
		"holds $check whole, the guard joined at the first publish",
		async ({ test, text, validation }) => {
			const { doc, facts } = await readsBack(
				checked(body(false), at, test, text),
				name,
			);
			expect(inputNamed(doc, name)).toMatchObject({ validation });
			expect(promptsOf(published(doc))[at]?.validations).toEqual([
				{ test: `${test} and ${quoteGuard(name)}`, text },
			]);
			expect(
				facts.rewrites.filter((row) => row.id === "search-value-guards"),
			).toEqual([expect.objectContaining({ pointer: checkAt(at) })]);
		},
	);

	it("holds the guard under another guard's sentence after the field's own, as stored", async () => {
		const text = {
			en: `${OWN.en} ${WHOLE_NUMBER.en}`,
			es: `${OWN.es} ${WHOLE_NUMBER.es}`,
		};
		const { doc } = await readsBack(
			checked(body(false), at, guarded, text),
			name,
		);
		expect(inputNamed(doc, name)).toMatchObject({
			validation: {
				rule: { kind: "matches-pattern" },
				message: text.en,
				keepMessage: true,
			},
		});
		expect(promptsOf(published(doc))[at]?.validations).toEqual([
			{ test: guarded, text },
		]);
	});
});

it("drops each generated check when Search no longer quotes or converts the answer", async () => {
	const original = exportedBody(searchPromptFixture("prompt-guards"), {
		expand: { lookupNaming: promptLookupNaming },
	});
	const [guard] = promptsOf(original)[0].validations as {
		test: string;
		text: { en: string };
	}[];
	const message = "Use only digits.";
	const rule = digits("months");
	const test = `${rule} and ${guard.test}`;
	const text = { en: `${message} ${guard.text.en}` };
	const { doc } = await readsBack(checked(original, 0, test, text), "months");
	const months = inputNamed(doc, "months");
	if (months?.kind !== "advanced")
		throw new Error("Expected the Months calculation.");
	expect(months.validation).toMatchObject({
		rule: { kind: "matches-pattern", pattern: "^[0-9]+$" },
		message,
	});
	expect(promptsOf(published(doc))[0].validations).toEqual([{ test, text }]);
	// An alias still interpolates text into the predicate. Once the field
	// matches the property directly, neither generated check belongs.
	for (const name of ["months", "case_name"]) {
		const simple = simpleSearchInputDef(
			months.uuid,
			name,
			months.label,
			"text",
			"case_name",
			{ validation: months.validation },
		);
		const changed = mutationCommitVerdict(
			doc,
			[searchInputUpdateMutation(doc.moduleOrder[0], months, simple)],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!changed.ok) throw new Error(JSON.stringify(changed.findings));
		expect(promptsOf(published(changed.nextDoc))[0].validations).toEqual([
			name === "months"
				? {
						test: `${rule} and ${quoteGuard(name)}`,
						text: { en: `${message} ${GUARD.en}` },
					}
				: { test: digits(name), text: { en: message } },
		]);
	}
});

it.each([
	"string-length('a') and true()",
	"if(string-length('a'), true(), false())",
	"join('', '0', '2') + 1 = 3",
	"-join('', '0', '2') = -2",
])(
	"uses Core's scalar conversions within a Search assertion in %s",
	async (test) => {
		const { doc } = await readsBack(
			checked(body(false), 1, test, OWN),
			"phone",
		);
		expect(inputNamed(doc, "phone")).toMatchObject({
			validation: { message: OWN.en },
		});
	},
);

it("keeps an inactive inline answer in the request after placing the row and publishing", async () => {
	const source = exportedBody(
		patients([plainColumn(uuid(1), "case_name", "Name")], {
			searchInputs: [
				simpleSearchInputDef(uuid(2), "village", "Village", "text", "village"),
			],
			search: {},
		}),
	);
	const config = (app: JsonObject) =>
		(app.modules as JsonObject[])[0].search_config as JsonObject;
	const value = `if(false() and count(instance('search-input:results:inline')/input/field) > 0, "village = 'missing'", "village != 'missing'")`;
	const row = { property: "_xpath_query", defaultValue: value };
	config(source).default_properties = [row];
	const { doc } = await readsBack(source, "village");
	const condition =
		doc.modules[doc.moduleOrder[0]].caseListConfig?.searchCondition;
	expect(condition).toMatchObject({
		kind: "if",
		cond: {
			kind: "and",
			clauses: [
				{ kind: "match-none" },
				{
					left: {
						via: {
							term: {
								kind: "search-field-nodes",
								unavailable: { inline: "inline" },
							},
						},
					},
				},
			],
		},
	});
	const rows = config(published(doc)).default_properties as JsonObject[];
	expect(rows).toHaveLength(1);
	expect(rows[0].property).toBe("_xpath_query");
	expect(sameXPathText(String(rows[0].defaultValue), value)).toBe(true);
	// Only the second row tries to read an answer that this route lacks.
	config(source).default_properties = [
		row,
		{ ...row, defaultValue: value.replace("false()", "true()") },
	];
	const stopped = readHqApp(await inputFor(source), { claims: "full" });
	const code = "case-search/xpath-query-condition-nova-s-checker-refuses";
	expect(stopped.defects).toEqual([]);
	if (stopped.kind !== "account")
		throw new Error("The active query must stop.");
	expect(stopped.findings).toMatchObject([
		{ code, standing: "fix-in-hq", detail: { name: "_xpath_query" } },
	]);
	expect(
		[...stopped.claims.records()].filter(
			(record) => record.entry === code && record.key !== null,
		),
	).toEqual([
		{
			artifact: "app.json",
			where: "/modules/0/search_config/default_properties/1/property",
			key: "csql-key:_xpath_query",
			entry: code,
			standing: "fix-in-hq",
		},
	]);
});

it("retains a disabled check on an old inline Search but stops if it becomes reachable", async () => {
	const stale =
		"count(instance('search-input:results:inline')/input/field) > 0";
	const test = `if(false(), ${stale}, true())`;
	const { doc } = await readsBack(checked(body(false), 1, test, OWN), "phone");
	const phone = inputNamed(doc, "phone");
	const rule =
		phone && "validation" in phone ? phone.validation?.rule : undefined;
	if (rule?.kind !== "if")
		throw new Error("Missing condition on the phone check");
	expect(rule.then).toMatchObject({
		kind: "gt",
		left: {
			kind: "count",
			via: {
				kind: "term",
				term: {
					kind: "search-field-nodes",
					unavailable: { inline: "inline" },
				},
			},
		},
	});
	const source = published(doc);
	expect(promptsOf(source)[1].validations).toEqual([{ test, text: OWN }]);
	for (const guard of ["true()", `count(${field("phone")}) > 0`]) {
		expect(
			await findingsOf(
				checked(body(false), 1, test.replace("false()", guard), OWN),
			),
		).toEqual([
			[
				"case-search/required-or-validation-test-outside-what-nova-types",
				"phone",
				"search-answer-unavailable:unavailable-search-instance",
			],
		]);
	}
});

it.each(["'yes'", "join('', '0', '2')", `count(${field("phone")})`])(
	"keeps a stop when the entire Search test %s cannot return a Boolean",
	async (test) => {
		expect(await findingsOf(checked(body(false), 1, test, OWN))).toEqual([
			[BAD_ARITY, "phone", expect.stringContaining("record-position")],
		]);
	},
);

it.each([
	["search-input", "field", { legacySearchInstance: true }],
	["search-input:results", "*", { anyChild: true }],
	["search-input:results", "field", {}],
] as const)("checks answers through %s / %s", async (instance, step, flags) => {
	const path = `instance('${instance}')/input/${step}[@name != 'district']`;
	const test = `join(' ', ., 'district') = 'north district' and count(${path}) = 1`;
	const { doc } = await readsBack(checked(body(false), 1, test, OWN), "phone");
	expect(inputNamed(doc, "phone")).toMatchObject({
		validation: {
			rule: {
				kind: "and",
				clauses: [
					{ kind: "eq", left: { kind: "call", fn: "join" } },
					{
						kind: "eq",
						left: {
							kind: "count",
							via: {
								kind: "filtered-nodes",
								of: { term: { kind: "search-field-nodes", ...flags } },
								where: [
									{
										kind: "neq",
										left: { term: { detail: "search-field-name" } },
									},
								],
							},
						},
					},
				],
			},
		},
	});
});

it("binds sibling counts in both checks by identity and follows a renamed Search field", async () => {
	const source = (name: string) => `count(${field(name)}) > 0`;
	const wording = {
		en: "Please include a phone number.",
		es: "Incluya un número de teléfono.",
	};
	const stored = checked(body(true), 2, source("phone"), wording);
	promptsOf(stored)[2].required = { test: source("phone"), text: OWN };
	const { doc } = await readsBack(stored, "status");
	const module = doc.modules[doc.moduleOrder[0]];
	const config = module.caseListConfig;
	const phone = inputNamed(doc, "phone");
	const status = inputNamed(doc, "status");
	if (!config || phone?.kind !== "parameter" || !status)
		throw new Error("Expected the project Search fields.");
	const check = {
		kind: "gt",
		left: {
			kind: "count",
			via: {
				kind: "term",
				term: { kind: "input", searchInputUuid: phone.uuid },
			},
		},
	};
	expect(status).toMatchObject({
		required: { when: check, message: OWN.en },
		validation: { rule: check, message: wording.en },
	});
	expect(
		searchInputRemovalDependencies(config, module.caseSearchConfig, phone.uuid),
	).toEqual(
		expect.arrayContaining(
			["required", "validation"].map((slot) =>
				expect.objectContaining({
					kind: "search-field-condition",
					inputUuid: status.uuid,
					slot,
				}),
			),
		),
	);
	const verdict = mutationCommitVerdict(
		doc,
		[
			searchInputUpdateMutation(module.uuid, phone, {
				...phone,
				name: "contact",
			}),
		],
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
	const renamed = verdict.nextDoc;
	expect(inputNamed(renamed, "status")).toEqual(status);
	for (const [app, name] of [
		[doc, "phone"],
		[renamed, "contact"],
	] as const)
		expect(promptsOf(published(app))[2]).toMatchObject({
			required: { test: source(name), text: OWN },
			validations: [{ test: source(name), text: wording }],
		});
});

describe("a project search's pattern check as Nova publishes it", () => {
	it("reads back the same, beside the fixture's other conditions", async () => {
		const stored = checked(body(true), 2, pattern("status"), OWN);
		const { doc } = await readsBack(stored, "status");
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
		expect(promptsOf(published(doc))).toEqual(promptsOf(stored));
	});
});
