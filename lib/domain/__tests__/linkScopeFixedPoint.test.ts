/**
 * The case link analysis answers in one scope per document, whose chain
 * indexes its solve settles on (`linkScope.ts`, `advancedModule.ts::
 * linkSolution`).
 *
 * What a form's case operations link depends on the routes between forms,
 * the routes depend on a menu's kind and an advanced form's loads, and
 * those depend on the index names the links use. On the documents below the
 * data closes that loop: an Android app whose link carries a case into a
 * menu that chooses its case under a parent (shape i), and a shared entry of
 * a form in such a menu (shapes ii and iii). Asked as one recursion, every
 * whole-app answer of them re-entered itself and threw, so the commit gate,
 * the validator and the export all failed. Each shape is asked here from a
 * fresh document, a different answer first, and each answers: the solve
 * takes the chain indexes as given and goes round until they agree.
 *
 * The link facts are counted where the analysis derives them, at its one
 * call of each form's link types (`caseOperationsWithLinkTypesUnder`), and
 * the routes at their one call into another module (`caseFrames`).
 */
import { produce } from "immer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig, editDoc } from "@/lib/__tests__/docHelpers";
import { mistypedAsSettled } from "@/lib/__tests__/mistypedAsSettled";
import { expandDoc } from "@/lib/commcare/expander";
import { emittedModuleKind } from "@/lib/commcare/moduleKind";
import { evaluateCommit } from "@/lib/commcare/validator/gate";
import { runValidation } from "@/lib/commcare/validator/runner";
import { caseOperationMoveVerdicts } from "@/lib/doc/caseOperationReview";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { applyMutations } from "@/lib/doc/mutations";
import { sharedFormMutations } from "@/lib/doc/scaffolds";
import { advancedLoadTags, menuEmittedAdvanced } from "../advancedEntryDatums";
import {
	advancedChainIndex,
	documentChainIndexes,
	linkScopeRounds,
} from "../advancedModule";
import { formLinkMayNotRun } from "../afterSubmit";
import { documentAnswer, documentAnswerBy } from "../answers";
import type { BlueprintDoc } from "../blueprint";
import {
	automaticCarriedTypes,
	caseLinkEntriesOf,
	caseOperationsWithLinkTypes,
} from "../caseLinkOwners";
import { analyzeCaseOperationTargetOrder } from "../caseTargetOrder";
import { entryDatumSupplies } from "../entryDatumSupplies";
import { literal, matchAll, term } from "../expression/builders";
import { type CaseOperation, orderedCaseOperations } from "../forms";
import {
	assumedScope,
	type ChainIndexes,
	chainIndexesIn,
	type LinkScope,
	scopeAnswer,
	settleChainIndexes,
	unassumedScope,
} from "../linkScope";
import { settledCopyOf } from "../settled";

const counts = vi.hoisted(() => ({
	linkWalks: 0,
	routes: 0,
	solves: 0,
	/** Link walks of each form, by the kind of scope they ran under. */
	walks: [] as [string, string][],
	/** The kind of scope each route derivation ran under, and its indexes. */
	routeScopes: [] as [string, unknown][],
}));

vi.mock("@/lib/domain/linkScope", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("@/lib/domain/linkScope")>();
	return {
		...actual,
		settleChainIndexes: (
			...args: Parameters<typeof actual.settleChainIndexes>
		) => {
			counts.solves++;
			return actual.settleChainIndexes(...args);
		},
	};
});

vi.mock("@/lib/domain/caseLinkOwners", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("@/lib/domain/caseLinkOwners")>();
	return {
		...actual,
		caseOperationsWithLinkTypesUnder: (
			...args: Parameters<typeof actual.caseOperationsWithLinkTypesUnder>
		) => {
			counts.linkWalks++;
			counts.walks.push([args[1], args[0].kind]);
			return actual.caseOperationsWithLinkTypesUnder(...args);
		},
	};
});

vi.mock("@/lib/domain/retainedCaseChoices", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("@/lib/domain/retainedCaseChoices")>();
	return {
		...actual,
		caseFrames: (...args: Parameters<typeof actual.caseFrames>) => {
			counts.routes++;
			const [scope] = args;
			counts.routeScopes.push([
				scope.kind,
				scope.kind === "assumed" ? scope.chain : undefined,
			]);
			return actual.caseFrames(...args);
		},
	};
});

