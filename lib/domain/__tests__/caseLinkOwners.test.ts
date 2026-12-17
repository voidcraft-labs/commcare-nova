import { afterEach, expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	addFixtureField,
	buildDoc,
	caseListConfig,
	editDoc,
} from "@/lib/__tests__/docHelpers";
import { assertAdmittedDoc } from "@/lib/doc/__tests__/admittedDoc";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import {
	ancestorWalk,
	documentChainIndexes,
	linkScopeRounds,
} from "../advancedModule";
import {
	appCaseRelationCatalog,
	caseRelationsForReadBack,
} from "../appCaseRelations";
import type { BlueprintDoc, BlueprintDocShape } from "../blueprint";
import { automaticCarriedTypes, directLinkEffects } from "../caseLinkOwners";
import { analyzeCaseOperationTargetOrder } from "../caseTargetOrder";
import {
	concat,
	eq,
	formField,
	ifExpr,
	literal,
	matchAll,
	prop,
	term,
} from "../expression/builders";
import {
	type FormCaseSelection,
	type FormSelectionSource,
	implicitFormSelectionId,
} from "../formEntryCases";
import {
	type CaseOperation,
	type Form,
	type FormLink,
	orderedCaseOperations,
	type TargetedCaseOperation,
} from "../forms";
import type { Module } from "../modules";
import { proseText } from "../prose";
import { settledEditOf } from "../settled";
import type { Uuid } from "../uuid";
import { chosen, chosenCaseDoc } from "./chosenCaseFixture";

/** Counts of graph builds, component walks and source bindings. */
const derived = vi.hoisted(() => ({
	routes: 0,
	bindings: 0,
	components: [] as number[],
	walks: [] as [string, string, unknown][],
}));

vi.mock("@/lib/domain/linkScope", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("@/lib/domain/linkScope")>();
	const scopeAnswerBy: typeof actual.scopeAnswerBy = (name, keyOf, derive) =>
		actual.scopeAnswerBy(name, keyOf, (scope, ...args) => {
			if (
				name === "carried case types by route component" &&
				Array.isArray(args[0])
			)
				derived.components.push(args[0].length);
			return derive(scope, ...args);
		});
	return { ...actual, scopeAnswerBy };
});

vi.mock("@/lib/domain/retainedCaseChoices", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("@/lib/domain/retainedCaseChoices")>();
	return {
		...actual,
		keptCases: (...args: Parameters<typeof actual.keptCases>) => {
			derived.bindings++;
			return actual.keptCases(...args);
		},
		caseFrames: (...args: Parameters<typeof actual.caseFrames>) => {
			derived.routes++;
			return actual.caseFrames(...args);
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
			const [scope, form] = args;
			derived.walks.push([
				form,
				scope.kind,
				scope.kind === "assumed" ? scope.chain : undefined,
			]);
			return actual.caseOperationsWithLinkTypesUnder(...args);
		},
	};
});

afterEach(() => {
	derived.routes = 0;
	derived.walks = [];
});

const referral = {
	identifier: "referral",
	targetType: "village",
	relationship: "child",
} as const;

function visitMenu(name: string) {
	const moduleUuid = testUuid(`${name}-menu`);
	const formUuid = testUuid(`${name}-form`);
	const link: FormLink = {
		uuid: testUuid(`to-${name}`),
		target: { type: "form", moduleUuid, formUuid },
	};
	return {
		moduleUuid,
		formUuid,
		link,
		menu: {
			uuid: moduleUuid,
			name,
			caseType: "visit",
			caseListConfig: caseListConfig([{ field: "case_name", header: "Name" }]),
			forms: [
				{
					uuid: formUuid,
					name,
					type: "followup" as const,
					fields: [{ kind: "text" as const, id: "note", label: "Note" }],
				},
			],
		},
	};
}

it.each([4, 16])(
	"binds a ring of %i forms once and carries an upstream list type all the way around",
	(size) => {
		const ring = Array.from({ length: size }, (_, i) => visitMenu(`Stop ${i}`));
		const start = visitMenu("Start");
		start.menu.caseListConfig.additionalCaseTypes = ["clinic"];
		const doc = editDoc(
			buildDoc({
				caseTypes: ["visit", "clinic"].map((name) => ({
					name,
					properties: [],
				})),
				modules: [start, ...ring].map((row) => row.menu),
			}),
			(draft) => {
				draft.forms[start.formUuid].formLinks = [ring[0].link];
				for (const [i, row] of ring.entries())
					draft.forms[row.formUuid].formLinks = [ring[(i + 1) % size].link];
			},
		);
		derived.bindings = 0;
		derived.components = [];
		derived.routes = 0;
		for (const row of ring.toReversed()) {
			const carried = automaticCarriedTypes(doc, row.formUuid);
			expect([...(carried?.values() ?? [])]).toEqual([
				new Set(["visit", "clinic"]),
			]);
		}
		expect(derived.bindings).toBe(size + 1);
		expect(derived.components).toEqual([size, 1]);
		// With no unresolved groups the reader's independent single-entry
		// walk must settle on the same types as the component worklist.
		for (const row of ring)
			expect(automaticCarriedTypes(doc, row.formUuid)).toEqual(
				automaticCarriedTypes(doc, row.formUuid, { groups: new Set() }),
			);
		expect(derived.routes).toBe(1);
		const changed = editDoc(doc, (draft) => {
			const field = Object.values(draft.fields)[0];
			if (field.kind !== "text") throw new Error("Expected a text question.");
			field.label = proseText("Another label");
		});
		automaticCarriedTypes(changed, ring[0].formUuid);
		expect(derived.routes).toBe(1);
		const renamed = settledEditOf(changed, (draft) => {
			draft.forms[start.formUuid].name = "Begin";
			draft.modules[ring[2].moduleUuid].name = "Visit";
		});
		expect(automaticCarriedTypes(renamed, ring[0].formUuid)).toEqual(
			automaticCarriedTypes(doc, ring[0].formUuid),
		);
		expect(derived.routes).toBe(1);
		// A different declared type keeps the route but binds no choice.
		// Asking downstream first must not omit the rest of the component.
		const cut = settledEditOf(renamed, (draft) => {
			draft.modules[ring[2].moduleUuid].caseType = "clinic";
		});
		expect(automaticCarriedTypes(cut, ring[2].formUuid)).toEqual(new Map());
		expect(automaticCarriedTypes(cut, ring[1].formUuid)).toEqual(
			automaticCarriedTypes(doc, ring[1].formUuid),
		);
		expect(derived.routes).toBe(2);
		// Branch off the rename, dropping the only route carrying clinic.
		const removed = settledEditOf(renamed, (draft) => {
			delete draft.forms[start.formUuid].formLinks;
		});
		expect([
			...(automaticCarriedTypes(removed, ring[0].formUuid)?.values() ?? []),
		]).toEqual([new Set(["visit"])]);
		expect(derived.routes).toBe(3);
		// During a partial read the listing can outlive the form itself.
		const missing = settledEditOf(renamed, (draft) => {
			delete draft.forms[start.formUuid];
		});
		expect(automaticCarriedTypes(missing, ring[0].formUuid)).toEqual(
			automaticCarriedTypes(removed, ring[0].formUuid),
		);
		expect(derived.routes).toBe(4);
	},
);

function linkedVisits() {
	const first = visitMenu("Check");
	const next = visitMenu("Review");
	const last = visitMenu("Refer");
	first.menu.caseListConfig.additionalCaseTypes = ["clinic"];
	last.menu.caseListConfig.additionalCaseTypes = ["clinic"];
	const built = buildDoc({
		caseTypes: ["visit", "clinic", "village", "reviewed"].map((name) => ({
			name,
			properties: [],
		})),
		modules: [first.menu, next.menu, last.menu],
	});
	const doc = editDoc(built, (doc) => {
		doc.modules[next.moduleUuid].autoSelectSingle = true;
		doc.modules[last.moduleUuid].autoSelectSingle = true;
		doc.forms[last.formUuid].caseOperations = [
			{
				uuid: testUuid("save-referral"),
				id: "save",
				action: "own",
				writes: [{ property: "note", value: term(literal("visited")) }],
				links: [
					{
						...referral,
						target: { kind: "expression", expr: term(literal("village-1")) },
						nativeIndex: "lookup",
					},
				],
			},
		];
	});
	const check = (current: BlueprintDoc, clinic: boolean) => {
		const graph = appCaseRelationCatalog(current);
		expect(graph.edges("visit", "referral")).toEqual([referral]);
		expect(graph.edges("clinic", "referral")).toEqual(clinic ? [referral] : []);
	};
	return { doc, first, next, last, check };
}

/** The case change `uuid` of `formUuid` in `doc`. */
function operationIn(
	doc: BlueprintDocShape,
	formUuid: Uuid,
	uuid: Uuid,
): CaseOperation {
	const found = doc.forms[formUuid].caseOperations?.find(
		(operation) => operation.uuid === uuid,
	);
	if (found === undefined) throw new Error(`Expected the case change ${uuid}.`);
	return found;
}

it("resolves a saved link beside a root create under a parent case list", () => {
	const doc = editDoc(chosenCaseDoc(), (doc) => {
		doc.caseTypes?.push({ name: "visit", properties: [] });
		const form = doc.forms[chosen.memberForm];
		form.caseOperations = [
			{
				uuid: testUuid("refer"),
				id: "refer",
				action: "own",
				links: [
					{
						...referral,
						target: { kind: "expression", expr: term(literal("village-1")) },
						nativeIndex: "lookup",
					},
				],
				placement: {
					kind: "save-to-case",
					path: ["nova_operations", "refer"],
					noImplicitUpdate: true,
				},
			},
			{
				uuid: testUuid("visit"),
				id: "visit",
				action: "create",
				caseType: "visit",
				name: term(literal("Visit")),
				target: { kind: "new" },
			},
		];
	});
	expect(appCaseRelationCatalog(doc).edges("member", "referral")).toEqual([
		referral,
	]);
});

it("applies the registration open after a block that uses its new case ID", () => {
	const { doc: linked, first, last } = linkedVisits();
	const name = linked.fieldOrder[first.formUuid][0];
	const answer = formField(name);
	const status = testUuid("register-status");
	const yes = testUuid("yes");
	let doc = editDoc(linked, (doc) => {
		const form = doc.forms[first.formUuid];
		form.type = "registration";
		form.formLinks = [last.link];
		delete doc.modules[first.moduleUuid].caseListConfig?.additionalCaseTypes;
		const question = doc.fields[name];
		if (question.kind !== "text") throw new Error("Expected the visit name");
		question.required = matchAll();
		addFixtureField(doc, form.uuid, {
			uuid: status,
			id: "status",
			label: proseText("Register visit?"),
			kind: "single_select",
			optionsSource: {
				kind: "inline",
				options: [
					{ uuid: yes, value: "yes", label: proseText("Yes") },
					{ uuid: testUuid("no"), value: "no", label: proseText("No") },
				],
			},
		});
		form.caseOperations = [
			{
				uuid: testUuid("register"),
				id: "register",
				action: "own",
				name: term(answer),
			},
			{
				uuid: testUuid("open-first"),
				id: "open_first",
				action: "create",
				caseType: "visit",
				name: term(answer),
				target: {
					kind: "new",
					expr: term({ kind: "session-datum", datum: { kind: "new-case" } }),
				},
				retype: "reviewed",
				placement: {
					kind: "save-to-case",
					path: ["nova_operations", "open_first"],
				},
			},
		];
	});
	const reviewed = () =>
		appCaseRelationCatalog(doc).edges("reviewed", "referral");
	expect(reviewed()).toEqual([]);
	doc = editDoc(doc, (doc) => {
		doc.forms[first.formUuid].openCondition = eq(formField(status), {
			kind: "choice",
			field: status,
			options: [yes],
		});
	});
	expect(reviewed()).toEqual([referral]);
});

function repeatReviews(doc: BlueprintDocShape, form: Uuid, parent = form) {
	const repeat = testUuid("reviews");
	addFixtureField(doc, parent, {
		uuid: repeat,
		id: "reviews",
		kind: "repeat",
		repeat_mode: "user_controlled",
		label: proseText("Reviews"),
	});
	for (const op of doc.forms[form].caseOperations ?? []) {
		if (op.action === "own") continue;
		op.forEach = { repeat };
		if (op.placement?.kind === "save-to-case") op.placement.repeat = repeat;
	}
	return repeat;
}

