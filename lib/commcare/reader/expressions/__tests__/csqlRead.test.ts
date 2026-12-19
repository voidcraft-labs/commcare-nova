/**
 * A search filter row read back through its CSQL. The contract: a row is held
 * only where the production CSQL emitter writes it back, its whole wrapper
 * (exact) or the same CSQL and device values with Nova's guards around them
 * (guards), and every row it cannot hold claims the entry its shape names.
 * The failures this catches: HQ's documented quoted-answer row, in either
 * quote mark, not held at the guards level; HQ's server-side `today()` left
 * unrecognized; Nova's own lists, fixed and calculated, and its presence
 * cascade not read back as the tree that wrote them; a system date compared
 * with a date held, or left unrecognized, where Nova can't evaluate it; a
 * text property ordered claimed as anything but the record rule set's
 * wider vocabulary; a property name built at run time held; an
 * unparenthesized later argument held; a count of subcases bounded by a
 * Search field's answer, whose zero the row writes bare, or a test of the
 * case's own type, not read back as the tree that wrote it; and a related
 * case's id compared through a step other than `parent`, which HQ's
 * flag-free spelling writes with no case type, read back untyped, which the
 * checker refuses on Nova's own export; and a selection of several values,
 * a selection of a Search field's answer (`selected-any`, `selected-all`), a
 * membership and a list of values (`unwrap-list`) in Nova's own export not
 * read back as the canonical tree of the condition that wrote them, or read
 * with a finding.
 */
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import { lookupTableDefinition } from "@/lib/__tests__/lookupFixtures";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import {
	hydratePersistedBlueprint,
	toPersistableDoc,
} from "@/lib/doc/fieldParent";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { blueprintDocSchema } from "@/lib/domain/blueprint";
import {
	and,
	datetimeLiteral,
	eq,
	ifExpr,
	input,
	literal,
	matchesPattern,
	neq,
	or,
	prop,
	sessionContext,
	term,
	whenInput,
} from "@/lib/domain/expression/builders";
import { slotContext } from "@/lib/domain/expression/context";
import { checkExpression } from "@/lib/domain/expression/typeChecker";
import type { Expression } from "@/lib/domain/expression/types";
import {
	lookupColumnIdSchema,
	lookupTableIdSchema,
} from "@/lib/domain/lookupIds";
import {
	advancedSearchInputDef,
	type CaseListConfig,
} from "@/lib/domain/modules";
import { contentRunsOn } from "@/lib/domain/platformUses";
import { proseText } from "@/lib/domain/prose";
import { readsSearchField } from "@/lib/domain/searchConditions";
import { emitCsql } from "../../../csql/emitter";
import { lookupWireNaming } from "../../../lookup/naming";
import { searchWireShape } from "../../../suite/case-search/searchWireShape";
import { searchInputInstanceId } from "../../../suite/case-search/types";
import { DERIVED_WIRE_IDENTITY } from "../../../wireIdentity";
import { serializeWire } from "../../../xpath/wire/serialize";
import { exportedBody, inputFor } from "../../__tests__/novaExport";
import { matchingResolver } from "../../identity";
import { externalIdentityMap } from "../../identityMap";
import { readHqApp, readHqLookupTagsSteps } from "../../index";
import { readFormSyntax } from "../../syntaxRead";
import { canonicalExpression } from "../canonical";
import { readSearchFilterRow, searchRowLevel } from "../csqlRead";
import { searchRowProperties, searchRowRelations } from "../scanReads";
import {
	BORN,
	CSQL_READER_VECTORS,
	csqlRow,
	csqlVectorDoc,
	REGION,
	rowContext,
	rowEnv,
} from "./csqlVectors";

const doc = csqlVectorDoc();
const env = rowEnv(doc);
const filter = rowContext(doc);
const condition = rowContext(doc, "search_input_predicate");
const ANSWER = "instance('search-input:results')/input/field[@name = 'region']";
const village = prop("patient", "village");

/** Nova's own row for a predicate in a context, as the HQ JSON holds it. */
function novaRow(predicate: Expression, context: typeof filter): string {
	const mod = doc.modules[context.slot.uuid];
	const shape = mod?.caseSearchConfig
		? searchWireShape(mod.caseSearchConfig)
		: undefined;
	const wire = emitCsql(predicate, {
		types: context,
		bindings: {
			...(shape === undefined
				? {}
				: { searchInputInstanceId: searchInputInstanceId(shape) }),
		},
	}).wrapper;
	return serializeWire(wire, { target: "hq-json", interpolation: "none" }).text;
}

/** The condition a reading holds for the menu's one Search field: the field's own where it reads a
 *  Search field, else the search condition, the field then holding none. */
function heldCondition(
	config: CaseListConfig | undefined,
	ownField: boolean,
): unknown {
	const field = config?.searchInputs[0];
	if (ownField) return field?.kind === "advanced" ? field.predicate : field;
	expect(field?.kind === "advanced" ? field.predicate : field).toEqual({
		kind: "match-all",
	});
	return config?.searchCondition;
}

function bodyWithSearchRow(value: string) {
	return exportedBody(doc, {
		modules: (modules) =>
			modules.map((module) => ({
				...module,
				search_config: {
					...(module.search_config as Record<string, unknown>),
					properties: [],
					default_properties: [
						{ property: "_xpath_query", defaultValue: value },
					],
				},
			})),
	});
}

it.each([
	{
		reader: "HQ",
		text: csqlRow("Აprobe = 'x'"),
		anchor: "Აprobe",
		claims: 0,
		platforms: [undefined, "android", "web-apps"],
	},
	{
		reader: "the device",
		text: `concat("village = '", count(instance('casedb')/casedb/case[@case_type = 'patient'][Აprobe = 'North']), "'")`,
		anchor: "village",
		claims: 1,
		platforms: ["web-apps"],
	},
	{
		reader: "the device selecting the first restored case",
		text: `concat("village = '", instance('casedb')/casedb/case[1]/Აprobe, "'")`,
		anchor: "village",
		restored: { kind: "restored-property", name: "Აprobe" },
		claims: 1,
		platforms: ["web-apps"],
	},
	{
		reader: "the device reading a case attribute",
		text: `concat("village = '", instance('casedb')/casedb/case[1]/@external_id, "'")`,
		anchor: "village",
		restored: {
			kind: "restored-property",
			name: "external_id",
			attribute: true,
		},
		claims: 0,
		platforms: [undefined, "android", "web-apps"],
	},
])(
	"offers only valid platforms when $reader parses the Search property name",
	async ({ text, anchor, restored, claims, platforms }) => {
		const body = bodyWithSearchRow(text);
		const result = readHqApp(await inputFor(body));
		if (result.kind !== "read")
			throw new Error(JSON.stringify(result.findings));
		expect(result.defects).toEqual([]);
		const { doc, declaration } = result.draft;
		if (declaration.kind !== "choices")
			throw new Error("The search app has no platform choices.");
		const condition =
			doc.modules[doc.moduleOrder[0]].caseListConfig?.searchCondition;
		expect(condition).toMatchObject({
			kind: "eq",
			left: term(prop("patient", anchor)),
			...(restored && { right: { kind: "project", value: restored } }),
		});
		if (!condition) throw new Error("The search condition is missing.");
		expect(
			result.claims.counts[
				"expressions-and-data/web-apps-case-property-read"
			] ?? 0,
		).toBe(claims);
		expect(declaration.choices.map((choice) => choice.runsOnlyOn)).toEqual(
			platforms,
		);
		for (const { runsOnlyOn } of declaration.choices) {
			const declared = editDoc(doc, (draft) => {
				if (runsOnlyOn === undefined) delete draft.appSettings.runsOnlyOn;
				else draft.appSettings.runsOnlyOn = runsOnlyOn;
			});
			expect(checkExpression(condition, rowContext(declared)).errors).toEqual(
				[],
			);
		}
	},
);

