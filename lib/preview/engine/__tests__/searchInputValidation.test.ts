import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, resolveCaseListConfig } from "@/lib/__tests__/docHelpers";
import {
	promptLookupContext,
	promptLookupRows,
} from "@/lib/commcare/__tests__/searchPromptFixture";
import { moduleExpressionContexts } from "@/lib/commcare/expressionContext";
import { generatedSearchChecks } from "@/lib/commcare/generatedSearchWording";
import { identityLookupWireNaming } from "@/lib/commcare/lookup/naming";
import { composeXPathQueryEmission } from "@/lib/commcare/suite/case-search/xpathQuery";
import {
	advancedSearchInputDef,
	type CaseListConfig,
	COMMCARE_SEARCH_INVALID_MESSAGE,
	hiddenSearchInputDef,
	SEARCH_INPUT_REQUIRED_DEFAULT_MESSAGE,
	simpleSearchInputDef,
} from "@/lib/domain";
import {
	and,
	concat,
	count,
	dateAdd,
	datetimeCoerce,
	double,
	eq,
	gt,
	gte,
	ifExpr,
	input,
	isBlank,
	literal,
	matchAll,
	matchesPattern,
	matchNone,
	neq,
	or,
	prop,
	sessionContext,
	sessionUser,
	subcasePath,
	tableColumn,
	tableLookup,
	term,
	today,
	whenInput,
	within,
} from "@/lib/domain/expression";
import {
	ANDROID_RULES,
	androidDevice,
	WEB_APPS_RULES,
	webAppsDevice,
} from "@/lib/preview/engine/__tests__/fixtures/previewDevices";
import { projectWorkerModule } from "../../workerModule";
import { evaluateAsync } from "../../xpath/asyncEvaluator";
import { toBoolean } from "../../xpath/coerce";
import { previewDataRefusalOf } from "../dataRefusal";
import {
	type PreviewSearchSessionValues,
	previewAsMe,
	previewSessionValues,
} from "../identity";
import { previewLookupData } from "../lookupEvaluation";
import { searchForBlankKey } from "../runtimeBindings";
import {
	evaluateSearchCsqlRuntime,
	moduleSearchReadsCaseDatabase,
	parseSearchCsqlRuntimeWire,
	pendingSearchPromptData,
	searchCsqlForRead,
	searchCsqlRejected,
} from "../searchCsqlRuntime";
import type { SearchScreenXPath } from "../searchExpressionEvaluation";
import {
	manualSearchSubmission,
	searchFindsNothing,
	searchInputRuntimeGlobalError,
	searchInputRuntimeQuoteErrors,
	searchInputSubmissionErrors,
	searchInputSubmissionErrorsOnDevice,
} from "../searchInputValidation";
import {
	openSearchRunState,
	untouchedSearchAnswers,
	webSearchOpeningState,
} from "../searchRunState";

/** The worker's side of the device path: the printed text over the
 * instances it was sent with, through the real async evaluator. */
async function evaluateOnWorker(xpath: SearchScreenXPath): Promise<boolean> {
	return toBoolean(
		await evaluateAsync(xpath.source, {
			contextPath: "",
			position: 1,
			getValue: () => undefined,
			resolveXPathInstance: (instanceId) => xpath.instances.get(instanceId),
		}),
	);
}

const FIRST = testUuid("00000000-0000-0000-0000-0000000000a1");
const SECOND = testUuid("00000000-0000-0000-0000-0000000000a2");
const THIRD = testUuid("00000000-0000-0000-0000-0000000000a3");

function locationInput(uuid: typeof FIRST, name: string, property: string) {
	return advancedSearchInputDef(
		uuid,
		name,
		name,
		"text",
		whenInput(
			input(uuid),
			within(prop("patient", property), input(uuid), 10, "kilometers"),
		),
	);
}

it.each(["direct", "alias", "worker guard"] as const)(
	"keeps a cleared hidden answer absent on a %s Results check",
	async (source) => {
		const message = "Leave Region blank.";
		const validation = {
			rule: eq(count(term(input(SECOND))), literal(0)),
			message,
		};
		const name = source === "direct" ? "phone" : "lookup";
		const config: CaseListConfig = {
			...resolveCaseListConfig({
				columns: [],
				searchInputs: [
					hiddenSearchInputDef(
						SECOND,
						"region",
						"Region",
						term(literal("north")),
					),
					source === "worker guard"
						? advancedSearchInputDef(FIRST, name, "Phone", "text", matchAll(), {
								validation,
							})
						: simpleSearchInputDef(FIRST, name, "Phone", "text", "phone", {
								validation,
							}),
				],
			}),
			...(source === "worker guard" && {
				searchCondition: ifExpr(
					matchesPattern(sessionContext("username"), "^asha$"),
					whenInput(input(FIRST), eq(prop("patient", "phone"), input(FIRST))),
					matchAll(),
				),
			}),
		};
		const session = {
			context: { username: "asha" },
			user: {},
			userPropertySlugs: {},
		};
		const environment = validationEnvironment(config);
		const omitted = new Map([[name, "123"]]);
		const supplied = new Map(omitted).set("region", "north");
		for (const [values, opening, expected] of [
			[omitted, false, undefined],
			[omitted, true, message],
			[supplied, false, message],
		] as const) {
			const args = [
				WEB_APPS_RULES,
				config,
				"patient",
				values,
				session,
				opening
					? { ...environment, openingSearch: true as const }
					: environment,
			] as const;
			expect(searchInputSubmissionErrors(...args).get(name)).toBe(expected);
			const checked = await searchInputSubmissionErrorsOnDevice(...args, {
				evaluateOnDevice: evaluateOnWorker,
			});
			expect(checked.get(name)).toBe(expected);
		}
		expect(omitted.has("region")).toBe(false);
		expect(
			searchInputSubmissionErrors(
				ANDROID_RULES,
				config,
				"patient",
				supplied,
				session,
				environment,
			).size,
		).toBe(0);
	},
);