afterEach(() => {
	counts.linkWalks = 0;
	counts.routes = 0;
	counts.solves = 0;
	counts.walks = [];
	counts.routeScopes = [];
});

const H = testUuid("oc-households");
const M = testUuid("oc-members");
const HV = testUuid("oc-household-visit");
const SRC = testUuid("oc-source");
const REG = testUuid("oc-register");
const T = testUuid("oc-check");
const P = testUuid("oc-content");
const S = testUuid("oc-shared");

const caseTypes = [
	{ name: "household", properties: [{ name: "case_name", label: "Name" }] },
	{
		name: "member",
		parent_type: "household",
		properties: [{ name: "case_name", label: "Name" }],
	},
	{
		name: "visit",
		parent_type: "member",
		properties: [{ name: "case_name", label: "Name" }],
	},
];

const text = (id: string) => ({ kind: "text" as const, id, label: id });

/**
 * Shape i. An Android app; Members chooses a member under a household and is
 * not held advanced. Source, in Households, links with carried values into
 * Check, in Members, beside an otherwise (`otherwise`). Unless `layout` is
 * false, Register creates a member linked to the household it registers, a
 * link whose types a layout decides.
 */
function chainOne(v: {
	readonly otherwise: "link" | "previous" | "none";
	readonly layout?: boolean;
}): BlueprintDoc {
	const otherwise = v.otherwise;
	const built = buildDoc({
		caseTypes,
		modules: [
			{
				uuid: "oc-households",
				name: "Households",
				caseType: "household",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						uuid: "oc-household-visit",
						name: "Household visit",
						type: "followup",
						fields: [text("hv_note")],
					},
					{
						uuid: "oc-source",
						name: "Source",
						type: "followup",
						fields: [text("src_note")],
						formLinks: [
							{
								condition: matchAll(),
								target: { type: "form", moduleUuid: M, formUuid: T },
								datums: [
									{
										name: { kind: "selected-case", module: H },
										xpath: term(literal("h1")),
									},
									{
										name: { kind: "selected-case", module: M },
										xpath: term(literal("m1")),
									},
								],
							},
						],
						otherwise:
							otherwise === "none"
								? undefined
								: otherwise === "link"
									? {
											kind: "link",
											uuid: testUuid("oc-otherwise"),
											target: { type: "form", moduleUuid: H, formUuid: HV },
										}
									: { kind: "destination", destination: "previous" },
					},
					{
						uuid: "oc-register",
						name: "Register",
						type: "registration",
						fields: [text("reg_name")],
					},
				],
			},
			{
				uuid: "oc-members",
				name: "Members",
				caseType: "member",
				parentCaseModuleUuid: "oc-households",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						uuid: "oc-check",
						name: "Check",
						type: "followup",
						fields: [text("check_note")],
					},
				],
			},
		],
	});
	return editDoc(built, (doc) => {
		doc.appSettings.runsOnlyOn = "android";
		if (doc.forms[SRC].otherwise === undefined) delete doc.forms[SRC].otherwise;
		const own0 = doc.forms[REG].caseOperations?.[0];
		if (!own0) throw new Error("Register has no own case");
		const own = { ...own0, name: term(literal("Household")) } as CaseOperation;
		doc.forms[REG].caseOperations = [own];
		if (v.layout === false) return;
		doc.forms[REG].caseOperations = [
			own,
			{
				uuid: testUuid("oc-create-member"),
				id: "member",
				action: "create",
				caseType: "member",
				name: term(literal("Member")),
				target: { kind: "new" },
				links: [
					{
						identifier: "parent",
						targetType: "household",
						relationship: "child",
						target: { kind: "op", opUuid: own.uuid },
					},
				],
			} as CaseOperation,
		];
	});
}

/**
 * Shapes ii and iii. Members chooses a member under a household and is held
 * advanced with no saved parent link. Content chooses no cases of its own;
 * it updates its case and creates a visit linked to the chosen member, a
 * link whose types a layout decides. Shared is a second entry of Content in
 * Members. In ii the visit's ID is generated, so the entry allocates it. In
 * iii the visit's ID is an expression, the app runs on Android, Shared
 * calculates its member instead of choosing it, and Shared links to Content.
 */