it("requires Web Apps for a saved Search that reads a Web-only property on the first restored case", () => {
	const saved = editDoc(doc, (draft) => {
		draft.appSettings.runsOnlyOn = "android";
		const list = draft.modules[draft.moduleOrder[0]].caseListConfig;
		if (!list) throw new Error("The Search menu is missing.");
		list.searchInputs = list.searchInputs.filter(({ uuid }) => uuid !== BORN);
		list.searchCondition = eq(village, {
			kind: "project",
			of: { kind: "cases", source: "casedb", where: [], first: true },
			value: { kind: "restored-property", name: "Აprobe" },
		});
	});
	const loaded = hydratePersistedBlueprint(
		blueprintDocSchema.parse(toPersistableDoc(saved)),
	);
	expect(contentRunsOn(loaded)).toEqual(["web-apps"]);
	const verdict = mutationCommitVerdict(loaded, [], LOOKUP_CONTEXT_UNAVAILABLE);
	expect(verdict).toMatchObject({
		ok: false,
		findings: [
			{
				code: "CASE_LIST_FILTER_TYPE_ERROR",
				details: {
					registrySlot: "case_search_filter",
					path: "right.project.value",
					checkReason: "platform-unavailable",
					feature: "web-case-property-read",
					platform: "android",
				},
			},
		],
	});
	const corrected = mutationCommitVerdict(
		loaded,
		[{ kind: "setAppSettings", settings: { runsOnlyOn: "web-apps" } }],
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (!corrected.ok) throw new Error(JSON.stringify(corrected.findings));
	expect(corrected.nextDoc.appSettings.runsOnlyOn).toBe("web-apps");
	expect(corrected.nextDoc.modules).toEqual(loaded.modules);
});

it("discovers a table and the place fixture from a Search request before binding the row", async () => {
	const body = bodyWithSearchRow(
		`concat("village = '", count(instance('item-list:lookup-only')/lookup-only_list/lookup-only), count(instance('locations')/locations/location), "'")`,
	);
	const factories = new Set<string>();
	const discovery = readHqLookupTagsSteps(
		await inputFor(body, {
			observeFactory: (kind, id) => {
				factories.add(`${kind}:${id}`);
			},
		}),
	);
	for (let step = discovery.next(); ; step = discovery.next())
		if (step.done) {
			expect(step.value).toEqual(new Set(["lookup-only"]));
			break;
		}
	expect(factories).toEqual(new Set(["locations:locations"]));
});

it.each([
	[
		"place property",
		"count(instance('locations')/locations/location[location_data/zone = 'north'])",
		"locationProperties",
	],
	[
		"worker property",
		"count(instance('casedb')/casedb/case[@case_type = 'patient'][village = instance('commcaresession')/session/user/data/zone])",
		"userProperties",
	],
])(
	"discovers an otherwise unused %s from a standalone Search row",
	async (_, operand, catalog) => {
		const body = bodyWithSearchRow(`concat("village = '", ${operand}, "'")`);
		const input = await inputFor(body, {
			sourceProjectFactories: { locations: "flat" },
		});
		const result = readHqApp(input);
		if (result.kind !== "read")
			throw new Error(JSON.stringify(result.findings));
		expect(
			Object.values(
				catalog === "locationProperties"
					? (result.draft.doc.locationProperties ?? {})
					: (result.draft.doc.userProperties ?? {}),
			),
		).toEqual([expect.objectContaining({ slug: "zone" })]);
		expect(
			result.draft.doc.modules[result.draft.doc.moduleOrder[0]].caseListConfig
				?.searchCondition?.kind,
		).toBe("eq");
	},
);

describe("a search filter row's CSQL", () => {
	it("keeps the exact restored property when the device supplies a Search value", () => {
		const read = (name: string) =>
			readSearchFilterRow(
				`concat("village = '", instance('casedb')/casedb/case[1]/${name}, "'")`,
				filter,
				env,
			);
		expect(read("__proto__x")).toMatchObject({
			ok: true,
			predicate: {
				right: { value: { kind: "restored-property", name: "__proto__x" } },
			},
		});
		expect(read("__proto__")).toMatchObject({
			ok: true,
			predicate: {
				right: { value: { kind: "restored-property", name: "__proto__" } },
			},
		});
	});

	it.each(CSQL_READER_VECTORS)("reads $id as its vector says", (vector) => {
		const reading = readSearchFilterRow(csqlRow(vector.csql), filter, env);
		if ("held" in vector.reads) {
			expect(reading).toMatchObject({
				ok: true,
				level: vector.reads.held,
				rewrites: vector.reads.rewrites,
			});
			return;
		}
		expect(reading).toMatchObject({
			ok: false,
			claim: { entryId: vector.reads.entry },
		});
	});

	it.each(["^a", "", "a".repeat(1001)])(
		"keeps a device pattern (%#) over the worker or a Search answer",
		(pattern) => {
			const username = "instance('commcaresession')/session/context/username";
			for (const [slot, subject, left] of [
				[filter, username, sessionContext("username")],
				[condition, ANSWER, input(REGION)],
			] as const) {
				const source = `if(regex(${subject}, '${pattern}'), "village = 'north'", "village = 'south'")`;
				const predicate = ifExpr(
					matchesPattern(left, pattern),
					eq(village, literal("north")),
					eq(village, literal("south")),
				);
				expect(readSearchFilterRow(source, slot, env)).toMatchObject({
					ok: true,
					predicate,
				});
				expect(
					readSearchFilterRow(novaRow(predicate, slot), slot, env),
				).toMatchObject({ ok: true, predicate });
			}
		},
	);

	it.each([
		[
			"instance('search-input')/input/field",
			{ kind: "search-field-nodes", legacySearchInstance: true },
		],
		[
			"instance('search-input:results')/input/*",
			{ kind: "search-field-nodes", anyChild: true },
		],
		[
			ANSWER.replace(":results", ""),
			{ kind: "input", searchInputUuid: REGION, legacySearchInstance: true },
		],
	] as const)("reads a filter decided by the answers in %s", (rows, term) => {
		const source = `if(count(${rows}) > 0, "village = 'north'", "village = 'south'")`;
		const read = readSearchFilterRow(source, condition, env);
		if (!read.ok) throw new Error(JSON.stringify(read));
		expect(read.predicate).toMatchObject({
			kind: "if",
			cond: {
				kind: "gt",
				left: { kind: "count", via: { kind: "term", term } },
			},
		});
		expect(
			readSearchFilterRow(novaRow(read.predicate, condition), condition, env),
		).toMatchObject({
			ok: true,
			predicate: read.predicate,
		});
	});

	it("keeps a presence test on the full collection of answers", () => {
		const source = `if(count(instance('search-input:results')/input/field), "village = 'north'", 'match-all()')`;
		const read = readSearchFilterRow(source, condition, env);
		if (!read.ok) throw new Error(JSON.stringify(read));
		expect(read.predicate).toMatchObject({
			kind: "if",
			cond: {
				kind: "count",
				via: { kind: "term", term: { kind: "search-field-nodes" } },
			},
			else: { kind: "match-all" },
		});
		expect(
			readSearchFilterRow(novaRow(read.predicate, condition), condition, env),
		).toMatchObject({
			ok: true,
			predicate: read.predicate,
		});
	});

	it("preserves a short-circuited test against an unavailable inline Search", () => {
		const stale =
			"count(instance('search-input:results:inline')/input/field) > 0";
		const source = `if(false() and ${stale}, "village = 'north'", "village = 'south'")`;
		const read = readSearchFilterRow(source, condition, env);
		if (!read.ok) throw new Error(JSON.stringify(read));
		expect(read.predicate).toMatchObject({
			kind: "if",
			cond: {
				kind: "and",
				clauses: [
					{ kind: "match-none" },
					{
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
					},
				],
			},
		});
		expect(
			readSearchFilterRow(novaRow(read.predicate, condition), condition, env),
		).toMatchObject({
			ok: true,
			predicate: read.predicate,
		});
	});

	it("holds HQ's documented quoted answer at the guards level, in either quote mark", () => {
		for (const text of [
			`concat('village = "', ${ANSWER}, '"')`,
			`concat("village = '", ${ANSWER}, "'")`,
		]) {
			const reading = readSearchFilterRow(text, filter, env);
			expect(reading).toEqual({
				ok: true,
				predicate: eq(village, term(input(REGION))),
				level: "guards",
				rewrites: ["search-value-guards"],
			});
		}
	});

	it("takes a worker's distance center as written when the HQ filter supplies it directly", () => {
		const text = `concat('within-distance(home_location, "', ${ANSWER}, '", 10, "meters")')`;
		const reading = readSearchFilterRow(text, filter, env);
		expect(reading).toMatchObject({
			ok: true,
			predicate: {
				kind: "within-distance",
				centerSpelling: "as-written",
				center: term(input(REGION)),
				distance: 10,
				unit: "meters",
			},
		});
		if (reading.ok)
			expect(
				readSearchFilterRow(novaRow(reading.predicate, filter), filter, env),
			).toMatchObject({ ok: true, predicate: reading.predicate });
	});

	it.each(["10", "+10", "1e2", "１２", "1_0"])(
		"retains HQ's quoted radius %s",
		(radius) => {
			const source = `within-distance(home_location, '1 2', '${radius}', 'meters')`;
			const reading = readSearchFilterRow(csqlRow(source), filter, env);
			expect(reading).toMatchObject({
				ok: true,
				predicate: {
					radiusSpelling: "as-written",
					distance: term(literal(radius)),
				},
			});
			if (reading.ok)
				expect(
					readSearchFilterRow(novaRow(reading.predicate, filter), filter, env),
				).toMatchObject({ ok: true, predicate: reading.predicate });
		},
	);

	it("retains a text radius supplied by a worker without an added decimal guard", () => {
		const text = `concat('within-distance(home_location, "1 2", "', ${ANSWER}, '", "meters")')`;
		const reading = readSearchFilterRow(text, filter, env);
		expect(reading).toMatchObject({
			ok: true,
			predicate: {
				kind: "within-distance",
				radiusSpelling: "as-written",
				distance: term(input(REGION)),
			},
		});
		if (reading.ok)
			expect(
				readSearchFilterRow(novaRow(reading.predicate, filter), filter, env),
			).toMatchObject({ ok: true, predicate: reading.predicate });
	});

	it.each([
		["work:match-all()", "match-all()"],
		["work:selected(village, 'ok')", "selected(village, 'ok')"],
		["work:starts-with(village, 'a')", "starts-with(village, 'a')"],
		[
			"fuzzy-match(village, (work:double('19')))",
			"fuzzy-match(village, (double('19')))",
		],
		[
			"work:selected(village[work:f()//a/b], 'ok')",
			"selected(village[work:f()//a/b], 'ok')",
		],
	])("binds the native dispatch name in %s", (written, canonical) => {
		const reading = readSearchFilterRow(csqlRow(written), filter, env);
		const control = readSearchFilterRow(csqlRow(canonical), filter, env);
		expect(control.ok).toBe(true);
		expect(reading).toMatchObject({
			ok: true,
			predicate: control.ok ? control.predicate : null,
		});
	});

	it.each([
		"date('2026-04-07')",
		"datetime('2026-04-07T09:00:00Z')",
		"datetime('2026-04-07T090000100Z')",
		"today()",
		"date-add('2026-04-06', 'days', 1)",
		"datetime-add('2026-04-07T08:00:00Z', 'hours', 1)",
	])("retains native temporal fuzzy comparands %s", (value) => {
		const reading = readSearchFilterRow(
			csqlRow(`fuzzy-match(village, (${value}))`),
			filter,
			env,
		);
		expect(reading).toMatchObject({
			ok: true,
			predicate: { kind: "match", mode: "fuzzy" },
		});
		if (reading.ok)
			expect(
				readSearchFilterRow(novaRow(reading.predicate, filter), filter, env),
			).toMatchObject({ ok: true, predicate: reading.predicate });
	});

	it("reads a row that fails closed under its author's own condition as that choice", () => {
		// The source sends `match-none()` under a condition of its author's,
		// which is no guard of Nova's: the row is read with the condition as a
		// choice its tree holds, never as Nova's guard with the condition
		// dropped. Nova's print guards the answer's read for no rows.
		const text = `if(${ANSWER} = 'x', 'match-none()', "village = 'open'")`;
		expect(readSearchFilterRow(text, filter, env)).toEqual({
			ok: true,
			predicate: {
				kind: "if",
				cond: eq(term(input(REGION)), term(literal("x"))),
				// biome-ignore lint/suspicious/noThenProperty: an expression branch, never awaited.
				then: { kind: "match-none" },
				else: eq(village, term(literal("open"))),
			},
			level: "guards",
			rewrites: ["empty-rows-guard"],
		});
	});

	it("keeps the author’s condition for failing closed separately from the quoted answer guards", () => {
		const text = `if(${ANSWER} = '', 'match-none()', concat("village = '", ${ANSWER}, "'"))`;
		const comparison = eq(village, term(input(REGION)));
		const expected = ifExpr(
			eq(term(input(REGION)), term(literal(""))),
			{ kind: "match-none" },
			comparison,
		);
		expect(readSearchFilterRow(text, filter, env)).toMatchObject({
			ok: true,
			predicate: expected,
			rewrites: ["search-value-guards", "empty-rows-guard"],
		});
		const source = readFormSyntax(text);
		if (!source.ok || !source.node) throw new Error("Expected a Search row.");
		expect(
			searchRowLevel(source.node, text, comparison, filter, env),
		).toBeUndefined();
	});

	it("holds a row whose wrapper fails closed under Nova's own quote guard, spelled in either order", () => {
		const text = `if(contains(${ANSWER}, '"') and contains(${ANSWER}, "'"), 'match-none()', concat('village = "', ${ANSWER}, '"'))`;
		expect(readSearchFilterRow(text, filter, env)).toEqual({
			ok: true,
			predicate: eq(village, term(input(REGION))),
			level: "guards",
			rewrites: ["search-value-guards"],
		});
	});

	it("reads no quote cascade whose single-quoted branch searches for something else", () => {
		const text = `if(contains(${ANSWER}, '"'), if(contains(${ANSWER}, "'"), 'match-none()', "village = 'other'"), concat('village = "', ${ANSWER}, '"'))`;
		const reading = readSearchFilterRow(text, filter, env);
		expect(
			reading.ok &&
				JSON.stringify(reading.predicate) ===
					JSON.stringify(eq(village, term(input(REGION)))),
			JSON.stringify(reading),
		).toBe(false);
		// Nova's own cascade of the same row is still one.
		const own = novaRow(eq(village, term(input(REGION))), filter);
		expect(readSearchFilterRow(own, filter, env)).toMatchObject({
			ok: true,
			level: "exact",
		});
	});

	it("reads Nova's own presence cascade back as the tree that wrote it, exactly", () => {
		const predicate = whenInput(
			input(REGION),
			eq(village, term(input(REGION))),
		);
		expect(
			readSearchFilterRow(novaRow(predicate, filter), filter, env),
		).toEqual({ ok: true, predicate, level: "exact", rewrites: [] });
	});

	it("reads a list of fixed values and one with a calculated item", () => {
		const fixed: Expression = eq(village, {
			kind: "value-list",
			items: [term(literal("north")), term(literal("south"))],
		});
		const calculated: Expression = whenInput(
			input(REGION),
			eq(village, {
				kind: "value-list",
				items: [term(literal("north")), term(input(REGION))],
			}),
		);
		for (const predicate of [fixed, calculated])
			expect(
				readSearchFilterRow(novaRow(predicate, condition), condition, env),
			).toEqual({ ok: true, predicate, level: "exact", rewrites: [] });
	});

	it("reads Nova's own selections and membership back as the trees that wrote them, exactly", () => {
		const tags = {
			kind: "prop",
			caseType: "patient",
			property: "tags",
		} as const;
		const selection = (
			values: readonly Expression[],
			quantifier: "any" | "all",
		): Expression =>
			({
				kind: "multi-select-contains",
				property: tags,
				values: values.map((one) =>
					one.kind === "term" && one.term.kind === "literal" ? one.term : one,
				),
				quantifier,
			}) as Expression;
		const fixed = [term(literal("a")), term(literal("b"))];
		const answered = term(input(REGION));
		for (const predicate of [
			selection(fixed, "any"),
			selection(fixed, "all"),
			whenInput(input(REGION), selection([answered], "any")),
			whenInput(input(REGION), selection([answered], "all")),
			whenInput(
				input(REGION),
				selection([fixed[0], answered] as Expression[], "all"),
			),
			{
				kind: "in",
				left: term(village),
				values: [literal("north"), literal("south")],
			} as Expression,
		])
			expect(
				readSearchFilterRow(novaRow(predicate, condition), condition, env),
			).toEqual({ ok: true, predicate, level: "exact", rewrites: [] });
	});

	it("reads HQ's other spellings of a selection as the selection Nova prints, and says the row is respelled", () => {
		// HQ's any-word function has two names. Its all-word function
		// evaluates every word against one nested value.
		const tags = {
			kind: "prop",
			caseType: "patient",
			property: "tags",
		} as const;
		const fixed = (values: string[], quantifier: "any" | "all"): Expression =>
			({
				kind: "multi-select-contains",
				property: tags,
				values: values.map((value) => literal(value)),
				quantifier,
			}) as Expression;
		for (const [row, predicate] of [
			[`"selected-any(tags, 'a')"`, fixed(["a"], "any")],
			[`"selected-any(tags, 'a b')"`, fixed(["a", "b"], "any")],
		] as const)
			expect(readSearchFilterRow(row, condition, env)).toEqual({
				ok: true,
				predicate,
				level: "guards",
				rewrites: [],
				respelled: true,
			});
		for (const value of ["a", "a b", "well-child"])
			expect(
				readSearchFilterRow(`"selected-all(tags, '${value}')"`, condition, env),
			).toEqual({
				ok: true,
				predicate: { ...fixed([value], "all"), searchGrouped: true },
				level: "exact",
				rewrites: [],
			});
		// A value the device works out: `selected` is Nova's `selected-any`.
		const answered = `if(count(${ANSWER}), concat("selected(tags, '", ${ANSWER}, "')"), 'match-all()')`;
		expect(readSearchFilterRow(answered, condition, env)).toEqual({
			ok: true,
			predicate: whenInput(input(REGION), {
				kind: "multi-select-contains",
				property: tags,
				values: [term(input(REGION))],
				quantifier: "any",
			} as Expression),
			level: "guards",
			rewrites: ["search-value-guards"],
			respelled: true,
		});
	});

	it("reads a count of subcases bounded by a Search field's answer, and a case type test, as the trees that wrote them", () => {
		// The bound's zero is written bare by a choice around the answer.
		const counted: Expression = whenInput(input(REGION), {
			kind: "gt",
			left: {
				kind: "count",
				via: { kind: "subcase", identifier: "parent", ofCaseType: "visit" },
			},
			right: { kind: "double", value: term(input(REGION)) },
		});
		const ownType: Expression = eq(
			term({ kind: "case-row-type" }),
			term({ kind: "case-type", caseType: "patient" }),
		);
		for (const predicate of [counted, ownType])
			expect(
				readSearchFilterRow(novaRow(predicate, condition), condition, env),
			).toMatchObject({ ok: true, predicate });
	});

	it("refuses a property name the device builds as computed at run time", () => {
		const reading = readSearchFilterRow(
			`concat(${ANSWER}, " = 'x'")`,
			filter,
			env,
		);
		expect(reading).toMatchObject({
			ok: false,
			claim: {
				entryId:
					"case-search/property-names-operators-or-function-names-computed-at-runtime",
			},
		});
	});

	it("retains a property chosen from two concrete properties before sending a Search query", () => {
		const clause = `concat(if(count(instance('casedb')/casedb/case[@case_type = 'patient']) > 0,
			'village', 'case_name'), " = 'north'")`;
		expect(searchRowProperties(clause)).toEqual(["village", "case_name"]);
		const reading = readSearchFilterRow(clause, filter, env);
		if (!reading.ok) throw new Error(JSON.stringify(reading));
		if (reading.predicate.kind !== "if")
			throw new Error(JSON.stringify(reading.predicate));
		expect(reading.predicate.then).toMatchObject({
			left: { term: { property: "village" } },
		});
		expect(reading.predicate.else).toMatchObject({
			left: { term: { property: "case_name" } },
		});
		const source = readFormSyntax(clause);
		if (!source.ok || !source.node) throw new Error("Expected a Search row.");
		expect(
			searchRowLevel(source.node, clause, reading.predicate, filter, env),
		).toBe(reading.level);
		expect(
			searchRowLevel(
				source.node,
				clause,
				ifExpr(
					reading.predicate.cond,
					reading.predicate.else,
					reading.predicate.then,
				),
				filter,
				env,
			),
		).toBeUndefined();
		expect(
			readSearchFilterRow(novaRow(reading.predicate, filter), filter, env),
		).toMatchObject({
			ok: true,
			predicate: reading.predicate,
		});
	});

	it.each([
		[
			"operator",
			`concat('age ', if(${ANSWER} = 'older', '>', '<='), ' 4')`,
			{ kind: "gt" },
			{ kind: "lte" },
		],
		[
			"function",
			`concat(if(${ANSWER} = 'some', 'selected-any', 'selected-all'), "(tags, 'a b')")`,
			{ kind: "multi-select-contains", quantifier: "any" },
			{ kind: "multi-select-contains", quantifier: "all" },
		],
		[
			"property with a value read after the choice",
			`concat(if(count(instance('casedb')/casedb/case[@case_type = 'patient']) > 0,
				'village', 'case_name'), " = '", ${ANSWER}, "'")`,
			{ kind: "eq", left: { term: { property: "village" } } },
			{ kind: "eq", left: { term: { property: "case_name" } } },
		],
	] as const)(
		"reads a finite Search %s in both branches",
		(_name, clause, yes, no) => {
			const reading = readSearchFilterRow(clause, filter, env);
			if (!reading.ok) throw new Error(JSON.stringify(reading));
			expect(reading.predicate).toMatchObject({ kind: "if" });
			if (reading.predicate.kind !== "if")
				throw new Error(JSON.stringify(reading.predicate));
			expect(reading.predicate.then).toMatchObject(yes);
			expect(reading.predicate.else).toMatchObject(no);
			// Nova prints the choice around each whole clause, so the first
			// publish writes the row in that spelling.
			expect(reading.respelled).toBe(true);
			const source = readFormSyntax(clause);
			if (!source.ok || !source.node) throw new Error("Expected a Search row.");
			expect(
				searchRowLevel(source.node, clause, reading.predicate, filter, env),
			).toBe(reading.level);
		},
	);

	it("reads a row Nova prints as it is stored with no respelling", () => {
		const reading = readSearchFilterRow(
			`if(${ANSWER} = 'older', 'age > 4', 'age <= 4')`,
			filter,
			env,
		);
		expect(reading).toMatchObject({ ok: true });
		expect(reading).not.toHaveProperty("respelled");
	});

	it("keeps a stable answer value before a finite operator choice", () => {
		const source = `concat("village = '", ${ANSWER}, "' and age ",
			if(${ANSWER} = 'older', '>', '<='), ' 4')`;
		expect(readSearchFilterRow(source, filter, env)).toMatchObject({
			ok: true,
			respelled: true,
			predicate: ifExpr(
				eq(term(input(REGION)), term(literal("older"))),
				and(eq(village, term(input(REGION))), {
					kind: "gt",
					left: term(prop("patient", "age")),
					right: term(literal(4)),
				}),
				and(eq(village, term(input(REGION))), {
					kind: "lte",
					left: term(prop("patient", "age")),
					right: term(literal(4)),
				}),
			),
		});
	});

	it("reports the native refusal on one branch after resolving Search syntax", () => {
		const source = `concat(if(${ANSWER} = 'north', 'age', 'count(village)'), ' = 4')`;
		expect(readSearchFilterRow(source, filter, env)).toMatchObject({
			ok: false,
			claim: {
				entryId:
					"case-search/a-function-on-the-left-side-a-property-on-the-right-side",
				detail: { reason: "csql:function-on-left" },
			},
		});
	});

	it.each([
		["date(double(1))", "date(1)", "epoch-days-not-whole"],
		[
			"date-add('2026-12-06', 'months', 1.5)",
			"date-add('2026-12-06', 'months', 1)",
			"calendar-date-add-needs-whole-number",
		],
	])(
		"reports the native date conversion failure in %s",
		(invalid, valid, reason) => {
			const read = (value: string) =>
				readSearchFilterRow(csqlRow(`dob = ${value}`), filter, env);
			expect(read(invalid)).toMatchObject({
				ok: false,
				claim: {
					entryId:
						"case-search/a-function-on-the-left-side-a-property-on-the-right-side",
					key: "schema:DefaultCaseSearchProperty.defaultValue",
					detail: { reason: `csql:${reason}` },
				},
			});
			expect(read(valid)).toMatchObject({ ok: true });
		},
	);

	it("keeps the system date's own finding when the blank comparison binds as a blank check", () => {
		const text = csqlRow("date_opened > '2026-04-06' and closed_on = ''");
		expect(readSearchFilterRow(text, filter, env)).toMatchObject({
			ok: false,
			claim: {
				entryId:
					"case-search/date-opened-closed-on-or-last-modified-compared-with-any",
				key: "csql-metadata:closed_on",
				detail: { reason: "csql:system-datetime-value" },
			},
		});
	});

	it("bounds an over-wide chain of finite Search fragments", () => {
		const fragments = Array.from(
			{ length: 24 },
			(_, index) => `if(${ANSWER} = '${index}', 'a', 'b')`,
		);
		const source = `concat(${fragments.join(", ")}, " = 'north'")`;
		expect(readSearchFilterRow(source, filter, env)).toMatchObject({
			ok: false,
		});
	});

	describe("a value read from a lookup table's row", () => {
		const districts = lookupTableDefinition({
			id: lookupTableIdSchema.parse("01912d68-783e-7000-8000-00000000d001"),
			name: "Districts",
			tag: "districts",
			columns: [
				{
					id: lookupColumnIdSchema.parse(
						"01912d68-783e-7000-8000-00000000d002",
					),
					wireName: "id",
					label: "Id",
				},
			],
		});
		const lookup = new Map([[districts.id, districts]]);
		const tableEnv = { doc, lookup };
		const tableFilter = slotContext(
			doc,
			{ entity: "module", uuid: filter.slot.uuid, slot: "case_search_filter" },
			new Map([
				[
					districts.id,
					new Map(districts.columns.map((one) => [one.id, one.dataType])),
				],
			]),
		);
		if (tableFilter === undefined) throw new Error("No case list filter slot.");
		const firstDistrict: Expression = {
			kind: "table-lookup",
			tableId: districts.id,
			resultColumnId: districts.columns[0].id,
			where: { kind: "match-all" },
		};
		const TABLE_ROWS =
			"instance('item-list:districts')/districts_list/districts";

		it("reads Nova's own row back as the tree that wrote it", () => {
			const predicate = eq(village, firstDistrict);
			const wire = emitCsql(predicate, {
				types: tableFilter,
				bindings: {
					lookup: {
						naming: lookupWireNaming([districts]),
						instanceScope: "suite",
					},
				},
			}).wrapper;
			const text = serializeWire(wire, {
				target: "hq-json",
				interpolation: "none",
			}).text;
			expect(readSearchFilterRow(text, tableFilter, tableEnv)).toMatchObject({
				ok: true,
				predicate,
			});
		});

		it("holds a filtered count of lookup rows within a Search value", () => {
			const text = `concat("village = '", count(instance('item-list:districts')/districts_list/districts[id = 'north']), "'")`;
			const source = readSearchFilterRow(text, tableFilter, tableEnv);
			if (!source.ok) throw new Error(JSON.stringify(source));
			expect(source.predicate).toMatchObject({
				kind: "eq",
				right: {
					kind: "count",
					via: { kind: "table-rows", tableId: districts.id },
				},
			});
		});

		it("retains a table scalar selected after filtering", () => {
			const text = `concat("village = '", instance('item-list:districts')/districts_list/districts[id = 'north'][1]/id, "'")`;
			const answer = readSearchFilterRow(text, tableFilter, tableEnv);
			if (!answer.ok) throw new Error(JSON.stringify(answer));
			expect(answer.predicate).toMatchObject({
				kind: "eq",
				right: { kind: "table-lookup", tableId: districts.id },
			});
		});

		it.each([
			[
				"a second ordered row",
				"instance('item-list:districts')/districts_list/districts[2]/id",
			],
			[
				"a first matching row without a position",
				"instance('item-list:districts')/districts_list/districts[id = 'north']/id",
			],
			[
				"a positional predicate after filtering",
				"instance('item-list:districts')/districts_list/districts[id != 'north'][position() <= 2]/id",
			],
			[
				"a filtered cell inside a function",
				"concat('Site: ', instance('item-list:districts')/districts_list/districts[id = 'north'][1]/id)",
			],
		])("holds %s inside a Search value", (_, value) => {
			const reading = readSearchFilterRow(
				`concat("village = '", ${value}, "'")`,
				tableFilter,
				tableEnv,
			);
			if (!reading.ok) throw new Error(JSON.stringify(reading));
			const wire = emitCsql(reading.predicate, {
				types: tableFilter,
				bindings: {
					lookup: {
						naming: lookupWireNaming([districts]),
						instanceScope: "suite",
					},
				},
			}).wrapper;
			const emitted = serializeWire(wire, {
				target: "hq-json",
				interpolation: "none",
			}).text;
			expect(readSearchFilterRow(emitted, tableFilter, tableEnv)).toMatchObject(
				{
					ok: true,
					predicate: reading.predicate,
				},
			);
		});

		it("retains one Search value composed from multiple device sources", () => {
			const source = `concat("village = '", count(instance('casedb')/casedb/case[@case_type = 'patient']),
				':', instance('item-list:districts')/districts_list/districts[id = 'north'][1]/id,
				':', count(instance('locations')/locations/location), "'")`;
			const sourceEnv = {
				...tableEnv,
				factories: {
					locations: "flat" as const,
					namedResults: new Set<string>(),
					scrubbedReportSlugs: new Set<string>(),
				},
			};
			const reading = readSearchFilterRow(source, tableFilter, sourceEnv);
			if (!reading.ok) throw new Error(JSON.stringify(reading));
			expect(reading.predicate).toMatchObject({
				kind: "eq",
				right: { kind: "concat" },
			});
		});

		// The entry `a-search-value-that-queries-cases-a-table-or-places` names a value the device
		// works out from a `casedb`, lookup table or place query. A row is that entry's only where
		// such a query is what fails to print back: the row prints back but at the query. A row
		// that fails elsewhere stays unrecognized, whatever it queries, so its finding names the
		// part Nova does not read.
		const deviceEnv = {
			...tableEnv,
			factories: {
				locations: "flat" as const,
				namedResults: new Set<string>(),
				scrubbedReportSlugs: new Set<string>(),
			},
		};
		const RESTORED = "instance('casedb')/casedb/case[@case_type = 'patient']";
		const PLACES = "instance('locations')/locations/location";
		const DEVICE_VALUES = [
			["a count of lookup rows", `count(${TABLE_ROWS})`],
			["a lookup cell", `${TABLE_ROWS}[id = 'north'][1]/id`],
			["a count of restored cases", `count(${RESTORED})`],
			["a count of places", `count(${PLACES})`],
		] as const;
		it.each(DEVICE_VALUES)(
			"holds %s spliced between quote marks",
			(_, value) => {
				expect(
					readSearchFilterRow(
						`concat("age > '", ${value}, "'")`,
						tableFilter,
						deviceEnv,
					),
				).toMatchObject({ ok: true, level: "guards" });
			},
		);

		// The same values spliced with no quote marks fail where any computed value does,
		// a number literal and a count of a Search field's answers alike: Nova prints a
		// runtime value between quote marks. The query is not the cause, so the row is no
		// claim of the query's entry.
		it.each<readonly [string, string]>([
			...DEVICE_VALUES,
			["a number", "3"],
			["a count of a Search field's answers", `count(${ANSWER})`],
		])("leaves %s spliced with no quote marks unrecognized", (_, value) => {
			expect(
				readSearchFilterRow(
					`concat("age > ", ${value})`,
					tableFilter,
					deviceEnv,
				),
			).toEqual({ ok: false, unrecognized: true, reason: "differs:call" });
		});

		it("leaves a lookup cell Nova holds beside an unread part unrecognized", () => {
			expect(
				readSearchFilterRow(
					`concat("village = '", ${TABLE_ROWS}[1]/id, "' and age > ", count(${ANSWER}))`,
					tableFilter,
					deviceEnv,
				),
			).toEqual({ ok: false, unrecognized: true, reason: "differs:call" });
		});

		// Nova folds `concat('x', 'y')` in a query's filter, so a query written with it prints
		// back otherwise; the rest of the row prints back.
		const FOLDED = `${RESTORED}[village = concat('x', 'y')]`;
		it.each([
			["a count of restored cases", `concat("age > '", count(${FOLDED}), "'")`],
			[
				"a choice's condition",
				`if(count(${FOLDED}) > 0, "village = 'n'", "village = 's'")`,
			],
		])(
			"places %s that prints back in another spelling under the device query's entry",
			(_, text) => {
				expect(readSearchFilterRow(text, tableFilter, deviceEnv)).toEqual({
					ok: false,
					claim: {
						entryId:
							"case-search/a-search-value-that-queries-cases-a-table-or-places",
						key: "schema:DefaultCaseSearchProperty.defaultValue",
						detail: { name: "_xpath_query", reason: "casedb" },
					},
				});
			},
		);

		describe("in a table of two columns, as the HQ Search base names it", () => {
			const named = lookupTableDefinition({
				id: lookupTableIdSchema.parse("01912d68-783e-7000-8000-00000000d101"),
				name: "Districts",
				tag: "districts",
				columns: [
					{
						id: lookupColumnIdSchema.parse(
							"01912d68-783e-7000-8000-00000000d102",
						),
						wireName: "id",
						label: "Id",
					},
					{
						id: lookupColumnIdSchema.parse(
							"01912d68-783e-7000-8000-00000000d103",
						),
						wireName: "name",
						label: "Name",
					},
				],
			});
			const namedEnv = { doc, lookup: new Map([[named.id, named]]) };
			const context = slotContext(
				doc,
				{
					entity: "module",
					uuid: filter.slot.uuid,
					slot: "case_search_filter",
				},
				new Map([
					[
						named.id,
						new Map(named.columns.map((one) => [one.id, one.dataType])),
					],
				]),
			);
			if (context === undefined) throw new Error("No case list filter slot.");
			const printedBack = (predicate: Expression) =>
				serializeWire(
					emitCsql(predicate, {
						types: context,
						bindings: {
							lookup: {
								naming: lookupWireNaming([named]),
								instanceScope: "suite",
							},
						},
					}).wrapper,
					{ target: "hq-json", interpolation: "none" },
				).text;
			const rows = `${TABLE_ROWS}[id = 'north']`;

			it.each([
				[
					"a lookup cell an author guards with a count of its rows",
					`concat("village = '", if(count(${rows}) > 0, ${rows}[1]/name, ''), "'")`,
				],
				[
					"a clause an author sends only while the table has rows",
					`if(count(${TABLE_ROWS}) > 0, concat("village = '", ${TABLE_ROWS}[1]/id, "'"), 'match-all()')`,
				],
			])("holds %s and prints it back as Nova reads it", (_, text) => {
				const reading = readSearchFilterRow(text, context, namedEnv);
				if (!reading.ok) throw new Error(JSON.stringify(reading));
				expect(reading).toMatchObject({
					level: "guards",
					rewrites: ["search-value-guards", "empty-rows-guard"],
				});
				const printed = printedBack(reading.predicate);
				expect(printed).not.toBe(text);
				expect(readSearchFilterRow(printed, context, namedEnv)).toEqual({
					ok: true,
					predicate: reading.predicate,
					level: "exact",
					rewrites: [],
				});
			});

			// The other branch `''` is the cause: a blank Search value under any condition reads
			// so, with or without a query in it. Sent `'match-all()'` instead, the row holds.
			it.each([
				[
					"a clause an author sends only while the table has rows, else a blank value",
					`if(count(${TABLE_ROWS}) > 0, concat("village = '", ${TABLE_ROWS}[1]/id, "'"), '')`,
				],
				[
					"a fixed clause under a fixed condition, else a blank value",
					`if(true(), "village = 'north'", '')`,
				],
			])("leaves %s unrecognized", (_, text) => {
				expect(readSearchFilterRow(text, context, namedEnv)).toEqual({
					ok: false,
					unrecognized: true,
					reason: "differs:call",
				});
			});
		});

		it("keeps the first lookup cell and adds the empty-table and quote guards", () => {
			const text = `concat("village = '", instance('item-list:districts')/districts_list/districts[1]/id, "'")`;
			expect(readSearchFilterRow(text, tableFilter, tableEnv)).toMatchObject({
				ok: true,
				predicate: eq(village, firstDistrict),
				rewrites: expect.arrayContaining([
					"search-value-guards",
					"empty-rows-guard",
				]),
			});
		});
	});

	it.each([
		[
			"restored cases",
			"count(instance('casedb')/casedb/case[@case_type = 'patient'][village = 'North'])",
		],
		[
			"the first restored case",
			"count(instance('casedb')/casedb/case[@case_type = 'patient'][1])",
		],
		[
			"the first two restored cases",
			"count(instance('casedb')/casedb/case[@case_type = 'patient'][position() <= 2])",
		],
		[
			"nonempty fields",
			"count(instance('casedb')/casedb/case[@case_type = 'patient'][village])",
		],
		[
			"blank fields",
			"count(instance('casedb')/casedb/case[@case_type = 'patient'][not(village)])",
		],
		[
			"the total of the restored case ages",
			"sum(instance('casedb')/casedb/case[@case_type = 'patient']/age)",
		],

		[
			"a restored case by ID",
			"instance('casedb')/casedb/case[@case_id = 'sample']/village",
		],
		[
			"a restored case by type and ID",
			"instance('casedb')/casedb/case[@case_type = 'patient'][@case_id = 'sample']/village",
		],
		[
			"a restored case in a filtered position",
			"instance('casedb')/casedb/case[@case_type = 'patient'][village != 'North'][2]/village",
		],
		["places", "count(instance('locations')/locations/location)"],
		[
			"restored cases chosen by a Search answer",
			`count(instance('casedb')/casedb/case[@case_type = 'patient'][village = ${ANSWER}])`,
		],
		[
			"a restored case found by a Search answer",
			`instance('casedb')/casedb/case[@case_type = 'patient'][village = ${ANSWER}]/@case_id`,
		],
		[
			"restored cases chosen by a yes",
			"count(instance('casedb')/casedb/case[@case_type = 'patient'][true()])",
		],
	])("holds a device calculation over %s inside a Search value", (_, count) => {
		const text = `concat("village = '", ${count}, "'")`;
		const deviceEnv = {
			...env,
			factories: {
				locations: "flat" as const,
				namedResults: new Set<string>(),
				scrubbedReportSlugs: new Set<string>(),
			},
		};
		const source = readSearchFilterRow(text, filter, deviceEnv);
		if (!source.ok) throw new Error(JSON.stringify(source));
		expect(
			readSearchFilterRow(novaRow(source.predicate, filter), filter, deviceEnv),
		).toMatchObject({
			ok: true,
			predicate: source.predicate,
		});
	});

	it.each([
		`village = unwrap-list('[1, 2]')`,
		`village = unwrap-list('{"value":"blue","boost":"2f"}')`,
		`village = unwrap-list('{"term":"blue","boost":"-0X.4p+4F"}')`,
		`village = unwrap-list('["a", "b"]')`,
		`date_opened = unwrap-list('"20261103"')`,
		`fuzzy-match(village, (unwrap-list('"blue"')))`,
		`fuzzy-match(village, (unwrap-list('true')))`,
		`fuzzy-date(village, (unwrap-list('"2026-11-03"')))`,
		`fuzzy-date(village, (unwrap-list('"٢٠٢٦-12-03"')))`,
		`fuzzy-date(village, (unwrap-list('"𝟚𝟘𝟚𝟞-12-1٢"')))`,
		`village = date(unwrap-list('1'))`,
		`village = double(unwrap-list('2'))`,
		`@status = unwrap-list('1e400')`,
		`@status = unwrap-list('Infinity')`,
		`@status = unwrap-list('NaN')`,
		`@status = double(unwrap-list('Infinity'))`,
		`@status = double(unwrap-list('NaN'))`,
		`ancestor-exists(parent, (@case_id = 'absent'))`,
		`not(ancestor-exists(parent, (@case_id = 'absent')))`,
		`ancestor-exists(parent, (name = 'Clinic'))`,
		`ancestor-exists(parent, (match-all()))`,
	])("retains the supplied native Search value in %s", (csql) => {
		expect(readSearchFilterRow(csqlRow(csql), filter, env)).toMatchObject({
			ok: true,
		});
	});

	it.each([
		`village = unwrap-list('{"value":"blue","boost":"0b10"}')`,
		`village = unwrap-list('{"value":"blue","boost":"0x4"}')`,
		`village = unwrap-list('{"value":"blue","boost":1e10000}')`,
		String.raw`village = unwrap-list('{"value":"blue","boost":"\u00a02"}')`,
		`village = date(unwrap-list('[1]'))`,
		`village = date(unwrap-list('""'))`,
		`village = date(unwrap-list('2932897'))`,
		`village = datetime(unwrap-list('-719163'))`,
		`village = date-add('2026-12-06', (unwrap-list('"months"')), 1.5)`,
		`fuzzy-date(village, (unwrap-list('"bogus"')))`,
		`parent/@case_id = 1`,
		`parent/@case_id = double(1)`,
		`village = double(unwrap-list('null'))`,
		`fuzzy-match(village, (unwrap-list('["blue","2"]')))`,
		`fuzzy-match(village, (unwrap-list('{"value":"blue"}')))`,
		`fuzzy-date(village, (unwrap-list('["2026-12-06"]')))`,
	])("reports the pinned native refusal for %s", (csql) => {
		expect(readSearchFilterRow(csqlRow(csql), filter, env)).toMatchObject({
			ok: false,
		});
	});

	it("keeps an encoded character in a native string set", () => {
		const reading = readSearchFilterRow(
			csqlRow(String.raw`village = unwrap-list('["\u0000"]')`),
			filter,
			env,
		);
		expect(reading).toMatchObject({
			ok: true,
			predicate: { right: { nativeJson: "array" } },
		});
	});

	it("keeps a JSON escape encoded in the persisted Search condition", () => {
		const reading = readSearchFilterRow(
			csqlRow(String.raw`village = unwrap-list('"\u0000"')`),
			filter,
			env,
		);
		expect(reading).toMatchObject({
			ok: true,
			predicate: {
				right: {
					items: [
						{ term: { value: String.raw`"\u0000"`, searchJsonData: true } },
					],
				},
			},
		});
	});

	it.each([
		[`village = unwrap-list('["prefix-`, `"]')`],
		[`village = unwrap-list('{"value":"`, `"}')`],
		[`date_opened = unwrap-list('`, `')`],
		[`@status = unwrap-list('`, `')`],
	])(
		"retains a worker's Search answer in its written JSON position",
		(before, after) => {
			const source = serializeWire(
				{
					k: "call",
					fn: "concat",
					args: [
						{ k: "str", value: before },
						{
							k: "path",
							root: {
								k: "instance",
								decl: {
									id: "search-input:results",
									src: "jr://instance/search-input:results",
								},
							},
							steps: [],
						},
						{ k: "str", value: after },
					],
				},
				{ target: "hq-json", interpolation: "none" },
			)
				.text.replace("instance('search-input:results')", ANSWER)
				.replace('instance("search-input:results")', ANSWER);
			const read = readSearchFilterRow(source, condition, env);
			expect(read, JSON.stringify({ source, read })).toMatchObject({
				ok: true,
				predicate: {
					right: { jsonParts: expect.any(Array), items: [term(input(REGION))] },
				},
			});
		},
	);

	it("leaves text no CSQL reading holds unrecognized", () => {
		expect(readSearchFilterRow("'village ='", filter, env)).toEqual({
			ok: false,
			unrecognized: true,
			reason: "differs:string",
		});
	});
});

describe("an ancestor's id compared with a chosen case's", () => {
	const PATIENTS = testUuid("csql-ancestor-patients");
	const HOUSEHOLDS = testUuid("csql-ancestor-households");
	const LINKED = testUuid("csql-ancestor-linked");
	/** The ancestor through `identifier`, typed `household`, whose id is the
	 *  household the worker chose before the patients' list. */
	function chosenHousehold(identifier: string): Expression {
		return {
			kind: "exists",
			via: {
				kind: "ancestor",
				via: [{ identifier, throughCaseType: "household" }],
			},
			where: eq(prop("household", "case_id"), {
				kind: "term",
				term: {
					kind: "session-datum",
					datum: { kind: "selected-case", module: HOUSEHOLDS },
				},
			}),
		};
	}
	/** Patients chosen after their household, whose Search field `linked`
	 *  holds `condition`. */
	function app(condition: Expression) {
		const config = caseListConfig([{ field: "case_name", header: "Name" }]);
		config.searchInputs = [
			advancedSearchInputDef(LINKED, "linked", "Linked", "text", condition),
		];
		return buildDoc({
			appName: "Households",
			caseTypes: [
				{ name: "household", properties: [] },
				{
					name: "patient",
					parent_type: "household",
					properties: [
						{ name: "village", label: proseText("Village"), data_type: "text" },
					],
				},
			],
			modules: [
				{
					uuid: "csql-ancestor-households",
					name: "Households",
					caseType: "household",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							name: "Visit household",
							type: "followup",
							fields: [f({ kind: "text", id: "note", label: "Note" })],
						},
					],
				},
				{
					uuid: "csql-ancestor-patients",
					name: "Patients",
					caseType: "patient",
					parentCaseModuleUuid: "csql-ancestor-households",
					caseListConfig: config,
					caseSearchConfig: {},
					forms: [
						{
							name: "Visit",
							type: "followup",
							fields: [f({ kind: "text", id: "seen", label: "Seen" })],
						},
					],
				},
			],
		});
	}

	// The entry `a-search-value-that-queries-cases-a-table-or-places` leaves out a property of
	// the case chosen in a menu. Written `datum = @case_id`, which Nova prints the other way
	// round, it is still that property: a row it alone keeps from printing back stays
	// unrecognized, and a row whose other restored-case query is what differs is the entry's.
	describe("a property of the case chosen in a menu", () => {
		const doc = app({ kind: "match-all" });
		const context = slotContext(
			doc,
			{ entity: "module", uuid: PATIENTS, slot: "case_search_filter" },
			new Map(),
		);
		if (context === undefined) throw new Error("No case list filter slot.");
		const DATUM = "instance('commcaresession')/session/data/parent_id";
		const CHOSEN = `instance('casedb')/casedb/case[@case_id = ${DATUM}]/case_name`;
		const MIRRORED = `instance('casedb')/casedb/case[${DATUM} = @case_id]/case_name`;
		const FOLDED = `count(instance('casedb')/casedb/case[@case_type = 'patient'][village = concat('x', 'y')])`;
		const read = (text: string) =>
			readSearchFilterRow(text, context, { doc, lookup: new Map() });

		it("holds the chosen case's property as Nova writes it", () => {
			expect(read(`concat("village = '", ${CHOSEN}, "'")`)).toMatchObject({
				ok: true,
				level: "guards",
			});
		});

		it.each([
			["alone", `concat("village = '", ${MIRRORED}, "'")`],
			[
				"beside a restored-case query that also differs",
				`concat("village = '", ${MIRRORED}, "' and village != '", ${FOLDED}, "'")`,
			],
		])(
			"leaves the chosen case's property written the other way round %s unrecognized",
			(_, text) => {
				expect(read(text)).toEqual({
					ok: false,
					unrecognized: true,
					reason: "differs:call",
				});
			},
		);

		it("places a row whose other restored-case query differs under the device query's entry", () => {
			expect(
				read(
					`concat("village = '", ${CHOSEN}, "' and village != '", ${FOLDED}, "'")`,
				),
			).toEqual({
				ok: false,
				claim: {
					entryId:
						"case-search/a-search-value-that-queries-cases-a-table-or-places",
					key: "schema:DefaultCaseSearchProperty.defaultValue",
					detail: { name: "_xpath_query", reason: "casedb" },
				},
			});
		});
	});

	for (const identifier of ["host", "parent"])
		it(`reads Nova's own row through \`${identifier}\`, which names no case type, back to the typed step that wrote it`, async () => {
			const condition = chosenHousehold(identifier);
			const doc = app(condition);
			const outcome = readHqApp(
				await inputFor(exportedBody(doc), {
					resolver: matchingResolver(
						"app-1",
						externalIdentityMap(doc, DERIVED_WIRE_IDENTITY),
					),
				}),
			);
			expect(outcome.kind === "account" ? outcome.findings : []).toEqual([]);
			if (outcome.kind !== "read") throw new Error("The export did not read.");
			// A condition that reads no Search field is the search's own, never the field's.
			const config = outcome.draft.doc.modules[PATIENTS]?.caseListConfig;
			expect(heldCondition(config, readsSearchField(condition))).toEqual(
				condition,
			);
		});
});