describe("a Search answer containing both quotation marks", () => {
	const value = `O'Brien said "hello"`;
	const worker = previewAsMe({ id: "worker", name: "Worker" });
	const android = previewSessionValues(worker, androidDevice());
	const web = previewSessionValues(worker, webAppsDevice());

	it("stops a generated match at the Web Apps prompt and sends it on Android", async () => {
		const config = resolveCaseListConfig({
			columns: [],
			searchInputs: [
				simpleSearchInputDef(FIRST, "lookup", "Phone", "text", "phone"),
			],
		});
		const environment = validationEnvironment(config);
		const answers = new Map([["lookup", value]]);
		for (const [rules, session] of [
			[ANDROID_RULES, android],
			[WEB_APPS_RULES, web],
		] as const) {
			const args = [
				rules,
				config,
				"patient",
				answers,
				session,
				environment,
			] as const;
			const errors = searchInputSubmissionErrors(...args);
			const screen = await searchInputSubmissionErrorsOnDevice(...args, {
				evaluateOnDevice: evaluateOnWorker,
			});
			expect(screen).toEqual(errors);
			if (rules === WEB_APPS_RULES)
				expect(errors.get("lookup")).toContain("quotation mark");
			else expect(errors.size).toBe(0);
		}
		// The Server Action can also receive just the answers.
		expect(
			searchFindsNothing(config, "patient", answers, android, environment),
		).toBe(true);
	});

	it.each(["alias", "direct", "hidden", "unused", "session"] as const)(
		"folds only rejected Android request rows for a %s value",
		async (source) => {
			const name = source === "alias" ? "lookup" : "phone";
			const config: CaseListConfig = {
				...resolveCaseListConfig({
					columns: [],
					searchInputs:
						source === "session"
							? []
							: [
									source === "hidden" || source === "unused"
										? hiddenSearchInputDef(
												FIRST,
												name,
												"Phone",
												term(literal("start")),
											)
										: simpleSearchInputDef(
												FIRST,
												name,
												"Phone",
												"text",
												"phone",
											),
								],
				}),
				...(source === "hidden"
					? {
							searchCondition: whenInput(
								input(FIRST),
								eq(prop("patient", "phone"), input(FIRST)),
							),
						}
					: source === "session"
						? {
								searchCondition: eq(
									prop("patient", "phone"),
									sessionContext("username"),
								),
							}
						: {}),
			};
			const environment = validationEnvironment(config);
			const wire = await evaluateSearchCsqlRuntime({
				...environment,
				caseListConfig: config,
				answers: source === "session" ? new Map() : new Map([[name, value]]),
				session: { ...android, context: { username: value } },
				caseDatabase: null,
			});
			const folded = searchCsqlForRead({
				...environment,
				caseListConfig: config,
				keyed: false,
				wire:
					wire && parseSearchCsqlRuntimeWire(JSON.parse(JSON.stringify(wire))),
			});
			expect(folded.query).toEqual({
				kind:
					source === "direct" || source === "unused"
						? "match-all"
						: "match-none",
			});
		},
	);
});