it("keeps the Basic list’s selected type on an automatic Android form link", () => {
	const visits = linkedVisits();
	const { first, last, check } = visits;
	let doc = visits.doc;
	check(doc, false);
	doc = editDoc(doc, (doc) => {
		doc.forms[first.formUuid].formLinks = [last.link];
	});
	check(doc, true);
	doc = editDoc(doc, (doc) => {
		doc.appSettings.runsOnlyOn = "web-apps";
	});
	check(doc, false);
	doc = editDoc(doc, (doc) => {
		doc.appSettings.runsOnlyOn = "android";
	});
	check(doc, true);
	if (!doc.modules[first.moduleUuid].caseListConfig)
		throw new Error("Expected the Check list");
	doc = editDoc(doc, (doc) => {
		delete doc.modules[first.moduleUuid].caseListConfig?.additionalCaseTypes;
	});
	check(doc, false);
	doc = editDoc(doc, (doc) => {
		const source = doc.modules[first.moduleUuid].caseListConfig;
		if (source) source.additionalCaseTypes = ["clinic"];
		doc.forms[first.formUuid].formLinks = [
			{
				...last.link,
				datums: [
					{
						name: { kind: "selected-case", module: last.moduleUuid },
						xpath: term({
							kind: "session-datum",
							datum: { kind: "selected-case", module: first.moduleUuid },
						}),
					},
				],
			},
		];
	});
	check(doc, false);
});

function queuedVisit(
	link: "automatic" | "explicit",
	note: "text" | "date",
	...otherMenus: ReturnType<typeof visitMenu>["menu"][]
) {
	const first = visitMenu("Start");
	const review = visitMenu("Review");
	const finish = visitMenu("Finish");
	const base = buildDoc({
		caseTypes: [
			{ name: "visit", properties: [{ name: "note", label: "Note" }] },
			{
				name: "reviewed",
				properties: [{ name: "note", label: "Note", data_type: note }],
			},
			{ name: "village", properties: [] },
		],
		modules: [first.menu, review.menu, finish.menu, ...otherMenus],
	});
	if (link === "explicit")
		finish.link.datums = [
			{
				name: { kind: "selected-case", module: finish.moduleUuid },
				xpath: term({
					kind: "session-datum",
					datum: { kind: "selected-case", module: first.moduleUuid },
				}),
			},
		];
	const change: CaseOperation = {
		uuid: testUuid("mark-reviewed"),
		id: "mark_reviewed",
		action: "update",
		caseType: "visit",
		target: { kind: "session" },
		retype: "reviewed",
	};
	// A populated update and a lookup leave the actual type in place.
	const answer = formField(base.fieldOrder[finish.formUuid][0]);
	/** The queue, with what `edit` writes to it, given the Start form. */
	const build = (
		edit: (doc: BlueprintDocShape, start: Form) => void = () => {},
	) =>
		editDoc(base, (doc) => {
			doc.appSettings.runsOnlyOn = "android";
			const start = doc.forms[first.formUuid];
			start.formLinks = [review.link, finish.link];
			doc.forms[review.formUuid].postSubmit = "app_home";
			doc.forms[review.formUuid].caseOperations?.push(change);
			doc.forms[finish.formUuid].postSubmit = "app_home";
			doc.forms[finish.formUuid].caseOperations = [
				{
					uuid: testUuid("finish-visit"),
					id: "visit",
					action: "own",
					placement: {
						kind: "save-to-case",
						path: ["nova_operations", "visit"],
					},
					writes: [{ property: "note", value: term(answer) }],
					links: [
						{
							...referral,
							target: { kind: "expression", expr: term(literal("village-1")) },
							nativeIndex: "lookup",
						},
					],
				},
			];
			edit(doc, start);
		});
	return { build, first, review, finish, change };
}