function chainTwoThree(variant: "ii" | "iii"): BlueprintDoc {
	const built = buildDoc({
		caseTypes,
		modules: [
			{
				uuid: "oc-households",
				name: "Households",
				caseType: "household",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						uuid: "oc-household-visit",
						name: "Household visit",
						type: "followup",
						fields: [text("hv_note")],
					},
				],
			},
			{
				uuid: "oc-members",
				name: "Members",
				caseType: "member",
				parentCaseModuleUuid: "oc-households",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						uuid: "oc-content",
						name: "Content",
						type: "followup",
						fields: [text("content_note")],
					},
				],
			},
		],
	});
	const base = editDoc(built, (doc) => {
		if (variant === "iii") doc.appSettings.runsOnlyOn = "android";
		doc.modules[M].heldKind = "advanced";
		const own = doc.forms[P].caseOperations?.[0];
		if (!own) throw new Error("Content has no own case");
		doc.forms[P].caseOperations = [
			own,
			{
				uuid: testUuid("oc-create-visit"),
				id: "visit",
				action: "create",
				caseType: "visit",
				name: term(literal("Visit")),
				target:
					variant === "iii"
						? { kind: "new", expr: term(literal("visit-1")) }
						: { kind: "new" },
				links: [
					{
						identifier: "parent",
						targetType: "member",
						relationship: "child",
						target: { kind: "session" },
					},
				],
			} as CaseOperation,
		];
	});
	const shared = sharedFormMutations(base, M, P, { name: "Shared", uuid: S });
	if (!shared) throw new Error("Content could not be shared into Members.");
	const mutations = shared.mutations;
	const withShared = settledCopyOf(
		produce(base, (d) => {
			applyMutations(d, mutations);
		}),
	);
	if (variant !== "iii") return withShared;
	return editDoc(withShared, (doc) => {
		const shadow = doc.forms[S].shadowOf;
		if (shadow) {
			const last = shadow.selections[shadow.selections.length - 1];
			if (last.kind === "replace")
				last.source = { kind: "expression", value: term(literal("member-1")) };
		}
		doc.forms[S].formLinks = [
			{
				uuid: testUuid("oc-s-to-p"),
				target: { type: "form", moduleUuid: M, formUuid: P },
			},
		];
	});
}

/** Each answer a first ask can start the analysis from. */
const firstAsks: Record<string, (doc: BlueprintDoc) => unknown> = {
	"the commit gate": (doc) =>
		evaluateCommit({ nextDoc: doc, lookupContext: LOOKUP_CONTEXT_UNAVAILABLE }),
	"a validation run": (doc) => runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE),
	"the export": (doc) => expandDoc(doc),
	"the child menu's kind": (doc) => menuEmittedAdvanced(doc, M),
	"the chain index": (doc) => advancedChainIndex(doc, "member", "household"),
	"a form's link types": (doc) =>
		doc.forms[REG] === undefined
			? [...caseOperationsWithLinkTypes(doc, P, "member")]
			: [...caseOperationsWithLinkTypes(doc, REG, "household")],
	"a form's entries": (doc) => caseLinkEntriesOf(doc, P),
	"a form's carried types": (doc) => automaticCarriedTypes(doc, P),
	"a shared entry's load tags": (doc) =>
		doc.forms[S] === undefined ? [] : advancedLoadTags(doc, S),
};

interface Expected {
	readonly gate: true | readonly string[];
	readonly rounds: number;
	readonly chain: readonly [string, readonly string[]][];
	readonly memberMenu: "advanced" | "basic";
}