describe("a selection and a membership read back from Nova's own Search field", () => {
	const PATIENTS = testUuid("csql-selection-patients");
	const PICKED = testUuid("csql-selection-picked");
	const answer = term(input(PICKED));
	const selects = (
		values: readonly (ReturnType<typeof literal> | Expression)[],
		quantifier: "any" | "all",
		caseType = "patient",
	): Expression =>
		({
			kind: "multi-select-contains",
			property: { kind: "prop", caseType, property: "tags" },
			values,
			quantifier,
		}) as Expression;
	const visits = (where: Expression): Expression => ({
		kind: "exists",
		via: { kind: "subcase", identifier: "parent", ofCaseType: "visit" },
		where,
	});
	const a = literal("a");
	const b = literal("b");
	const whenPicked = (clause: Expression) => whenInput(input(PICKED), clause);
	const among = (...values: string[]): Expression => ({
		kind: "in",
		left: term(village),
		values: values.map((one) => literal(one)) as [
			ReturnType<typeof literal>,
			...ReturnType<typeof literal>[],
		],
	});
	/** Patients searched by an advanced field `picked` whose condition is `condition`. */
	function app(condition: Expression) {
		const config = caseListConfig([{ field: "case_name", header: "Name" }]);
		config.searchInputs = [
			advancedSearchInputDef(PICKED, "picked", "Picked", "text", condition),
		];
		return buildDoc({
			appName: "Selections",
			caseTypes: [
				{
					name: "patient",
					properties: [
						{
							name: "tags",
							label: proseText("Tags"),
							data_type: "multi_select",
						},
						{ name: "village", label: proseText("Village"), data_type: "text" },
					],
				},
				{
					name: "visit",
					parent_type: "patient",
					properties: [
						{
							name: "tags",
							label: proseText("Tags"),
							data_type: "multi_select",
						},
					],
				},
			],
			modules: [
				{
					uuid: "csql-selection-patients",
					name: "Patients",
					caseType: "patient",
					caseListConfig: config,
					caseSearchConfig: {},
					forms: [
						{
							name: "Visit",
							type: "followup",
							fields: [f({ kind: "text", id: "seen", label: "Seen" })],
						},
					],
				},
			],
		});
	}
	// Each condition, and the tree its export reads back as: the canonical
	// tree of the condition (`canonical.ts`, `selection-per-value` and
	// `csql-parenthesized-join`).
	const conditions: readonly {
		readonly name: string;
		readonly condition: Expression;
		readonly reads: Expression;
	}[] = [
		{
			name: "several fixed values, any of them (`selected` joined by or)",
			condition: selects([a, b], "any"),
			reads: selects([a, b], "any"),
		},
		{
			name: "several fixed values, all of them (`selected` joined by and)",
			condition: whenPicked(selects([a, b], "all")),
			reads: whenPicked(selects([a, b], "all")),
		},
		{
			name: "one fixed value, all of it (`selected`, which tests any)",
			condition: whenPicked(selects([a], "all")),
			reads: whenPicked(selects([a], "any")),
		},
		{
			name: "the answer's values, any of them (`selected-any`)",
			condition: whenPicked(selects([answer], "any")),
			reads: whenPicked(selects([answer], "any")),
		},
		{
			name: "the answer's values, all of them (`selected-all`)",
			condition: whenPicked(selects([answer], "all")),
			reads: whenPicked(selects([answer], "all")),
		},
		{
			name: "a fixed value and the answer's values, all of them",
			condition: whenPicked(selects([a, answer], "all")),
			reads: whenPicked(selects([a, answer], "all")),
		},
		{
			name: "a selection of several values in an `and`",
			condition: whenPicked(
				and(eq(village, term(literal("north"))), selects([a, b], "any")),
			),
			reads: whenPicked(
				and(eq(village, term(literal("north"))), selects([a, b], "any")),
			),
		},
		{
			name: "an `or` of one-value tests in an `and`, which prints the selection",
			condition: whenPicked(
				and(
					eq(village, term(literal("north"))),
					or(selects([a], "any"), selects([b], "any")),
				),
			),
			reads: whenPicked(
				and(eq(village, term(literal("north"))), selects([a, b], "any")),
			),
		},
		{
			name: "a related case's selection of several values",
			condition: visits(selects([a, b], "any", "visit")),
			reads: visits(selects([a, b], "any", "visit")),
		},
		{
			name: "a related case's `or` of one-value tests",
			condition: visits(
				or(selects([a], "any", "visit"), selects([b], "any", "visit")),
			),
			reads: visits(
				or(selects([a], "any", "visit"), selects([b], "any", "visit")),
			),
		},
		{
			// HQ's comparison of a date and time is the range from the value to
			// itself, so Nova prints the inequality as the not of that range.
			name: "a related case's inequality of a date and time with its last change",
			condition: visits(
				neq(
					term(datetimeLiteral("2025-12-31T23:59:59.5Z")),
					term(prop("visit", "last_modified")),
				),
			),
			reads: visits(
				neq(
					term(prop("visit", "last_modified")),
					term(datetimeLiteral("2025-12-31T23:59:59.5Z")),
				),
			),
		},
		{
			name: "a membership, alone and in an `or`",
			condition: or(among("north", "south"), selects([a], "any")),
			reads: or(among("north", "south"), selects([a], "any")),
		},
		{
			name: "a decoded false used as a numeric Search bound",
			condition: {
				kind: "gt",
				left: term(village),
				right: {
					kind: "value-list",
					nativeJson: "scalar",
					items: [term(literal(false))],
				},
			},
			reads: {
				kind: "gt",
				left: term(village),
				right: {
					kind: "value-list",
					nativeJson: "scalar",
					items: [term(literal(false))],
				},
			},
		},
		{
			name: "typed and empty Search JSON lists",
			condition: or(
				eq(village, {
					kind: "value-list",
					nativeJson: "array",
					items: [
						term({ kind: "literal", value: "1", searchJsonNumber: true }),
						term({ kind: "literal", value: "1.0", searchJsonNumber: true }),
						term({ kind: "literal", value: "-0e2", searchJsonNumber: true }),
						term(literal(true)),
						term(literal("north")),
					],
				}),
				eq(village, { kind: "value-list", nativeJson: "array", items: [] }),
			),
			reads: or(
				eq(village, {
					kind: "value-list",
					nativeJson: "array",
					items: [
						term({ kind: "literal", value: "1", searchJsonNumber: true }),
						term({ kind: "literal", value: "1.0", searchJsonNumber: true }),
						term({ kind: "literal", value: "-0e2", searchJsonNumber: true }),
						term(literal(true)),
						term(literal("north")),
					],
				}),
				eq(village, { kind: "value-list", nativeJson: "array", items: [] }),
			),
		},
		{
			name: "a list of values (`unwrap-list`)",
			condition: whenPicked(
				eq(village, {
					kind: "value-list",
					items: [term(literal("north")), answer],
				}),
			),
			reads: whenPicked(
				eq(village, {
					kind: "value-list",
					items: [term(literal("north")), answer],
				}),
			),
		},
	];
	for (const one of conditions)
		it(`reads ${one.name} back as its canonical tree, with no finding`, async () => {
			const doc = app(one.condition);
			const outcome = readHqApp(
				await inputFor(exportedBody(doc), {
					resolver: matchingResolver(
						"app-1",
						externalIdentityMap(doc, DERIVED_WIRE_IDENTITY),
					),
				}),
			);
			expect(outcome.kind === "account" ? outcome.findings : []).toEqual([]);
			if (outcome.kind !== "read") throw new Error("The export did not read.");
			// A condition that reads no Search field is the search's own, never the field's.
			const ownField = readsSearchField(one.condition);
			const read = heldCondition(
				outcome.draft.doc.modules[PATIENTS]?.caseListConfig,
				ownField,
			);
			expect(read).toEqual(one.reads);
			const context = slotContext(
				outcome.draft.doc,
				ownField
					? {
							entity: "module",
							uuid: PATIENTS,
							slot: "search_input_predicate",
							member: { searchInputUuid: PICKED },
						}
					: { entity: "module", uuid: PATIENTS, slot: "case_search_filter" },
				new Map(),
			);
			if (context === undefined) throw new Error("The condition has no slot.");
			expect(canonicalExpression(one.condition, context)).toEqual(one.reads);
		});
});