function checkWaitingVisit(
	doc: BlueprintDoc,
	finish: ReturnType<typeof visitMenu>,
	changed: boolean,
	caseType = "reviewed",
) {
	assertAdmittedDoc(doc);
	const graph = appCaseRelationCatalog(doc);
	expect(graph.edges("visit", "referral")).toEqual([referral]);
	expect(graph.edges(caseType, "referral")).toEqual(changed ? [referral] : []);
	if (!changed) return;
	const result = mutationCommitVerdict(
		doc,
		[
			{
				kind: "setCaseProperty",
				caseType,
				property: {
					name: "note",
					label: proseText("Note"),
					data_type: "date",
				},
			},
		],
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	expect(result).toMatchObject({
		ok: false,
		findings: [
			{
				code: "CASE_OPERATION_TARGET_TYPE_MISMATCH",
				location: { formUuid: finish.formUuid },
				details: { reason: "type-change" },
			},
		],
	});
}

it.each(["automatic", "explicit"] as const)(
	"checks Finish against the type Review leaves on the visit queued by an %s Android link",
	(link) => {
		// Start checks both destinations before Review changes the selected case.
		const { build, finish } = queuedVisit(link, "text");
		checkWaitingVisit(build(), finish, true);
	},
);

function chooseVisit(destination: ReturnType<typeof visitMenu>, id: string) {
	destination.link.datums = [
		{
			name: { kind: "selected-case", module: destination.moduleUuid },
			xpath: term(literal(id)),
		},
	];
}

function reviewById(
	id: string,
	caseType = "visit",
	retype = "reviewed",
): CaseOperation {
	return {
		uuid: testUuid(`review-by-id-${retype}`),
		id: "review_by_id",
		action: "update",
		caseType,
		target: { kind: "expression", expr: term(literal(id)) },
		retype,
		placement: {
			kind: "save-to-case",
			path: ["nova_operations", "review_by_id"],
		},
	};
}

it.each([
	["same ID", true],
	["automatic choice", true],
	["registration alone", false],
	["different ID", false],
	["lookup requires a village", false],
	["disabled registration", false],
	["Web Apps opens only Register", false],
] as const)(
	"checks a separate visit update during registration while Finish waits (%s)",
	(route, reviewed) => {
		const { build, review, finish } = queuedVisit(
			route === "automatic choice" ? "automatic" : "explicit",
			reviewed ? "text" : "date",
		);
		const doc = build((doc) => {
			if (route !== "automatic choice") chooseVisit(finish, "visit-1");
			if (route === "Web Apps opens only Register")
				doc.appSettings.runsOnlyOn = "web-apps";
			if (route === "disabled registration")
				review.link.condition = { kind: "match-none" };

			// Register does not choose a visit. Its only allocated ID belongs
			// to the new household. A different block can still change the visit.
			doc.caseTypes?.push({ name: "household", properties: [] });
			doc.modules[review.moduleUuid].caseType = "household";
			const register = doc.forms[review.formUuid];
			register.type = "registration";
			const name = doc.fieldOrder[register.uuid][0];
			const field = doc.fields[name];
			if (field.kind !== "text") throw new Error("Expected a household name");
			field.required = matchAll();
			register.caseOperations = [
				{
					uuid: testUuid("register-household"),
					id: "register",
					action: "own",
					name: term(formField(name)),
				},
			];
			if (route !== "registration alone")
				register.caseOperations.push(
					reviewById(
						route === "different ID" ? "visit-2" : "visit-1",
						route === "lookup requires a village" ? "village" : "visit",
					),
				);
		});
		checkWaitingVisit(doc, finish, reviewed);
	},
);

it.each(["visit-1", "visit-2"])(
	"checks Review's separate update of %s while Finish waits for visit-1 and Review opens visit-2",
	(id) => {
		const reviewed = id === "visit-1";
		const { build, review, finish } = queuedVisit(
			"explicit",
			reviewed ? "text" : "date",
		);
		const doc = build((doc) => {
			chooseVisit(finish, "visit-1");
			// A survey can receive a named choice without an own update.
			// The saved lookup still uses the ID in its own calculation.
			const form = doc.forms[review.formUuid];
			form.type = "survey";
			const selection = testUuid("review-choice");
			form.caseSelections = [
				{
					uuid: selection,
					name: "Other visit",
					tag: "other_visit",
					caseType: "visit",
					source: { kind: "choose", module: review.moduleUuid },
				},
			];
			review.link.datums = [
				{
					name: { kind: "form-selection", selection },
					xpath: term(literal("visit-2")),
				},
			];
			form.caseOperations = [reviewById(id)];
		});
		checkWaitingVisit(doc, finish, reviewed);
	},
);

/** Make `survey`'s menu and form in the writable `doc` a bare survey. */
function unboundSurvey(
	doc: BlueprintDocShape,
	survey: ReturnType<typeof visitMenu>,
) {
	const menu = doc.modules[survey.moduleUuid];
	delete menu.caseType;
	delete menu.caseListConfig;
	const form = doc.forms[survey.formUuid];
	form.type = "survey";
	delete form.caseOperations;
	return form;
}

it.each(["visit-1", "visit-2"])(
	"follows a survey to Review of %s while Finish waits for visit-1",
	(id) => {
		const survey = visitMenu("Survey");
		const reviewed = id === "visit-1";
		const { build, review, finish } = queuedVisit(
			"explicit",
			reviewed ? "text" : "date",
			survey.menu,
		);
		const doc = build((doc, start) => {
			chooseVisit(finish, "visit-1");
			chooseVisit(review, id);
			start.formLinks = [survey.link, finish.link];
			unboundSurvey(doc, survey).formLinks = [review.link];
		});
		checkWaitingVisit(doc, finish, reviewed);
	},
);

it.each([
	["direct", "visit-1"],
	["direct", "visit-2"],
	["nested", "visit-1"],
	["nested", "visit-2"],
] as const)(
	"tracks the waiting visit through %s sibling surveys when the second looks up %s",
	(route, id) => {
		const confirm = visitMenu("Confirm");
		const survey = visitMenu("Survey");
		const nested = route === "nested";
		const { build, review, finish } = queuedVisit(
			nested ? "explicit" : "automatic",
			"text",
			confirm.menu,
			...(nested ? [survey.menu] : []),
		);
		const same = id === "visit-1";
		const doc = build((doc, start) => {
			doc.caseTypes?.push({
				name: "final",
				properties: [
					{
						name: "note",
						label: proseText("Note"),
						data_type: same ? "text" : "date",
					},
				],
			});
			// Only visit-1 can acquire the reviewed type before Confirm runs.
			// A different ID cannot combine that change with Confirm's lookup.
			unboundSurvey(doc, review).caseOperations = [reviewById("visit-1")];
			unboundSurvey(doc, confirm).caseOperations = [
				reviewById(id, "reviewed", "final"),
			];
			if (nested) {
				chooseVisit(finish, "visit-1");
				start.formLinks = [survey.link, finish.link];
				unboundSurvey(doc, survey).formLinks = [review.link, confirm.link];
			} else start.formLinks = [review.link, confirm.link, finish.link];
		});
		checkWaitingVisit(doc, finish, same, "final");
	},
);

it.each([
	["direct", "runs"],
	["direct", "is skipped"],
	["direct", "checks visit-1"],
	["direct", "checks visit-2"],
	["nested", "runs"],
	["nested", "is skipped"],
] as const)(
	"tracks the waiting visit through %s destinations when Archive %s",
	(route, archiveStep) => {
		const archive = visitMenu("Archive");
		const confirm = visitMenu("Confirm");
		const plain = visitMenu("Plain");
		const nested = route === "nested";
		const { build, review, finish } = queuedVisit(
			"automatic",
			"text",
			archive.menu,
			confirm.menu,
			...(nested ? [plain.menu] : []),
		);
		const canConfirm =
			archiveStep === "is skipped" || archiveStep === "checks visit-2";
		const doc = build((doc, start) => {
			doc.caseTypes?.push(
				{
					name: "archived",
					properties: [{ name: "note", label: proseText("Note") }],
				},
				{
					name: "final",
					properties: [
						{
							name: "note",
							label: proseText("Note"),
							data_type: canConfirm ? "text" : "date",
						},
					],
				},
			);
			// If Archive changes the waiting visit again, Confirm's typed
			// lookup cannot find that visit as reviewed.
			const archival = doc.forms[archive.formUuid];
			archival.postSubmit = "app_home";
			archival.caseOperations?.push({
				uuid: testUuid("archive-visit"),
				id: "archive_visit",
				action: "update",
				caseType: "visit",
				target: { kind: "session" },
				retype: "archived",
			});
			if (archiveStep === "is skipped")
				archive.link.condition = { kind: "match-none" };
			if (
				archiveStep === "checks visit-1" ||
				archiveStep === "checks visit-2"
			) {
				// Both checks run when Start queues the forms. If Finish can
				// receive visit-1, the same guard on Archive passed too.
				chooseVisit(finish, "visit-1");
				chooseVisit(
					archive,
					archiveStep === "checks visit-1" ? "visit-1" : "visit-2",
				);
			}
			unboundSurvey(doc, confirm).caseOperations = [
				reviewById("visit-1", "reviewed", "final"),
			];
			const steps = [review.link, archive.link, confirm.link];
			if (nested) {
				start.formLinks = [plain.link, finish.link];
				doc.forms[plain.formUuid].formLinks = steps;
			} else start.formLinks = [...steps, finish.link];
		});
		checkWaitingVisit(doc, finish, canConfirm, "final");
	},
);

it.each([
	{ finishId: "visit-1", reviewed: [referral] },
	{ finishId: "visit-2", reviewed: [] },
])(
	"tracks the IDs a survey queues explicitly for Review (visit-1) and Finish ($finishId)",
	({ finishId, reviewed }) => {
		const { build, review, finish } = queuedVisit("explicit", "text");
		const doc = build((doc, start) => {
			const menu = doc.modules[doc.moduleOrder[0]];
			delete menu.caseType;
			delete menu.caseListConfig;
			start.type = "survey";
			delete start.caseOperations;
			chooseVisit(review, "visit-1");
			chooseVisit(finish, finishId);
		});
		assertAdmittedDoc(doc);
		const graph = appCaseRelationCatalog(doc);
		expect(graph.edges("visit", "referral")).toEqual([referral]);
		expect(graph.edges("reviewed", "referral")).toEqual(reviewed);
	},
);

it.each(["Web Apps", "Finish first", "Review disabled", "direct link"])(
	"keeps the referral off reviewed cases when Review cannot change the queued visit (%s)",
	(route) => {
		const { build, review, finish, change } = queuedVisit("explicit", "date");
		const doc = build((doc, start) => {
			if (route === "Web Apps") doc.appSettings.runsOnlyOn = "web-apps";
			if (route === "Finish first")
				start.formLinks = [finish.link, review.link];
			if (route === "Review disabled")
				review.link.condition = { kind: "match-none" };
			if (route === "direct link") {
				// A change by Start runs before its explicit link checks the type.
				start.caseOperations?.push({ ...change, uuid: testUuid("at-start") });
				start.formLinks = [finish.link];
			}
		});
		assertAdmittedDoc(doc);
		const graph = appCaseRelationCatalog(doc);
		expect(graph.edges("visit", "referral")).toEqual([referral]);
		expect(graph.edges("reviewed", "referral")).toEqual([]);
	},
);

it("allows two choices queued for Review and Finish to name the same visit", () => {
	const { build, finish } = queuedVisit("explicit", "text");
	const doc = build((doc, start) => {
		const choice = (tag: string): FormCaseSelection => ({
			uuid: testUuid(tag),
			name: tag,
			tag,
			caseType: "visit",
			source: { kind: "choose", module: doc.moduleOrder[0] },
		});
		const second = choice("second");
		start.caseSelections = [choice("first"), second];
		// Review automatically takes the first visit. Finish requests the second.
		finish.link.datums = [
			{
				name: { kind: "selected-case", module: finish.moduleUuid },
				xpath: term({
					kind: "session-datum",
					datum: { kind: "form-selection", selection: second.uuid },
				}),
			},
		];
	});
	assertAdmittedDoc(doc);
	const graph = appCaseRelationCatalog(doc);
	expect(graph.edges("visit", "referral")).toEqual([referral]);
	expect(graph.edges("reviewed", "referral")).toEqual([referral]);
});

it("carries Review's type change through a link from Plain while Finish waits", () => {
	const plain = visitMenu("Plain");
	const { build, review, finish } = queuedVisit(
		"automatic",
		"text",
		plain.menu,
	);
	const doc = build((doc, start) => {
		start.formLinks = [plain.link, finish.link];
		doc.forms[plain.formUuid].formLinks = [review.link];
	});
	assertAdmittedDoc(doc);
	const graph = appCaseRelationCatalog(doc);
	expect(graph.edges("visit", "referral")).toEqual([referral]);
	expect(graph.edges("reviewed", "referral")).toEqual([referral]);
});

it("solves the link scope in two rounds where a carried type change adds an index name", () => {
	// A menu choosing a visit under a village makes the analysis read the
	// chain indexes. Finish's link to the village is written from the type
	// it declares, visit, with nothing carried in, and from reviewed once
	// Review's change reaches it: the second round confirms what the first
	// added.
	const villages = visitMenu("Villages");
	const under = visitMenu("Village visits");
	const { build } = queuedVisit(
		"automatic",
		"text",
		{ ...villages.menu, caseType: "village" },
		under.menu,
	);
	const doc = build((draft) => {
		draft.modules[under.moduleUuid].parentCaseModuleUuid = villages.moduleUuid;
		const visit = draft.caseTypes?.find((type) => type.name === "visit");
		if (visit) visit.parent_type = "village";
	});
	assertAdmittedDoc(doc);
	derived.routes = 0;
	derived.walks = [];
	expect(linkScopeRounds(doc)).toBe(2);
	// The link facts read no index, so both rounds share one derivation of
	// them and of the routes, made without the indexes.
	expect(derived.routes).toBe(1);
	expect(
		derived.walks.map(([form, kind]) => [doc.forms[form]?.name, kind]),
	).toEqual([
		["Start", "unassumed"],
		["Review", "unassumed"],
		["Finish", "unassumed"],
		["Villages", "unassumed"],
		["Village visits", "unassumed"],
	]);
	expect([...documentChainIndexes(doc)]).toEqual([
		['["visit","village"]', ["referral"]],
		['["reviewed","village"]', ["referral"]],
	]);
});

it.each(["visit-1", "visit-2"])(
	"keeps the waiting ID through Plain when Review explicitly receives %s",
	(reviewId) => {
		const plain = visitMenu("Plain");
		const same = reviewId === "visit-1";
		const { build, review, finish } = queuedVisit(
			"explicit",
			same ? "text" : "date",
			plain.menu,
		);
		const doc = build((doc, start) => {
			start.formLinks = [plain.link, finish.link];
			doc.forms[plain.formUuid].formLinks = [review.link];
			chooseVisit(finish, "visit-1");
			chooseVisit(review, reviewId);
		});
		assertAdmittedDoc(doc);
		const graph = appCaseRelationCatalog(doc);
		expect(graph.edges("visit", "referral")).toEqual([referral]);
		expect(graph.edges("reviewed", "referral")).toEqual(same ? [referral] : []);
	},
);

it.each(["match-none", "match-all"] as const)(
	"checks whether Otherwise Review can precede Finish when a menu link uses %s",
	(condition) => {
		const enabled = condition === "match-none";
		const { build, first, review, finish } = queuedVisit(
			"automatic",
			enabled ? "text" : "date",
		);
		const doc = build((_doc, start) => {
			// Only the menu has a condition. Its failure leaves both forms on the stack.
			start.formLinks = [
				finish.link,
				{
					uuid: testUuid("disabled-menu"),
					target: { type: "module", moduleUuid: review.moduleUuid },
					condition: { kind: condition },
				},
			];
			start.otherwise = { kind: "link", ...review.link };
		});
		assertAdmittedDoc(doc);
		const graph = appCaseRelationCatalog(doc);
		expect(graph.edges("visit", "referral")).toEqual([referral]);
		expect(graph.edges("reviewed", "referral")).toEqual(
			enabled ? [referral] : [],
		);
		const before = derived.routes;
		const renamed = settledEditOf(doc, (draft) => {
			draft.forms[first.formUuid].name = "Start here";
		});
		expect(
			appCaseRelationCatalog(renamed).edges("reviewed", "referral"),
		).toEqual(enabled ? [referral] : []);
		expect(derived.routes).toBe(before);
	},
);

it("keeps a guarded Review separate from its Otherwise Finish", () => {
	const { build, review, finish } = queuedVisit("automatic", "date");
	const doc = build((doc, start) => {
		review.link.datums = [
			{
				name: { kind: "selected-case", module: review.moduleUuid },
				xpath: term({
					kind: "session-datum",
					datum: { kind: "selected-case", module: doc.moduleOrder[0] },
				}),
			},
		];
		start.formLinks = [review.link];
		start.otherwise = { kind: "link", ...finish.link };
	});
	assertAdmittedDoc(doc);
	const graph = appCaseRelationCatalog(doc);
	expect(graph.edges("visit", "referral")).toEqual([referral]);
	expect(graph.edges("reviewed", "referral")).toEqual([]);
});

it("assigns the menu type only when a shared row saves links without answers", () => {
	const visits = linkedVisits();
	const { last, check } = visits;
	let doc = editDoc(visits.doc, (doc) => {
		doc.appSettings.runsOnlyOn = "web-apps";
		const menu = doc.modules[last.moduleUuid];
		delete menu.autoSelectSingle;
		if (!menu.caseListConfig) throw new Error("Expected the Refer list.");
		menu.caseListConfig.selection = { kind: "multiple", maximum: 2 };
	});
	const save = doc.forms[last.formUuid].caseOperations?.[0];
	if (!save?.links?.length) throw new Error("Expected a saved referral.");
	// An answer row keeps each selected clinic under its original type.
	check(doc, true);
	doc = editDoc(doc, (doc) => {
		delete operationIn(doc, last.formUuid, save.uuid).writes;
	});
	check(doc, false);
});

it("keeps the chosen type after an Advanced close and a saved close without an update", () => {
	const visits = linkedVisits();
	const { first, next, last, check } = visits;
	const close: CaseOperation = {
		uuid: testUuid("close-review"),
		id: "finish",
		action: "close",
		caseType: "visit",
		target: { kind: "session" },
	};
	const place = (
		current: BlueprintDoc,
		placement: NonNullable<CaseOperation["placement"]>,
	) =>
		editDoc(current, (doc) => {
			operationIn(doc, next.formUuid, close.uuid).placement = placement;
		});
	let doc = editDoc(visits.doc, (doc) => {
		doc.forms[first.formUuid].formLinks = [next.link];
		doc.forms[next.formUuid].caseOperations = [close];
		doc.forms[next.formUuid].formLinks = [last.link];
	});
	check(doc, true);
	doc = place(doc, { kind: "advanced", tag: "load_visit0" });
	check(doc, true);
	doc = place(doc, {
		kind: "save-to-case",
		path: ["nova_operations", "finish"],
	});
	check(doc, false);
	doc = place(doc, {
		kind: "save-to-case",
		path: ["nova_operations", "finish"],
		noImplicitUpdate: true,
	});
	check(doc, true);
});

it.each(["next form", "same form"] as const)(
	"follows the text guard on a saved close before a link in the %s",
	(where) => {
		const visits = linkedVisits();
		const { first, next, last, check } = visits;
		const write = {
			property: "external_id",
			value: term(formField(visits.doc.fieldOrder[next.formUuid][0])),
		};
		const close: CaseOperation = {
			uuid: testUuid("finish-visit"),
			id: "finish",
			action: "close",
			caseType: "visit",
			target: { kind: "session" },
			writes: [write],
			placement: { kind: "save-to-case", path: ["nova_operations", "finish"] },
		};
		const edit = (
			current: BlueprintDoc,
			change: (close: CaseOperation) => void,
		) =>
			editDoc(current, (doc) => {
				change(operationIn(doc, next.formUuid, close.uuid));
			});
		let doc = editDoc(visits.doc, (doc) => {
			doc.forms[first.formUuid].formLinks = [next.link];
			const source = doc.forms[next.formUuid];
			source.caseOperations = [close];
			if (where === "next form") source.formLinks = [last.link];
			else {
				source.caseOperations.push({
					uuid: testUuid("refer-visit"),
					id: "refer",
					action: "update",
					caseType: "visit",
					target: { kind: "session" },
					links: doc.forms[last.formUuid].caseOperations?.[0].links,
					placement: {
						kind: "save-to-case",
						path: ["nova_operations", "refer"],
						noImplicitUpdate: true,
					},
				});
				delete doc.forms[last.formUuid].caseOperations;
			}
		});
		check(doc, false);
		// Skipping only the close still submits the write and its guard.
		doc = edit(doc, (close) => {
			close.closeCondition = { kind: "match-none" };
		});
		check(doc, false);
		doc = edit(doc, (close) => {
			close.writes = [{ ...write, nativeScalar: "raw" }];
		});
		check(doc, true);
		doc = edit(doc, (close) => {
			close.writes = [write];
			delete close.placement;
		});
		check(doc, false);
		// Without a separate close condition an Advanced load can carry
		// this answer without emitting a text guard.
		doc = edit(doc, (close) => {
			delete close.closeCondition;
		});
		check(doc, true);
	},
);

it("follows an otherwise link through a cycle until a submitted type change", () => {
	const visits = linkedVisits();
	const { first, next, last, check } = visits;
	let doc = editDoc(visits.doc, (doc) => {
		doc.forms[first.formUuid].formLinks = [
			{
				...last.link,
				uuid: testUuid("never-direct"),
				condition: { kind: "match-none" },
			},
		];
	});
	check(doc, false);
	doc = editDoc(doc, (doc) => {
		doc.forms[first.formUuid].otherwise = { kind: "link", ...next.link };
		doc.forms[next.formUuid].formLinks = [last.link];
		doc.forms[last.formUuid].formLinks = [first.link];
	});
	check(doc, true);
	doc = editDoc(doc, (doc) => {
		doc.forms[next.formUuid].caseOperations = [
			{
				uuid: testUuid("change-to-reviewed"),
				id: "change",
				action: "update",
				caseType: "visit",
				target: { kind: "session" },
				retype: "reviewed",
			},
		];
	});
	check(doc, false);
	expect(appCaseRelationCatalog(doc).edges("reviewed", "referral")).toEqual([
		referral,
	]);
});

it("carries the selected case after a final calculated change with no direct update", () => {
	const visits = linkedVisits();
	const { next, last } = visits;
	const change: CaseOperation = {
		uuid: testUuid("review-opening"),
		id: "review",
		action: "update",
		caseType: "visit",
		target: { kind: "expression", expr: term(prop("visit", "case_id")) },
		retype: "reviewed",
	};
	let doc = editDoc(visits.doc, (doc) => {
		const source = doc.forms[next.formUuid];
		source.formLinks = [last.link];
		source.caseOperations = [change];
	});
	const edges = () => appCaseRelationCatalog(doc).edges("reviewed", "referral");
	expect(edges()).toEqual([referral]);
	doc = editDoc(doc, (doc) => {
		doc.appSettings.runsOnlyOn = "web-apps";
	});
	expect(edges()).toEqual([]);
	doc = editDoc(doc, (doc) => {
		doc.appSettings.runsOnlyOn = "android";
		operationIn(doc, next.formUuid, change.uuid).condition = {
			kind: "match-none",
		};
	});
	expect(edges()).toEqual([]);
});

function typesBefore(
	doc: BlueprintDoc,
	{ formUuid, moduleUuid }: ReturnType<typeof visitMenu>,
	operation: CaseOperation,
) {
	const operations = orderedCaseOperations(doc.forms[formUuid]);
	const order = analyzeCaseOperationTargetOrder(doc, formUuid, operations);
	return directLinkEffects(
		doc,
		formUuid,
		doc.modules[moduleUuid].caseType,
		order,
	).get(operation.uuid)?.incoming;
}

it("keeps both outcomes when independent choices can name the same case", () => {
	const visits = linkedVisits();
	const { first, next, last } = visits;
	const choice = (tag: string): FormCaseSelection => ({
		uuid: testUuid(tag),
		name: tag,
		tag,
		caseType: "visit",
		source: { kind: "choose", module: next.moduleUuid },
	});
	const byChoice = ({ uuid }: FormCaseSelection) => ({
		kind: "expression" as const,
		expr: term({
			kind: "session-datum",
			datum: { kind: "form-selection", selection: uuid },
		}),
	});
	// The first matching choice is the one carried on to Refer.
	const carried = choice("original");
	const changed = choice("other");
	const convert: CaseOperation = {
		uuid: testUuid("convert-other"),
		id: "convert",
		action: "update",
		caseType: "visit",
		target: byChoice(changed),
		retype: "reviewed",
		placement: {
			kind: "save-to-case",
			path: ["nova_operations", "convert"],
			directSelectionId: true,
		},
	};
	const direct = { ...referral, identifier: "direct" };
	const connect: CaseOperation = {
		uuid: testUuid("connect-original"),
		id: "connect",
		action: "update",
		caseType: "visit",
		target: byChoice(carried),
		placement: {
			kind: "save-to-case",
			path: ["nova_operations", "connect"],
			keepTargetId: true,
			noImplicitUpdate: true,
		},
		links: [
			{
				...direct,
				target: { kind: "expression", expr: term(literal("village-1")) },
				nativeIndex: "lookup",
			},
		],
	};
	let doc = editDoc(visits.doc, (doc) => {
		const source = doc.forms[next.formUuid];
		source.caseSelections = [carried, changed];
		source.formLinks = [last.link];
		source.caseOperations = [convert, connect];
	});
	const check = (reviewedAtWrite: boolean, reviewedAtEnd: boolean) => {
		expect(typesBefore(doc, next, connect)?.has("reviewed")).toBe(
			reviewedAtWrite,
		);
		const graph = appCaseRelationCatalog(doc);
		expect(graph.edges("visit", "direct")).toEqual([direct]);
		expect(graph.edges("reviewed", "direct")).toEqual(
			reviewedAtEnd ? [direct] : [],
		);
		expect(graph.edges("reviewed", "referral")).toEqual(
			reviewedAtEnd ? [referral] : [],
		);
	};
	check(true, true);
	// When the choices coincide the later conversion takes the link with it.
	doc = editDoc(doc, (doc) => {
		doc.forms[next.formUuid].caseOperations = [
			operationIn(doc, next.formUuid, connect.uuid),
			operationIn(doc, next.formUuid, convert.uuid),
		];
	});
	check(false, true);
	doc = editDoc(doc, (doc) => {
		repeatReviews(doc, next.formUuid);
	});
	check(true, true);

	doc = editDoc(doc, (doc) => {
		const clinic = doc.modules[first.moduleUuid];
		clinic.caseType = "clinic";
		if (clinic.caseListConfig) delete clinic.caseListConfig.additionalCaseTypes;
		const other = doc.forms[next.formUuid].caseSelections?.find(
			(selection) => selection.uuid === changed.uuid,
		);
		if (other === undefined) throw new Error("Expected the other choice.");
		other.source = { kind: "choose", module: first.moduleUuid };
		other.caseType = "clinic";
		operationIn(doc, next.formUuid, convert.uuid).caseType = "clinic";
	});
	check(false, false);

	// Check supplies only the clinic choice. Even a cycle cannot turn
	// that clinic into the independently selected visit by itself.
	doc = editDoc(doc, (doc) => {
		doc.forms[first.formUuid].formLinks = [next.link];
	});
	check(false, false);
	doc = editDoc(doc, (doc) => {
		doc.forms[last.formUuid].formLinks = [
			{ ...next.link, uuid: testUuid("review-again") },
		];
	});
	check(false, false);
	// Android can now carry a visit into the clinic choice. The two
	// selections can once again address the same physical case.
	doc = editDoc(doc, (doc) => {
		doc.forms[first.formUuid].caseOperations = [
			{
				uuid: testUuid("clinic-to-visit"),
				id: "change",
				action: "update",
				caseType: "clinic",
				target: { kind: "session" },
				retype: "visit",
			},
		];
	});
	check(true, true);
	doc = editDoc(doc, (doc) => {
		doc.appSettings.runsOnlyOn = "web-apps";
	});
	check(false, false);
});

it("follows a supplied create ID from the selected case to the next form", () => {
	const visits = linkedVisits();
	const { next, last } = visits;
	const create: CaseOperation = {
		uuid: testUuid("overwrite"),
		id: "overwrite",
		action: "create",
		caseType: "reviewed",
		target: { kind: "new", expr: term(prop("visit", "case_id")) },
		name: term(literal("Reviewed visit")),
	};
	const retarget = (current: BlueprintDoc, target: CaseOperation["target"]) =>
		editDoc(current, (doc) => {
			operationIn(doc, next.formUuid, create.uuid).target = target;
		});
	let doc = editDoc(visits.doc, (doc) => {
		const source = doc.forms[next.formUuid];
		source.formLinks = [last.link];
		source.caseOperations = [create];
	});
	const edges = () => appCaseRelationCatalog(doc).edges("reviewed", "referral");
	expect(edges()).toEqual([referral]);
	doc = retarget(doc, { kind: "new" });
	expect(edges()).toEqual([]);
	doc = editDoc(doc, (doc) => {
		repeatReviews(doc, next.formUuid);
	});
	expect(edges()).toEqual([]);
	doc = retarget(doc, { kind: "new", expr: term(prop("visit", "case_id")) });
	expect(edges()).toEqual([referral]);
});

it.each(["literal", "authored key"] as const)(
	"keeps a supplied create ID through later changes to that case (%s)",
	(kind) => {
		const visits = linkedVisits();
		const { next, last } = visits;
		const create: CaseOperation = {
			uuid: testUuid("retry"),
			id: "retry",
			action: "create",
			caseType: "clinic",
			target:
				kind === "literal"
					? { kind: "new", expr: term(literal("visit-1")) }
					: { kind: "new", idFrom: visits.doc.fieldOrder[next.formUuid][0] },
			name: term(literal("Clinic")),
		};
		const review: CaseOperation = {
			uuid: testUuid("review-retry"),
			id: "review",
			action: "update",
			caseType: "clinic",
			target: { kind: "op", opUuid: create.uuid },
			...(kind === "literal"
				? { retype: "reviewed" }
				: {
						retypeExpression: term(literal("reviewed")),
						placement: {
							kind: "save-to-case" as const,
							path: ["nova_operations", "review"],
							noRetypeKeyGuard: true as const,
						},
					}),
		};
		let doc = editDoc(visits.doc, (doc) => {
			doc.forms[next.formUuid].formLinks = [last.link];
		});
		const owners = () => {
			const graph = appCaseRelationCatalog(doc);
			return ["visit", "clinic", "reviewed"].filter(
				(type) => graph.edges(type, "referral").length,
			);
		};
		const edit = (change: (doc: BlueprintDocShape) => void) => {
			doc = editDoc(doc, change);
		};
		// A previously retyped visit can already have the supplied ID.
		edit((doc) => {
			doc.forms[next.formUuid].caseOperations = [create];
		});
		expect(owners()).toEqual(["visit", "clinic"]);
		edit((doc) => {
			doc.forms[next.formUuid].caseOperations = [create, review];
		});
		expect(owners()).toEqual(["visit", "reviewed"]);
		if (review.placement?.kind === "save-to-case") {
			// The usual key guard admits only the skipped condition here.
			edit((doc) => {
				operationIn(doc, next.formUuid, review.uuid).retypeCondition = eq(
					formField(doc.fieldOrder[next.formUuid][0]),
					literal("convert"),
				);
			});
			expect(owners()).toEqual(["visit", "clinic", "reviewed"]);
			edit((doc) => {
				const placement = operationIn(
					doc,
					next.formUuid,
					review.uuid,
				).placement;
				if (placement?.kind === "save-to-case")
					delete placement.noRetypeKeyGuard;
			});
			expect(owners()).toEqual(["visit", "clinic"]);
		}
		edit((doc) => {
			operationIn(doc, next.formUuid, create.uuid).target = { kind: "new" };
		});
		expect(owners()).toEqual(["visit"]);
	},
);

it.each(["row", "outer", "shared"] as const)(
	"follows a supplied create ID inside each repeat row (%s key)",
	(kind) => {
		const visits = linkedVisits();
		const { next, last } = visits;
		const rowKey = testUuid("row-key");
		const create: CaseOperation = {
			uuid: testUuid("retry-row"),
			id: "retry",
			action: "create",
			caseType: "clinic",
			target:
				kind === "row"
					? { kind: "new", idFrom: rowKey }
					: {
							kind: "new",
							idFrom:
								kind === "outer"
									? rowKey
									: visits.doc.fieldOrder[next.formUuid][0],
							shareKeyAcrossRows: true,
						},
			name: term(literal("Clinic")),
		};
		const connect: CaseOperation = {
			uuid: testUuid("connect-row"),
			id: "connect",
			action: "update",
			caseType: "visit",
			target: { kind: "session" },
			links: [
				{
					...referral,
					identifier: "direct",
					target: { kind: "expression", expr: term(literal("village-1")) },
					nativeIndex: "lookup",
				},
			],
			placement: {
				kind: "save-to-case",
				path: ["nova_operations", "connect"],
				noImplicitUpdate: true,
			},
		};
		const review: CaseOperation = {
			uuid: testUuid("review-row"),
			id: "review",
			action: "update",
			caseType: "clinic",
			target: { kind: "op", opUuid: create.uuid },
			retypeExpression: term(literal("reviewed")),
			placement: {
				kind: "save-to-case",
				path: ["nova_operations", "review"],
				noRetypeKeyGuard: true,
			},
		};
		const outer = kind === "outer" ? testUuid("batches") : undefined;
		let doc = editDoc(visits.doc, (doc) => {
			const source = doc.forms[next.formUuid];
			source.formLinks = [last.link];
			source.caseOperations = [create, connect, review];
			if (outer)
				addFixtureField(doc, next.formUuid, {
					uuid: outer,
					id: "batches",
					kind: "repeat",
					repeat_mode: "user_controlled",
					label: proseText("Batches"),
				});
			const repeat = repeatReviews(doc, next.formUuid, outer);
			addFixtureField(doc, outer ?? repeat, {
				uuid: rowKey,
				id: "row_key",
				kind: "text",
				label: proseText("Visit key"),
			});
		});
		const owners = (identifier: string) => {
			const graph = appCaseRelationCatalog(doc);
			return ["visit", "clinic", "reviewed"].filter(
				(type) => graph.edges(type, identifier).length,
			);
		};
		// The link between the blocks can see a previously reviewed
		// visit only if this row can create a different clinic.
		expect(typesBefore(doc, next, connect)).toEqual(
			new Set(
				kind === "shared"
					? ["visit", "clinic"]
					: ["visit", "clinic", "reviewed"],
			),
		);
		// When this row created the selected case, the mandatory review
		// changes its type again without removing its link.
		expect(owners("direct")).toEqual(["visit", "reviewed"]);
		expect(owners("referral")).toEqual(["visit", "reviewed"]);

		// Skipping the review alone leaves a clinic. Skipping the
		// create skips its dependent review in the same row as well.
		const when = eq(formField(rowKey), literal("review"));
		doc = editDoc(doc, (doc) => {
			operationIn(doc, next.formUuid, review.uuid).retypeCondition = when;
		});
		expect(owners("direct")).toEqual(["visit", "clinic", "reviewed"]);
		expect(owners("referral")).toEqual(["visit", "clinic", "reviewed"]);
		doc = editDoc(doc, (doc) => {
			const reviewing = operationIn(doc, next.formUuid, review.uuid);
			delete reviewing.retypeCondition;
			operationIn(doc, next.formUuid, create.uuid).condition = when;
			if (reviewing.placement?.kind === "save-to-case")
				reviewing.placement.path = ["nova_operations", "if_retry", "review"];
		});
		expect(owners("direct")).toEqual(["visit", "reviewed"]);
		expect(owners("referral")).toEqual(["visit", "reviewed"]);
	},
);

function visitChanges(expr: ReturnType<typeof term>) {
	const target = { kind: "expression" as const, expr };
	const convert: CaseOperation = {
		uuid: testUuid("convert-visit"),
		id: "convert",
		action: "update",
		caseType: "visit",
		target,
		retype: "clinic",
	};
	const review: CaseOperation = {
		uuid: testUuid("review-clinic"),
		id: "review",
		action: "update",
		caseType: "clinic",
		target: { ...target },
		retype: "reviewed",
	};
	return { convert, review };
}

it("filters typed changes by their opening type through a chain of updates", () => {
	const visits = linkedVisits();
	const { last } = visits;
	const { convert, review } = visitChanges(term(literal("visit-1")));
	const connect: CaseOperation = {
		uuid: testUuid("connect-visit"),
		id: "connect",
		action: "update",
		caseType: "visit",
		target: { kind: "session" },
		placement: {
			kind: "save-to-case",
			path: ["nova_operations", "connect"],
			noImplicitUpdate: true,
		},
		links: visits.doc.forms[last.formUuid].caseOperations?.[0].links,
	};
	let doc = visits.doc;
	const owners = () => {
		const graph = appCaseRelationCatalog(doc);
		return ["visit", "clinic", "reviewed"].filter(
			(type) => graph.edges(type, "referral").length,
		);
	};
	const edit = (change: (doc: BlueprintDocShape) => void) => {
		doc = editDoc(doc, change);
	};
	// A clinic lookup alone cannot touch the visit. After the conversion
	// the second lookup of the same ID still tests for a visit on entry.
	edit((doc) => {
		doc.forms[last.formUuid].caseOperations = [review, connect];
	});
	expect(owners()).toEqual(["visit"]);
	edit((doc) => {
		doc.forms[last.formUuid].caseOperations = [convert, connect];
	});
	expect(owners()).toEqual(["visit", "clinic"]);
	edit((doc) => {
		doc.forms[last.formUuid].caseOperations = [convert, review, connect];
	});
	expect(owners()).toEqual(["visit", "reviewed"]);
	edit((doc) => {
		operationIn(doc, last.formUuid, review.uuid).condition = {
			kind: "match-none",
		};
	});
	expect(owners()).toEqual(["visit", "clinic"]);
});

it.each(["calculated", "literal", "answer"] as const)(
	"keeps a typed lookup’s referral when the selected visit changes type (%s ID)",
	(kind) => {
		const visits = linkedVisits();
		const { last } = visits;
		const suffix = testUuid("suffix");
		const answer = term(formField(suffix));
		const expr = {
			calculated: concat(term(literal("visit-")), answer),
			literal: term(literal("visit-1")),
			answer,
		}[kind];
		const connect: CaseOperation = {
			uuid: testUuid("connect-lookup"),
			id: "connect",
			action: "update",
			caseType: "visit",
			target: { kind: "expression", expr },
			placement: {
				kind: "save-to-case",
				path: ["nova_operations", "connect"],
				noImplicitUpdate: true,
			},
			links: visits.doc.forms[last.formUuid].caseOperations?.[0].links,
		};
		const convert: CaseOperation = {
			uuid: testUuid("review-selected"),
			id: "review",
			action: "update",
			caseType: "visit",
			target: { kind: "session" },
			retype: "reviewed",
		};
		let doc = editDoc(visits.doc, (doc) => {
			const form = doc.forms[last.formUuid];
			form.postSubmit = "app_home";
			addFixtureField(doc, last.formUuid, {
				uuid: suffix,
				id: "suffix",
				kind: "text",
				label: proseText("Visit suffix"),
			});
			form.caseOperations = [connect, convert];
		});
		const owners = () => {
			const graph = appCaseRelationCatalog(doc);
			return ["visit", "clinic", "reviewed", "village"].filter(
				(type) => graph.edges(type, "referral").length,
			);
		};
		const editConvert = (change: (convert: CaseOperation) => void) => {
			doc = editDoc(doc, (doc) => {
				change(operationIn(doc, last.formUuid, convert.uuid));
			});
		};
		// The lookup must find a visit. Only a match with the selected ID
		// carries this referral into the reviewed case type.
		expect(typesBefore(doc, last, connect)).toEqual(new Set(["visit"]));
		expect(owners()).toEqual(["visit", "reviewed"]);
		editConvert((convert) => {
			convert.condition = { kind: "match-none" };
		});
		expect(owners()).toEqual(["visit"]);
		if (kind === "literal") {
			editConvert((convert) => {
				delete convert.condition;
				convert.target = { kind: "expression", expr: term(literal("visit-2")) };
			});
			expect(owners()).toEqual(["visit"]);
			editConvert((convert) => {
				convert.target = { kind: "expression", expr: term(literal("visit-1")) };
			});
			expect(owners()).toEqual(["reviewed"]);
		}
	},
);

it("carries the last change when two typed lookups read the same answer", () => {
	const visits = linkedVisits();
	const { next, last } = visits;
	const answer = visits.doc.fieldOrder[next.formUuid][0];
	const { convert, review } = visitChanges(term(formField(answer)));
	let doc = editDoc(visits.doc, (doc) => {
		doc.forms[next.formUuid].formLinks = [last.link];
	});
	const owners = () => {
		const graph = appCaseRelationCatalog(doc);
		return ["visit", "clinic", "reviewed"].filter(
			(type) => graph.edges(type, "referral").length,
		);
	};
	const edit = (change: (doc: BlueprintDocShape) => void) => {
		doc = editDoc(doc, change);
	};
	// The answer may name a different visit. If it names the selected
	// one, both lookups see its opening type, even after the first change.
	edit((doc) => {
		doc.forms[next.formUuid].caseOperations = [convert];
	});
	expect(owners()).toEqual(["visit", "clinic"]);
	edit((doc) => {
		doc.forms[next.formUuid].caseOperations = [convert, review];
	});
	expect(owners()).toEqual(["visit", "reviewed"]);
	edit((doc) => {
		operationIn(doc, next.formUuid, review.uuid).condition = {
			kind: "match-none",
		};
	});
	expect(owners()).toEqual(["visit", "clinic"]);
});

it.each(["literal", "answer"] as const)(
	"uses the type left by a change at the same direct ID (%s)",
	(kind) => {
		const visits = linkedVisits();
		const { last } = visits;
		const answer = visits.doc.fieldOrder[last.formUuid][0];
		const target = () => ({
			kind: "expression" as const,
			expr: term(kind === "literal" ? literal("visit-1") : formField(answer)),
		});
		const convert: CaseOperation = {
			uuid: testUuid("review-direct"),
			id: "review",
			action: "update",
			caseType: "visit",
			target: target(),
			retype: "reviewed",
			placement: {
				kind: "save-to-case",
				path: ["nova_operations", "review"],
				keepTargetId: true,
			},
		};
		const connect: CaseOperation = {
			uuid: testUuid("refer-direct"),
			id: "refer",
			action: "update",
			caseType: "visit",
			target: target(),
			placement: {
				kind: "save-to-case",
				path: ["nova_operations", "refer"],
				keepTargetId: true,
				...(kind === "literal" && { noImplicitUpdate: true as const }),
			},
			...(kind === "answer" && {
				writes: [{ property: "note", value: term(literal("visited")) }],
			}),
			links: visits.doc.forms[last.formUuid].caseOperations?.[0].links,
		};
		const all = ["visit", "clinic", "reviewed", "village"];
		let doc = editDoc(visits.doc, (doc) => {
			doc.forms[last.formUuid].caseOperations = [connect, convert];
		});
		const owners = () => {
			const graph = appCaseRelationCatalog(doc);
			return all.filter((type) => graph.edges(type, "referral").length);
		};
		const editConvert = (change: (convert: CaseOperation) => void) => {
			doc = editDoc(doc, (doc) => {
				change(operationIn(doc, last.formUuid, convert.uuid));
			});
		};
		expect(typesBefore(doc, last, connect)).toEqual(new Set(all));
		expect(owners()).toEqual(["reviewed"]);
		editConvert((convert) => {
			convert.condition = eq(formField(answer), literal("review"));
		});
		expect(owners()).toEqual(all);
		doc = editDoc(doc, (doc) => {
			delete operationIn(doc, last.formUuid, convert.uuid).condition;
			doc.forms[last.formUuid].caseOperations = [
				operationIn(doc, last.formUuid, convert.uuid),
				operationIn(doc, last.formUuid, connect.uuid),
			];
		});
		expect(typesBefore(doc, last, connect)).toEqual(new Set(["reviewed"]));
		expect(owners()).toEqual(["reviewed"]);
		// A successful typed lookup still changes that exact ID.
		editConvert((convert) => {
			delete convert.placement;
		});
		expect(owners()).toEqual(["reviewed"]);
		editConvert((convert) => {
			delete convert.retype;
			convert.rename = term(literal("Checked"));
			convert.placement = {
				kind: "save-to-case",
				path: ["nova_operations", "review"],
				fixedGuardTypes: { text: "reviewed" },
			};
		});
		expect(owners()).toEqual(["reviewed"]);
		editConvert((convert) => {
			if (convert.placement?.kind === "save-to-case")
				delete convert.placement.fixedGuardTypes;
			convert.guardTypeExpressions = [
				{ guard: "text", value: term(literal("clinic")) },
			];
		});
		expect(owners()).toEqual(["clinic"]);
		editConvert((convert) => {
			delete convert.guardTypeExpressions;
			delete convert.placement;
		});
		expect(owners()).toEqual(["visit"]);
		// Even without a guard, a successful lookup requires a visit
		// on entry. Skipping the whole lookup removes that constraint.
		editConvert((convert) => {
			delete convert.rename;
			convert.writes = [{ property: "note", value: term(literal("checked")) }];
		});
		expect(owners()).toEqual(["visit"]);
		editConvert((convert) => {
			convert.condition = { kind: "match-none" };
		});
		expect(owners()).toEqual(all);
		doc = editDoc(doc, (doc) => {
			const converting = operationIn(doc, last.formUuid, convert.uuid);
			delete converting.condition;
			converting.retype = "reviewed";
			operationIn(doc, last.formUuid, connect.uuid).target = {
				kind: "expression",
				expr: term(
					kind === "literal"
						? literal("visit-2")
						: { ...formField(answer), rootWildcard: true },
				),
			};
		});
		expect(owners()).toEqual(all);
	},
);

function generatedVisit() {
	const visits = linkedVisits();
	const form = visits.last.formUuid;
	const base = editDoc(visits.doc, (doc) => {
		doc.forms[form].type = "survey";
	});
	const create = (id: string, caseType: string): TargetedCaseOperation => ({
		uuid: testUuid(id),
		id,
		action: "create",
		caseType,
		target: { kind: "new" },
		name: term(literal("New case")),
		placement: { kind: "save-to-case", path: ["nova_operations", id] },
	});
	const visit = create("first", "visit");
	const clinic = create("second", "clinic");
	const connect: TargetedCaseOperation = {
		uuid: testUuid("connect"),
		id: "connect",
		action: "update",
		caseType: "visit",
		target: { kind: "op", opUuid: visit.uuid },
		links: base.forms[form].caseOperations?.[0].links,
		placement: {
			kind: "save-to-case",
			path: ["nova_operations", "connect"],
			noImplicitUpdate: true,
		},
	};
	/** The owners of the referral in `doc` when Connect follows `through`. */
	const owners = (
		doc: BlueprintDoc,
		through: TargetedCaseOperation = visit,
	) => {
		const following = editDoc(doc, (doc) => {
			const connecting = operationIn(doc, form, connect.uuid);
			if (connecting.action !== "update")
				throw new Error("Expected the connecting update.");
			connecting.target = { kind: "op", opUuid: through.uuid };
			connecting.caseType = through.caseType;
		});
		const graph = appCaseRelationCatalog(following);
		return ["visit", "clinic", "reviewed", "village"].filter(
			(type) => graph.edges(type, "referral").length,
		);
	};
	/** `doc` with the case change `uuid` given `target`. */
	const retarget = (
		doc: BlueprintDoc,
		uuid: Uuid,
		target: TargetedCaseOperation["target"],
	) =>
		editDoc(doc, (doc) => {
			const operation = operationIn(doc, form, uuid);
			if (operation.action === "own" || operation.action === "close")
				throw new Error("Expected a targeted case change.");
			operation.target = target;
		});
	return { base, form, create, visit, clinic, connect, owners, retarget };
}

it("keeps the generated ID when concatenating empty text and its possible reuse with an answer", () => {
	const { base, form, visit, clinic, connect, owners, create, retarget } =
		generatedVisit();
	const source = { kind: "id-of" as const, opUuid: visit.uuid };
	const empty = term(literal(""));
	clinic.target = { kind: "new", expr: concat(source, concat(empty, empty)) };
	let doc = editDoc(base, (doc) => {
		doc.forms[form].caseOperations = [visit, clinic, connect];
	});
	expect(owners(doc, visit)).toEqual(["clinic"]);
	expect(owners(doc, clinic)).toEqual(["clinic"]);
	const review = create("review", "reviewed");
	review.target = { kind: "new", expr: source };
	const answer = testUuid("suffix");
	doc = editDoc(doc, (doc) => {
		doc.forms[form].caseOperations = [
			operationIn(doc, form, visit.uuid),
			operationIn(doc, form, clinic.uuid),
			review,
			operationIn(doc, form, connect.uuid),
		];
		const repeat = repeatReviews(doc, form);
		addFixtureField(doc, repeat, {
			uuid: answer,
			id: "suffix",
			kind: "text",
			label: proseText("Suffix"),
		});
	});
	doc = retarget(doc, clinic.uuid, {
		kind: "new",
		expr: concat(source, term(formField(answer))),
	});
	expect(owners(doc, visit)).toEqual(["reviewed"]);
	expect(owners(doc, clinic)).toEqual(["clinic", "reviewed"]);
	for (const prefix of [
		term(literal("child-")),
		concat(term(literal("child")), term(literal("-"))),
		source,
	]) {
		doc = retarget(doc, clinic.uuid, {
			kind: "new",
			expr: concat(prefix, source),
		});
		expect(owners(doc, clinic)).toEqual(["clinic"]);
		expect(owners(doc, visit)).toEqual(["reviewed"]);
	}
	doc = retarget(doc, clinic.uuid, {
		kind: "new",
		expr: concat(source, term(literal("-")), {
			kind: "call",
			fn: "substr",
			args: [source, term(literal(0)), term(literal(8))],
		}),
	});
	expect(owners(doc, clinic)).toEqual(["clinic"]);
	// If the first character was "a", replacing it with "a" keeps the ID.
	doc = retarget(doc, clinic.uuid, {
		kind: "new",
		expr: concat(term(literal("a")), {
			kind: "call",
			fn: "substr",
			args: [source, term(literal(1))],
		}),
	});
	expect(owners(doc, clinic)).toEqual(["clinic", "reviewed"]);
});

it("keeps the source of a longer ID for a later calculation that recovers it", () => {
	const { base, form, visit, clinic, connect, owners, create, retarget } =
		generatedVisit();
	const review = create("review", "reviewed");
	clinic.target = {
		kind: "new",
		expr: concat(term(literal("x")), { kind: "id-of", opUuid: visit.uuid }),
	};
	const longer = { kind: "id-of" as const, opUuid: clinic.uuid };
	review.target = { kind: "new", expr: longer };
	let doc = editDoc(base, (doc) => {
		doc.forms[form].caseOperations = [visit, clinic, review, connect];
	});
	expect(owners(doc, visit)).toEqual(["visit"]);
	expect(owners(doc, clinic)).toEqual(["reviewed"]);
	doc = retarget(doc, review.uuid, {
		kind: "new",
		expr: concat(term(literal("y")), longer),
	});
	expect(owners(doc, visit)).toEqual(["visit"]);
	doc = retarget(doc, review.uuid, {
		kind: "new",
		expr: { kind: "call", fn: "substr", args: [longer, term(literal(1))] },
	});
	expect(owners(doc, visit)).toContain("reviewed");
	expect(owners(doc, visit)).not.toContain("clinic");
});

it.each(["root", "repeat"] as const)(
	"follows a generated case ID reused by a second create at the %s",
	(scope) => {
		const { base, form, visit, clinic, connect, owners, retarget } =
			generatedVisit();
		clinic.target = {
			kind: "new",
			expr: { kind: "id-of", opUuid: visit.uuid },
		};
		let doc = editDoc(base, (doc) => {
			doc.forms[form].caseOperations = [visit, clinic, connect];
			if (scope === "repeat") repeatReviews(doc, form);
		});
		expect(owners(doc)).toEqual(["clinic"]);
		doc = editDoc(doc, (doc) => {
			operationIn(doc, form, clinic.uuid).condition = eq(
				formField(doc.fieldOrder[form][0]),
				literal("overwrite"),
			);
		});
		expect(owners(doc)).toEqual(["visit", "clinic"]);
		doc = editDoc(doc, (doc) => {
			delete operationIn(doc, form, clinic.uuid).condition;
		});
		doc = retarget(doc, clinic.uuid, { kind: "new" });
		expect(owners(doc)).toEqual(["visit"]);
	},
);

it.each(["root", "repeat"] as const)(
	"follows a generated case ID chosen by one branch of a %s calculation",
	(scope) => {
		const { base, form, create, visit, clinic, connect, owners } =
			generatedVisit();
		const review = create("review", "reviewed");
		const village = create("village", "village");
		const answer =
			scope === "repeat" ? testUuid("reuse") : base.fieldOrder[form][0];
		const visitId = { kind: "id-of" as const, opUuid: visit.uuid };
		clinic.target = {
			kind: "new",
			expr: ifExpr(
				eq(formField(answer), literal("use")),
				visitId,
				term(literal("another-id")),
			),
		};
		review.target = { kind: "new", expr: visitId };
		let doc = editDoc(base, (doc) => {
			const visitForm = doc.forms[form];
			visitForm.caseOperations = [visit, village, clinic, review, connect];
			if (scope === "repeat") {
				const repeat = repeatReviews(doc, form);
				addFixtureField(doc, repeat, {
					uuid: answer,
					id: "reuse",
					kind: "text",
					label: proseText("Reuse ID"),
				});
			} else {
				const field = doc.fields[answer];
				if (field.kind !== "text") throw new Error("Expected a Text question.");
				field.default_value = term(literal("use"));
				// Set the starting answer before the root create reads it.
				visitForm.caseChangeGroups = [
					{
						group: "nova_operations",
						defaultPosition: "first",
						beforeDataField: "end",
					},
				];
			}
		});
		// A later review overwrites the clinic only when it reused this
		// visit. A separate generated village can never be that visit.
		expect(owners(doc, clinic)).toEqual(["clinic", "reviewed"]);
		expect(owners(doc, review)).toEqual(["reviewed"]);
		expect(owners(doc, village)).toEqual(["village"]);
		doc = editDoc(doc, (doc) => {
			doc.forms[form].caseOperations = [
				visit,
				village,
				review,
				clinic,
				connect,
			].map((operation) => operationIn(doc, form, operation.uuid));
		});
		expect(owners(doc, clinic)).toEqual(["clinic"]);
		expect(owners(doc, review)).toEqual(["clinic", "reviewed"]);
		expect(owners(doc, village)).toEqual(["village"]);
	},
);

function openingAnswer() {
	const visits = linkedVisits();
	const { next, last } = visits;
	const form = next.formUuid;
	const question = visits.doc.fieldOrder[form][0];
	const doc = editDoc(visits.doc, (doc) => {
		const field = doc.fields[question];
		if (field.kind !== "text") throw new Error("Expected a Text question.");
		field.default_value = term(literal("visit-1"));
		// The question's starting value must run before the root create reads it.
		doc.forms[form].caseChangeGroups = [
			{
				group: "nova_operations",
				defaultPosition: "first",
				beforeDataField: "end",
			},
		];
	});
	const answer = term(formField(question));
	const create: CaseOperation = {
		uuid: testUuid("create-clinic"),
		id: "create",
		action: "create",
		caseType: "clinic",
		target: { kind: "new", expr: answer },
		name: term(literal("Clinic")),
	};
	return { doc, next, last, form, answer, create };
}

it.each(["opening answer", "literal", "repeat", "selected case"] as const)(
	"follows the ID the create actually uses (%s)",
	(source) => {
		const { doc: opening, next, last, form, answer, create } = openingAnswer();
		const connect: CaseOperation = {
			uuid: testUuid("refer-after-create"),
			id: "refer",
			action: "update",
			caseType: "visit",
			target: { kind: "expression", expr: answer },
			placement: {
				kind: "save-to-case",
				path: ["nova_operations", "refer"],
				keepTargetId: true,
				noImplicitUpdate: true,
			},
			links: opening.forms[last.formUuid].caseOperations?.[0].links,
		};
		if (source === "literal") {
			create.target = { kind: "new", expr: term(literal("visit-1")) };
			connect.target = { kind: "expression", expr: term(literal("visit-1")) };
		}
		const doc = editDoc(opening, (doc) => {
			// Only this form supplies the referral. The root create captures
			// visit-1 on opening. The worker can enter visit-2 before saving.
			delete doc.forms[last.formUuid].caseOperations;
			const reviewForm = doc.forms[form];
			reviewForm.caseOperations = [create, connect];
			// In either kind of row both blocks read the submitted answer,
			// even when the question itself stays outside the repeat.
			if (source === "repeat" || source === "selected case")
				delete reviewForm.caseChangeGroups;
			if (source === "repeat") repeatReviews(doc, next.formUuid);
			if (source === "selected case") {
				const list = doc.modules[next.moduleUuid].caseListConfig;
				if (!list) throw new Error("Expected the Review list.");
				list.selection = { kind: "multiple", maximum: 5 };
				for (const op of reviewForm.caseOperations)
					op.placement = {
						...op.placement,
						kind: "save-to-case",
						path: ["nova_selected_cases", "item", "nova_operations", op.id],
						runsPerSelectedCase: true,
					};
			}
		});
		const all = ["visit", "clinic", "reviewed", "village"];
		const graph = appCaseRelationCatalog(doc);
		const owners = all.filter((type) => graph.edges(type, "referral").length);
		expect(owners).toEqual(source === "opening answer" ? all : ["clinic"]);
	},
);

it("keeps one opening ID across creates that read the same Text answer", () => {
	const { doc: opening, form, last, answer, create } = openingAnswer();
	const overwrite: CaseOperation = {
		uuid: testUuid("overwrite-clinic"),
		id: "overwrite",
		action: "create",
		caseType: "reviewed",
		target: { kind: "new", expr: answer },
		name: term(literal("Reviewed visit")),
	};
	let doc = editDoc(opening, (doc) => {
		doc.forms[form].formLinks = [last.link];
		doc.forms[form].caseOperations = [create, overwrite];
	});
	const owners = () => {
		const graph = appCaseRelationCatalog(doc);
		return ["visit", "clinic", "reviewed"].filter(
			(type) => graph.edges(type, "referral").length,
		);
	};
	const edit = (change: (doc: BlueprintDocShape) => void) => {
		doc = editDoc(doc, change);
	};
	// Both creates capture visit-1. If that is the selected visit,
	// the second create replaces the first before the next form opens.
	expect(owners()).toEqual(["visit", "reviewed"]);
	edit((doc) => {
		operationIn(doc, form, overwrite.uuid).condition = { kind: "match-none" };
	});
	expect(owners()).toEqual(["visit", "clinic"]);
	const other = testUuid("other-id");
	edit((doc) => {
		const overwriting = operationIn(doc, form, overwrite.uuid);
		delete overwriting.condition;
		addFixtureField(doc, form, {
			uuid: other,
			id: "other_id",
			kind: "text",
			label: proseText("Other visit ID"),
			default_value: term(literal("visit-2")),
		});
		if (overwriting.action !== "create")
			throw new Error("Expected the overwriting create.");
		overwriting.target = { kind: "new", expr: term(formField(other)) };
	});
	expect(owners()).toEqual(["visit", "clinic", "reviewed"]);

	// A Hidden Value can change between the two captures. The first
	// starting answer triggers visit-1 and the second triggers visit-2.
	const computed = testUuid("computed-id");
	edit((doc) => {
		addFixtureField(doc, form, {
			uuid: computed,
			id: "computed_id",
			kind: "hidden",
			calculate: ifExpr(
				eq(formField(other), literal("visit-2")),
				term(formField(other)),
				answer,
			),
		});
		const creating = operationIn(doc, form, create.uuid);
		const overwriting = operationIn(doc, form, overwrite.uuid);
		if (creating.action !== "create" || overwriting.action !== "create")
			throw new Error("Expected the two creates.");
		creating.target = { kind: "new", expr: term(formField(computed)) };
		overwriting.target = { kind: "new", expr: term(formField(computed)) };
		creating.placement = { kind: "save-to-case", path: ["early", "create"] };
		doc.forms[form].caseChangeGroups?.unshift({
			group: "early",
			defaultPosition: "first",
			beforeDataField: other,
		});
	});
	expect(owners()).toEqual(["visit", "clinic", "reviewed"]);
});

it("carries a change through the captured ID even after an answer edit", () => {
	const { doc: opening, form, last, answer, create } = openingAnswer();
	const { review } = visitChanges(answer);
	review.placement = {
		kind: "save-to-case",
		path: ["nova_operations", "review"],
		keepTargetId: true,
	};
	let doc = editDoc(opening, (doc) => {
		doc.forms[form].formLinks = [last.link];
		doc.forms[form].caseOperations = [create, review];
	});
	const owners = () => {
		const graph = appCaseRelationCatalog(doc);
		return ["visit", "clinic", "reviewed"].filter(
			(type) => graph.edges(type, "referral").length,
		);
	};
	// Reviewing a different ID leaves the first case a clinic. Naming the
	// create itself always reviews that clinic, regardless of later edits.
	expect(owners()).toEqual(["visit", "clinic", "reviewed"]);
	doc = editDoc(doc, (doc) => {
		const reviewing = operationIn(doc, form, review.uuid);
		if (reviewing.action !== "update") throw new Error("Expected the review.");
		reviewing.target = { kind: "op", opUuid: create.uuid };
		delete reviewing.placement;
	});
	expect(owners()).toEqual(["visit", "reviewed"]);
});

it("keeps an answer’s ID through nested rows until the supplying row ends", () => {
	const visits = linkedVisits();
	const { next, last } = visits;
	const key = testUuid("visit-id");
	const { convert, review } = visitChanges(term(formField(key)));
	const here = { ...referral, identifier: "here" };
	const connect: CaseOperation = {
		uuid: testUuid("refer-here"),
		id: "refer",
		action: "update",
		caseType: "visit",
		target: { kind: "session" },
		links: [
			{
				...here,
				target: { kind: "expression", expr: term(literal("village-1")) },
				nativeIndex: "lookup",
			},
		],
	};
	const place = (op: CaseOperation, repeat: Uuid) => {
		if (op.action !== "update") throw new Error("Expected an update");
		op.forEach = { repeat };
		op.placement = {
			kind: "save-to-case",
			path: ["nova_operations", op.id],
			repeat,
			...(op.uuid === connect.uuid
				? { noImplicitUpdate: true as const }
				: { keepTargetId: true as const }),
		};
	};
	const row = testUuid("reviews");
	let doc = editDoc(visits.doc, (doc) => {
		const form = doc.forms[next.formUuid];
		form.formLinks = [last.link];
		if (repeatReviews(doc, next.formUuid) !== row)
			throw new Error("Expected the reviews repeat.");
		addFixtureField(doc, row, {
			uuid: key,
			id: "visit_id",
			kind: "text",
			label: proseText("Visit ID"),
		});
		form.caseOperations = [convert, connect, review];
		for (const op of form.caseOperations) place(op, row);
	});
	const check = () => {
		expect(typesBefore(doc, next, connect)).toEqual(
			new Set(["visit", "clinic", "reviewed"]),
		);
		const graph = appCaseRelationCatalog(doc);
		// A previous row can review the selected visit while this row
		// changes another one. No row can leave the selected visit a clinic.
		expect(graph.edges("visit", "here")).toEqual([here]);
		expect(graph.edges("clinic", "here")).toEqual([]);
		expect(graph.edges("reviewed", "here")).toEqual([here]);
		expect(graph.edges("clinic", "referral")).toEqual([]);
		expect(graph.edges("reviewed", "referral")).toEqual([referral]);
	};
	check();
	const inner = testUuid("details");
	doc = editDoc(doc, (doc) => {
		addFixtureField(doc, row, {
			uuid: inner,
			id: "details",
			kind: "repeat",
			repeat_mode: "user_controlled",
			label: proseText("Details"),
		});
		// Zero or more changes in this nested repeat all use the ID that
		// the enclosing row reviews after its children.
		place(operationIn(doc, next.formUuid, convert.uuid), inner);
	});
	check();
});

function sharedReview() {
	const visits = linkedVisits();
	const { first, next, last } = visits;
	const entry = testUuid("shared-review");
	const earlier = testUuid("earlier-clinic");
	const opening = term({
		kind: "session-datum",
		datum: { kind: "form-selection", selection: earlier },
	});
	const shared = (source: FormSelectionSource): Form => ({
		uuid: entry,
		id: "shared_review",
		name: "Review from the clinic",
		type: "followup",
		shadowOf: {
			form: last.formUuid,
			selections: [
				{
					kind: "add",
					uuid: earlier,
					name: "Clinic",
					tag: "clinic",
					caseType: "clinic",
					source: { kind: "choose", module: first.moduleUuid },
				},
				{
					kind: "replace",
					selection: implicitFormSelectionId(last.formUuid, last.moduleUuid),
					caseType:
						source.kind === "worker-record" ? "commcare-user" : "reviewed",
					source,
				},
			],
		},
	});
	/** `doc` with the shared review replacing its choice with `source`. */
	const replace = (doc: BlueprintDoc, source: FormSelectionSource) =>
		editDoc(doc, (doc) => {
			doc.forms[entry] = shared(source);
		});
	const doc = editDoc(visits.doc, (doc) => {
		const clinic = doc.modules[first.moduleUuid];
		clinic.caseType = "clinic";
		if (clinic.caseListConfig) delete clinic.caseListConfig.additionalCaseTypes;
		doc.formOrder[last.moduleUuid].push(entry);
		doc.fieldOrder[entry] = [];
		doc.forms[entry] = shared({ kind: "expression", value: opening });
	});
	const save = doc.forms[last.formUuid].caseOperations?.[0];
	if (save?.action !== "own") throw new Error("Missing the referral.");
	return { doc, first, next, last, save, replace, opening, earlier };
}

it("matches a shared survey's replacement for its only worker load by the parent's tag", () => {
	const visits = linkedVisits();
	const { first, next, last, check } = visits;
	const entry = testUuid("survey-entry");
	const worker = implicitFormSelectionId(next.formUuid, "worker-record");
	let doc = editDoc(visits.doc, (doc) => {
		const survey = doc.forms[next.formUuid];
		survey.type = "survey";
		delete survey.caseOperations;
		survey.openingAssignments = [
			{
				uuid: testUuid("prefill-worker-name"),
				field: doc.fieldOrder[survey.uuid][0],
				source: { kind: "worker-record" },
				property: "case_name",
			},
		];
		survey.heldSelectionTags = { [worker]: "visit" };
		doc.modules[first.moduleUuid].caseSearchConfig = {};
		doc.forms[entry] = {
			uuid: entry,
			id: "visit_survey",
			name: "Survey for a visit",
			type: "survey",
			shadowOf: {
				form: survey.uuid,
				selections: [
					{
						kind: "replace",
						selection: worker,
						caseType: "visit",
						source: { kind: "choose", module: next.moduleUuid },
					},
					{
						kind: "add",
						uuid: testUuid("another-visit"),
						name: "Another visit",
						tag: "another",
						caseType: "visit",
						source: { kind: "choose", module: first.moduleUuid },
					},
				],
			},
			formLinks: [last.link],
		};
		doc.formOrder[next.moduleUuid].push(entry);
		doc.fieldOrder[entry] = [];
		doc.forms[last.formUuid].caseSelections = ["visit", "refer"].map((tag) => ({
			uuid: testUuid(`refer-${tag}`),
			name: tag,
			tag,
			caseType: "visit",
			source: { kind: "choose", module: last.moduleUuid },
		}));
	});
	// Only the second choice can return a clinic. The destination consumes
	// the first choice when the tags match and otherwise uses it twice.
	check(doc, true);
	doc = editDoc(doc, (doc) => {
		doc.forms[next.formUuid].heldSelectionTags = {
			[worker]: "another_worker",
		};
	});
	check(doc, false);
});

it("follows the ID supplied by a calculated replacement instead of its label", () => {
	const shared = sharedReview();
	const { last, save, replace, opening, earlier } = shared;
	let doc = shared.doc;
	const owners = () => {
		const catalog = appCaseRelationCatalog(doc);
		return ["visit", "clinic", "reviewed", "village", "commcare-user"].filter(
			(type) => catalog.edges(type, "referral").length,
		);
	};
	expect(owners()).toEqual(["visit", "clinic"]);
	doc = replace(doc, {
		kind: "expression",
		value: ifExpr({ kind: "match-all" }, opening, term(literal("any-id"))),
	});
	expect(owners()).toEqual(["visit", "clinic"]);
	doc = replace(doc, {
		kind: "expression",
		value: ifExpr(eq(opening, literal("one")), opening, term(literal(""))),
	});
	expect(owners()).toEqual(["visit", "clinic"]);
	doc = replace(doc, { kind: "worker-record" });
	expect(owners()).toEqual(["visit", "commcare-user"]);
	doc = replace(doc, {
		kind: "index",
		selection: earlier,
		identifier: "other",
	});
	expect(owners()).toEqual(["visit", "clinic", "reviewed", "village"]);
	doc = replace(doc, {
		kind: "expression",
		value: ifExpr(
			eq(opening, literal("one")),
			opening,
			term(literal("any-id")),
		),
	});
	expect(owners()).toEqual(["visit", "clinic", "reviewed", "village"]);
	if (!save.links?.[0]) throw new Error("Missing the referral.");
	doc = editDoc(doc, (doc) => {
		const link = operationIn(doc, last.formUuid, save.uuid).links?.[0];
		if (link) delete link.nativeIndex;
	});
	expect(owners()).toEqual(["visit"]);
});

it("counts a calculated replacement that removes the common clinic connection", () => {
	const shared = sharedReview();
	const { first, next, last, save, replace } = shared;
	const target = {
		kind: "expression" as const,
		expr: term(literal("village-1")),
	};
	let doc = editDoc(shared.doc, (doc) => {
		const clinic = doc.forms[first.formUuid];
		clinic.type = "registration";
		clinic.caseOperations = [
			{
				uuid: testUuid("register-clinic"),
				id: "register",
				action: "own",
				name: term(literal("Main clinic")),
				links: [{ ...referral, target, keepTargetId: true }],
			},
		];
		doc.modules[next.moduleUuid].caseType = "clinic";
		doc.forms[next.formUuid].caseOperations = [
			{
				uuid: testUuid("visit-clinic"),
				id: "visit",
				action: "own",
				links: [
					{ ...referral, identifier: "alternate", target, keepTargetId: true },
				],
			},
		];
		const saved = operationIn(doc, last.formUuid, save.uuid);
		delete saved.writes;
		saved.placement = {
			kind: "save-to-case",
			path: ["nova_operations", "save"],
			noImplicitUpdate: true,
		};
		saved.links = [{ ...referral, target: null }];
	});
	expect(ancestorWalk(doc, "clinic", "village")).toMatchObject({
		kind: "several",
		why: { kind: "no-name" },
	});
	doc = replace(doc, { kind: "worker-record" });
	expect(ancestorWalk(doc, "clinic", "village")).toMatchObject({
		kind: "one",
		identifier: "referral",
	});
});

it("follows a raw opening ID across a type change and between repeat rows", () => {
	const visits = linkedVisits();
	const { last } = visits;
	const convert: CaseOperation = {
		uuid: testUuid("convert"),
		id: "convert",
		action: "update",
		caseType: "visit",
		target: { kind: "session" },
		retype: "reviewed",
	};
	const connect: CaseOperation = {
		uuid: testUuid("connect"),
		id: "connect",
		action: "update",
		caseType: "visit",
		target: { kind: "expression", expr: term(prop("visit", "case_id")) },
		placement: {
			kind: "save-to-case",
			path: ["nova_operations", "connect"],
			keepTargetId: true,
			noImplicitUpdate: true,
		},
		links: visits.doc.forms[last.formUuid].caseOperations?.[0].links,
	};
	let doc = editDoc(visits.doc, (doc) => {
		doc.forms[last.formUuid].caseOperations = [convert, connect];
	});
	const check = (visit: boolean, reviewed: boolean, clinic = false) => {
		const catalog = appCaseRelationCatalog(doc);
		expect(catalog.edges("visit", "referral")).toEqual(visit ? [referral] : []);
		expect(catalog.edges("reviewed", "referral")).toEqual(
			reviewed ? [referral] : [],
		);
		expect(catalog.edges("clinic", "referral")).toEqual(
			clinic ? [referral] : [],
		);
	};
	const editConnect = (change: (connect: CaseOperation) => void) => {
		doc = editDoc(doc, (doc) => {
			change(operationIn(doc, last.formUuid, connect.uuid));
		});
	};
	check(false, true);
	editConnect((connect) => {
		if (connect.action !== "update") throw new Error("Expected the update.");
		connect.target = { kind: "expression", expr: term(literal("unknown-id")) };
	});
	check(true, true, true);
	doc = editDoc(doc, (doc) => {
		const connecting = operationIn(doc, last.formUuid, connect.uuid);
		if (connecting.placement?.kind !== "save-to-case")
			throw new Error("Missing the saved change.");
		delete connecting.placement.keepTargetId;
		doc.forms[last.formUuid].caseOperations = [connecting];
	});
	check(true, false);

	// Row one can convert the case after connecting it. Row two opens
	// with the converted type even though its own conversion comes later.
	const converted: CaseOperation = {
		...convert,
		target: { kind: "expression", expr: term(prop("visit", "case_id")) },
		caseType: "",
		placement: {
			kind: "save-to-case",
			path: ["nova_operations", "convert"],
			keepTargetId: true,
			editorCaseType: "commcare-user",
			noRetypeKeyGuard: true,
		},
	};
	doc = editDoc(doc, (doc) => {
		const connecting = operationIn(doc, last.formUuid, connect.uuid);
		if (connecting.action !== "update") throw new Error("Expected the update.");
		connecting.target = { kind: "session" };
		doc.forms[last.formUuid].caseOperations = [connecting, converted];
	});
	// Previous can open this same form again with the converted ID.
	expect(typesBefore(doc, last, connect)).toEqual(
		new Set(["visit", "reviewed"]),
	);
	check(false, true);
	doc = editDoc(doc, (doc) => {
		doc.forms[last.formUuid].postSubmit = "app_home";
	});
	expect(typesBefore(doc, last, connect)).toEqual(new Set(["visit"]));
	check(false, true);
	doc = editDoc(doc, (doc) => {
		repeatReviews(doc, last.formUuid);
	});
	expect(typesBefore(doc, last, connect)).toEqual(
		new Set(["visit", "reviewed"]),
	);
	check(false, true);
});

it("includes additional types only for selectable Advanced Search results on Android", () => {
	const visits = linkedVisits();
	const { last, check } = visits;
	let doc = visits.doc;
	const edit = (change: (menu: Module, doc: BlueprintDocShape) => void) => {
		doc = editDoc(doc, (doc) => {
			change(doc.modules[last.moduleUuid], doc);
		});
	};
	edit((menu) => {
		menu.caseSearchConfig = {};
	});
	check(doc, true);
	edit((_menu, doc) => {
		doc.appSettings.runsOnlyOn = "web-apps";
	});
	check(doc, false);
	edit((menu) => {
		delete menu.autoSelectSingle;
	});
	check(doc, true);
	edit((menu, doc) => {
		menu.autoSelectSingle = true;
		doc.appSettings.runsOnlyOn = "android";
		menu.formsInMenuAbove = true;
	});
	check(doc, false);
	if (!doc.modules[last.moduleUuid].caseListConfig)
		throw new Error("Expected the Refer list");
	edit((menu) => {
		delete menu.formsInMenuAbove;
		if (menu.caseListConfig)
			menu.caseListConfig.searchCondition = { kind: "match-none" };
	});
	check(doc, false);
	edit((menu) => {
		if (menu.caseListConfig) delete menu.caseListConfig.searchCondition;
		menu.caseSearchConfig = {
			searchButtonDisplayCondition: { kind: "match-none" },
		};
	});
	check(doc, false);
	edit((menu) => {
		menu.caseSearchConfig = { resultRecordTypes: "primary-only" };
	});
	check(doc, false);
});

it.each([
	["lookup with a property", true],
	["guard with a property", false],
	["lookup with an implicit type", false],
	["index only", true],
] as const)(
	"follows one selected ID from the own update to a later explicit choice after %s",
	(shape, staysHousehold) => {
		const form = chosen.memberForm;
		const entry = testUuid("household-route");
		const selection = implicitFormSelectionId(form, chosen.members);
		const target = {
			kind: "expression" as const,
			expr: term(literal("village-1")),
		};
		const doc = editDoc(chosenCaseDoc(), (doc) => {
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
		});
		const graph = appCaseRelationCatalog(doc);
		expect(graph.edges("member", "referral")).toEqual([referral]);
		expect(graph.edges("household", "referral")).toEqual(
			staysHousehold ? [referral] : [],
		);

		// Only a declaration the saved form itself cannot supply should
		// survive if the link disappears in CommCare HQ.
		const declared = editDoc(doc, (doc) => {
			const household = doc.caseTypes?.find(
				(type) => type.name === "household",
			);
			if (!household) throw new Error("Missing the household declaration.");
			household.relations = [referral];
		});
		expect(
			caseRelationsForReadBack(declared).edges("household", "referral"),
		).toEqual(staysHousehold ? [] : [referral]);
	},
);

it.each([
	["different value", "operation", true, false],
	["same value", "operation", false, true],
	["independent answer", "operation", true, true],
	["different value", "group", true, false],
	["same value", "group", false, true],
	["compound with a second writer", "group", true, false],
] as const)(
	"follows a conditional link on the selected visit through a later retype condition (%s, %s)",
	(condition, source, visit, reviewed) => {
		const { menu, formUuid } = visitMenu("Check");
		menu.forms[0].fields = [
			{ kind: "text", id: "decision", label: "Decision" },
		];
		const built = buildDoc({
			caseTypes: ["visit", "reviewed", "village"].map((name) => ({
				name,
				properties: [],
			})),
			modules: [menu],
		});
		const answer = built.fieldOrder[formUuid][0];
		const compound = condition === "compound with a second writer";
		const other = testUuid("other-decision");
		const when = eq(formField(answer), literal("link"));
		const connect = testUuid("connect-visit");
		const record = testUuid("record-site");
		const review = testUuid("review-visit");
		const site = { ...referral, identifier: "site" };
		const lookup = {
			target: { kind: "expression", expr: term(literal("village-1")) },
			nativeIndex: "lookup",
		} as const;
		const doc = editDoc(built, (doc) => {
			if (condition === "independent answer" || compound)
				addFixtureField(doc, formUuid, {
					uuid: other,
					id: "other",
					kind: "text",
					label: proseText(
						compound ? "Save a referral?" : "Archive this visit?",
					),
				});
			if (source === "group") {
				const group = testUuid("connections");
				addFixtureField(doc, formUuid, {
					uuid: group,
					id: "connections",
					kind: "group",
					relevant: compound
						? {
								kind: "and",
								clauses: [when, eq(formField(other), literal("yes"))],
							}
						: when,
				});
				addFixtureField(doc, group, {
					uuid: testUuid("position-connect"),
					id: "connect",
					kind: "case_change",
					operationUuid: connect,
				});
				if (compound)
					addFixtureField(doc, formUuid, {
						uuid: testUuid("position-record"),
						id: "record",
						kind: "case_change",
						operationUuid: record,
					});
				addFixtureField(doc, formUuid, {
					uuid: testUuid("position-review"),
					id: "review",
					kind: "case_change",
					operationUuid: review,
				});
			}
			const form = doc.forms[formUuid];
			form.caseOperations = [
				...(form.caseOperations ?? []),
				{
					uuid: connect,
					id: "connect",
					action: "update",
					caseType: "visit",
					target: { kind: "session" },
					...(source === "operation" && { condition: when }),
					placement: {
						kind: "save-to-case",
						path:
							source === "group"
								? ["connections", "connect"]
								: ["nova_operations", "nova_condition_connect", "connect"],
						noImplicitUpdate: true,
					},
					links: [{ ...referral, ...lookup }],
				},
				{
					uuid: review,
					id: "review",
					action: "update",
					caseType: "visit",
					target: { kind: "session" },
					retype: "reviewed",
					retypeCondition: eq(
						formField(condition === "independent answer" ? other : answer),
						literal(condition === "same value" ? "link" : "archive"),
					),
					placement: {
						kind: "save-to-case",
						path:
							source === "group" ? ["review"] : ["nova_operations", "review"],
					},
				},
			];
			// Only the referral needs the group. The site is saved on this
			// same visit even when the answer leads to a type change.
			if (compound)
				form.caseOperations.splice(-1, 0, {
					uuid: record,
					id: "record",
					action: "update",
					caseType: "visit",
					target: { kind: "session" },
					placement: {
						kind: "save-to-case",
						path: ["record"],
						noImplicitUpdate: true,
					},
					links: [{ ...site, ...lookup }],
				});
		});
		// The last block always runs. Its type assignment alone can skip.
		assertAdmittedDoc(doc);
		const graph = appCaseRelationCatalog(doc);
		expect(graph.edges("visit", "referral")).toEqual(visit ? [referral] : []);
		expect(graph.edges("reviewed", "referral")).toEqual(
			reviewed ? [referral] : [],
		);
		if (compound) {
			expect(graph.edges("visit", "site")).toEqual([site]);
			expect(graph.edges("reviewed", "site")).toEqual([site]);
		}
	},
);