const shapes: Record<string, [() => BlueprintDoc, Expected]> = {
	"i: a link with carried values beside an otherwise link": [
		() => chainOne({ otherwise: "link" }),
		{
			gate: true,
			rounds: 1,
			chain: [['["member","household"]', ["parent"]]],
			memberMenu: "basic",
		},
	],
	"i: a link with carried values beside an otherwise Previous": [
		() => chainOne({ otherwise: "previous" }),
		{
			gate: true,
			rounds: 1,
			chain: [['["member","household"]', ["parent"]]],
			memberMenu: "basic",
		},
	],
	"ii: a shared entry of a form whose create is generated": [
		() => chainTwoThree("ii"),
		{
			gate: true,
			rounds: 1,
			chain: [['["visit","member"]', ["parent"]]],
			memberMenu: "advanced",
		},
	],
	"iii: a calculated shared entry on Android that links to its form": [
		() => chainTwoThree("iii"),
		{
			gate: ["FORM_LINK_DATUMS_INCOMPLETE"],
			rounds: 1,
			chain: [['["visit","member"]', ["parent"]]],
			memberMenu: "advanced",
		},
	],
};

describe("a document whose data closes the link analysis loop", () => {
	for (const [shape, [make, expected]] of Object.entries(shapes))
		describe(shape, () => {
			for (const [first, ask] of Object.entries(firstAsks))
				it(`answers with ${first} asked first`, () => {
					const doc = make();
					expect(() => ask(doc)).not.toThrow();
					const verdict = evaluateCommit({
						nextDoc: doc,
						lookupContext: LOOKUP_CONTEXT_UNAVAILABLE,
					});
					expect(
						verdict.ok ? true : verdict.findings.map((row) => row.code),
					).toEqual(expected.gate);
					expect(
						runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE).map(
							(row) => row.code,
						),
					).toEqual(expected.gate === true ? [] : expected.gate);
					expect(() => expandDoc(doc)).not.toThrow();
					expect(emittedModuleKind(doc, M)).toBe(expected.memberMenu);
					expect(linkScopeRounds(doc)).toBe(expected.rounds);
					expect([...documentChainIndexes(doc)]).toEqual(expected.chain);
				});
		});
});

describe("the rounds of the solve", () => {
	it("takes none where no menu chooses its case under a parent without a saved link, and derives no link facts until asked", () => {
		const doc = editDoc(chainOne({ otherwise: "link" }), (draft) => {
			delete draft.modules[M].parentCaseModuleUuid;
		});
		expect(linkScopeRounds(doc)).toBe(0);
		expect([...documentChainIndexes(doc)]).toEqual([]);
		expect(emittedModuleKind(doc, M)).toBe("basic");
		expect(counts).toMatchObject({ linkWalks: 0, routes: 0, solves: 0 });
		expect(advancedChainIndex(doc, "member", "household")).toEqual({
			kind: "one",
			identifier: "parent",
		});
		expect(counts.linkWalks).toBeGreaterThan(0);
		expect(counts.routes).toBe(1);
	});

	it("takes one where no layout decides a link", () => {
		const doc = chainOne({ otherwise: "link", layout: false });
		expect(linkScopeRounds(doc)).toBe(1);
		expect([...documentChainIndexes(doc)]).toEqual([]);
	});

	it("takes one where a link a layout decides writes from the type its form declares, and keeps the scope that round derived under", () => {
		const doc = chainOne({ otherwise: "none" });
		expect(linkScopeRounds(doc)).toBe(1);
		const chain = documentChainIndexes(doc);
		expect([...chain]).toEqual([['["member","household"]', ["parent"]]]);
		expect(advancedChainIndex(doc, "member", "household")).toEqual({
			kind: "one",
			identifier: "parent",
		});
		expect(documentChainIndexes(doc)).toBe(chain);
		expect(counts.routes).toBe(1);
	});
});

/** A table of one pair, `child` to `parent`, with `names`. */
function table(...names: string[]): ChainIndexes {
	return new Map(names.length ? [['["child","parent"]', names]] : []);
}