describe("searchInputRuntimeQuoteErrors", () => {
	if (promptLookupContext.kind !== "available")
		throw new Error("The prompt fixture needs its lookup tables.");
	const tables = promptLookupContext.definitions;

	it("checks the answer synchronously when normalization skips the pattern", () => {
		const username = term(sessionContext("username"));
		const config: CaseListConfig = {
			...resolveCaseListConfig({
				columns: [],
				searchInputs: [
					advancedSearchInputDef(FIRST, "query", "Query", "text", matchAll()),
				],
			}),
			searchCondition: ifExpr(
				and(
					eq(
						{ kind: "call", fn: "normalize-space", args: [username] },
						literal("match"),
					),
					matchesPattern(username, "^m"),
				),
				matchAll(),
				whenInput(input(FIRST), eq(prop("patient", "case_name"), input(FIRST))),
			),
		};
		const errors = searchInputRuntimeQuoteErrors(
			config,
			"patient",
			new Map([["query", `O'Brien said "hello"`]]),
			{ context: { username: "skip" }, user: {}, userPropertySlugs: {} },
			validationEnvironment(config),
		);
		expect(errors.get("query")).toContain("quotation mark");
	});

	it("checks an answer only on the branch chosen by a worker pattern", async () => {
		const config: CaseListConfig = {
			...resolveCaseListConfig({
				columns: [],
				searchInputs: [
					advancedSearchInputDef(FIRST, "query", "Query", "text", matchAll()),
				],
			}),
			searchCondition: ifExpr(
				// Also used in generated trim calls. A hand-written pattern
				// must still use Java's end-of-line behavior.
				matchesPattern(sessionContext("username"), "^ | $"),
				whenInput(input(FIRST), eq(prop("patient", "case_name"), input(FIRST))),
				matchAll(),
			),
		};
		const answers = new Map([["query", `O'Brien said "hello"`]]);
		const environment = validationEnvironment(config);
		for (const username of ["x \u2028", "ben"]) {
			const session: PreviewSearchSessionValues = {
				context: { username },
				user: {},
				userPropertySlugs: {},
			};
			expect(
				searchInputRuntimeQuoteErrors(
					config,
					"patient",
					answers,
					session,
					environment,
				).size,
			).toBe(0);
			const checked = await searchInputSubmissionErrorsOnDevice(
				WEB_APPS_RULES,
				config,
				"patient",
				answers,
				session,
				environment,
				{ evaluateOnDevice: evaluateOnWorker },
			);
			if (username === "x \u2028")
				expect(checked.get("query")).toContain("quotation mark");
			else expect(checked.size).toBe(0);
		}
	});

	it("checks a worker's active filter before the opening answers become widget values", async () => {
		const prompts = [
			simpleSearchInputDef(SECOND, "phone", "Phone", "text", "phone", {
				allowBlank: true,
				default: term(literal("")),
			}),
			advancedSearchInputDef(FIRST, "query", "Name", "text", matchAll(), {
				default: term(literal(`A'da#,#"Maya"`)),
				validation: {
					rule: gt(count(term(input(SECOND))), literal(0)),
					message: "Please include a phone number.",
				},
			}),
		];
		const config: CaseListConfig = {
			...resolveCaseListConfig({ columns: [], searchInputs: prompts }),
			searchCondition: ifExpr(
				matchesPattern(sessionContext("username"), "^asha$"),
				whenInput(input(FIRST), eq(prop("patient", "case_name"), input(FIRST))),
				matchAll(),
			),
		};
		const world = validationEnvironment(config);
		for (const username of ["asha", "ben"]) {
			const session = {
				context: { username },
				user: {},
				userPropertySlugs: {},
			};
			const opening = webSearchOpeningState(
				prompts,
				openSearchRunState("patients", prompts, session, world),
			);
			expect(opening.draft.has("query")).toBe(false);
			const submit = (posted: Map<string, string>, fresh = false) =>
				manualSearchSubmission(
					WEB_APPS_RULES,
					config,
					"patient",
					posted,
					session,
					world,
					{
						openingAnswers: fresh ? untouchedSearchAnswers(opening) : undefined,
						evaluateOnDevice: evaluateOnWorker,
					},
				);
			const first = await submit(
				new Map(opening.widgetAnswers(opening.draft)),
				true,
			);
			expect(first.openingBlocked).toBe(username === "asha");
			if (username === "asha")
				expect(first.errors.get("query")).toContain("quotation mark");
			else expect(first.errors.size).toBe(0);

			const edited = new Map([["query", "Ada"]]);
			expect((await submit(edited)).errors.get("query")).toBe(
				"Please include a phone number.",
			);
			edited.set(searchForBlankKey("phone"), "true");
			expect((await submit(edited)).errors.size).toBe(0);
		}
	});

	it("waits for the worker's groups before checking the chosen branch", async () => {
		const config: CaseListConfig = {
			...resolveCaseListConfig({
				columns: [],
				searchInputs: [
					advancedSearchInputDef(FIRST, "query", "Query", "text", matchAll()),
				],
			}),
			searchCondition: ifExpr(
				matchesPattern(count({ kind: "worker-groups", where: [] }), "^1$"),
				whenInput(input(FIRST), eq(prop("patient", "case_name"), input(FIRST))),
				matchAll(),
			),
		};
		const groups = [
			{ id: "north", name: "North", details: [] },
			{ id: "south", name: "South", details: [] },
		];
		const environment = validationEnvironment(config);
		const { doc, moduleUuid } = environment;
		const menu = doc.modules[moduleUuid];
		expect(moduleSearchReadsCaseDatabase(menu)).toBe(true);
		expect(
			pendingSearchPromptData(doc, menu, { cases: true, lookup: false }),
		).toBe("cases");
		expect(
			pendingSearchPromptData(doc, menu, { cases: false, lookup: true }),
		).toBeUndefined();
		for (const size of [1, 2]) {
			const errors = await searchInputSubmissionErrorsOnDevice(
				WEB_APPS_RULES,
				config,
				"patient",
				new Map([["query", `O'Brien said "hello"`]]),
				undefined,
				{
					...environment,
					caseDatabase: {
						rows: [],
						indices: [],
						workerGroups: groups.slice(0, size),
					},
				},
				{ evaluateOnDevice: evaluateOnWorker },
			);
			if (size === 1) expect(errors.get("query")).toContain("quotation mark");
			else expect(errors.size).toBe(0);
		}
	});

	it("waits for case or place counts that choose an advanced prompt's guard", () => {
		for (const rows of [
			count({ kind: "cases", source: "casedb", where: [] }),
			count({ kind: "locations", where: [] }),
		]) {
			const predicate = ifExpr(
				matchesPattern(rows, "^0$"),
				whenInput(input(FIRST), eq(prop("patient", "case_name"), input(FIRST))),
				matchAll(),
			);
			const { doc, moduleUuid } = validationEnvironment(
				resolveCaseListConfig({
					columns: [],
					searchInputs: [
						advancedSearchInputDef(FIRST, "query", "Query", "text", predicate),
					],
				}),
			);
			const menu = doc.modules[moduleUuid];
			expect(
				pendingSearchPromptData(doc, menu, { cases: true, lookup: false }),
			).toBe("cases");
		}
	});

	it("waits for a lookup behind a guard and judges the answer over its rows", async () => {
		const countRows = count({
			kind: "table-rows",
			tableId: tables[0].id,
			where: [],
		});
		const config = resolveCaseListConfig({
			columns: [],
			searchInputs: [
				advancedSearchInputDef(FIRST, "query", "Query", "text", matchAll()),
			],
			searchCondition: ifExpr(
				matchesPattern(countRows, "^3$"),
				whenInput(input(FIRST), eq(prop("patient", "case_name"), input(FIRST))),
				matchAll(),
			),
		});
		const environment = validationEnvironment(config);
		const { doc, moduleUuid } = environment;
		const menu = doc.modules[moduleUuid];
		expect(moduleSearchReadsCaseDatabase(menu)).toBe(false);
		expect(
			pendingSearchPromptData(doc, menu, { cases: true, lookup: true }),
		).toBe("lookup");
		expect(
			pendingSearchPromptData(doc, menu, { cases: true, lookup: false }),
		).toBeUndefined();
		const errors = await searchInputSubmissionErrorsOnDevice(
			WEB_APPS_RULES,
			config,
			"patient",
			new Map([["query", `O'Brien said "hello"`]]),
			undefined,
			{
				...environment,
				lookup: previewLookupData({
					projectRevision: "1",
					definitions: tables,
					rowsByTable: promptLookupRows,
				}),
			},
			{ evaluateOnDevice: evaluateOnWorker },
		);
		expect(errors.get("query")).toContain("quotation mark");
	});

	it("checks an independent prompt while request-only fixtures are loading", () => {
		const config = resolveCaseListConfig({
			columns: [],
			searchInputs: [
				advancedSearchInputDef(
					FIRST,
					"query",
					"Query",
					"text",
					whenInput(
						input(FIRST),
						eq(prop("patient", "case_name"), input(FIRST)),
					),
				),
			],
			searchCondition: ifExpr(
				gt(
					count({ kind: "worker-groups", where: [] }),
					count({
						kind: "table-rows",
						tableId: tables[0].id,
						where: [],
					}),
				),
				eq(prop("patient", "label"), literal("North")),
				matchAll(),
			),
		});
		const environment = validationEnvironment(config);
		const { doc, moduleUuid } = environment;
		const menu = doc.modules[moduleUuid];
		expect(moduleSearchReadsCaseDatabase(menu)).toBe(true);
		expect(
			pendingSearchPromptData(doc, menu, { cases: true, lookup: true }),
		).toBeUndefined();
		const errors = searchInputRuntimeQuoteErrors(
			config,
			"patient",
			new Map([["query", `O'Brien said "hello"`]]),
			undefined,
			{ ...environment, caseDatabase: null },
		);
		expect(errors.get("query")).toContain("quotation mark");
	});

	function dateLookup() {
		const [regions] = tables;
		const [code, label] = regions.columns;
		const rows = promptLookupRows.get(regions.id);
		if (!rows) throw new Error("The prompt fixture needs regions.");
		const dates = previewLookupData({
			projectRevision: "1",
			definitions: [
				{
					...regions,
					columns: [code, { ...label, dataType: "date" }],
				},
			],
			rowsByTable: new Map([
				[
					regions.id,
					rows.map((row) => ({
						...row,
						values: {
							[code.id]: row.values[code.id],
							[label.id]: "2026-01-01",
						},
					})),
				],
			]),
		});
		const date = tableLookup(
			regions.id,
			label.id,
			eq(tableColumn(regions.id, code.id), literal("north")),
		);
		return { date, dates };
	}

	it.each(["and", "or"])(
		"keeps a group's prompt check independent of a typed lookup date under %s",
		async (operator) => {
			const { date, dates } = dateLookup();
			const byDate = eq(
				prop("patient", "due_date"),
				dateAdd(date, "days", term(literal(1))),
			);
			const byName = ifExpr(
				matchesPattern(count({ kind: "worker-groups", where: [] }), "^1$"),
				whenInput(input(FIRST), eq(prop("patient", "case_name"), input(FIRST))),
				matchAll(),
			);
			const config = resolveCaseListConfig({
				columns: [],
				searchInputs: [
					advancedSearchInputDef(FIRST, "query", "Query", "text", matchAll(), {
						validation: {
							rule: neq(input(FIRST), literal("[")),
							message: "Choose another name.",
						},
					}),
				],
				searchCondition:
					operator === "and" ? and(byDate, byName) : or(byDate, byName),
			});
			const environment = validationEnvironment(config);
			const { doc, moduleUuid } = environment;
			const menu = doc.modules[moduleUuid];
			// The guard inspection never makes an untyped request exportable.
			const untyped = identityLookupWireNaming();
			expect(() =>
				composeXPathQueryEmission(
					config,
					"patient",
					moduleExpressionContexts(doc, moduleUuid, untyped),
					untyped,
				),
			).toThrow("cannot choose between");
			expect(generatedSearchChecks(doc, moduleUuid)).toEqual(
				generatedSearchChecks(doc, moduleUuid, dates.naming),
			);
			const projected = projectWorkerModule(doc, "eng", moduleUuid);
			expect(projected?.caseListConfig?.searchInputs[0]?.name).toBe("query");
			for (const lookup of [undefined, dates]) {
				expect(
					pendingSearchPromptData(
						doc,
						menu,
						{
							cases: true,
							lookup: !lookup,
						},
						lookup,
					),
				).toBe("cases");
				expect(
					pendingSearchPromptData(
						doc,
						menu,
						{
							cases: false,
							lookup: !lookup,
						},
						lookup,
					),
				).toBeUndefined();
				const check = (query: string) =>
					searchInputSubmissionErrorsOnDevice(
						WEB_APPS_RULES,
						config,
						"patient",
						new Map([["query", query]]),
						undefined,
						{
							...environment,
							lookup,
							caseDatabase: {
								rows: [],
								indices: [],
								workerGroups: [{ id: "north", name: "North", details: [] }],
							},
						},
						{ language: "eng", evaluateOnDevice: evaluateOnWorker },
					);
				expect((await check("Ben")).size).toBe(0);
				const errors = await check(`O'Brien said "hello"`);
				expect(errors.get("query")).toContain("Choose another name.");
				expect(errors.get("query")).toContain("quotation mark");
			}
		},
	);

	it("checks a calendar quantity inside nested shifts even while their result-only table is missing", () => {
		const { date, dates } = dateLookup();
		const predicate = whenInput(
			input(FIRST),
			eq(
				prop("patient", "due_date"),
				dateAdd(
					dateAdd(date, "days", term(literal(1))),
					"months",
					double(term(input(FIRST))),
				),
			),
		);
		const config = resolveCaseListConfig({
			columns: [],
			searchInputs: [
				advancedSearchInputDef(FIRST, "months", "Months", "text", predicate),
			],
		});
		const environment = validationEnvironment(config);
		const { doc, moduleUuid } = environment;
		expect(
			pendingSearchPromptData(doc, doc.modules[moduleUuid], {
				cases: false,
				lookup: true,
			}),
		).toBeUndefined();
		for (const lookup of [undefined, dates]) {
			const check = (months: string) =>
				searchInputRuntimeQuoteErrors(
					config,
					"patient",
					new Map([["months", months]]),
					undefined,
					{ ...environment, lookup },
					{ language: "eng" },
				);
			expect(check("1.5").get("months")).toContain("whole number");
			expect(check("2").size).toBe(0);
			expect(check("").size).toBe(0);
		}
	});

	it("rejects only the direct prompt value CSQL cannot quote faithfully", () => {
		const config: CaseListConfig = resolveCaseListConfig({
			columns: [],
			searchInputs: [
				advancedSearchInputDef(
					FIRST,
					"query",
					"Query",
					"text",
					whenInput(
						input(FIRST),
						eq(prop("patient", "case_name"), input(FIRST)),
					),
				),
			],
		});

		expect(
			searchInputRuntimeQuoteErrors(
				config,
				"patient",
				new Map([["query", `O'Brien said "hello"`]]),
				undefined,
				validationEnvironment(config),
			).get("query"),
		).toContain("quotation mark");
		for (const accepted of ["O'Brien", 'She said "hello"', "plain text"]) {
			expect(
				searchInputRuntimeQuoteErrors(
					config,
					"patient",
					new Map([["query", accepted]]),
					undefined,
					validationEnvironment(config),
				).size,
				accepted,
			).toBe(0);
		}
	});

	it("keeps JS replacement metacharacters in a typed value inert", () => {
		// Worker-entered replacement metacharacters are ordinary search bytes.
		const config: CaseListConfig = resolveCaseListConfig({
			columns: [],
			searchInputs: [
				advancedSearchInputDef(
					FIRST,
					"query",
					"Query",
					"text",
					whenInput(
						input(FIRST),
						eq(prop("patient", "case_name"), input(FIRST)),
					),
				),
			],
		});

		expect(
			searchInputRuntimeQuoteErrors(
				config,
				"patient",
				new Map([["query", `$' O'Brien said "hello"`]]),
				undefined,
				validationEnvironment(config),
			).get("query"),
		).toContain("quotation mark");
		for (const accepted of ["$&", "$$", "pay $& now"]) {
			expect(
				searchInputRuntimeQuoteErrors(
					config,
					"patient",
					new Map([["query", accepted]]),
					undefined,
					validationEnvironment(config),
				).size,
				accepted,
			).toBe(0);
		}
	});

	it.each([
		"instance('commcaresession')/session/context/username",
		"instance('search-input:results')/input/field[@name='second']",
	])("keeps XPath-looking prompt bytes inert: %s", (value) => {
		const config = resolveCaseListConfig({
			columns: [],
			searchInputs: [
				advancedSearchInputDef(
					FIRST,
					"first",
					"First",
					"text",
					whenInput(
						input(FIRST),
						eq(prop("patient", "case_name"), input(FIRST)),
					),
				),
				advancedSearchInputDef(SECOND, "second", "Second", "text", matchAll()),
			],
		});
		const session = {
			context: { username: 'The "Boss"' },
			user: {},
			userPropertySlugs: {},
		};
		expect([
			...searchInputRuntimeQuoteErrors(
				config,
				"patient",
				new Map([
					["first", value],
					["second", 'The "Boss"'],
				]),
				session,
				validationEnvironment(config),
			),
		]).toEqual([]);
		expect(
			searchInputRuntimeQuoteErrors(
				config,
				"patient",
				new Map([
					["first", `${value} "quoted"`],
					["second", "plain"],
				]),
				session,
				validationEnvironment(config),
			).get("first"),
		).toContain("quotation mark");
	});

	it("rejects a computed output that combines individually safe answers", () => {
		const combined = whenInput(
			input(FIRST),
			whenInput(
				input(SECOND),
				eq(
					prop("patient", "label"),
					concat(term(input(FIRST)), term(input(SECOND))),
				),
			),
		);
		const config: CaseListConfig = resolveCaseListConfig({
			columns: [],
			searchInputs: [
				advancedSearchInputDef(FIRST, "first", "First", "text", combined),
				advancedSearchInputDef(SECOND, "second", "Second", "text", matchAll()),
			],
		});

		const errors = searchInputRuntimeQuoteErrors(
			config,
			"patient",
			new Map([
				["first", "O'Brien"],
				["second", 'The "Boss"'],
			]),
			undefined,
			validationEnvironment(config),
		);
		expect([...errors.keys()].sort()).toEqual(["first", "second"]);
		expect(
			searchInputRuntimeQuoteErrors(
				config,
				"patient",
				new Map([
					["first", "O'Brien"],
					["second", "The Boss"],
				]),
				undefined,
				validationEnvironment(config),
			).size,
		).toBe(0);
	});

	it("evaluates session bytes inside the same computed rejection condition", () => {
		const config: CaseListConfig = resolveCaseListConfig({
			columns: [],
			searchInputs: [
				advancedSearchInputDef(
					FIRST,
					"query",
					"Query",
					"text",
					whenInput(
						input(FIRST),
						eq(
							prop("patient", "label"),
							concat(term(input(FIRST)), term(sessionUser("nickname"))),
						),
					),
				),
			],
		});

		const errors = searchInputRuntimeQuoteErrors(
			config,
			"patient",
			new Map([["query", "O'Brien"]]),
			{
				context: {},
				user: { nickname: 'The "Boss"' },
				userPropertySlugs: {},
			},
			validationEnvironment(config),
		);
		expect([...errors.keys()]).toEqual(["query"]);
	});

	it("lets a worker pattern read the same answer the other branch uses as a month count", async () => {
		const months = input(FIRST);
		const predicate = whenInput(
			months,
			ifExpr(
				matchesPattern(months, "^unknown$"),
				eq(prop("patient", "label"), literal("unknown")),
				eq(
					prop("patient", "due_date"),
					dateAdd(today(), "months", double(term(months))),
				),
			),
		);
		const config = resolveCaseListConfig({
			columns: [],
			searchInputs: [
				advancedSearchInputDef(FIRST, "months", "Months", "text", predicate),
			],
		});
		const environment = validationEnvironment(config);
		const check = (value: string) =>
			searchInputSubmissionErrorsOnDevice(
				WEB_APPS_RULES,
				config,
				"patient",
				new Map([["months", value]]),
				undefined,
				environment,
				{ evaluateOnDevice: evaluateOnWorker },
			);
		expect((await check("unknown")).size).toBe(0);
		expect((await check("2")).size).toBe(0);
		// Core's number() and HQ's double() both accept an ISO date as days.
		expect((await check("2026-01-01")).size).toBe(0);
		for (const value of ["other", "1.5"])
			expect((await check(value)).get("months")).toContain("whole number");
	});

	it("rejects fractional calendar quantities but keeps blank prompts optional", () => {
		const predicate = whenInput(
			input(FIRST),
			eq(
				prop("patient", "due_date"),
				dateAdd(today(), "months", double(term(input(FIRST)))),
			),
		);
		const config: CaseListConfig = resolveCaseListConfig({
			columns: [],
			searchInputs: [
				advancedSearchInputDef(FIRST, "months", "Months", "text", predicate),
			],
		});

		expect(
			searchInputSubmissionErrors(
				WEB_APPS_RULES,
				config,
				"patient",
				new Map([["months", "1.5"]]),
				undefined,
				validationEnvironment(config),
			).get("months"),
		).toContain("whole number");
		expect(
			searchInputSubmissionErrors(
				WEB_APPS_RULES,
				config,
				"patient",
				new Map([["months", "2"]]),
				undefined,
				validationEnvironment(config),
			).size,
		).toBe(0);
		expect(
			searchInputSubmissionErrors(
				WEB_APPS_RULES,
				config,
				"patient",
				new Map([["months", ""]]),
				undefined,
				validationEnvironment(config),
			).size,
		).toBe(0);
	});

	it("distinguishes a child-count guard from HQ refusing a bare date on both platforms", async () => {
		const threshold = input(FIRST);
		const predicate = whenInput(
			threshold,
			ifExpr(
				eq(threshold, literal("unknown")),
				eq(prop("patient", "label"), literal("unknown")),
				gt(count(subcasePath("parent", "child")), double(term(threshold))),
			),
		);
		const config = resolveCaseListConfig({
			columns: [],
			searchInputs: [
				advancedSearchInputDef(FIRST, "minimum", "Minimum", "text", predicate),
			],
		});
		const environment = validationEnvironment(config);
		const worker = previewAsMe({ id: "worker", name: "Worker" });
		const above = (minimum: number) =>
			gt(count(subcasePath("parent", "child")), literal(minimum));
		const blocked = { kind: "match-none" } as const;
		for (const [value, expected] of [
			[undefined, matchAll()],
			["unknown", eq(prop("patient", "label"), literal("unknown"))],
			["-0", above(0)],
			["-00", above(0)],
			["-.0", above(0)],
			["1970-01-01", above(0)],
			["2", above(2)],
			["-1", blocked],
			["Infinity", blocked],
			["9".repeat(310), blocked],
			["2 or 3", blocked],
			["2026-01-01", "child-count"],
		] as const) {
			const answers = new Map<string, string>();
			if (value !== undefined) answers.set("minimum", value);
			for (const [rules, device] of [
				[WEB_APPS_RULES, webAppsDevice()],
				[ANDROID_RULES, androidDevice()],
			] as const) {
				const session = previewSessionValues(worker, device);
				const errors = await searchInputSubmissionErrorsOnDevice(
					rules,
					config,
					"patient",
					answers,
					session,
					environment,
					{ evaluateOnDevice: evaluateOnWorker },
				);
				if (expected === blocked && rules.searchFieldChecks) {
					expect(errors.get("minimum")).toContain("zero or greater");
					continue;
				}
				expect(errors.size).toBe(0);
				expect(
					searchFindsNothing(config, "patient", answers, session, environment),
				).toBe(expected === blocked);
				const wire = await evaluateSearchCsqlRuntime({
					...environment,
					caseListConfig: config,
					answers,
					session,
					caseDatabase: null,
				});
				if (!wire) throw new Error("Missing Search request");
				expect(wire.unevaluated).toBeUndefined();
				expect(searchCsqlRejected(wire)).toBe(expected === blocked);
				const folded = searchCsqlForRead({
					...environment,
					caseListConfig: config,
					keyed: false,
					wire,
				});
				// Core's number() accepts dates as days, but only a zero
				// changes spelling. HQ cannot parse a bare date as an integer.
				if (expected === "child-count") {
					expect(Object.values(wire.segments)).toContain(value);
					expect(folded.nativeRefusal).toBe("child-count");
				} else {
					expect(folded.nativeRefusal).toBeUndefined();
					expect(folded.query).toEqual(expected);
				}
			}
		}
	});

	it("rejects negative or fractional prompted child-count bounds", () => {
		const predicate = whenInput(
			input(FIRST),
			gt(count(subcasePath("parent", "child")), double(term(input(FIRST)))),
		);
		const config: CaseListConfig = resolveCaseListConfig({
			columns: [],
			searchInputs: [
				advancedSearchInputDef(FIRST, "minimum", "Minimum", "text", predicate),
			],
		});

		for (const invalid of ["-1", "+1", "1e3", "1.5", "not a number"]) {
			expect(
				searchInputSubmissionErrors(
					WEB_APPS_RULES,
					config,
					"patient",
					new Map([["minimum", invalid]]),
					undefined,
					validationEnvironment(config),
				).get("minimum"),
			).toContain("zero or greater");
		}
		for (const valid of [
			"0",
			"-0",
			"-0.0",
			"-00",
			"-.0",
			"1970-01-01",
			"1.0",
		]) {
			expect(
				searchInputSubmissionErrors(
					WEB_APPS_RULES,
					config,
					"patient",
					new Map([["minimum", valid]]),
					undefined,
					validationEnvironment(config),
				).size,
			).toBe(0);
		}
	});

	it("keeps two independent location prompts' errors independent", () => {
		const config: CaseListConfig = resolveCaseListConfig({
			columns: [],
			searchInputs: [
				locationInput(FIRST, "near_home", "home_location"),
				locationInput(SECOND, "near_work", "work_location"),
			],
		});

		const errors = searchInputSubmissionErrors(
			WEB_APPS_RULES,
			config,
			"patient",
			new Map([
				["near_home", "not a location"],
				["near_work", "42.3601 -71.0589"],
			]),
			undefined,
			validationEnvironment(config),
		);
		expect([...errors.keys()]).toEqual(["near_home"]);
		expect(errors.get("near_home")).toContain("latitude and longitude");
	});

	it("accepts Nova's intentional location forms", () => {
		const config: CaseListConfig = resolveCaseListConfig({
			columns: [],
			searchInputs: [locationInput(FIRST, "nearby", "location")],
		});

		for (const value of [
			"42.3601 -71.0589",
			"42.3601, -71.0589",
			"  42.3601\t-71.0589  ",
			"42.3601 -71.0589 NaN NaN",
		]) {
			expect(
				searchInputSubmissionErrors(
					WEB_APPS_RULES,
					config,
					"patient",
					new Map([["nearby", value]]),
					undefined,
					validationEnvironment(config),
				),
				value,
			).toEqual(new Map());
		}
	});

	it("rejects malformed, ambiguous, and target-incompatible locations", () => {
		const config: CaseListConfig = resolveCaseListConfig({
			columns: [],
			searchInputs: [locationInput(FIRST, "nearby", "location")],
		});

		for (const value of [
			"42",
			"42 -71 0",
			"42 -71 0 1 2",
			"91 0",
			"0 181",
			"+42 -71",
			"4.2e1 -71",
			"40,7 -74,0",
			"42\u00a0-71",
		]) {
			expect(
				searchInputSubmissionErrors(
					WEB_APPS_RULES,
					config,
					"patient",
					new Map([["nearby", value]]),
					undefined,
					validationEnvironment(config),
				).get("nearby"),
				value,
			).toContain("latitude and longitude");
		}
	});

	it("does not let an inactive numeric branch blame an unrelated location", () => {
		const numeric = whenInput(
			input(FIRST),
			eq(
				prop("patient", "due_date"),
				dateAdd(today(), "months", double(term(input(SECOND)))),
			),
		);
		const location = whenInput(
			input(THIRD),
			within(prop("patient", "location"), input(THIRD), 10, "kilometers"),
		);
		const config: CaseListConfig = resolveCaseListConfig({
			columns: [],
			searchInputs: [
				advancedSearchInputDef(
					FIRST,
					"enable_months",
					"Enable months",
					"text",
					and(numeric, location),
				),
				advancedSearchInputDef(SECOND, "months", "Months", "text", matchAll()),
				advancedSearchInputDef(THIRD, "nearby", "Nearby", "text", matchAll()),
			],
		});

		expect(
			searchInputSubmissionErrors(
				WEB_APPS_RULES,
				config,
				"patient",
				new Map([
					["enable_months", ""],
					["months", "1.5"],
					["nearby", "42 -71"],
				]),
				undefined,
				validationEnvironment(config),
			).size,
		).toBe(0);
	});

	it("stops a promptless session quote failure before Preview reaches SQL", () => {
		const config: CaseListConfig = resolveCaseListConfig({
			columns: [],
			searchInputs: [],
			filter: eq(prop("patient", "label"), term(sessionUser("search_label"))),
		});

		expect(
			searchInputRuntimeGlobalError(
				config,
				"patient",
				new Map(),
				{
					context: {},
					user: { search_label: `O'Brien "Clinic"` },
					userPropertySlugs: {},
				},
				validationEnvironment(config),
			),
		).toContain("quotation marks");
		expect(
			searchInputRuntimeGlobalError(
				config,
				"patient",
				new Map(),
				{
					context: {},
					user: { search_label: "O'Brien Clinic" },
					userPropertySlugs: {},
				},
				validationEnvironment(config),
			),
		).toBeUndefined();

		/* The worker's own key is read, never one its prototype holds. */
		const inherited = Object.assign(
			Object.create({ search_label: `O'Brien "Clinic"` }),
			{ search_label: "O'Brien Clinic" },
		) as Record<string, string>;
		expect(
			searchInputRuntimeGlobalError(
				config,
				"patient",
				new Map(),
				{
					context: {},
					user: inherited,
					userPropertySlugs: {},
				},
				validationEnvironment(config),
			),
		).toBeUndefined();
	});

	it("stops a promptless invalid session location before Preview reaches SQL", () => {
		const config: CaseListConfig = resolveCaseListConfig({
			columns: [],
			searchInputs: [],
			filter: within(
				prop("patient", "location"),
				term(sessionUser("default_location")),
				10,
				"kilometers",
			),
		});

		expect(
			searchInputRuntimeGlobalError(
				config,
				"patient",
				new Map(),
				{
					context: {},
					user: { default_location: "not a location" },
					userPropertySlugs: {},
				},
				validationEnvironment(config),
			),
		).toContain("latitude and longitude");
		expect(
			searchInputRuntimeGlobalError(
				config,
				"patient",
				new Map(),
				{
					context: {},
					user: { default_location: "42.3601 -71.0589" },
					userPropertySlugs: {},
				},
				validationEnvironment(config),
			),
		).toBeUndefined();
	});
});