describe("a device's choice among a row's clauses", () => {
	const statusIs = (value: string): Expression =>
		eq(village, term(literal(value)));
	const choice: Expression = {
		kind: "switch",
		on: term(village),
		cases: [
			// biome-ignore lint/suspicious/noThenProperty: a case's value, never awaited.
			{ when: { kind: "literal", value: "a" }, then: statusIs("x") },
			// biome-ignore lint/suspicious/noThenProperty: a case's value, never awaited.
			{ when: { kind: "literal", value: "b" }, then: { kind: "match-none" } },
		],
		fallback: { kind: "match-all" },
	};
	it("reads HQ's own choice of each case of a switch whose subject reads the case as that switch", () => {
		expect(readSearchFilterRow(novaRow(choice, filter), filter, env)).toEqual({
			ok: true,
			predicate: choice,
			level: "exact",
			rewrites: [],
		});
	});

	it("names a property a choice's run reads where its marker stands: of the related case inside a relation's filter", () => {
		const outcome = term(prop("visit", "outcome"));
		const related: Expression = {
			kind: "exists",
			via: { kind: "subcase", identifier: "parent", ofCaseType: "visit" },
			where: {
				kind: "if",
				cond: eq(
					{
						kind: "coalesce",
						values: [term(literal("b")), term(literal("a"))],
					},
					term(literal("a")),
				),
				// biome-ignore lint/suspicious/noThenProperty: an expression branch, never awaited.
				then: { kind: "match-none" },
				else: eq(outcome, term(literal("x"))),
			},
		};
		const row = novaRow(related, filter);
		expect(searchRowProperties(row)).toEqual([]);
		expect(searchRowRelations(row, "patient").properties).toEqual([
			{ caseType: "visit", property: "outcome" },
		]);
	});
});