describe("settling the chain indexes", () => {
	it("stops at the first round that gives back its assumption, returning that very assumption", () => {
		const start = table("parent");
		const asked: ChainIndexes[] = [];
		const settled = settleChainIndexes(start, (assumed) => {
			asked.push(assumed);
			return table("parent");
		});
		expect(settled).toEqual({ chain: start, rounds: 1 });
		expect(settled.chain).toBe(start);
		expect(asked).toEqual([start]);
	});

	it("takes the answer's indexes for the next round", () => {
		const settled = settleChainIndexes(table(), () => table("parent"));
		expect([...settled.chain]).toEqual([...table("parent")]);
		expect(settled.rounds).toBe(2);
	});

	it("joins two readings that alternate, and ends", () => {
		const settled = settleChainIndexes(table("parent"), (assumed) =>
			assumed.get('["child","parent"]')?.[0] === "parent"
				? table("host")
				: table("parent"),
		);
		// host, then parent: the second round's answer repeats the start, so
		// the third assumes both, and its answer adds nothing.
		expect([...settled.chain]).toEqual([...table("host", "parent")]);
		expect(settled.rounds).toBe(3);
	});

	it("joins past the bound while each round names something new, and ends when none is left", () => {
		const names = ["a", "b", "c", "d", "e", "f"];
		const settled = settleChainIndexes(table(), (assumed) => {
			const held = assumed.get('["child","parent"]') ?? [];
			return table(...names.slice(0, held.length + 1));
		});
		// One pair bounds the plain rounds at three; the join then takes one
		// round for each name left and one that adds nothing.
		expect([...settled.chain]).toEqual([...table(...names)]);
		expect(settled.rounds).toBe(7);
	});
});

describe("an ask that reads no chain index in a document that reads them", () => {
	const asks: Record<string, (doc: BlueprintDoc) => unknown> = {
		"whether a link with a condition may not run": (doc) => {
			const link = doc.forms[SRC].formLinks?.[0];
			if (!link) throw new Error("Source has no link.");
			return formLinkMayNotRun(doc, SRC, link);
		},
		"the case change order of a form in a menu with no parent": (doc) =>
			analyzeCaseOperationTargetOrder(
				doc,
				REG,
				orderedCaseOperations(doc.forms[REG]),
			),
		"the kind of a menu with no parent selection": (doc) =>
			menuEmittedAdvanced(doc, H),
	};
	for (const [ask, run] of Object.entries(asks)) {
		it(`solves nothing and walks no route for ${ask}`, () => {
			run(chainOne({ otherwise: "link" }));
			expect(counts).toMatchObject({ solves: 0, routes: 0, linkWalks: 0 });
		});
		it(`solves nothing and walks no route for ${ask}, on an open copy`, () => {
			const open = mistypedAsSettled(
				structuredClone(chainOne({ otherwise: "link" })),
			);
			run(open);
			run(open);
			expect(counts).toMatchObject({ solves: 0, routes: 0, linkWalks: 0 });
		});
	}
});

describe("an ask that reads a chain index", () => {
	it("solves once, and a second such ask of the settled document derives nothing", () => {
		const doc = chainOne({ otherwise: "link" });
		expect(menuEmittedAdvanced(doc, M)).toBe(false);
		expect(counts.solves).toBe(1);
		const after = { ...counts, walks: [...counts.walks] };
		expect(advancedChainIndex(doc, "member", "household")).toEqual({
			kind: "one",
			identifier: "parent",
		});
		expect(emittedModuleKind(doc, M)).toBe("basic");
		expect(menuEmittedAdvanced(doc, M)).toBe(false);
		expect(counts).toEqual(after);
	});

	it("answers its first asker when the solve runs inside that asker's own derivation, deriving each answer once without the indexes and once with them", () => {
		const doc = chainOne({ otherwise: "link" });
		const point = { kind: "form", module: M, form: T } as const;
		const first = entryDatumSupplies(doc, point);
		expect(counts.solves).toBe(1);
		// Register's link types: once read without the indexes, once under the
		// one round's.
		expect(counts.walks.filter(([form]) => form === REG)).toEqual([
			[REG, "unassumed"],
			[REG, "assumed"],
		]);
		// The routes: read without the indexes, they stop at Source's carried
		// values, whose target menu's kind reads them, before they reach the
		// frames; then derived once, under the one round's.
		expect(counts.routeScopes.map(([kind]) => kind)).toEqual(["assumed"]);
		// The same answer as a document whose solve ran first.
		const solvedFirst = chainOne({ otherwise: "link" });
		linkScopeRounds(solvedFirst);
		expect(entryDatumSupplies(solvedFirst, point)).toEqual(first);
	});
});