describe("searchInputSubmissionErrors — Search screen required conditions and checks", () => {
	// The composed gate the Search screen and the server action share. The
	// constraint layer itself is covered in `searchInputConstraints.test.ts`;
	// these pin how it composes with the CSQL-derived errors on one prompt
	// and how the two gates differ only in what a Pattern engine adds.
	const NAME = testUuid("00000000-0000-0000-0000-0000000000c1");
	const PHONE = testUuid("00000000-0000-0000-0000-0000000000c2");
	const EMAIL = testUuid("00000000-0000-0000-0000-0000000000c3");

	const config: CaseListConfig = resolveCaseListConfig({
		columns: [],
		searchInputs: [
			simpleSearchInputDef(NAME, "full_name", "Name", "text", "full_name", {
				required: {},
			}),
			simpleSearchInputDef(PHONE, "phone", "Phone", "text", "phone", {
				// One of the two identifies the person.
				required: {
					when: isBlank(input(NAME)),
					message: "Give a name or a phone number.",
				},
			}),
			simpleSearchInputDef(EMAIL, "email", "Email", "text", "email", {
				validation: {
					rule: matchesPattern(input(EMAIL), "@"),
					message: "Enter an email address.",
				},
			}),
		],
	});

	it("reports a blank required prompt with its message", () => {
		const errors = searchInputSubmissionErrors(
			WEB_APPS_RULES,
			config,
			"patient",
			new Map(),
			undefined,
			validationEnvironment(config),
		);
		expect(errors.get("full_name")).toBe(SEARCH_INPUT_REQUIRED_DEFAULT_MESSAGE);
		expect(errors.get("phone")).toBe("Give a name or a phone number.");
	});

	it("judges a sibling-answered condition from the submitted values", () => {
		const errors = searchInputSubmissionErrors(
			WEB_APPS_RULES,
			config,
			"patient",
			new Map([["full_name", "Asha"]]),
			undefined,
			validationEnvironment(config),
		);
		expect(errors.has("phone")).toBe(false);
		expect(errors.has("full_name")).toBe(false);
	});

	it("skips a check on a blank answer", () => {
		const errors = searchInputSubmissionErrors(
			WEB_APPS_RULES,
			config,
			"patient",
			new Map([["full_name", "Asha"]]),
			undefined,
			validationEnvironment(config),
		);
		expect(errors.has("email")).toBe(false);
	});

	it("leaves a pattern-bearing check unjudged without a Pattern engine", () => {
		const errors = searchInputSubmissionErrors(
			WEB_APPS_RULES,
			config,
			"patient",
			new Map([
				["full_name", "Asha"],
				["email", "not-an-address"],
			]),
			undefined,
			validationEnvironment(config),
		);
		expect(errors.has("email")).toBe(false);
	});

	it("judges the pattern-bearing check with the real async XPath evaluator", async () => {
		const sources: string[] = [];
		const errors = await searchInputSubmissionErrorsOnDevice(
			WEB_APPS_RULES,
			config,
			"patient",
			new Map([
				["full_name", "Asha"],
				["email", "not-an-address"],
			]),
			undefined,
			validationEnvironment(config),
			{
				evaluateOnDevice: async (xpath) => {
					sources.push(xpath.source);
					return evaluateOnWorker(xpath);
				},
			},
		);
		expect(errors.get("email")).toBe("Enter an email address.");
		expect(sources).toEqual([
			"regex(if(count(instance('search-input:results')/input/field) > 0, instance('search-input:results')/input/field[@name = 'email'], ''), '@')",
		]);
	});

	it("clears the check on the device path when the answer fits", async () => {
		const errors = await searchInputSubmissionErrorsOnDevice(
			WEB_APPS_RULES,
			config,
			"patient",
			new Map([
				["full_name", "Asha"],
				["email", "asha@example.org"],
			]),
			undefined,
			validationEnvironment(config),
			{
				evaluateOnDevice: evaluateOnWorker,
			},
		);
		expect(errors.size).toBe(0);
	});

	it("decides plain constraints identically on both gates without the device", async () => {
		let devicePasses = 0;
		const onDevice = await searchInputSubmissionErrorsOnDevice(
			WEB_APPS_RULES,
			config,
			"patient",
			new Map(),
			undefined,
			validationEnvironment(config),
			{
				evaluateOnDevice: async () => {
					devicePasses += 1;
					return true;
				},
			},
		);
		expect(devicePasses).toBe(0);
		expect(onDevice).toEqual(
			searchInputSubmissionErrors(
				WEB_APPS_RULES,
				config,
				"patient",
				new Map(),
				undefined,
				validationEnvironment(config),
			),
		);
	});

	it("judges requirements and guarded patterns in prompt order on submission", async () => {
		const name = input(NAME);
		const phonePrompt = simpleSearchInputDef(
			PHONE,
			"phone",
			"Phone",
			"text",
			"phone",
			{
				required: {
					when: and(
						neq(name, literal("")),
						eq(sessionUser("commcare_location_id"), literal("north")),
					),
				},
			},
		);
		const namePrompt = advancedSearchInputDef(
			NAME,
			"query",
			"Name",
			"text",
			whenInput(name, eq(prop("patient", "case_name"), name)),
			{
				validation: {
					rule: matchesPattern(sessionContext("username"), term(name)),
					message: "Choose another name.",
				},
			},
		);
		let calls = 0;
		const submit = (phoneFirst: boolean) => {
			const config = resolveCaseListConfig({
				columns: [],
				searchInputs: phoneFirst
					? [phonePrompt, namePrompt]
					: [namePrompt, phonePrompt],
			});
			return manualSearchSubmission(
				WEB_APPS_RULES,
				config,
				"patient",
				new Map([["query", "["]]),
				{ context: { username: "Ben" }, user: {}, userPropertySlugs: {} },
				validationEnvironment(config),
				{
					openingAnswers: new Map(),
					evaluateOnDevice: (xpath) => {
						calls += 1;
						return evaluateOnWorker(xpath);
					},
				},
			);
		};
		let refused: unknown;
		try {
			await submit(true);
		} catch (error) {
			refused = error;
		}
		expect(previewDataRefusalOf(refused)?.reason).toEqual({
			kind: "empty-instance",
			instanceId: "commcaresession",
		});
		expect(calls).toBe(0);
		await expect(submit(false)).rejects.toThrow(
			"The regular expression is invalid.",
		);
		expect(calls).toBe(1);
	});

	it("stops before a pattern in the guard when the authored check fails or the answer is blank", async () => {
		const query = input(FIRST);
		const config = resolveCaseListConfig({
			columns: [],
			searchInputs: [
				advancedSearchInputDef(FIRST, "query", "Query", "text", matchAll(), {
					validation: {
						rule: neq(query, literal("[")),
						message: "Choose another name.",
						keepMessage: true,
					},
				}),
			],
			searchCondition: ifExpr(
				matchesPattern(sessionContext("username"), term(query)),
				whenInput(query, eq(prop("patient", "case_name"), query)),
				matchAll(),
			),
		});
		const environment = validationEnvironment(config);
		const session = {
			context: { username: "Ben" },
			user: {},
			userPropertySlugs: {},
		};
		let calls = 0;
		const check = (answer: string) =>
			searchInputSubmissionErrorsOnDevice(
				WEB_APPS_RULES,
				config,
				"patient",
				new Map([["query", answer]]),
				session,
				environment,
				{
					language: "eng",
					evaluateOnDevice: async (xpath) => {
						calls++;
						return evaluateOnWorker(xpath);
					},
				},
			);
		expect((await check("[")).get("query")).toBe("Choose another name.");
		expect((await check("")).size).toBe(0);
		expect(calls).toBe(0);
		expect((await check("^B")).size).toBe(0);
		expect(calls).toBe(1);
		await expect(check("[a")).rejects.toThrow(
			"The regular expression is invalid.",
		);
	});

	it.each([0, 1])(
		"stops at a retained guard in position %i before the next authored pattern",
		async (position) => {
			const query = input(FIRST);
			const pattern = matchesPattern(sessionContext("username"), term(query));
			const config = resolveCaseListConfig({
				columns: [],
				searchInputs: [
					advancedSearchInputDef(
						FIRST,
						"query",
						"Query",
						"text",
						whenInput(query, eq(prop("patient", "case_name"), query)),
						{
							validation: {
								rule:
									position === 0
										? pattern
										: and(neq(query, literal("x")), pattern),
								message: "Choose another name.",
								keepMessage: true,
								guardPositions: [position],
							},
						},
					),
				],
			});
			const args = [
				WEB_APPS_RULES,
				config,
				"patient",
				new Map([["query", `['"`]]),
				{ context: { username: "Ben" }, user: {}, userPropertySlugs: {} },
				validationEnvironment(config),
			] as const;
			const expected = new Map([["query", "Choose another name."]]);
			expect(searchInputSubmissionErrors(...args)).toEqual(expected);
			await expect(
				searchInputSubmissionErrorsOnDevice(...args, {
					language: "eng",
					evaluateOnDevice: evaluateOnWorker,
				}),
			).resolves.toEqual(expected);
		},
	);

	it("rechecks the generated match after an edit even when the authored check needs the worker", async () => {
		const quoted = `O'Brien said "hello"`;
		const answers = new Map([["phone", quoted]]);
		for (const property of ["phone", "case_name"]) {
			const config = resolveCaseListConfig({
				columns: [],
				searchInputs: [
					simpleSearchInputDef(FIRST, "phone", "Phone", "text", property, {
						validation: { rule: matchesPattern(input(FIRST), "^O") },
					}),
				],
			});
			const environment = validationEnvironment(config);
			const worker = await searchInputSubmissionErrorsOnDevice(
				WEB_APPS_RULES,
				config,
				"patient",
				answers,
				undefined,
				environment,
				{ evaluateOnDevice: evaluateOnWorker },
			);
			const replay = searchInputSubmissionErrors(
				WEB_APPS_RULES,
				config,
				"patient",
				answers,
				undefined,
				environment,
			);
			expect(replay).toEqual(worker);
			expect(replay.has("phone")).toBe(property === "case_name");
		}
	});

	it("lets an authored check message win over the CSQL quote error on one prompt", () => {
		// The worker can act on the authored sentence directly; the system
		// quote sentence describes the same answer less usefully.
		const QUERY = testUuid("00000000-0000-0000-0000-0000000000c4");
		const quoted: CaseListConfig = resolveCaseListConfig({
			columns: [],
			searchInputs: [
				advancedSearchInputDef(
					QUERY,
					"query",
					"Query",
					"text",
					whenInput(
						input(QUERY),
						eq(prop("patient", "case_name"), input(QUERY)),
					),
					{
						validation: {
							rule: isBlank(input(QUERY)),
							message: "Leave the query blank.",
						},
					},
				),
			],
		});

		const value = new Map([["query", `O'Brien said "hello"`]]);

		expect(
			searchInputRuntimeQuoteErrors(
				quoted,
				"patient",
				value,
				undefined,
				validationEnvironment(quoted),
			).get("query"),
		).toContain("quotation mark");
		expect(
			searchInputSubmissionErrors(
				WEB_APPS_RULES,
				quoted,
				"patient",
				value,
				undefined,
				validationEnvironment(quoted),
			).get("query"),
		).toBe("Leave the query blank.");
	});

	it("checks an answered field with a quote guard even when an earlier Search branch stays disabled", async () => {
		const name = input(NAME);
		const unavailable = term({
			kind: "search-field-nodes",
			unavailable: { inline: "inline" },
		});
		const failures: unknown[] = [];
		const submit = (opening?: string) => {
			const config = resolveCaseListConfig({
				columns: [],
				searchInputs: [
					advancedSearchInputDef(
						NAME,
						"query",
						"Name",
						"text",
						whenInput(name, eq(prop("patient", "case_name"), name)),
						{
							validation: {
								rule: ifExpr(
									matchNone(),
									gt(count(unavailable), literal(0)),
									opening === undefined
										? matchNone()
										: matchesPattern(sessionContext("username"), term(name)),
								),
								message: "Choose another name.",
							},
						},
					),
				],
			});
			return manualSearchSubmission(
				WEB_APPS_RULES,
				config,
				"patient",
				new Map([["query", "Ben"]]),
				{ context: { username: "Ben" }, user: {}, userPropertySlugs: {} },
				validationEnvironment(config),
				{
					openingAnswers:
						opening === undefined ? undefined : new Map([["query", opening]]),
					evaluateOnDevice: async (xpath) => {
						try {
							return await evaluateOnWorker(xpath);
						} catch (error) {
							failures.push(error);
							throw error;
						}
					},
				},
			);
		};
		const posted = await submit();
		expect(posted.errors.get("query")).toBe("Choose another name.");
		const blocked = await submit("^Alice$");
		expect(blocked.openingBlocked).toBe(true);
		expect(blocked.errors.get("query")).toBe("Choose another name.");
		// Opening turns an evaluator error into a named screen refusal,
		// while an ordinary posted check returns the evaluator error.
		await expect(submit("[")).rejects.toMatchObject({
			reason: { kind: "search-opening-check", input: "Name" },
		});
		expect(failures).toMatchObject([
			{ message: "The regular expression is invalid." },
		]);
		const accepted = await submit("^Ben$");
		expect(accepted.errors.size).toBe(0);
	});

	it("uses the native validation sentence when a message-free check shares the quote guard", () => {
		const uuid = testUuid("guarded-native-validation");
		const config = resolveCaseListConfig({
			columns: [],
			searchInputs: [
				advancedSearchInputDef(
					uuid,
					"query",
					"Query",
					"text",
					whenInput(input(uuid), eq(prop("patient", "case_name"), input(uuid))),
					{ validation: { rule: eq(input(uuid), input(uuid)) } },
				),
			],
		});
		expect(
			searchInputSubmissionErrors(
				WEB_APPS_RULES,
				config,
				"patient",
				new Map([["query", `single ' and "double"`]]),
				undefined,
				validationEnvironment(config),
			).get("query"),
		).toBe(COMMCARE_SEARCH_INVALID_MESSAGE);
	});
});