describe("a read of the chain indexes under no assumption", () => {
	it("stops the derivation that read them, leaves no derivation marked as running, and lets go of what it held", () => {
		const doc = chainOne({ otherwise: "link", layout: false });
		const held = { derived: 0 };
		// A value an outer derivation holds while it runs.
		const heldPart = documentAnswer(
			"test held part",
			(subject) => {
				held.derived++;
				return Object.keys(subject.forms).length;
			},
			{ heldWhileDeriving: true },
		);
		const inner = documentAnswerBy(
			"test reads the indexes",
			(scope: LinkScope) => scope,
			(subject, scope: LinkScope) =>
				heldPart(subject) + chainIndexesIn(scope).size,
		);
		const outer = scopeAnswer("test asks a reader", (scope) =>
			inner(scope.doc, scope),
		);
		const table: ChainIndexes = new Map([['["a","b"]', ["x"]]]);
		const open = mistypedAsSettled(structuredClone(doc));
		const forms = Object.keys(doc.forms).length;
		expect(outer(assumedScope(open, table))).toBe(forms + 1);
		expect(outer(assumedScope(open, table))).toBe(forms + 1);
		// The read under no assumption stops its asker with the signal, not
		// with the table's error for an answer asked while it runs.
		let thrown: unknown;
		try {
			inner(open, unassumedScope(open));
		} catch (error) {
			thrown = error;
		}
		expect(thrown).not.toBeInstanceOf(Error);
		expect(() => outer(unassumedScope(open))).toThrow();
		// Nothing of the open document is kept or held past its asker.
		const before = held.derived;
		heldPart(open);
		expect(held.derived).toBe(before + 1);
	});
});

/** Shape i with four updates of the chosen member after Check's own case,
 *  so moving the first update has four other places to go. */
function checkWithUpdates(): BlueprintDoc {
	return editDoc(chainOne({ otherwise: "link" }), (draft) => {
		const own = draft.forms[T].caseOperations?.[0];
		if (!own) throw new Error("Check has no own case.");
		draft.forms[T].caseOperations = [
			own,
			...[1, 2, 3, 4].map(
				(index) =>
					({
						uuid: testUuid(`oc-check-update-${index}`),
						id: `update_${index}`,
						action: "update",
						caseType: "member",
						target: { kind: "session" },
						writes: [
							{ property: "case_name", value: term(literal(`Name ${index}`)) },
						],
					}) as CaseOperation,
			),
		];
	});
}

describe("the case change move verdicts of a form whose menu reads the chain indexes", () => {
	it("solve once for the form as it stands and once for each candidate document", () => {
		const doc = checkWithUpdates();
		const verdicts = caseOperationMoveVerdicts(
			doc,
			T,
			testUuid("oc-check-update-1"),
		);
		// Above the form's own case is refused before any analysis; the three
		// other destinations are each a candidate document whose menu's kind
		// reads the chain indexes.
		expect(verdicts.get(0)).toMatchObject({ ok: false, reason: "own-first" });
		expect([2, 3, 4].map((index) => verdicts.get(index)?.ok)).toEqual([
			true,
			true,
			true,
		]);
		expect({ solves: counts.solves, routes: counts.routes }).toEqual({
			solves: 4,
			routes: 4,
		});
	});

	it("solve as often for a form whose menu chooses under no parent, through the placement plan's case types", () => {
		const doc = editDoc(checkWithUpdates(), (draft) => {
			const updates = draft.forms[T].caseOperations?.slice(1) ?? [];
			draft.forms[REG].caseOperations = [
				...(draft.forms[REG].caseOperations ?? []).slice(0, 1),
				...updates.map((update) => ({
					...update,
					caseType: "household",
				})),
			] as CaseOperation[];
		});
		// The target order of a form in Households reads no index
		// (`an ask that reads no chain index` above), but each candidate's
		// placement plan asks the effective case types, whose inference reads
		// the relation catalog, which asks every menu's kind, Members' too.
		caseOperationMoveVerdicts(doc, REG, testUuid("oc-check-update-1"));
		expect({ solves: counts.solves, routes: counts.routes }).toEqual({
			solves: 4,
			routes: 4,
		});
	});
});