describe("searchFindsNothing", () => {
	const config: CaseListConfig = resolveCaseListConfig({
		columns: [],
		searchInputs: [],
		filter: gte(
			prop("patient", "date_opened"),
			datetimeCoerce(term(sessionUser("visit_day"))),
		),
	});
	const session = (
		visitDay: string | undefined,
	): PreviewSearchSessionValues => ({
		context: {},
		user: visitDay === undefined ? {} : { visit_day: visitDay },
		userPropertySlugs: {},
	});

	it("finds nothing, with no message, while a session value compared with date_opened is blank", () => {
		const blank = "";
		expect(
			searchFindsNothing(
				config,
				"patient",
				new Map(),
				session(blank),
				validationEnvironment(config),
			),
		).toBe(true);
		expect(
			searchInputRuntimeGlobalError(
				config,
				"patient",
				new Map(),
				session(blank),
				validationEnvironment(config),
			),
		).toBeUndefined();
	});

	/* A device that holds no such key refuses the read before it searches
	 * (`XPathNodeset.unpack`), so the Search screen stops rather than finding
	 * nothing. */
	it("refuses the search while the device holds no such key", () => {
		let refused: unknown;
		try {
			searchFindsNothing(
				config,
				"patient",
				new Map(),
				session(undefined),
				validationEnvironment(config),
			);
		} catch (error) {
			refused = error;
		}
		expect(previewDataRefusalOf(refused)?.reason).toEqual({
			kind: "empty-instance",
			instanceId: "commcaresession",
		});
	});

	it("searches once the value holds a date", () => {
		expect(
			searchFindsNothing(
				config,
				"patient",
				new Map(),
				session("2026-01-01"),
				validationEnvironment(config),
			),
		).toBe(false);
	});
});

function validationEnvironment(config: CaseListConfig) {
	const doc = buildDoc({
		caseTypes: [
			{
				name: "patient",
				properties: [
					{ name: "label", label: "Label", data_type: "text" },
					{ name: "due_date", label: "Due date", data_type: "date" },
					{ name: "home_location", label: "Home location", data_type: "text" },
					{ name: "work_location", label: "Work location", data_type: "text" },
					{ name: "location", label: "Location", data_type: "text" },
					{ name: "full_name", label: "Full name", data_type: "text" },
					{ name: "phone", label: "Phone", data_type: "text" },
					{ name: "email", label: "Email", data_type: "text" },
				],
			},
			{
				name: "child",
				parent_type: "patient",
				properties: [],
			},
		],
		modules: [
			{ name: "Patients", caseType: "patient", caseListConfig: config },
		],
	});
	return { doc, moduleUuid: doc.moduleOrder[0] };
}
