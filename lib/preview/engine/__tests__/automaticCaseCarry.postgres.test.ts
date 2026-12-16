import { afterEach, expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildPreviousTaskBlueprint,
	PREVIOUS_TASK_SEED,
} from "@/e2e/lib/previousTaskSeed";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import { previousTaskFrame } from "@/lib/commcare";
import {
	onlyXml,
	readXmlEvidence,
	xmlChildren,
} from "@/lib/commcare/__tests__/xmlEvidence";
import { xpathEvidence } from "@/lib/commcare/__tests__/xpathEvidence";
import { expandDoc } from "@/lib/commcare/expander";
import { setupAppStateTestDb } from "@/lib/db/__tests__/appStateTestDb";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import {
	type BlueprintDoc,
	contentRunsOn,
	declaredPlatforms,
	PLATFORMS,
	simpleSearchInputDef,
	type Uuid,
} from "@/lib/domain";
import { entryDatumCaseId } from "@/lib/domain/entryCaseIdentity";
import {
	concat,
	dateLiteral,
	datumRefKey,
	type Expression,
	eq,
	formField,
	literal,
	lt,
	matchAll,
	matchNone,
	neq,
	prop,
	sessionContext,
	term,
	today,
} from "@/lib/domain/expression";
import { carriedFormChoices } from "../../afterSubmitRouting";
import {
	allocatedChildDoc,
	nestedChildId,
	wholeChildId,
} from "../../app-tests/__tests__/allocatedChild";
import { evaluateAsync } from "../../xpath/asyncEvaluator";
import { loadCasesAction, submitFormAction } from "../caseDataBinding";
import { blueprintRevisionDigest } from "../caseDataBindingClient";
import { overlayCaseDatabasePatch } from "../caseDatabasePatch";
import { entrySessionData } from "../entrySessionData";
import {
	evaluateAfterSubmit,
	evaluateAfterSubmitAsync,
	formLinkEvalContext,
	frameChoiceEntry,
	linkedAllocationEntryKey,
	projectTargetCaseSelectionsAsync,
} from "../formLinkEvaluation";
import {
	claimFormSearchResultAction,
	readFormOpeningAction,
} from "../formOpeningAction";
import {
	type FormOpeningBinding,
	type FormOpeningProjection,
	restoreOpeningCases,
} from "../formOpeningSnapshot";
import { previewAsMe, previewSessionValues } from "../identity";
import type { PreviewDevice } from "../previewDevice";
import {
	openingEntryChoices,
	previousTaskFormChoices,
	previousTaskMenuChoice,
	resolvePreviousTask,
	sharedMenuChoice,
} from "../previousTask";
import { readSharedMenuCase } from "../sharedMenuCase";
import type { CaseDatabaseSnapshot } from "../xpathInstances";
import { androidDevice, webAppsDevice } from "./fixtures/previewDevices";

const member = vi.hoisted(() => ({
	id: "automatic-link-member",
	email: "worker@example.invalid",
	session: "automatic-link-session",
}));
vi.mock("@/lib/auth-utils", async (original) => ({
	...(await original<typeof import("@/lib/auth-utils")>()),
	getSession: async () => ({
		user: { id: member.id, name: "Worker", email: member.email },
		session: { id: member.session },
	}),
}));
const h = setupAppStateTestDb("automatic_link_", { authSchema: "migrated" });
afterEach(() => vi.unstubAllEnvs());

const app = "automatic-case-carry";
const project = "automatic-link-project";
const visits = testUuid("visits");
const parent = testUuid("household-form");
const shared = testUuid("shared-visit-form");
const unrelated = testUuid("unrelated-shared-visit-form");
const inspectVisit = testUuid("inspect-visit-form");
const hidden = testUuid("hidden-visit-form");
const compare = testUuid("compare-visits-form");
const selection = testUuid("destination");
const second = testUuid("second-visit");
const review = testUuid("review-visit");
const reviews = testUuid("review-menu");
const reviewChoice = testUuid("review-choice");
const firstSearch = testUuid("first-search");
const shortcut = testUuid("review-shortcut");
const reviewNote = testUuid("review-note");
const automatic = testUuid("automatic-visits");
const finish = testUuid("finish-visit");
const finalNote = testUuid("final-note");
const note = testUuid("visit-note");
const start = testUuid("start-visit");
const startMenu = testUuid("start-menu");
const openingNote = testUuid("opening-note");

const closedVisitLinks = {
	"closed primary": undefined,
	"no matching link": matchNone(),
	"another worker's link": eq(
		sessionContext("userid"),
		literal("other-worker"),
	),
	"always matching link": matchAll(),
};

type SavedRoute = "external ID guard" | "close with update" | "close only";
type VisitRoute =
	| "linked"
	| "filtered"
	| "conditional clinic"
	| "saved note"
	| "calculated visit"
	| "otherwise clinic"
	| "worker name"
	| "worker record"
	| "previous"
	| "previous with a missing visit"
	| "retained primary"
	| "fallback primary"
	| keyof typeof closedVisitLinks
	| SavedRoute;
type RegistrationRoute =
	| "closed registration"
	| "conditional registration"
	| "basic registration"
	| "basic registration with Search"
	| "automatic registration";
type ManualRoute =
	| "selected visit ID"
	| "selected visit ID with a draw"
	| "current visit ID"
	| "string(ID)"
	| "substr(ID, 0)"
	| "sleep(0, ID)"
	| "coalesce(literal, ID)"
	| "truncated ID"
	| "literal visit ID";
type Route =
	| VisitRoute
	| RegistrationRoute
	| ManualRoute
	| "automatic clinic"
	| "ordinary previous"
	| "retyped primary"
	| "prefix"
	| "survey"
	| "registration with a shared picker"
	| "survey with a shared picker"
	| "survey with a shared picker on a shortcut"
	| "survey on its own list";

function sharesReviewPicker(route: string) {
	return (
		route === "survey with a shared picker" ||
		route === "survey with a shared picker on a shortcut" ||
		route === "registration with a shared picker"
	);
}

function closesVisit(route: Route): route is keyof typeof closedVisitLinks {
	return Object.hasOwn(closedVisitLinks, route);
}

function basicRegistration(route: Route) {
	return (
		route === "basic registration" || route === "basic registration with Search"
	);
}

function manualVisit(route: Route): route is ManualRoute {
	return (
		route === "selected visit ID" ||
		route === "selected visit ID with a draw" ||
		route === "current visit ID" ||
		route === "string(ID)" ||
		route === "substr(ID, 0)" ||
		route === "sleep(0, ID)" ||
		route === "coalesce(literal, ID)" ||
		route === "truncated ID" ||
		route === "literal visit ID"
	);
}

function manualVisitId(route: ManualRoute): Expression {
	const id = term({
		kind: "session-datum",
		datum: { kind: "selected-case", module: startMenu },
	});
	switch (route) {
		case "current visit ID":
			return term({
				kind: "form-case",
				caseType: "visit",
				property: "case_id",
			});
		case "literal visit ID":
			return term(literal("visit-1"));
		case "string(ID)":
			return { kind: "call", fn: "string", args: [id] };
		case "substr(ID, 0)":
			return { kind: "call", fn: "substr", args: [id, term(literal(0))] };
		case "sleep(0, ID)":
			return { kind: "call", fn: "sleep", args: [term(literal(0)), id] };
		case "coalesce(literal, ID)":
			return { kind: "coalesce", values: [term(literal("visit-1")), id] };
		case "truncated ID":
			// Both visits would produce visit-1 after replacing the last digit.
			return concat(
				{
					kind: "call",
					fn: "substr",
					args: [id, term(literal(0)), term(literal(-1))],
				},
				term(literal("1")),
			);
		default:
			return id;
	}
}

function visitIdInput() {
	return simpleSearchInputDef(
		testUuid("visit-id"),
		"case_id",
		"Visit ID",
		"text",
		"case_id",
	);
}

function twoVisits(route: Route) {
	return (
		route === "linked" ||
		route === "retained primary" ||
		route === "retyped primary" ||
		route === "fallback primary" ||
		closesVisit(route) ||
		route === "closed registration"
	);
}

function startCondition(route: Route) {
	const selected = (caseId: string) =>
		eq(
			{
				kind: "session-datum",
				datum: { kind: "selected-case", module: startMenu },
			},
			literal(caseId),
		);
	switch (route) {
		case "filtered":
			return selected("visit-1");
		case "selected visit ID with a draw":
			// Every draw takes the link, but the receipt holds no draw.
			return lt({ kind: "call", fn: "random", args: [] }, literal(2));
		case "conditional clinic":
			// A Basic form read back from HQ calls the same datum the
			// opened case's ID, even when the list supplied a clinic.
			return neq(
				{ kind: "form-case", caseType: "visit", property: "case_id" },
				literal("visit-2"),
			);
		case "automatic clinic":
			return selected("clinic-1");
		case "saved note":
			return eq(
				{ kind: "form-case", caseType: "visit", property: "opening_note" },
				literal("Ready"),
			);
		case "otherwise clinic":
			return selected("clinic-2");
		case "worker name":
			return eq(sessionContext("username"), literal(member.email));
		case "worker record":
			return eq(
				{ kind: "session-user", source: "worker-record", field: "hq_user_id" },
				literal(member.id),
			);
		default:
			return matchAll();
	}
}

function linkedVisits(route: Route, visitFilter?: Expression) {
	const filtered = route === "filtered";
	const retyped = route === "retyped primary";
	const externalIdGuard = route === "external ID guard" || retyped;
	const calculated = route === "calculated visit";
	const registration =
		route === "closed registration" ||
		route === "conditional registration" ||
		basicRegistration(route) ||
		route === "automatic registration";
	const manual = manualVisit(route);
	const toCompletion =
		manual ||
		basicRegistration(route) ||
		route === "automatic registration" ||
		route === "automatic clinic";
	const sharedPicker = sharesReviewPicker(route);
	const registerReview = route === "registration with a shared picker";
	const survey =
		(sharedPicker && !registerReview) ||
		route === "survey" ||
		route === "survey on its own list";
	const previous =
		route === "previous" || route === "previous with a missing visit";
	const list = () => caseListConfig([{ field: "case_name", header: "Name" }]);
	const afterVisit = previous
		? [
				{ uuid: inspectVisit, name: "Inspect visit" },
				{ uuid: hidden, name: "File visit" },
				{ uuid: compare, name: "Compare visits" },
			]
		: [];
	// Web Apps can open the only matching visit automatically when the
	// list has no details screen to confirm. Use the same entry on Android.
	const completion = list();
	completion.columns[0].visibleInDetail = false;
	if (route === "basic registration with Search")
		completion.searchInputs = [visitIdInput()];
	const finishTarget = {
		type: "form" as const,
		moduleUuid: automatic,
		formUuid: finish,
	};
	const reviewTarget = {
		type: "form" as const,
		moduleUuid: reviews,
		formUuid: review,
	};
	return buildDoc(
		{
			appId: app,
			caseTypes: ["household", "visit", "clinic"].map((name) => ({
				name,
				properties: [
					{ name: "opening_note", label: "Opening note" },
					{ name: "visit_note", label: "Visit note" },
					{ name: "review_note", label: "Review note" },
					{ name: "final_note", label: "Final note" },
				],
			})),
			modules: [
				{
					name: "Households",
					caseType: "household",
					caseListConfig: list(),
					forms: [
						{
							uuid: parent,
							name: "Review",
							type: "followup",
							fields: [f({ uuid: note, kind: "text", id: "visit_note" })],
						},
					],
				},
				{
					uuid: visits,
					name: "Visits",
					caseType: "visit",
					caseListConfig: {
						...list(),
						...(filtered && {
							filter:
								visitFilter ??
								eq(prop("visit", "case_name"), literal("Second visit")),
						}),
					},
					forms: [
						{
							uuid: shared,
							name: "Record visit",
							type: "followup",
							formLinks: [
								{
									condition: matchNone(),
									target: {
										type: "form",
										moduleUuid: visits,
										formUuid: unrelated,
									},
								},
							],
							otherwise: {
								kind: "link",
								uuid: testUuid("otherwise-review"),
								target: reviewTarget,
							},
						},
						{
							uuid: unrelated,
							name: "Check visit",
							type: "followup",
							...(retyped && { fields: [f({ kind: "text", id: "comment" })] }),
						},
						...afterVisit.map((form) => ({
							...form,
							type: "followup" as const,
							displayCondition: eq(
								prop("visit", "visit_note"),
								literal("Finished"),
							),
						})),
					],
				},
				{
					uuid: reviews,
					name: "Reviews",
					caseType: route === "survey" ? "household" : "visit",
					caseListConfig: list(),
					forms: [
						{
							uuid: review,
							name: "Review visit",
							type: registerReview
								? "registration"
								: survey
									? "survey"
									: route === "ordinary previous"
										? "close"
										: "followup",
							fields: [
								f({
									uuid: reviewNote,
									kind: "text",
									id: "review_note",
									...(!survey && {
										caseWrite: {
											caseType: "visit",
											property: registerReview ? "case_name" : "review_note",
										},
									}),
								}),
							],
							formLinks: [{ target: finishTarget }],
						},
						{
							name: "Other review",
							type: "followup",
							fields: [f({ kind: "text", id: "comment" })],
						},
					],
				},
				{
					uuid: automatic,
					name: "Completion",
					caseType: "visit",
					caseListConfig: completion,
					...(route === "basic registration with Search" && {
						caseSearchConfig: {},
					}),
					forms: [
						{
							uuid: finish,
							name: "Finish visit",
							type: "followup",
							fields: [
								f({
									uuid: finalNote,
									kind: "text",
									id: "final_note",
									caseWrite: { caseType: "visit", property: "final_note" },
								}),
							],
						},
						...(toCompletion
							? [
									{
										uuid: inspectVisit,
										name: "Inspect visit",
										type: "followup" as const,
										fields: [f({ kind: "text", id: "comment" })],
									},
								]
							: []),
					],
				},
				{
					uuid: startMenu,
					name: "Visits and clinics",
					caseType: "visit",
					caseListConfig:
						registration || calculated || manual
							? list()
							: { ...list(), additionalCaseTypes: ["clinic"] },
					forms: [
						{
							uuid: start,
							name: "Begin visit",
							type: registration
								? "registration"
								: manual
									? "close"
									: "followup",
							...(registration && { closeCondition: matchAll() }),
							fields: calculated
								? []
								: [
										f({
											uuid: openingNote,
											kind: "text",
											id: "opening_note",
											caseWrite: {
												caseType: "visit",
												property: registration ? "case_name" : "opening_note",
											},
										}),
									],
							formLinks: [
								{
									condition: startCondition(route),
									target: toCompletion
										? finishTarget
										: {
												type: "form",
												moduleUuid: visits,
												formUuid: shared,
											},
								},
							],
						},
					],
				},
			],
		},
		(doc) => {
			// HQ kept this menu Advanced. Shared entries alone cannot make
			// their menu Advanced, even when they replace a record choice.
			doc.modules[visits].heldKind = "advanced";
			if (manual) {
				const [link] = doc.forms[start].formLinks ?? [];
				link.datums = [
					{
						name: { kind: "selected-case", module: automatic },
						xpath: manualVisitId(route),
					},
				];
			}
			if (calculated) {
				// The shared source calculates its visit, closes it, then
				// explicitly assigns that same ID to the destination list.
				doc.modules[startMenu].heldKind = "advanced";
				doc.forms[start].shadowOf = {
					form: parent,
					selections: [
						{
							kind: "replace",
							selection,
							caseType: "visit",
							source: { kind: "expression", value: term(literal("visit-1")) },
						},
					],
				};
				const [link] = doc.forms[start].formLinks ?? [];
				link.datums = [
					{
						name: { kind: "form-selection", selection },
						xpath: term({
							kind: "session-datum",
							datum: { kind: "form-selection", selection },
						}),
					},
				];
			}
			if (route === "otherwise clinic" || route === "worker record")
				doc.forms[start].otherwise = {
					kind: "link",
					uuid: testUuid("otherwise-clinic"),
					target: { type: "form", moduleUuid: visits, formUuid: unrelated },
				};
			if (route === "conditional registration") {
				doc.forms[start].formLinks = [
					{
						uuid: testUuid("conditional-review"),
						condition: eq(sessionContext("userid"), literal(member.id)),
						target: reviewTarget,
					},
				];
			}
			const condition =
				route === "fallback primary"
					? matchNone()
					: closesVisit(route) && closedVisitLinks[route];
			if (condition) {
				doc.forms[shared].formLinks = [
					{ uuid: testUuid("review-link"), condition, target: reviewTarget },
				];
				doc.forms[shared].otherwise = {
					kind: "destination",
					destination: "previous",
				};
			} else if (
				previous ||
				route === "retained primary" ||
				retyped ||
				route === "closed primary" ||
				route === "ordinary previous" ||
				survey ||
				registerReview
			) {
				// A link to Review cannot supply an extra household choice.
				delete doc.forms[shared].formLinks;
				delete doc.forms[shared].otherwise;
				doc.forms[shared].postSubmit = "previous";
			}
			if (!manual && !basicRegistration(route))
				doc.modules[automatic].autoSelectSingle = true;
			doc.forms[review].caseSelections = [
				{
					uuid: reviewChoice,
					name: "Visit to review",
					tag: "review",
					caseType: "visit",
					source: { kind: "choose", module: reviews },
				},
			];
			if (route === "ordinary previous") {
				const form = doc.forms[review];
				delete form.formLinks;
				form.postSubmit = "previous";
				form.caseSelections?.push({
					uuid: second,
					name: "Household",
					tag: "household",
					caseType: "household",
					source: { kind: "choose", module: doc.moduleOrder[0] },
				});
			}
			if (route === "prefix" || survey || registerReview) {
				doc.appSettings.runsOnlyOn = "android";
				const records = doc.modules[sharedPicker ? reviews : visits];
				records.caseSearchConfig = { workflow: "listFirst" };
				records.caseListConfig = {
					...list(),
					additionalCaseTypes: ["clinic"],
					searchInputs: [visitIdInput()],
				};
				const form = doc.forms[review];
				delete form.formLinks;
				form.postSubmit = "previous";
				const choice = {
					uuid: firstSearch,
					name: "Search visits",
					tag: "searched",
					caseType: "visit",
					source: { kind: "choose" as const, module: records.uuid },
				};
				if (sharedPicker) {
					form.caseSelections = [choice];
					doc.forms[doc.formOrder[reviews][1]].caseSelections = [
						{ ...choice, uuid: reviewChoice },
					];
				} else {
					const household = route === "survey on its own list";
					form.caseSelections = [
						choice,
						{
							uuid: second,
							name: "Prior record",
							tag: "prior",
							caseType: household ? "household" : "visit",
							source: {
								kind: "choose",
								module: household ? doc.moduleOrder[0] : visits,
							},
						},
						...(survey ? [] : (form.caseSelections ?? [])),
					];
				}
				if (
					!sharedPicker ||
					route === "survey with a shared picker on a shortcut"
				) {
					doc.modules[shortcut] = {
						uuid: shortcut,
						id: "review_shortcut",
						name: "Review shortcut",
						formsFromMenu: { menuUuid: reviews },
						caseListConfig: list(),
					};
					doc.moduleOrder.push(shortcut);
					doc.formOrder[shortcut] = [];
				}
			}
			doc.forms[parent].caseSelections = [
				{
					uuid: selection,
					name: "Household",
					tag: "destination",
					caseType: "household",
					source: { kind: "choose", module: doc.moduleOrder[0] },
				},
			];
			const household = doc.forms[parent];
			household.caseOperations = [
				{
					uuid: testUuid("save-visit"),
					id: "save",
					action: "own",
					writes: [{ property: "visit_note", value: term(formField(note)) }],
				},
			];
			if (route === "linked") {
				doc.caseTypes?.push({ name: "pet", properties: [] });
				household.caseOperations[0].links = [
					{
						identifier: "companion",
						relationship: "child",
						targetType: "pet",
						target: { kind: "expression", expr: term(literal("pet-1")) },
						nativeIndex: "lookup",
					},
				];
			}
			const closeOnly =
				route === "close only" || calculated || closesVisit(route);
			if (externalIdGuard || route === "close with update" || closeOnly) {
				const [save] = household.caseOperations;
				save.placement = {
					kind: "save-to-case",
					path: ["nova_operations", "save"],
				};
				if (externalIdGuard) {
					save.writes?.push({
						property: "external_id",
						value: term(formField(note)),
					});
				} else {
					household.caseOperations.push({
						uuid: testUuid("shut-visit"),
						id: "shut",
						action: "close",
						caseType: "household",
						target: { kind: "session" },
						placement: {
							kind: "save-to-case",
							path: ["nova_operations", "shut"],
							...(closeOnly && { noImplicitUpdate: true as const }),
						},
					});
				}
			}
			if (previous) doc.forms[hidden].hiddenFromMenu = true;
			if (route === "previous")
				doc.forms[compare].displayCondition = eq(
					sessionContext("userid"),
					literal(member.id),
				);
			for (const entry of doc.formOrder[visits]) {
				const form = doc.forms[entry];
				if (retyped && entry === unrelated) {
					// A different first tag puts both Visit pickers after the
					// Record visit command, even though all three use this list.
					form.caseSelections = [
						{
							uuid: testUuid("check-visit"),
							name: "Visit to check",
							tag: "check",
							caseType: "visit",
							source: { kind: "choose", module: visits },
						},
					];
					continue;
				}
				form.shadowOf = {
					form: parent,
					selections: [
						{
							kind: "replace",
							selection,
							caseType: "visit",
							source: { kind: "choose", module: visits },
						},
					],
				};
				if ((entry === shared && twoVisits(route)) || entry === compare)
					form.shadowOf.selections.push({
						kind: "add",
						uuid: second,
						name: "Other visit",
						tag: "second",
						caseType: "visit",
						source: { kind: "choose", module: visits },
					});
			}
		},
	);
}

async function seedOpening(
	device: PreviewDevice,
	route: string,
	doc: BlueprintDoc,
) {
	vi.stubEnv("BETTER_AUTH_SECRET", "synthetic automatic case carry");
	if (
		route !== "prefix" &&
		route !== "survey" &&
		!sharesReviewPicker(route) &&
		route !== "survey on its own list"
	) {
		expect(contentRunsOn(doc)).toEqual(PLATFORMS);
		expect(declaredPlatforms(doc)).toEqual(PLATFORMS);
	}
	const admitted = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
	if (!admitted.ok)
		throw new Error(
			admitted.findings
				.map(({ code, location, message }) =>
					[
						`${route} (${code})`,
						location.moduleName,
						location.formName,
						message,
					]
						.filter(Boolean)
						.join(" / "),
				)
				.join("\n"),
		);
	await h.seedAppWithBlueprint(doc, {
		id: app,
		owner: member.id,
		projectId: project,
	});
	await h.seedProjectMember(member.id, project, "editor");
	const pool = h.pool();
	await pool.query(
		`INSERT INTO auth_session (id,"userId",token,"createdAt","updatedAt","expiresAt")
		VALUES ($1,$2,$1,now(),now(),now()+interval '1 day')`,
		[member.session, member.id],
	);
	const blueprintDigest = await blueprintRevisionDigest(doc);
	const run = testUuid("visit-run");
	const generation = testUuid("visit-generation");
	const submit = async (
		formUuid: Uuid,
		entryKey: string,
		caseId: string,
		fieldUuid: Uuid,
		value: string,
		formOpening: FormOpeningBinding,
		extraAnswers: { fieldUuid: Uuid; value: string }[] = [],
	) => {
		const change =
			doc.forms[formUuid].type === "close"
				? { kind: "close" as const }
				: { kind: "followup" as const };
		const result = await submitFormAction(
			{
				...change,
				entryKey,
				formUuid,
				caseIds: [caseId],
				formOpening,
				attachmentRefs: [],
				operationAnswers: {
					root: [{ fieldUuid, value }, ...extraAnswers],
					repeats: [],
				},
			},
			app,
			blueprintDigest,
			undefined,
			undefined,
			undefined,
			device,
			undefined,
			run,
			undefined,
			generation,
		);
		if (result.kind !== change.kind)
			throw new Error(
				`${doc.forms[formUuid].name} (${route}): ${JSON.stringify(result)}`,
			);
		expect(result.caseIds).toEqual([caseId]);
		return result;
	};
	return { doc, pool, blueprintDigest, run, generation, submit };
}

async function seedVisits(
	device: PreviewDevice,
	route: Route,
	{
		fallback,
		visitFilter,
	}: { fallback?: boolean; visitFilter?: Expression } = {},
) {
	const doc = editDoc(linkedVisits(route, visitFilter), (doc) => {
		if (fallback) {
			const form = doc.forms[review];
			delete form.postSubmit;
			form.formLinks = [
				{
					uuid: testUuid("review-elsewhere"),
					target: { type: "module", moduleUuid: visits },
					condition: matchNone(),
				},
			];
			form.otherwise = { kind: "destination", destination: "previous" };
		}
	});
	const fixture = await seedOpening(device, route, doc);
	await fixture.pool.query(
		`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
		VALUES ($1,$2,'clinic-1','clinic','Clinic','open',$3,'{}'),
		       ($1,$2,'clinic-2','clinic','Other clinic','open',$3,'{}'),
		       ($1,$2,'visit-1','visit','Visit','open',$3,'{}'),
		       ($1,$2,'visit-2','visit','Second visit','open',$4,'{}')`,
		[
			app,
			project,
			member.id,
			route === "basic registration with Search" ? "other-worker" : member.id,
		],
	);
	if (route === "linked")
		await fixture.pool.query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
			VALUES ($1,$2,'pet-1','pet','Companion','open',$3,'{}')`,
			[app, project, member.id],
		);
	if (route === "survey on its own list" || route === "ordinary previous")
		await fixture.pool.query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
			VALUES ($1,$2,'household-1','household','Home','open',$3,'{}')`,
			[app, project, member.id],
		);
	return fixture;
}

async function beginVisit(
	device: PreviewDevice,
	route: VisitRoute | "automatic clinic" | ManualRoute,
	visitFilter?: Expression,
) {
	const { doc, pool, blueprintDigest, run, generation, submit } =
		await seedVisits(device, route, { visitFilter });
	const last = testUuid("opening-entry");
	const calculated = route === "calculated visit";
	const manual = manualVisit(route);
	const selected =
		route === "filtered" || calculated || manual ? "visit-1" : "clinic-1";
	// Only the Basic list supplies a bound case. The calculated entry
	// must reach its visit without any worker selection.
	const beginning = await readFormOpeningAction(
		{
			app,
			blueprintDigest,
			run,
			form: start,
			module: startMenu,
			entry: last,
			...(!calculated && { bound: [selected] }),
		},
		device,
	);
	if (beginning.kind !== "opening") throw new Error(JSON.stringify(beginning));
	expect(beginning.projection.primaryCaseIds).toEqual([selected]);
	const begin = await submit(
		start,
		last,
		selected,
		calculated ? note : openingNote,
		"Ready",
		{ module: startMenu, run, evidence: beginning.evidence },
	);
	if (calculated || manual)
		expect(begin.caseDatabasePatch?.rows).toMatchObject([
			{ case_id: selected, case_type: "visit", status: "closed" },
		]);
	const projectLink = visitLinks(doc, device);
	const toCompletion = route === "automatic clinic" || manual;
	const form = toCompletion
		? finish
		: route === "otherwise clinic"
			? unrelated
			: shared;
	const projected = await projectLink(
		start,
		last,
		begin.caseIds,
		form,
		beginning.projection,
		begin.caseDatabasePatch,
	);
	if (!toCompletion)
		expect(projected.carried).toEqual([
			{ selection, caseId: selected },
			...(twoVisits(route) ? [{ selection: second, caseId: selected }] : []),
		]);
	const request = {
		app,
		blueprintDigest,
		run,
		form,
		module: toCompletion ? automatic : visits,
		entry: testUuid("finish-entry"),
	};
	const linked = {
		...request,
		...projected,
		receiptRange: { generation, last },
	};
	return {
		doc,
		request,
		linked,
		submit,
		pool,
		last,
		generation,
		run,
		projectLink,
	};
}

function visitLinks(
	doc: BlueprintDoc,
	device: PreviewDevice,
	routeMenuUuid?: Uuid,
) {
	// Use the same frame and choice projection as FormScreen. The shared
	// entry must receive the replacement's identity, not just a menu case.
	const identity = previewAsMe(member, doc);
	if (!identity) throw new Error("Expected the Preview worker");
	const session = previewSessionValues(identity, device);
	return async (
		formUuid: Uuid,
		entryKey: string,
		caseIds: readonly string[],
		expectedForm: Uuid,
		opening: FormOpeningProjection,
		patch?: CaseDatabaseSnapshot,
		fromTop = 0,
	) => {
		const cases = restoreOpeningCases(opening.cases);
		const entry = entrySessionData(doc, formUuid, {
			appId: app,
			routeModuleUuid: routeMenuUuid,
			session,
			entryKey,
			boundCases: caseIds.map((caseId) => ({ caseId })),
			heldEntryValues: opening.resolvedEntries,
			entryChoices: opening.choices.map(({ selection, caseId }) => ({
				selectionUuid: selection,
				caseId,
			})),
			menuSelections: {},
			caseDatabase: cases,
		});
		const input = {
			doc,
			formUuid,
			routeMenuUuid,
			session,
			usercase: identity.usercase,
			sessionDatums: entry.values,
			caseDatabase: patch ? overlayCaseDatabasePatch(cases, patch) : cases,
		};
		const evaluate = (source: string) =>
			evaluateAsync(source, formLinkEvalContext(input));
		const frame = (await evaluateAfterSubmitAsync({ input, evaluate })).at(
			-1 - fromTop,
		);
		const link = frame && frameChoiceEntry(frame);
		if (!link) throw new Error("Expected a link after submitting the visit");
		expect(link.link.target).toMatchObject({
			type: "form",
			formUuid: expectedForm,
		});
		const projected = await projectTargetCaseSelectionsAsync(
			input,
			formUuid,
			link,
			evaluate,
		);
		const carried = carriedFormChoices(projected).entryChoices?.map(
			({ selectionUuid, caseId }) => ({ selection: selectionUuid, caseId }),
		);
		return carried
			? { carried }
			: { bound: projected.map((row) => row.caseId) };
	};
}

const devices = [
	{ device: androidDevice(), saved: "clinic-1" },
	{ device: webAppsDevice(), saved: "visit-1" },
];

async function closeVisitForReview(
	device: PreviewDevice,
	target: "survey" | "registration" | "followup" | "compare visits",
	{
		register = false,
		pendingFinish = false,
		finishFromReview = false,
		explicitFinish = false,
		retypeInReview = false,
	} = {},
) {
	const twice = target === "compare visits";
	const type = twice ? "followup" : target;
	const list = () => caseListConfig([{ field: "case_name", header: "Name" }]);
	const visitNote = (uuid: Uuid) =>
		f({
			uuid,
			kind: "text",
			id: "note",
			caseWrite: { caseType: "visit", property: "note" },
		});
	const caseName = (uuid: Uuid, caseType: string) =>
		f({
			uuid,
			kind: "text",
			id: "name",
			caseWrite: { caseType, property: "case_name" },
		});
	const reviewField =
		type === "followup"
			? visitNote(reviewNote)
			: type === "registration"
				? caseName(reviewNote, "household")
				: f({ kind: "text", id: "name" });
	const links = [
		{
			target: { type: "form" as const, moduleUuid: reviews, formUuid: review },
		},
	];
	const finishLink = {
		target: { type: "form" as const, moduleUuid: visits, formUuid: finish },
		...(explicitFinish && {
			datums: [
				{
					name: { kind: "selected-case" as const, module: visits },
					xpath: term({
						kind: "session-datum",
						datum: { kind: "selected-case", module: visits },
					}),
				},
			],
		}),
	};
	if (pendingFinish) links.push(finishLink);
	const doc = buildDoc(
		{
			appId: app,
			caseTypes: [
				{
					name: "visit",
					properties: [{ name: "note", label: "Note" }],
				},
				{ name: "household", properties: [] },
				...(retypeInReview
					? [
							{
								name: "reviewed",
								properties: [{ name: "note", label: "Note" }],
							},
						]
					: []),
			],
			modules: [
				{
					uuid: visits,
					name: "Visits",
					caseType: "visit",
					caseListConfig: list(),
					forms: [
						{
							uuid: start,
							name: register ? "Record completed visit" : "Close visit",
							type: register ? "registration" : "close",
							...(register && { closeCondition: matchAll() }),
							fields: [
								register
									? caseName(openingNote, "visit")
									: visitNote(openingNote),
							],
							formLinks: links,
						},
						{
							uuid: finish,
							name: "Finish visit",
							type: "followup",
							postSubmit: "app_home",
							fields: [visitNote(finalNote)],
						},
					],
				},
				{
					uuid: reviews,
					name: "Reviews",
					caseType: type === "followup" ? "visit" : "household",
					caseListConfig: list(),
					forms: [
						{
							uuid: review,
							name: "Review visit",
							type,
							...(finishFromReview
								? { formLinks: [finishLink] }
								: { postSubmit: "app_home" as const }),
							fields: [reviewField],
						},
						{
							name: "Other review",
							type: "followup",
							fields: [f({ kind: "text", id: "other" })],
						},
					],
				},
			],
		},
		(doc) => {
			doc.forms[review].caseSelections = [
				{
					uuid: reviewChoice,
					name: twice ? "First visit" : "Visit to review",
					tag: twice ? "first" : "review",
					caseType: "visit",
					source: { kind: "choose", module: visits },
				},
			];
			if (twice)
				doc.forms[review].caseSelections.push({
					uuid: second,
					name: "Second visit",
					tag: "second",
					caseType: "visit",
					source: { kind: "choose", module: visits },
				});
			if (retypeInReview)
				doc.forms[review].caseOperations = [
					{
						uuid: testUuid("retype-reviewed-visit"),
						id: "mark_reviewed",
						action: "update",
						caseType: "visit",
						target: {
							kind: "expression",
							expr: term({
								kind: "session-datum",
								datum: { kind: "form-selection", selection: reviewChoice },
							}),
						},
						retype: "reviewed",
					},
				];
		},
	);
	const { pool, blueprintDigest, run, generation, submit } = await seedOpening(
		device,
		`review with ${target}`,
		doc,
	);
	await pool.query(
		`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
		VALUES ($1,$2,'visit-1','visit','First visit','open',$3,'{}'),
		       ($1,$2,'visit-2','visit','Second visit','open',$3,'{}')`,
		[app, project, member.id],
	);
	const request = { app, blueprintDigest, run };
	const submitUnbound = (mutation: Parameters<typeof submitFormAction>[0]) =>
		submitFormAction(
			mutation,
			app,
			blueprintDigest,
			undefined,
			undefined,
			undefined,
			device,
			undefined,
			run,
			undefined,
			generation,
		);
	const last = testUuid("close-visit");
	const opened = await readFormOpeningAction(
		{
			...request,
			module: visits,
			form: start,
			entry: last,
			...(!register && { bound: ["visit-1"] }),
		},
		device,
	);
	if (opened.kind !== "opening") throw new Error(JSON.stringify(opened));
	const formOpening = { module: visits, run, evidence: opened.evidence };
	const closed = register
		? await submitUnbound({
				kind: "registration",
				entryKey: last,
				formUuid: start,
				formOpening,
				attachmentRefs: [],
				operationAnswers: {
					root: [{ fieldUuid: openingNote, value: "Completed visit" }],
					repeats: [],
				},
			})
		: await submit(start, last, "visit-1", openingNote, "Closed", formOpening);
	if (closed.kind !== "registration" && closed.kind !== "close")
		throw new Error(JSON.stringify(closed));
	expect(closed.kind).toBe(register ? "registration" : "close");
	const closedId = closed.kind === "registration" ? closed.caseId : "visit-1";
	expect(closed.caseDatabasePatch?.rows).toMatchObject([
		{ case_id: closedId, status: "closed" },
	]);
	const projectLink = visitLinks(doc, device);
	const frame = (form: Uuid, fromTop: number) =>
		projectLink(
			start,
			last,
			closed.kind === "registration" ? [] : closed.caseIds,
			form,
			opened.projection,
			closed.caseDatabasePatch,
			fromTop,
		);
	const reviewLink = doc.forms[start].formLinks?.[0];
	const linked = {
		...request,
		module: reviews,
		form: review,
		entry:
			(pendingFinish && reviewLink
				? linkedAllocationEntryKey(doc, last, reviewLink.uuid, review)
				: undefined) ?? testUuid("review-closed-visit"),
		receiptRange: { generation, last },
		...(await frame(review, 0)),
	};
	// Neither named choice consumes Close's differently named datum.
	// The same visit reaches both pickers in this frame.
	expect(linked.carried).toEqual([
		{ selection: reviewChoice, caseId: closedId },
		...(twice ? [{ selection: second, caseId: closedId }] : []),
	]);
	return { linked, frame, submit, submitUnbound, closedId, projectLink };
}

it.each(["visit-1", "visit-2"])(
	"opens Finish on the closed Android visit only when the survey chose it (reviewing %s, pending ticket or explicit ID)",
	async (caseId) => {
		const device = androidDevice();
		const { linked, closedId, projectLink, submitUnbound } =
			await closeVisitForReview(device, "survey", { finishFromReview: true });
		const { run, blueprintDigest, entry, receiptRange } = linked;
		const request = { app, run, blueprintDigest };
		const same = caseId === closedId;
		let opened = await readFormOpeningAction(
			same ? linked : { ...linked, carried: undefined },
			device,
		);
		if (opened.kind !== "opening") throw new Error(JSON.stringify(opened));
		if (!same) {
			expect(opened.next?.selectionUuid).toBe(reviewChoice);
			opened = await readFormOpeningAction(
				{
					...request,
					module: reviews,
					form: review,
					entry,
					previous: opened.evidence,
					choice: { selection: reviewChoice, caseId },
				},
				device,
			);
			if (opened.kind !== "opening") throw new Error(JSON.stringify(opened));
		}
		expect(opened.projection).toMatchObject({
			primaryCaseIds: [],
			choices: [{ selection: reviewChoice, caseId }],
			complete: true,
		});
		const saved = await submitUnbound({
			kind: "survey",
			entryKey: entry,
			formUuid: review,
			formOpening: { run, module: reviews, evidence: opened.evidence },
			attachmentRefs: [],
		});
		if (saved.kind !== "survey") throw new Error(JSON.stringify(saved));
		// Review supplies a named choice. Close did not queue Finish.
		const next = {
			...request,
			module: visits,
			form: finish,
			entry: testUuid("finish-from-survey"),
			receiptRange: { ...receiptRange, last: entry },
			...(await projectLink(
				review,
				entry,
				[],
				finish,
				opened.projection,
				saved.caseDatabasePatch,
			)),
		};
		expect(next.bound).toEqual([caseId]);
		expect(await readFormOpeningAction(next, device)).toMatchObject({
			kind: "opening",
			projection: { primaryCaseIds: [caseId], complete: true },
		});
		if (!same)
			expect(
				await readFormOpeningAction({ ...next, bound: [closedId] }, device),
			).toMatchObject({ kind: "record-unavailable" });
	},
);

it.each([
	{ target: "followup", caseId: "visit-1", link: "automatic" },
	{ target: "followup", caseId: "visit-2", link: "automatic" },
	{ target: "compare visits", caseId: "visit-1", link: "automatic" },
	{ target: "compare visits", caseId: "visit-2", link: "automatic" },
	{ target: "registration", caseId: "visit-1", link: "automatic" },
	{ target: "registration", caseId: "visit-2", link: "automatic" },
	{ target: "registration", caseId: "visit-1", link: "reopened registration" },
	{ target: "survey", caseId: "visit-1", link: "automatic" },
	{ target: "survey", caseId: "visit-1", link: "queued explicit ID" },
	{ target: "survey", caseId: "visit-2", link: "queued explicit ID" },
	{
		target: "survey",
		caseId: "visit-1",
		link: "queued explicit ID before retype",
	},
] as const)(
	"signed automatic links keep a pending Android visit only on the same path ($target, reviewing $caseId, $link)",
	async ({ target, caseId, link }) => {
		const device = androidDevice();
		const retypeInReview = link === "queued explicit ID before retype";
		const { linked, frame, submit, submitUnbound } = await closeVisitForReview(
			device,
			target,
			{
				pendingFinish: true,
				explicitFinish: link.startsWith("queued explicit ID"),
				retypeInReview,
			},
		);
		const { run, blueprintDigest, receiptRange } = linked;
		// Both frames get their IDs at Close. Review pushes no new frame.
		const pending = {
			app,
			run,
			blueprintDigest,
			module: visits,
			form: finish,
			entry: testUuid("finish-closed-visit"),
			receiptRange,
			...(await frame(finish, 1)),
		};
		expect(pending.bound).toEqual(["visit-1"]);
		expect(await readFormOpeningAction(pending, device)).toMatchObject({
			kind: "record-unavailable",
		});
		// Replacing only the second choice leaves the same visit in the
		// first picker on the very same list. Both are part of the path.
		const twice = target === "compare visits";
		const changed = caseId === "visit-2";
		const reopened = link === "reopened registration";
		const request = changed
			? { ...linked, carried: twice ? linked.carried?.slice(0, 1) : undefined }
			: reopened
				? { ...linked, entry: testUuid("fresh-registration") }
				: linked;
		let opened = await readFormOpeningAction(request, device);
		if (opened.kind !== "opening") throw new Error(JSON.stringify(opened));
		const picker = twice ? second : reviewChoice;
		if (changed) {
			expect(opened.next?.selectionUuid).toBe(picker);
			expect(opened.projection.choices).toEqual(request.carried ?? []);
			opened = await readFormOpeningAction(
				{
					app,
					run,
					blueprintDigest,
					form: review,
					module: reviews,
					entry: linked.entry,
					previous: opened.evidence,
					choice: { selection: picker, caseId },
				},
				device,
			);
			if (opened.kind !== "opening") throw new Error(JSON.stringify(opened));
		}
		expect(opened.projection).toMatchObject({
			primaryCaseIds: target === "followup" || twice ? [caseId] : [],
			choices: [
				...(twice ? [{ selection: reviewChoice, caseId: "visit-1" }] : []),
				{ selection: picker, caseId },
			],
			complete: true,
		});
		const last = request.entry;
		const formOpening = { run, module: reviews, evidence: opened.evidence };
		if (target === "registration") {
			// Review's frame generates a household ID after the visit choice.
			// Saving always works. Only the original entry and visit can resume.
			const householdId = entryDatumCaseId(app, last, "new-case");
			const saved = await submitUnbound({
				kind: "registration",
				entryKey: last,
				formUuid: review,
				formOpening,
				attachmentRefs: [],
				operationAnswers: {
					root: [{ fieldUuid: reviewNote, value: "Hill household" }],
					repeats: [],
				},
			});
			expect(saved).toMatchObject({
				kind: "registration",
				caseId: householdId,
				deviceJournal: { order: "2" },
				caseDatabasePatch: {
					rows: [
						{
							case_id: householdId,
							case_type: "household",
							case_name: "Hill household",
							status: "open",
						},
					],
				},
			});
		} else if (target === "survey") {
			const saved = await submitUnbound({
				kind: "survey",
				entryKey: last,
				formUuid: review,
				formOpening,
				attachmentRefs: [],
			});
			expect(saved).toMatchObject({
				kind: "survey",
				deviceJournal: { order: "2" },
			});
			if (retypeInReview)
				expect(saved).toMatchObject({
					caseDatabasePatch: {
						rows: [
							{ case_id: caseId, case_type: "reviewed", status: "closed" },
						],
					},
				});
		} else {
			const saved = await submit(
				review,
				last,
				caseId,
				reviewNote,
				"Reviewed",
				formOpening,
			);
			expect(saved.caseDatabasePatch?.rows).toMatchObject([
				{ case_id: caseId, properties: { note: "Reviewed" } },
			]);
		}
		const next = { ...pending, receiptRange: { ...receiptRange, last } };
		const resumed = await readFormOpeningAction(next, device);
		if (changed || reopened) {
			expect(resumed.kind).toBe("record-unavailable");
			return;
		}
		if (resumed.kind !== "opening") throw new Error(JSON.stringify(resumed));
		expect(resumed.projection).toMatchObject({
			primaryCaseIds: ["visit-1"],
			complete: true,
		});
		if (retypeInReview) {
			// Close checked the type before pushing Finish. Review changed
			// the row afterwards, while the queued ID stayed the same.
			expect(
				restoreOpeningCases(resumed.projection.cases).rows.find(
					(row) => row.case_id === caseId,
				),
			).toMatchObject({ case_type: "reviewed", status: "closed" });
			return;
		}
		const done = await submit(finish, next.entry, caseId, finalNote, "Done", {
			run,
			module: visits,
			evidence: resumed.evidence,
		});
		expect(done.caseDatabasePatch?.rows).toMatchObject([
			{ case_id: caseId, status: "closed", properties: { note: "Done" } },
		]);
		// Finishing consumes the last frame. Neither that receipt nor an
		// earlier journal ending with Review can start it again.
		for (const tip of [next.entry, last])
			expect(
				await readFormOpeningAction(
					{
						...next,
						entry: testUuid("repeat-finish"),
						receiptRange: { ...receiptRange, last: tip },
					},
					device,
				),
			).toMatchObject({ kind: "record-unavailable" });
	},
);

it.each(
	devices.flatMap(({ device }) => [
		{ device, type: "survey" as const, source: "existing" },
		{ device, type: "survey" as const, source: "newly registered" },
		{ device, type: "registration" as const, source: "existing" },
	]),
)(
	"signed automatic links resolve a visit in a $type with no primary selection on $device.platform ($source)",
	async ({ device, type, source }) => {
		const { linked, closedId } = await closeVisitForReview(device, type, {
			register: source === "newly registered",
		});
		const opened = await readFormOpeningAction(linked, device);
		if (opened.kind !== "opening") throw new Error(JSON.stringify(opened));
		expect(opened.projection.primaryCaseIds).toEqual([]);
		if (device.platform === "android") {
			expect(opened.projection).toMatchObject({
				choices: [{ selection: reviewChoice, caseId: closedId }],
				complete: true,
			});
			expect(
				await readFormOpeningAction(
					{ ...linked, receiptRange: undefined },
					device,
				),
			).toMatchObject({ kind: "reopen" });
			return;
		}
		expect(opened.next?.selectionUuid).toBe(reviewChoice);
		expect(opened.projection).toMatchObject({
			choices: [],
			carried: [],
			complete: false,
		});
		const choose = (caseId: string) =>
			readFormOpeningAction(
				{
					...linked,
					carried: undefined,
					receiptRange: undefined,
					previous: opened.evidence,
					choice: { selection: reviewChoice, caseId },
				},
				device,
			);
		expect(await choose(closedId)).toMatchObject({ kind: "reopen" });
		expect(await choose("visit-2")).toMatchObject({
			kind: "opening",
			projection: {
				choices: [{ selection: reviewChoice, caseId: "visit-2" }],
				primaryCaseIds: [],
				complete: true,
			},
		});
	},
);

async function recordVisit(
	device: PreviewDevice,
	saved: string,
	route: Exclude<VisitRoute, "filtered">,
) {
	const fixture = await beginVisit(device, route);
	const { request, linked, submit, last, run } = fixture;
	const other = closesVisit(route) ? "visit-2" : saved;
	let opened = await readFormOpeningAction(linked, device);
	if (opened.kind !== "opening") throw new Error(JSON.stringify(opened));
	if (saved === "visit-1") {
		expect(openingEntryChoices(opened.projection)).toEqual([]);
		expect(opened.projection.primaryCaseIds).toEqual([]);
		for (const next of twoVisits(route) ? [selection, second] : [selection]) {
			expect(opened.next?.selectionUuid).toBe(next);
			opened = await readFormOpeningAction(
				{
					...request,
					previous: opened.evidence,
					choice: { selection: next, caseId: next === second ? other : saved },
				},
				device,
			);
			if (opened.kind !== "opening") throw new Error(JSON.stringify(opened));
		}
	} else if (route === "linked") {
		for (const change of [
			{ carried: [{ selection, caseId: "clinic-2" }] },
			{
				carried: [
					{ selection, caseId: saved },
					{ selection: second, caseId: "clinic-2" },
				],
			},
			{ form: unrelated, carried: [{ selection, caseId: saved }] },
			{ receiptRange: { generation: testUuid("other-generation"), last } },
			{ receiptRange: undefined },
			{ run: testUuid("other-run") },
		]) {
			expect(
				await readFormOpeningAction({ ...linked, ...change }, device),
			).toMatchObject({ kind: "reopen" });
		}
	}
	expect(opened.projection.primaryCaseIds).toEqual([saved]);
	expect(opened.projection.choices).toEqual([
		{ selection, caseId: saved },
		...(twoVisits(route) ? [{ selection: second, caseId: other }] : []),
	]);
	const result = await submit(shared, request.entry, saved, note, "Finished", {
		run,
		module: visits,
		evidence: opened.evidence,
	});
	return { ...fixture, result, opened };
}

it.each(devices)(
	"follows a case through shared, explicit and automatic choices on $device.platform",
	async ({ device, saved }) => {
		const {
			request,
			linked,
			submit,
			pool,
			generation,
			run,
			projectLink,
			opened,
			result,
		} = await recordVisit(device, saved, "linked");
		expect(result.caseDatabasePatch?.indices).toContainEqual(
			expect.objectContaining({
				case_id: saved,
				identifier: "companion",
				ancestor_id: "pet-1",
				target_case_type: "pet",
				relationship: "child",
			}),
		);
		const next = {
			...request,
			module: reviews,
			form: review,
			entry: testUuid("review-entry"),
			...(await projectLink(
				shared,
				request.entry,
				result.caseIds,
				review,
				opened.projection,
				result.caseDatabasePatch,
			)),
			receiptRange: { generation, last: request.entry },
		};
		expect(next.carried).toEqual([{ selection: reviewChoice, caseId: saved }]);
		const reviewing = await readFormOpeningAction(next, device);
		if (reviewing.kind !== "opening")
			throw new Error(JSON.stringify(reviewing));
		expect(reviewing.projection.primaryCaseIds).toEqual([saved]);
		const reviewed = await submit(
			review,
			next.entry,
			saved,
			reviewNote,
			"Reviewed",
			{ run, module: reviews, evidence: reviewing.evidence },
		);
		const last = {
			...request,
			module: automatic,
			form: finish,
			entry: testUuid("final-entry"),
			...(await projectLink(
				review,
				next.entry,
				reviewed.caseIds,
				finish,
				reviewing.projection,
				reviewed.caseDatabasePatch,
			)),
			receiptRange: { generation, last: next.entry },
		};
		expect(last.bound).toEqual([saved]);
		if (saved === "clinic-1") {
			for (const change of [
				{ bound: ["clinic-2"] },
				{ receiptRange: undefined },
			])
				expect(
					await readFormOpeningAction({ ...last, ...change }, device),
				).toMatchObject({ kind: "record-unavailable" });
		}
		const finishing = await readFormOpeningAction(last, device);
		if (finishing.kind !== "opening")
			throw new Error(JSON.stringify(finishing));
		expect(finishing.projection.primaryCaseIds).toEqual([saved]);
		await submit(finish, last.entry, saved, finalNote, "Done", {
			run,
			module: automatic,
			evidence: finishing.evidence,
		});
		const rows = await pool.query(
			`SELECT c.case_id, c.case_type, c.properties, i.ancestor_id
		FROM cases c LEFT JOIN case_indices i ON i.case_id=c.case_id AND i.identifier='companion'
		WHERE c.app_id=$1 AND c.project_id=$2 ORDER BY c.case_id`,
			[app, project],
		);
		expect(
			rows.rows.filter((row) => row.case_type === "commcare-user"),
		).toMatchObject([
			{ properties: { hq_user_id: member.id }, ancestor_id: null },
		]);
		expect(
			rows.rows.filter((row) => row.case_type !== "commcare-user"),
		).toEqual(
			["clinic-1", "clinic-2", "pet-1", "visit-1", "visit-2"].map((id) => ({
				case_id: id,
				case_type: id.split("-")[0],
				ancestor_id: id === saved ? "pet-1" : null,
				properties: {
					...(id === "clinic-1" && { opening_note: "Ready" }),
					...(id === saved && {
						visit_note: "Finished",
						review_note: "Reviewed",
						final_note: "Done",
					}),
				},
			})),
		);
		expect(await readFormOpeningAction(linked, device)).toMatchObject({
			kind: "reopen",
		});
	},
);

it.each([
	{
		route: "external ID guard",
		typeBlock: "nova_guard_save_text",
		caseType: "household",
		status: "open",
		externalId: "Finished",
	},
	{
		route: "close with update",
		typeBlock: "shut",
		caseType: "household",
		status: "closed",
		externalId: null,
	},
	{
		route: "close only",
		typeBlock: null,
		caseType: "clinic",
		status: "closed",
		externalId: null,
	},
] as const)(
	"applies the household form's $route to the clinic carried by Android",
	async ({ route, typeBlock, caseType, status, externalId }) => {
		const { doc, pool, result } = await recordVisit(
			androidDevice(),
			"clinic-1",
			route,
		);
		// The Visits command uses the Household XForm. Check which block, if
		// any, actually writes the type to the selected ID in that form.
		const hq = expandDoc(doc);
		const physical = hq.modules[0].forms[0].unique_id;
		expect(hq.modules[1].forms[0]).toMatchObject({
			shadow_parent_form_id: physical,
		});
		const source = hq._attachments[`${physical}.xml`];
		if (typeof source !== "string") throw new Error("Missing Household XForm");
		const head = onlyXml(xmlChildren(readXmlEvidence(source), "head"));
		const model = onlyXml(
			head.children.filter((node) => node.name === "model"),
		);
		const binds = xmlChildren(model, "bind").map((node) => node.attributes);
		expect(binds.map((bind) => bind.nodeset)).toContain(
			route === "external ID guard"
				? "/data/nova_operations/save/case/update/external_id"
				: "/data/nova_operations/shut/case/@case_id",
		);
		const types = binds.filter((bind) =>
			bind.nodeset?.endsWith("/case/update/case_type"),
		);
		expect(
			types.map((bind) => [bind.nodeset, xpathEvidence(bind.calculate)]),
		).toEqual(
			typeBlock === null
				? []
				: [
						[
							`/data/nova_operations/${typeBlock}/case/update/case_type`,
							xpathEvidence("'household'"),
						],
					],
		);
		const selected = {
			case_id: "clinic-1",
			case_type: caseType,
			status,
			external_id: externalId,
			properties: { opening_note: "Ready", visit_note: "Finished" },
		};
		expect(
			result.caseDatabasePatch?.rows.find((row) => row.case_id === "clinic-1"),
		).toMatchObject(selected);
		const rows = await pool.query(
			`SELECT case_id, case_type, status, external_id, properties FROM cases
		WHERE app_id=$1 AND project_id=$2 ORDER BY case_id`,
			[app, project],
		);
		expect(
			rows.rows.filter((row) => row.case_type === "commcare-user"),
		).toMatchObject([
			{
				external_id: member.id,
				status: "open",
				properties: { hq_user_id: member.id },
			},
		]);
		expect(
			rows.rows.filter((row) => row.case_type !== "commcare-user"),
		).toEqual([
			selected,
			...["clinic-2", "visit-1", "visit-2"].map((id) => ({
				case_id: id,
				case_type: id.startsWith("visit") ? "visit" : "clinic",
				status: "open",
				external_id: null,
				properties: {},
			})),
		]);
	},
);

const conditionalVisits = [
	{ route: "filtered", selected: "visit-1" },
	{ route: "conditional clinic", selected: "clinic-1" },
] as const;

it.each(conditionalVisits)(
	"carries $selected only to the signed conditional link's target on Android",
	async ({ route, selected }) => {
		const device = androidDevice();
		const { linked, generation } = await beginVisit(device, route);
		expect(await readFormOpeningAction(linked, device)).toMatchObject({
			kind: "opening",
			projection: {
				primaryCaseIds: [selected],
				choices: [{ selection, caseId: selected }],
				complete: true,
			},
		});
		for (const change of [
			{ receiptRange: undefined },
			{ receiptRange: { generation, last: testUuid("other-entry") } },
			{ form: unrelated },
			// Even a visit the list would offer cannot replace the signed ID.
			{ carried: [{ selection, caseId: "visit-2" }] },
		])
			expect(
				await readFormOpeningAction({ ...linked, ...change }, device),
			).toMatchObject({ kind: "reopen" });
	},
);

it("carries the clinic only to Otherwise when the conditional link names another ID on Android", async () => {
	const device = androidDevice();
	const { linked } = await beginVisit(device, "otherwise clinic");
	expect(await readFormOpeningAction(linked, device)).toMatchObject({
		kind: "opening",
		projection: {
			primaryCaseIds: ["clinic-1"],
			choices: [{ selection, caseId: "clinic-1" }],
			complete: true,
		},
	});
	expect(
		await readFormOpeningAction({ ...linked, form: shared }, device),
	).toMatchObject({ kind: "reopen" });
});

it("still checks the Android list when a link reads a saved property", async () => {
	const device = androidDevice();
	const { linked } = await beginVisit(device, "saved note");
	expect(await readFormOpeningAction(linked, device)).toMatchObject({
		kind: "reopen",
	});
});

it("refuses a conditional link that only the current worker name can confirm on Android", async () => {
	const device = androidDevice();
	const { linked } = await beginVisit(device, "worker name");
	// The frame ran, but the receipt does not prove the name at submission.
	expect(await readFormOpeningAction(linked, device)).toMatchObject({
		kind: "reopen",
	});
});

it("refuses both a conditional link and Otherwise when Android needs the worker record", async () => {
	const device = androidDevice();
	const { linked } = await beginVisit(device, "worker record");
	// The ID on the restored worker record selected Record visit. A blank
	// value would select Check visit. The receipt holds no worker record.
	for (const form of [shared, unrelated])
		expect(
			await readFormOpeningAction({ ...linked, form }, device),
		).toMatchObject({ kind: "reopen" });
});

it.each([
	...conditionalVisits,
	{ route: "calculated visit", selected: "visit-1" },
] as const)(
	"rechecks $selected on a shared Web Apps list ($route)",
	async ({ route, selected }) => {
		const device = webAppsDevice();
		const { linked, request } = await beginVisit(device, route);
		expect(
			await readFormOpeningAction(
				{ ...linked, receiptRange: undefined },
				device,
			),
		).toMatchObject({
			kind: route === "filtered" ? "record-not-selectable" : "reopen",
		});
		for (const form of [shared, unrelated]) {
			const opened = await readFormOpeningAction({ ...linked, form }, device);
			if (opened.kind !== "opening") throw new Error(JSON.stringify(opened));
			expect(opened.projection.submittedCaseIds).toContain(selected);
			expect(opened.projection.primaryCaseIds).toEqual([]);
			expect(opened.projection.choices).toEqual([]);
			expect(opened.projection.carried).toEqual([]);
			expect(opened.next?.selectionUuid).toBe(selection);
			if (route !== "filtered")
				expect(
					await readFormOpeningAction(
						{
							...request,
							form,
							previous: opened.evidence,
							choice: { selection, caseId: selected },
						},
						device,
					),
				).toMatchObject({ kind: "reopen" });
			expect(
				await readFormOpeningAction(
					{
						...request,
						form,
						previous: opened.evidence,
						choice: { selection, caseId: "visit-2" },
					},
					device,
				),
			).toMatchObject({
				kind: "opening",
				projection: { primaryCaseIds: ["visit-2"], complete: true },
			});
		}
	},
);

it("uses the worker calendar when Web Apps rechecks a linked visit against today's list", async () => {
	const device = webAppsDevice();
	const now = new Date();
	// These zones are 26 hours apart. Pick one whose day differs from UTC
	// and whose midnight is at least an hour away.
	const [workerZone, otherZone] =
		now.getUTCHours() < 11
			? ["Etc/GMT+12", "Pacific/Kiritimati"]
			: ["Pacific/Kiritimati", "Etc/GMT+12"];
	const parts = new Intl.DateTimeFormat("en", {
		timeZone: workerZone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).formatToParts(now);
	const workerDay = ["year", "month", "day"]
		.map((kind) => parts.find(({ type }) => type === kind)?.value)
		.join("-");
	expect(workerDay).not.toBe(now.toISOString().slice(0, 10));
	const { linked } = await beginVisit(
		device,
		"filtered",
		eq(today(), dateLiteral(workerDay)),
	);
	const recheck = (viewerTimeZone: string) =>
		readFormOpeningAction({ ...linked, viewerTimeZone }, device);
	expect(await recheck(workerZone)).toMatchObject({
		kind: "opening",
		projection: {
			primaryCaseIds: ["visit-1"],
			choices: [{ selection, caseId: "visit-1" }],
			complete: true,
		},
	});
	expect(await recheck(otherZone)).toMatchObject({
		kind: "opening",
		next: { selectionUuid: selection },
		projection: { primaryCaseIds: [], choices: [], complete: false },
	});
});

it.each(["ticket-a", "ticket-b"])(
	"resumes Finish A only on the Android Previous path after inspecting %s (pending ticket or explicit ID)",
	async (ticket) => {
		const device = androidDevice();
		const tickets = testUuid("tickets");
		const completion = testUuid("ticket-completion");
		const close = testUuid("close-ticket");
		const inspect = testUuid("inspect-ticket");
		const finishTicket = testUuid("finish-ticket");
		const list = () => caseListConfig([{ field: "case_name", header: "Name" }]);
		const state = () =>
			f({
				kind: "text",
				id: "state",
				caseWrite: { caseType: "ticket", property: "condition" },
			});
		const doc = buildDoc({
			appId: app,
			caseTypes: [
				{ name: "ticket", properties: [{ name: "condition", label: "State" }] },
			],
			modules: [
				{
					uuid: tickets,
					name: "Tickets",
					caseType: "ticket",
					caseListConfig: list(),
					forms: [
						{
							uuid: close,
							name: "Close ticket",
							type: "close",
							fields: [state()],
							formLinks: [
								{
									target: {
										type: "form",
										moduleUuid: completion,
										formUuid: finishTicket,
									},
								},
								{
									condition: matchNone(),
									target: { type: "module", moduleUuid: tickets },
								},
							],
							otherwise: { kind: "destination", destination: "previous" },
						},
						{
							uuid: inspect,
							name: "Inspect ticket",
							type: "followup",
							postSubmit: "app_home",
							fields: [state()],
						},
					],
				},
				{
					uuid: completion,
					name: "Completion",
					caseType: "ticket",
					caseListConfig: list(),
					forms: [
						{
							uuid: finishTicket,
							name: "Finish ticket",
							type: "followup",
							postSubmit: "app_home",
							fields: [state()],
						},
					],
				},
			],
		});
		const { pool, blueprintDigest, run, generation, submit } =
			await seedOpening(device, "otherwise over an unguarded link", doc);
		await pool.query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
			 VALUES ($1,$2,'ticket-a','ticket','Ticket A','open',$3,'{}'),
			        ($1,$2,'ticket-b','ticket','Ticket B','open',$3,'{}')`,
			[app, project, member.id],
		);
		const request = { app, blueprintDigest, run, module: tickets };
		const first = testUuid("close-ticket-entry");
		const opened = await readFormOpeningAction(
			{ ...request, form: close, entry: first, bound: ["ticket-a"] },
			device,
		);
		if (opened.kind !== "opening") throw new Error(JSON.stringify(opened));
		const closed = await submit(
			close,
			first,
			"ticket-a",
			doc.fieldOrder[close][0],
			"Closed",
			{ module: tickets, run, evidence: opened.evidence },
		);
		expect(closed.caseDatabasePatch?.rows).toMatchObject([
			{ case_id: "ticket-a", status: "closed" },
		]);
		// Previous sits above Finish. Its menu can offer Inspect, but
		// Finish belongs to a separate menu and cannot open yet.
		const pending = {
			...request,
			module: completion,
			form: finishTicket,
			entry: testUuid("finish-ticket-entry"),
			receiptRange: { generation, last: first },
			...(await visitLinks(doc, device)(
				close,
				first,
				closed.caseIds,
				finishTicket,
				opened.projection,
				closed.caseDatabasePatch,
				1,
			)),
		};
		expect(pending.bound).toEqual(["ticket-a"]);
		expect(await readFormOpeningAction(pending, device)).toMatchObject({
			kind: "record-unavailable",
		});
		const last = testUuid("inspect-ticket-entry");
		const inspecting = await readFormOpeningAction(
			{
				...request,
				form: inspect,
				entry: last,
				bound: [ticket],
				receiptRange: pending.receiptRange,
			},
			device,
		);
		if (inspecting.kind !== "opening")
			throw new Error(JSON.stringify(inspecting));
		expect(inspecting.projection.primaryCaseIds).toEqual([ticket]);
		const saved = await submit(
			inspect,
			last,
			ticket,
			doc.fieldOrder[inspect][0],
			"Inspected",
			{ module: tickets, run, evidence: inspecting.evidence },
		);
		expect(saved.caseDatabasePatch?.rows).toMatchObject([
			{ case_id: ticket, properties: { condition: "Inspected" } },
		]);
		const resumed = await readFormOpeningAction(
			{ ...pending, receiptRange: { generation, first, last } },
			device,
		);
		expect(resumed).toMatchObject(
			ticket === "ticket-a"
				? {
						kind: "opening",
						projection: { primaryCaseIds: ["ticket-a"], complete: true },
					}
				: { kind: "record-unavailable" },
		);
	},
);

it.each([
	...devices.map(({ device }) => ({ device, route: "direct" })),
	{ device: androidDevice(), route: "otherwise" },
	{ device: androidDevice(), route: "active link" },
	{ device: androidDevice(), route: "otherwise over an unguarded link" },
])(
	"retains the closed ticket only on the preceding Android menu ($device.platform, $route)",
	async ({ device, route }) => {
		const built = buildPreviousTaskBlueprint(app);
		const {
			moduleUuid: module,
			closeFormUuid,
			inspectFormUuid,
		} = PREVIOUS_TASK_SEED.caseFirst;
		const doc = editDoc(built, (doc) => {
			if (route !== "direct") {
				const close = doc.forms[closeFormUuid];
				delete close.postSubmit;
				close.formLinks = [
					{
						uuid: testUuid("send-open-ticket"),
						condition: neq(
							{
								kind: "session-datum",
								datum: { kind: "selected-case", module },
							},
							literal(route === "otherwise" ? "ticket-a" : "ticket-b"),
						),
						target: {
							type: "module",
							moduleUuid: PREVIOUS_TASK_SEED.formsFirst.moduleUuid,
						},
					},
				];
				if (route === "otherwise over an unguarded link") {
					// Only the second destination contributes to the fallback's
					// condition. Both the first link and Previous are pushed.
					delete close.formLinks[0].condition;
					close.formLinks.push({
						uuid: testUuid("skip-ticket-menu"),
						condition: matchNone(),
						target: { type: "module", moduleUuid: module },
					});
				}
				close.otherwise = { kind: "destination", destination: "previous" };
			}
			doc.forms[closeFormUuid].displayCondition = eq(
				prop("ticket", "condition"),
				literal("Open"),
			);
			doc.forms[inspectFormUuid].displayCondition = eq(
				prop("ticket", "condition"),
				literal("Closed with note"),
			);
		});
		const { pool, blueprintDigest, run, generation } = await seedOpening(
			device,
			"closed ticket",
			doc,
		);
		await pool.query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
			 VALUES ($1,$2,'ticket-a','ticket','Ticket A','open',$3,'{"condition":"Open"}'),
			        ($1,$2,'ticket-b','ticket','Ticket B','closed',$3,'{}')`,
			[app, project, member.id],
		);
		const bound = ["ticket-a"];
		const entry = testUuid("close-ticket-entry");
		const request = { app, blueprintDigest, run, module, bound };
		const opened = await readFormOpeningAction(
			{ ...request, form: closeFormUuid, entry },
			device,
		);
		if (opened.kind !== "opening") throw new Error(JSON.stringify(opened));
		const closed = await submitFormAction(
			{
				kind: "close",
				entryKey: entry,
				formUuid: closeFormUuid,
				caseIds: bound,
				formOpening: { module, run, evidence: opened.evidence },
				attachmentRefs: [],
				operationAnswers: {
					root: [
						{
							fieldUuid: doc.fieldOrder[closeFormUuid][0],
							value: "Closed with note",
						},
					],
					repeats: [],
				},
			},
			app,
			blueprintDigest,
			undefined,
			undefined,
			undefined,
			device,
			undefined,
			run,
			undefined,
			generation,
		);
		if (closed.kind !== "close" || !closed.caseDatabasePatch)
			throw new Error(JSON.stringify(closed));
		const task = resolvePreviousTask({
			doc,
			formUuid: closeFormUuid,
			platform: device.platform,
			submittedCaseIds: closed.caseIds,
			selections: {},
			caseDatabase: overlayCaseDatabasePatch(
				restoreOpeningCases(opened.projection.cases),
				closed.caseDatabasePatch,
			),
		});
		const check = previousTaskMenuChoice(
			doc,
			task,
			previewSessionValues(previewAsMe(member, doc), device),
		);
		if (device.platform === "web-apps")
			expect(check).toMatchObject({
				kind: "implicit",
				moduleUuid: module,
				caseId: bound[0],
				chosenCaseIds: {},
			});
		else expect(check).toBeUndefined();
		const inspect = {
			...request,
			entry: testUuid("inspect-ticket-entry"),
			form: inspectFormUuid,
			receiptRange: { generation, last: entry },
		};
		expect(await readFormOpeningAction(inspect, device)).toMatchObject(
			device.platform === "android" && route !== "active link"
				? {
						kind: "opening",
						projection: { primaryCaseIds: bound, complete: true },
					}
				: { kind: "record-unavailable" },
		);
		for (const change of [
			// The same receipt cannot reopen a command the write just hid.
			{ form: closeFormUuid },
			{ bound: ["ticket-b"] },
			{ receiptRange: undefined },
			{ entry },
		])
			expect(
				await readFormOpeningAction({ ...inspect, ...change }, device),
			).toMatchObject({ kind: "record-unavailable" });
	},
);

it.each(devices)(
	"returns to a shared sibling through Previous on $device.platform",
	async ({ device, saved }) => {
		const { doc, opened, result, request, generation } = await recordVisit(
			device,
			saved,
			"previous",
		);
		if (!result.caseDatabasePatch) throw new Error("Expected a visit update");
		const task = resolvePreviousTask({
			doc,
			formUuid: shared,
			platform: device.platform,
			submittedCaseIds: result.caseIds,
			selections: {},
			entryChoices: openingEntryChoices(opened.projection),
			caseDatabase: overlayCaseDatabasePatch(
				restoreOpeningCases(opened.projection.cases),
				result.caseDatabasePatch,
			),
		});
		const again = previousTaskFormChoices(
			doc,
			unrelated,
			task.selections,
			task.sourceFormUuid,
		);
		expect(again).toEqual([{ selectionUuid: selection, caseId: saved }]);
		const sibling = {
			...request,
			form: unrelated,
			entry: testUuid("sibling-entry"),
			carried: again.map(({ selectionUuid, caseId }) => ({
				selection: selectionUuid,
				caseId,
			})),
			receiptRange: { generation, last: request.entry },
		};
		expect(await readFormOpeningAction(sibling, device)).toMatchObject({
			kind: "opening",
			projection: { primaryCaseIds: [saved], complete: true },
		});
		if (device.platform === "web-apps") {
			// After the common list asks again, the replacement precedes
			// either command. It must still be a visit on that list.
			for (const form of [shared, unrelated]) {
				const choose = (caseId: string) =>
					readFormOpeningAction(
						{ ...sibling, form, carried: [{ selection, caseId }] },
						device,
					);
				expect(await choose("visit-2")).toMatchObject({
					kind: "opening",
					projection: { primaryCaseIds: ["visit-2"], complete: true },
				});
				expect(await choose("clinic-2")).toMatchObject({ kind: "reopen" });
			}
		}
		if (device.platform === "android") {
			expect(
				await readFormOpeningAction({ ...sibling, form: inspectVisit }, device),
			).toMatchObject({
				kind: "opening",
				projection: { primaryCaseIds: [saved], complete: true },
			});
			// Compare's condition reads only the worker. Its later visit
			// remains unchosen until the command opens the second picker.
			expect(
				await readFormOpeningAction({ ...sibling, form: compare }, device),
			).toMatchObject({
				kind: "opening",
				next: { selectionUuid: second },
				projection: { choices: sibling.carried, complete: false },
			});
			for (const change of [
				{ form: hidden },
				{ carried: [{ selection, caseId: "clinic-2" }] },
				{ receiptRange: undefined },
				{ receiptRange: { generation, last: testUuid("opening-entry") } },
			])
				expect(
					await readFormOpeningAction({ ...sibling, ...change }, device),
				).toMatchObject({ kind: "reopen" });
		}
	},
);

it("refuses a shared sibling that reads the later visit on the Previous menu", async () => {
	const device = androidDevice();
	const { request, generation } = await recordVisit(
		device,
		"clinic-1",
		"previous with a missing visit",
	);
	expect(
		await readFormOpeningAction(
			{
				...request,
				form: compare,
				entry: testUuid("compare-entry"),
				carried: [{ selection, caseId: "clinic-1" }],
				receiptRange: { generation, last: request.entry },
			},
			device,
		),
	).toMatchObject({
		kind: "data-refused",
		reason: {
			kind: "empty-instance",
			instanceId: "commcaresession",
			missingSessionDatum: true,
		},
	});
});

async function closeRecordedVisit(route: keyof typeof closedVisitLinks) {
	const device = webAppsDevice();
	const fixture = await recordVisit(device, "visit-1", route);
	const { doc, result, opened } = fixture;
	if (!result.caseDatabasePatch) throw new Error("Expected a visit update");
	const cases = overlayCaseDatabasePatch(
		restoreOpeningCases(opened.projection.cases),
		result.caseDatabasePatch,
	);
	expect(cases.rows.find((row) => row.case_id === "visit-1")).toMatchObject({
		status: "closed",
	});
	const identity = previewAsMe(member, doc);
	if (!identity) throw new Error("Expected the Preview worker");
	const frame = evaluateAfterSubmit({
		input: {
			doc,
			formUuid: shared,
			session: previewSessionValues(identity, device),
			usercase: identity.usercase,
			sessionDatums: new Map(),
			caseDatabase: cases,
		},
	}).at(-1);
	return { ...fixture, device, cases, frame };
}

it("refuses to restart from an unreachable Previous fallback on Web Apps", async () => {
	const { device, request, generation, frame } = await closeRecordedVisit(
		"always matching link",
	);
	expect(frame?.kind).toBe("destination");
	expect(
		await readFormOpeningAction(
			{
				...request,
				entry: testUuid("unreachable-fallback"),
				carried: [{ selection, caseId: "visit-1" }],
				receiptRange: { generation, last: request.entry },
			},
			device,
		),
	).toMatchObject({ kind: "reopen" });
});

it.each([
	"closed primary",
	"no matching link",
	"another worker's link",
] as const)(
	"asks again at the shared list when Web Apps Previous keeps the command but the visit closed (%s)",
	verifyClosedVisitReturn,
);

async function verifyClosedVisitReturn(route: keyof typeof closedVisitLinks) {
	const {
		doc,
		device,
		opened,
		result,
		request,
		generation,
		submit,
		cases,
		frame,
	} = await closeRecordedVisit(route);
	expect(frame).toEqual({
		kind: route === "closed primary" ? "post-submit" : "otherwise",
		destination: "previous",
	});
	const task = resolvePreviousTask({
		doc,
		formUuid: shared,
		platform: device.platform,
		submittedCaseIds: result.caseIds,
		selections: {},
		entryChoices: openingEntryChoices(opened.projection),
		caseDatabase: cases,
	});
	expect(task.destination).toMatchObject({
		kind: "record-selection",
		moduleUuid: visits,
		formUuid: shared,
	});
	const carried = task.entryChoices.map(({ selectionUuid, caseId }) => ({
		selection: selectionUuid,
		caseId,
	}));
	expect(carried).toEqual([{ selection, caseId: "visit-1" }]);
	const next = { ...request, entry: testUuid("next-shared-visit") };
	const again = {
		...next,
		carried,
		receiptRange: { generation, last: request.entry },
	};
	const resumed = await readFormOpeningAction(again, device);
	if (resumed.kind !== "opening") throw new Error(JSON.stringify(resumed));
	expect(resumed.next?.selectionUuid).toBe(selection);
	expect(resumed.projection).toMatchObject({
		choices: [],
		carried: [],
		primaryCaseIds: [],
		complete: false,
	});
	// The earlier clinic is in this journal too. Only this visit on the
	// retained command can restart the list, never a manual choice.
	for (const change of [
		{ carried: [{ selection, caseId: "clinic-1" }] },
		{ form: unrelated },
		{ receiptRange: undefined },
	])
		expect(
			await readFormOpeningAction({ ...again, ...change }, device),
		).toMatchObject({ kind: "reopen" });
	expect(
		await readFormOpeningAction(
			{ ...next, previous: resumed.evidence, choice: carried[0] },
			device,
		),
	).toMatchObject({ kind: "reopen" });
	let picking = resumed;
	for (const step of [selection, second]) {
		expect(picking.next?.selectionUuid).toBe(step);
		const chosen = await readFormOpeningAction(
			{
				...next,
				previous: picking.evidence,
				choice: { selection: step, caseId: "visit-2" },
			},
			device,
		);
		if (chosen.kind !== "opening") throw new Error(JSON.stringify(chosen));
		picking = chosen;
	}
	expect(picking.projection).toMatchObject({
		primaryCaseIds: ["visit-2"],
		complete: true,
	});
	await submit(shared, next.entry, "visit-2", note, "Done", {
		run: request.run,
		module: visits,
		evidence: picking.evidence,
	});
	expect(await readFormOpeningAction(again, device)).toMatchObject({
		kind: "reopen",
	});
}

it("rechecks the first visit after a shared form changes it to a household on Web Apps Previous", async () => {
	const device = webAppsDevice();
	const { doc, blueprintDigest, run, generation, submit } = await seedVisits(
		device,
		"retyped primary",
	);
	// Previous dropped the second visit. The first belongs to the form,
	// so Web Apps must recheck it after replaying both commands.
	const { children } = previousTaskFrame(doc, shared);
	expect(children.map((step) => step.type)).toEqual([
		"command",
		"command",
		"datum",
	]);
	const request = {
		app,
		blueprintDigest,
		run,
		module: visits,
		form: shared,
		entry: testUuid("record-two-visits"),
	};
	const first = { selection, caseId: "visit-1" };
	const other = { selection: second, caseId: "visit-2" };
	let opened = await readFormOpeningAction(request, device);
	if (opened.kind !== "opening") throw new Error(JSON.stringify(opened));
	for (const choice of [first, other]) {
		expect(opened.next?.selectionUuid).toBe(choice.selection);
		opened = await readFormOpeningAction(
			{ ...request, previous: opened.evidence, choice },
			device,
		);
		if (opened.kind !== "opening") throw new Error(JSON.stringify(opened));
	}
	const result = await submit(
		shared,
		request.entry,
		first.caseId,
		note,
		"Done",
		{ run, module: visits, evidence: opened.evidence },
	);
	if (!result.caseDatabasePatch) throw new Error("Expected a visit update");
	expect(
		result.caseDatabasePatch.rows.find((row) => row.case_id === first.caseId),
	).toMatchObject({
		case_type: "household",
		status: "open",
		external_id: "Done",
	});
	const saved = {
		doc,
		formUuid: shared,
		platform: device.platform,
		submittedCaseIds: result.caseIds,
		selections: {},
		entryChoices: openingEntryChoices(opened.projection),
		caseDatabase: overlayCaseDatabasePatch(
			restoreOpeningCases(opened.projection.cases),
			result.caseDatabasePatch,
		),
	};
	const task = resolvePreviousTask(saved);
	expect(task.destination).toMatchObject({
		kind: "record-selection",
		moduleUuid: visits,
		formUuid: shared,
	});
	const carried = task.entryChoices.map(({ selectionUuid, caseId }) => ({
		selection: selectionUuid,
		caseId,
	}));
	expect(carried).toEqual([first]);
	expect(() =>
		resolvePreviousTask({ ...saved, submittedCaseIds: [other.caseId] }),
	).toThrow("absent from the saved device state");
	const again = {
		...request,
		entry: testUuid("record-next-visit"),
		carried,
		receiptRange: { generation, last: request.entry },
	};
	expect(await readFormOpeningAction(again, device)).toMatchObject({
		kind: "opening",
		next: { selectionUuid: selection },
		projection: {
			choices: [],
			carried: [],
			primaryCaseIds: [],
			complete: false,
		},
	});
	for (const change of [
		{ carried: [{ selection, caseId: "clinic-1" }] },
		{ receiptRange: { generation, last: testUuid("another-entry") } },
	])
		expect(
			await readFormOpeningAction({ ...again, ...change }, device),
		).toMatchObject({ kind: "reopen" });
});

it("restarts only the retained visit picker on an ordinary Web Apps form with a later household", async () => {
	const device = webAppsDevice();
	const { doc, blueprintDigest, run, generation, submit } = await seedVisits(
		device,
		"ordinary previous",
	);
	const request = {
		app,
		blueprintDigest,
		run,
		module: reviews,
		form: review,
		entry: testUuid("complete-review"),
	};
	const visit = { selection: reviewChoice, caseId: "visit-1" };
	const household = { selection: second, caseId: "household-1" };
	let opened = await readFormOpeningAction(request, device);
	if (opened.kind !== "opening") throw new Error(JSON.stringify(opened));
	for (const choice of [visit, household]) {
		expect(opened.next?.selectionUuid).toBe(choice.selection);
		opened = await readFormOpeningAction(
			{ ...request, previous: opened.evidence, choice },
			device,
		);
		if (opened.kind !== "opening") throw new Error(JSON.stringify(opened));
	}
	const result = await submit(
		review,
		request.entry,
		visit.caseId,
		reviewNote,
		"Done",
		{ run, module: reviews, evidence: opened.evidence },
	);
	if (!result.caseDatabasePatch) throw new Error("Expected a visit update");
	expect(
		result.caseDatabasePatch.rows.find((row) => row.case_id === visit.caseId),
	).toMatchObject({ status: "closed" });
	const task = resolvePreviousTask({
		doc,
		formUuid: review,
		platform: device.platform,
		submittedCaseIds: result.caseIds,
		selections: {},
		entryChoices: openingEntryChoices(opened.projection),
		caseDatabase: overlayCaseDatabasePatch(
			restoreOpeningCases(opened.projection.cases),
			result.caseDatabasePatch,
		),
	});
	expect(task.destination).toMatchObject({
		kind: "record-selection",
		formUuid: review,
	});
	const carried = task.entryChoices.map(({ selectionUuid, caseId }) => ({
		selection: selectionUuid,
		caseId,
	}));
	expect(carried).toEqual([visit]);
	const again = {
		...request,
		entry: testUuid("next-review"),
		carried,
		receiptRange: { generation, last: request.entry },
	};
	expect(await readFormOpeningAction(again, device)).toMatchObject({
		kind: "opening",
		next: { selectionUuid: reviewChoice },
		projection: {
			choices: [],
			carried: [],
			primaryCaseIds: [],
			complete: false,
		},
	});
	// The very same ID on the later picker is not the verified choice.
	const replacement = { ...visit, caseId: "visit-2" };
	expect(
		await readFormOpeningAction({ ...again, carried: [replacement] }, device),
	).toMatchObject({
		kind: "opening",
		next: { selectionUuid: second },
		projection: { choices: [replacement], primaryCaseIds: ["visit-2"] },
	});
	expect(
		await readFormOpeningAction(
			{
				...again,
				carried: [replacement, { ...household, caseId: visit.caseId }],
			},
			device,
		),
	).toMatchObject({ kind: "reopen" });
});

it("restarts the automatic picker when a conditional link carries a clinic into the visit list", async () => {
	const device = webAppsDevice();
	const { linked } = await beginVisit(device, "automatic clinic");
	await verifyAutomaticRetry(device, linked, "clinic-1");
});

it.each([
	"string(ID)",
	"substr(ID, 0)",
	"sleep(0, ID)",
	"truncated ID",
	"coalesce(literal, ID)",
] as const)(
	"opens Android Finish only when the wrapped visit ID preserves the entire selection (%s)",
	async (route) => {
		const device = androidDevice();
		const { linked } = await beginVisit(device, route);
		expect(linked.bound).toEqual(["visit-1"]);
		expect(await readFormOpeningAction(linked, device)).toMatchObject(
			route === "truncated ID" || route === "coalesce(literal, ID)"
				? { kind: "record-unavailable" }
				: {
						kind: "opening",
						projection: { primaryCaseIds: ["visit-1"], complete: true },
					},
		);
	},
);

it.each(["selected visit ID", "current visit ID"] as const)(
	"opens Android Finish on the closed visit when its link copies the %s (pending ticket or explicit ID)",
	async (route) => {
		const device = androidDevice();
		const { linked, submit } = await beginVisit(device, route);
		expect(linked.bound).toEqual(["visit-1"]);
		for (const change of [{ form: inspectVisit }, { receiptRange: undefined }])
			expect(
				await readFormOpeningAction({ ...linked, ...change }, device),
			).toMatchObject({ kind: "record-unavailable" });
		const opened = await readFormOpeningAction(linked, device);
		if (opened.kind !== "opening") throw new Error(JSON.stringify(opened));
		expect(opened.projection).toMatchObject({
			primaryCaseIds: ["visit-1"],
			complete: true,
		});
		const saved = await submit(
			finish,
			linked.entry,
			"visit-1",
			finalNote,
			"Done",
			{ run: linked.run, module: automatic, evidence: opened.evidence },
		);
		expect(saved.caseDatabasePatch?.rows).toMatchObject([
			{
				case_id: "visit-1",
				status: "closed",
				properties: { final_note: "Done" },
			},
		]);
	},
);

it.each(["literal visit ID", "selected visit ID with a draw"] as const)(
	"refuses Android Finish when the receipt cannot prove the %s (pending ticket or explicit ID)",
	async (route) => {
		const device = androidDevice();
		const { linked } = await beginVisit(device, route);
		expect(linked.bound).toEqual(["visit-1"]);
		expect(await readFormOpeningAction(linked, device)).toMatchObject({
			kind: "record-unavailable",
		});
	},
);

it.each(["selected visit ID", "current visit ID"] as const)(
	"restarts the Basic Web Apps list when a link explicitly copies the %s",
	async (route) => {
		const device = webAppsDevice();
		const { linked } = await beginVisit(device, route);
		await verifyAutomaticRetry(device, linked, "visit-1", {
			autoSelectSingle: false,
		});
	},
);

it("refuses a Basic list restart for a literal that matches the closed visit ID", async () => {
	const device = webAppsDevice();
	const { linked } = await beginVisit(device, "literal visit ID");
	expect(linked.bound).toEqual(["visit-1"]);
	expect(await readFormOpeningAction(linked, device)).toMatchObject({
		kind: "record-unavailable",
	});
});

async function verifyAutomaticRetry(
	device: PreviewDevice,
	linked: Awaited<ReturnType<typeof beginVisit>>["linked"],
	refused: string,
	{
		sibling = inspectVisit,
		unrelatedId = "clinic-2",
		replacement = "visit-2",
		autoSelectSingle = true,
	} = {},
) {
	expect(linked.bound).toEqual([refused]);
	const opened = await readFormOpeningAction(linked, device);
	if (opened.kind !== "opening" || !opened.next)
		throw new Error(JSON.stringify(opened));
	const { selectionUuid } = opened.next;
	expect(opened.next).toMatchObject({
		moduleUuid: linked.module,
		autoSelectSingle,
	});
	expect(opened.projection).toMatchObject({
		primaryCaseIds: [],
		choices: [],
		complete: false,
	});
	for (const change of [
		{ bound: [unrelatedId] },
		{ form: sibling },
		{ receiptRange: undefined },
	])
		expect(
			await readFormOpeningAction({ ...linked, ...change }, device),
		).toMatchObject({ kind: "record-unavailable" });
	const choose = (caseId: string) =>
		readFormOpeningAction(
			{
				app,
				blueprintDigest: linked.blueprintDigest,
				run: linked.run,
				entry: linked.entry,
				form: linked.form,
				module: linked.module,
				previous: opened.evidence,
				choice: { selection: selectionUuid, caseId },
			},
			device,
		);
	expect(await choose(refused)).toMatchObject({ kind: "reopen" });
	expect(await choose(replacement)).toMatchObject({
		kind: "opening",
		projection: { primaryCaseIds: [replacement], complete: true },
	});
}

const priorRecord = testUuid("prior-record");
const currentEpisode = testUuid("current-episode");
type EpisodeTarget =
	| "ordinary"
	| "automatic"
	| "two episodes"
	| "household first"
	| "closed household first"
	| "under household";
type HouseholdRoute = "original" | "listing";
type ChildLink =
	| "child ID"
	| "whole substring"
	| "nested substring"
	| "manual child ID";
type ChildSource =
	| ChildLink
	| "skipped create"
	| "literal ID"
	| "literal suffix"
	| "literal link ID";

async function linkAllocatedChild(
	device: PreviewDevice,
	target: EpisodeTarget = "ordinary",
	source: ChildSource = "child ID",
	route?: HouseholdRoute,
) {
	const last = testUuid("review-episode-entry");
	const caseId = entryDatumCaseId(app, last, "new-child-case:episode");
	const manual = source === "manual child ID" || source === "literal link ID";
	const underHousehold = target === "under household";
	const {
		doc: allocated,
		households,
		episodes,
		start,
		name,
		finish,
		inspect,
		note,
	} = allocatedChildDoc(app, {
		autoSelectSingle: target === "automatic",
		underHousehold,
		skipCreate: source === "skipped create",
		createId: (id) => {
			if (source === "whole substring") return wholeChildId(id);
			if (source === "nested substring") return nestedChildId(id);
			if (source === "literal ID") return term(literal(caseId));
			// The result matches, but this slice discards the entire child ID.
			if (source === "literal suffix")
				return {
					kind: "call",
					fn: "substr",
					args: [
						concat(id, term(literal(caseId))),
						term(literal(caseId.length)),
					],
				};
			return id;
		},
		manualLink: manual
			? { literalId: source === "literal link ID" ? caseId : undefined }
			: undefined,
	});
	const listing = testUuid("household-shortcut");
	const routeMenu = route === "listing" ? listing : households;
	const named = target !== "ordinary" && target !== "automatic";
	const doc = editDoc(allocated, (doc) => {
		if (route) {
			doc.modules[listing] = {
				uuid: listing,
				id: "household_shortcut",
				name: "Household shortcut",
				formsFromMenu: { menuUuid: households },
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Home" },
				]),
			};
			doc.moduleOrder.push(listing);
			doc.formOrder[listing] = [];
		}
		if (target === "closed household first") {
			doc.forms[start].caseOperations?.push({
				uuid: testUuid("close-household"),
				id: "close_home",
				action: "close",
				caseType: "household",
				target: { kind: "session" },
				placement: {
					kind: "save-to-case",
					path: ["nova_operations", "close_home"],
					noImplicitUpdate: true,
				},
			});
		}
		if (named) {
			// The last episode choice supplies the form's own case. A link
			// can supply the same child ID to both independent episode choices.
			doc.forms[finish].caseSelections = [
				{
					uuid: priorRecord,
					name: "Prior record",
					tag: "prior",
					caseType: target === "two episodes" ? "episode" : "household",
					source: {
						kind: "choose",
						module: target === "two episodes" ? episodes : households,
					},
				},
				{
					uuid: currentEpisode,
					name: "Current episode",
					tag: "current",
					caseType: "episode",
					source: {
						kind: "choose",
						module: episodes,
						...(underHousehold && {
							under: { selection: priorRecord, identifier: "parent" },
						}),
					},
				},
			];
			const [link] = doc.forms[start].formLinks ?? [];
			if (link.datums) {
				const [{ xpath }] = link.datums;
				link.datums = [
					{
						name: { kind: "form-selection", selection: priorRecord },
						xpath:
							target === "two episodes"
								? xpath
								: term({
										kind: "session-datum",
										datum: { kind: "selected-case", module: households },
									}),
					},
					{
						name: { kind: "form-selection", selection: currentEpisode },
						xpath,
					},
				];
			}
		}
	});
	const { pool, blueprintDigest, run, generation, submit } = await seedOpening(
		device,
		source,
		doc,
	);
	await pool.query(
		`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
		VALUES ($1,$2,'home','household','Home','open',$3,'{}'),
		       ($1,$2,'other','reviewed','Other','open',$3,'{}'),
		       ($1,$2,'eligible','episode','Eligible','open',$3,'{}')`,
		[app, project, member.id],
	);
	if (target === "two episodes" || target === "closed household first")
		await pool.query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
			VALUES ($1,$2,'earlier',$4,'Earlier','open',$3,'{}')`,
			[
				app,
				project,
				member.id,
				target === "two episodes" ? "episode" : "household",
			],
		);
	if (underHousehold) {
		await pool.query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
			VALUES ($1,$2,'away','household','Away','open',$3,'{}'),
			       ($1,$2,'elsewhere','episode','Elsewhere','open',$3,'{}')`,
			[app, project, member.id],
		);
		await pool.query(
			`INSERT INTO case_indices (case_id,ancestor_id,target_case_type,identifier,relationship,depth)
			VALUES ('eligible','home','household','parent','child',1),
			       ('elsewhere','away','household','parent','child',1)`,
		);
	}
	if (source === "skipped create")
		await pool.query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
			VALUES ($1,$2,$4,'reviewed','Existing','open',$3,'{}')`,
			[app, project, member.id, caseId],
		);
	const request = { app, blueprintDigest, run };
	const opening = await readFormOpeningAction(
		{
			...request,
			module: routeMenu,
			form: start,
			entry: last,
			bound: ["home"],
		},
		device,
	);
	if (opening.kind !== "opening") throw new Error(JSON.stringify(opening));
	const result = await submit(start, last, "home", name, "New episode", {
		module: routeMenu,
		run,
		evidence: opening.evidence,
	});
	const patch = result.caseDatabasePatch;
	if (!patch) throw new Error("Expected the household submission");
	if (target === "closed household first")
		expect(patch.rows.find((row) => row.case_id === "home")).toMatchObject({
			status: "closed",
		});
	const saved = patch.rows.find((row) => row.case_id === caseId);
	if (source === "skipped create") expect(saved).toBeUndefined();
	else if (manual)
		expect(saved).toMatchObject({ case_type: "episode", status: "closed" });
	else expect(saved).toMatchObject({ case_type: "reviewed" });
	if (underHousehold)
		expect(patch.indices).toContainEqual(
			expect.objectContaining({
				case_id: caseId,
				ancestor_id: "home",
				identifier: "parent",
			}),
		);
	const projected = await visitLinks(doc, device, routeMenu)(
		start,
		last,
		result.caseIds,
		finish,
		opening.projection,
		patch,
	);
	if (!named) expect(projected.bound).toEqual([caseId]);
	const destination = {
		...request,
		module: episodes,
		form: finish,
		entry: testUuid("finish-episode-entry"),
	};
	const linked = {
		...destination,
		...projected,
		receiptRange: { generation, last },
	};
	return { caseId, linked, destination, submit, inspect, note };
}

async function verifyAndroidAllocatedChild(
	source: ChildLink,
	route?: HouseholdRoute,
) {
	const device = androidDevice();
	const { caseId, linked, submit, inspect, note } = await linkAllocatedChild(
		device,
		"ordinary",
		source,
		route,
	);
	for (const change of [
		{ bound: ["other"] },
		{ bound: ["home"] },
		{ form: inspect },
		{ receiptRange: undefined },
	])
		expect(
			await readFormOpeningAction({ ...linked, ...change }, device),
		).toMatchObject({ kind: "record-unavailable" });
	const opened = await readFormOpeningAction(linked, device);
	if (opened.kind !== "opening") throw new Error(JSON.stringify(opened));
	expect(opened.projection).toMatchObject({
		primaryCaseIds: [caseId],
		complete: true,
	});
	const saved = await submit(linked.form, linked.entry, caseId, note, "Done", {
		run: linked.run,
		module: linked.module,
		evidence: opened.evidence,
	});
	expect(
		saved.caseDatabasePatch?.rows.find((row) => row.case_id === caseId),
	).toMatchObject({
		...(source === "manual child ID"
			? { case_type: "episode", status: "closed" }
			: { case_type: "reviewed" }),
		properties: { note: "Done" },
	});
}

it("keeps the allocated child ID on Android after Save to Case changes its type", async () => {
	await verifyAndroidAllocatedChild("child ID");
});

it.each(["whole substring", "nested substring"] as const)(
	"keeps the allocated child ID on Android when Save to Case copies it with a %s",
	async (source) => {
		await verifyAndroidAllocatedChild(source);
	},
);

it("keeps the closed episode on Android when a link explicitly copies the child ID", async () => {
	await verifyAndroidAllocatedChild("manual child ID");
});

it("keeps the Android child ID when the household form opened through another menu", async () => {
	await verifyAndroidAllocatedChild("child ID", "listing");
});

it("keeps the Android child ID only under the household that supplied it", async () => {
	const device = androidDevice();
	const { linked, caseId } = await linkAllocatedChild(
		device,
		"under household",
	);
	const home = { selection: priorRecord, caseId: "home" };
	const child = { selection: currentEpisode, caseId };
	expect(linked.carried).toEqual([home, child]);
	for (const carried of [
		[{ ...home, caseId: "away" }, child],
		[home, { ...child, caseId: "other" }],
	]) {
		expect(
			await readFormOpeningAction({ ...linked, carried }, device),
		).toMatchObject({ kind: "reopen" });
	}
	expect(await readFormOpeningAction(linked, device)).toMatchObject({
		kind: "opening",
		projection: {
			primaryCaseIds: [caseId],
			choices: [home, child],
			complete: true,
		},
	});
});

async function verifyWebAppsAllocatedChild(
	source: ChildLink,
	autoSelectSingle = false,
	route?: HouseholdRoute,
) {
	const device = webAppsDevice();
	const { caseId, linked, inspect } = await linkAllocatedChild(
		device,
		autoSelectSingle ? "automatic" : "ordinary",
		source,
		route,
	);
	await verifyAutomaticRetry(device, linked, caseId, {
		sibling: inspect,
		unrelatedId: "other",
		replacement: "eligible",
		autoSelectSingle,
	});
}

it.each([false, true])(
	"rechecks the allocated child ID on Web Apps after a type change (auto-select %s)",
	async (autoSelectSingle) => {
		await verifyWebAppsAllocatedChild("child ID", autoSelectSingle);
	},
);

it("rechecks the child ID on Web Apps when a second menu lists the submitted household form", async () => {
	await verifyWebAppsAllocatedChild("child ID", false, "original");
});

it("restarts the Basic Web Apps episode list when a link explicitly copies the closed child ID", async () => {
	await verifyWebAppsAllocatedChild("manual child ID");
});

it.each([webAppsDevice(), androidDevice()])(
	"refuses a literal link matching the closed child ID on $platform",
	async (device) => {
		const { linked } = await linkAllocatedChild(
			device,
			"ordinary",
			"literal link ID",
		);
		expect(await readFormOpeningAction(linked, device)).toMatchObject({
			kind: "record-unavailable",
		});
	},
);

it.each([
	["two episodes", "child ID"],
	["household first", "child ID"],
	["household first", "manual child ID"],
	["closed household first", "manual child ID"],
	["under household", "child ID"],
] as const)(
	"retries the first Web Apps choice that rejects the allocated child ID (%s, %s)",
	async (target, source) => {
		const device = webAppsDevice();
		const { caseId, linked, destination } = await linkAllocatedChild(
			device,
			target,
			source,
		);
		const household = { selection: priorRecord, caseId: "home" };
		const episode = { selection: currentEpisode, caseId };
		const both =
			target === "two episodes" || target === "closed household first";
		expect(linked.carried).toEqual([
			target === "two episodes"
				? { selection: priorRecord, caseId }
				: household,
			episode,
		]);
		const first = both ? priorRecord : currentEpisode;
		const retained = both ? [] : [household];
		for (const change of [
			{ receiptRange: undefined },
			{
				carried: [
					...retained,
					{ selection: first, caseId: "other" },
					...(both ? [episode] : []),
				],
			},
		])
			expect(
				await readFormOpeningAction({ ...linked, ...change }, device),
			).toMatchObject({ kind: "reopen" });
		let opened = await readFormOpeningAction(linked, device);
		if (opened.kind !== "opening") throw new Error(JSON.stringify(opened));
		expect(opened.next?.selectionUuid).toBe(first);
		expect(opened.projection).toMatchObject({
			choices: retained,
			carried: [],
			primaryCaseIds: [],
			complete: false,
		});
		const earlier = { selection: priorRecord, caseId: "earlier" };
		if (both) {
			opened = await readFormOpeningAction(
				{ ...destination, previous: opened.evidence, choice: earlier },
				device,
			);
			if (opened.kind !== "opening") throw new Error(JSON.stringify(opened));
			expect(opened.next?.selectionUuid).toBe(currentEpisode);
			expect(opened.projection).toMatchObject({
				choices: [earlier],
				primaryCaseIds: [],
				complete: false,
			});
		}
		const choice = { selection: currentEpisode, caseId: "eligible" };
		if (target === "under household") {
			expect(opened.next?.under).toMatchObject({
				caseId: "home",
				identifier: "parent",
			});
			expect(
				await readFormOpeningAction(
					{
						...destination,
						previous: opened.evidence,
						choice: { ...choice, caseId: "elsewhere" },
					},
					device,
				),
			).toMatchObject({ kind: "reopen" });
		}
		expect(
			await readFormOpeningAction(
				{ ...destination, previous: opened.evidence, choice },
				device,
			),
		).toMatchObject({
			kind: "opening",
			projection: {
				choices: [both ? earlier : household, choice],
				primaryCaseIds: ["eligible"],
				complete: true,
			},
		});
	},
);

it.each(["skipped create", "literal ID", "literal suffix"] as const)(
	"refuses an unrelated record matching the allocated child ID on Android (%s)",
	async (source) => {
		const device = androidDevice();
		const { linked } = await linkAllocatedChild(device, "ordinary", source);
		expect(await readFormOpeningAction(linked, device)).toMatchObject({
			kind: "record-unavailable",
		});
	},
);

it.each([
	"closed registration",
	"conditional registration",
	"basic registration",
	"automatic registration",
] as const)(
	"asks again when a Web Apps registration links to a visit it just closed (%s)",
	verifyClosedRegistrationLink,
);

async function closeRegisteredVisit(
	device: PreviewDevice,
	route: RegistrationRoute,
) {
	const { doc, blueprintDigest, run, generation, submit } = await seedVisits(
		device,
		route,
	);
	const last = testUuid("register-visit");
	const request = { app, blueprintDigest, run };
	const opening = await readFormOpeningAction(
		{ ...request, module: startMenu, form: start, entry: last },
		device,
	);
	if (opening.kind !== "opening") throw new Error(JSON.stringify(opening));
	const result = await submitFormAction(
		{
			kind: "registration",
			entryKey: last,
			formUuid: start,
			formOpening: { module: startMenu, run, evidence: opening.evidence },
			attachmentRefs: [],
			operationAnswers: {
				root: [{ fieldUuid: openingNote, value: "Completed visit" }],
				repeats: [],
			},
		},
		app,
		blueprintDigest,
		undefined,
		undefined,
		undefined,
		device,
		undefined,
		run,
		undefined,
		generation,
	);
	if (result.kind !== "registration") throw new Error(JSON.stringify(result));
	expect(
		result.caseDatabasePatch?.rows.find((row) => row.case_id === result.caseId),
	).toMatchObject({ status: "closed" });
	const bound = route === "automatic registration" || basicRegistration(route);
	const ordinary = route === "conditional registration";
	const form = bound ? finish : ordinary ? review : shared;
	const projected = await visitLinks(doc, device)(
		start,
		last,
		[],
		form,
		opening.projection,
		result.caseDatabasePatch,
	);
	const caseId = result.caseId;
	if (bound) expect(projected.bound).toEqual([caseId]);
	else
		expect(projected.carried).toEqual([
			{ selection: ordinary ? reviewChoice : selection, caseId },
			...(ordinary ? [] : [{ selection: second, caseId }]),
		]);
	const linked = {
		...request,
		...projected,
		module: bound ? automatic : ordinary ? reviews : visits,
		form,
		entry: testUuid("after-registration"),
		receiptRange: { generation, last },
	};
	return { doc, linked, caseId, submit };
}

async function verifyClosedRegistrationLink(route: RegistrationRoute) {
	const device = webAppsDevice();
	const { linked, caseId } = await closeRegisteredVisit(device, route);
	if (route === "automatic registration" || basicRegistration(route))
		return verifyAutomaticRetry(device, linked, caseId, {
			autoSelectSingle: route === "automatic registration",
		});
	const first = route === "conditional registration" ? reviewChoice : selection;
	expect(await readFormOpeningAction(linked, device)).toMatchObject({
		kind: "opening",
		next: { selectionUuid: first },
		projection: {
			choices: [],
			carried: [],
			primaryCaseIds: [],
			complete: false,
		},
	});
	expect(
		await readFormOpeningAction(
			{ ...linked, carried: [{ selection: first, caseId: "clinic-1" }] },
			device,
		),
	).toMatchObject({ kind: "reopen" });
}

it("claims a Search result on the Basic Web Apps list after a closed registration", async () => {
	const device = webAppsDevice();
	const { doc, linked } = await closeRegisteredVisit(
		device,
		"basic registration with Search",
	);
	const opened = await readFormOpeningAction(linked, device);
	if (opened.kind !== "opening" || !opened.next)
		throw new Error(JSON.stringify(opened));
	const { selectionUuid: selection, moduleUuid, chosenCaseIds } = opened.next;
	expect(opened.next).toMatchObject({
		moduleUuid: automatic,
		autoSelectSingle: false,
	});
	expect(sharedMenuChoice(doc, finish)).toMatchObject({
		menu: moduleUuid,
		selection,
		implicit: true,
	});

	// The choice precedes both form commands. Web Apps opens standalone
	// Search first, then checks the chosen ID on the worker's own list.
	const { run, entry, blueprintDigest, receiptRange } = linked;
	const journal = { run, ...receiptRange };
	const caseId = "visit-2";
	const results = await loadCasesAction({
		appId: app,
		blueprint: doc,
		moduleUuid,
		caseType: "visit",
		caseListConfig: doc.modules[moduleUuid].caseListConfig,
		chosenCaseIds,
		device,
		deviceJournal: journal,
		previewRun: run,
		search: true,
		searchSubmission: testUuid("visit-search"),
		inputValues: { case_id: caseId },
		page: { offset: 0, limit: 10 },
	});
	if (results.kind !== "rows") throw new Error(JSON.stringify(results));
	expect(results.rows).toMatchObject([
		{ case_id: caseId, case_type: "visit", heldOnDevice: false },
	]);
	const recheck = () =>
		readSharedMenuCase({
			appId: app,
			doc,
			moduleUuid,
			implicit: true,
			caseId,
			chosenCaseIds,
			device,
			journal,
		});
	const request = {
		app,
		module: moduleUuid,
		form: finish,
		run,
		blueprintDigest,
	};
	const claim = (value: string) =>
		claimFormSearchResultAction(
			{
				...request,
				entry,
				previous: opened.evidence,
				choice: {
					selection,
					caseId,
					search: {
						moduleUuid,
						caseType: "visit",
						answers: [{ name: "case_id", value }],
					},
				},
			},
			device,
		);
	expect(await claim("visit-1")).toMatchObject({ kind: "refused" });
	expect(await recheck()).toMatchObject({ kind: "missing" });
	expect(await claim(caseId)).toMatchObject({
		kind: "claimed",
		created: [caseId],
	});
	const checked = await recheck();
	if (checked.kind !== "selected") throw new Error(JSON.stringify(checked));
	expect(checked.selection.cases).toMatchObject([{ caseId }]);
	expect(
		await readFormOpeningAction(
			{
				...request,
				entry: testUuid("finish-claimed-visit"),
				receiptRange,
				bound: checked.selection.cases.map((row) => row.caseId),
			},
			device,
		),
	).toMatchObject({
		kind: "opening",
		projection: { primaryCaseIds: [caseId], complete: true },
	});
});

it("opens Finish on the case the Android registration just closed", async () => {
	const device = androidDevice();
	const { linked, caseId, submit } = await closeRegisteredVisit(
		device,
		"automatic registration",
	);
	for (const change of [
		{ form: inspectVisit },
		{ bound: ["clinic-2"] },
		{ receiptRange: undefined },
	])
		expect(
			await readFormOpeningAction({ ...linked, ...change }, device),
		).toMatchObject({ kind: "record-unavailable" });
	const opened = await readFormOpeningAction(linked, device);
	if (opened.kind !== "opening") throw new Error(JSON.stringify(opened));
	expect(opened.projection).toMatchObject({
		primaryCaseIds: [caseId],
		complete: true,
	});
	const saved = await submit(finish, linked.entry, caseId, finalNote, "Done", {
		run: linked.run,
		module: automatic,
		evidence: opened.evidence,
	});
	expect(
		saved.caseDatabasePatch?.rows.find((row) => row.case_id === caseId),
	).toMatchObject({ status: "closed", properties: { final_note: "Done" } });
});

it("keeps the Android registration ID in both matched visit choices", async () => {
	const device = androidDevice();
	const { linked, caseId } = await closeRegisteredVisit(
		device,
		"closed registration",
	);
	const first = { selection, caseId };
	expect(await readFormOpeningAction(linked, device)).toMatchObject({
		kind: "opening",
		projection: {
			primaryCaseIds: [caseId],
			choices: [first, { selection: second, caseId }],
			complete: true,
		},
	});
	for (const change of [
		{ receiptRange: undefined },
		{ form: unrelated, carried: [first] },
		{ carried: [first, { selection: second, caseId: "visit-2" }] },
	])
		expect(
			await readFormOpeningAction({ ...linked, ...change }, device),
		).toMatchObject({ kind: "reopen" });
});

it("refuses an Android registration link whose condition needs more than the new ID", async () => {
	const device = androidDevice();
	const { linked } = await closeRegisteredVisit(
		device,
		"conditional registration",
	);
	expect(await readFormOpeningAction(linked, device)).toMatchObject({
		kind: "reopen",
	});
});

it.each(["retained primary", "fallback primary"] as const)(
	"keeps the shared primary through Android Previous and asks for the second visit again (%s)",
	async (route) => {
		const device = androidDevice();
		const { doc, opened, result, request, generation } = await recordVisit(
			device,
			"clinic-1",
			route,
		);
		if (!result.caseDatabasePatch) throw new Error("Expected a visit update");
		// Both choices came from the same link. The first replaces the parent
		// form's own case and the sibling shares only that choice.
		const saved = {
			doc,
			formUuid: shared,
			platform: device.platform,
			submittedCaseIds: result.caseIds,
			selections: {},
			entryChoices: openingEntryChoices(opened.projection),
			caseDatabase: overlayCaseDatabasePatch(
				restoreOpeningCases(opened.projection.cases),
				result.caseDatabasePatch,
			),
		};
		const task = resolvePreviousTask(saved);
		expect(task.destination).toEqual({
			kind: "record-selection",
			moduleUuid: visits,
			formUuid: shared,
			selectingModuleUuids: [visits],
		});
		expect(task.selections).toEqual({});
		const carried = task.entryChoices.map(({ selectionUuid, caseId }) => ({
			selection: selectionUuid,
			caseId,
		}));
		expect(carried).toEqual([{ selection, caseId: "clinic-1" }]);
		for (const change of [
			{ submittedCaseIds: ["clinic-2"] },
			{ entryChoices: saved.entryChoices.toReversed() },
		])
			expect(() => resolvePreviousTask({ ...saved, ...change })).toThrow(
				"absent from the saved device state",
			);

		const again = {
			...request,
			entry: testUuid("next-shared-visit"),
			carried,
			receiptRange: { generation, last: request.entry },
		};
		const resumed = await readFormOpeningAction(again, device);
		if (resumed.kind !== "opening") throw new Error(JSON.stringify(resumed));
		expect(resumed.next?.selectionUuid).toBe(second);
		expect(resumed.projection).toMatchObject({
			choices: carried,
			primaryCaseIds: ["clinic-1"],
			complete: false,
		});
		for (const change of [
			{ carried: [{ selection, caseId: "clinic-2" }] },
			{ receiptRange: undefined },
		])
			expect(
				await readFormOpeningAction({ ...again, ...change }, device),
			).toMatchObject({ kind: "reopen" });
		const choice = { selection: second, caseId: "visit-2" };
		expect(
			await readFormOpeningAction(
				{ ...request, entry: again.entry, previous: resumed.evidence, choice },
				device,
			),
		).toMatchObject({
			kind: "opening",
			projection: {
				choices: [...carried, choice],
				primaryCaseIds: ["clinic-1"],
				complete: true,
			},
		});
	},
);

it.each([
	...devices.map(({ device }) => ({ device, route: "direct" })),
	{ device: androidDevice(), route: "otherwise" },
	{ device: androidDevice(), route: "active link" },
	{ device: androidDevice(), route: "allocated child ID otherwise" },
	{ device: androidDevice(), route: "allocated child ID active link" },
	{ device: androidDevice(), route: "skipped child create otherwise" },
	{ device: androidDevice(), route: "standalone Search in another household" },
	{ device: webAppsDevice(), route: "closed household" },
	...devices.map(({ device }) => ({ device, route: "retyped household" })),
])(
	"resumes Previous with a dependent member choice on $device.platform ($route)",
	async ({ device, route }) => {
		const searched = route === "standalone Search in another household";
		const skipped = route === "skipped child create otherwise";
		const closed = route === "closed household";
		const retyped = route === "retyped household";
		const createFlag = testUuid("create-household-flag");
		const allocated =
			skipped ||
			route === "allocated child ID otherwise" ||
			route === "allocated child ID active link";
		const active =
			route === "active link" || route === "allocated child ID active link";
		const newHousehold = testUuid("open-household");
		const entry = testUuid("visit-member");
		const allocation = {
			kind: "new-child-case",
			caseType: "household",
			operation: newHousehold,
		} as const;
		const allocatedId = entryDatumCaseId(
			app,
			entry,
			"new-child-case:household",
		);
		const home = testUuid("household-choice");
		const person = testUuid("member-choice");
		const otherPerson = testUuid("other-member-choice");
		const visit = testUuid("member-visit");
		const members = testUuid("members");
		const list = () => caseListConfig([{ field: "case_name", header: "Name" }]);
		const memberList = list();
		if (searched)
			memberList.searchInputs = [
				simpleSearchInputDef(
					testUuid("member-id"),
					"case_id",
					"Member ID",
					"text",
					"case_id",
				),
			];
		const doc = buildDoc(
			{
				appId: app,
				caseTypes: [
					{
						name: "household",
						properties: [{ name: "first_note", label: "First note" }],
					},
					{ name: "member", parent_type: "household", properties: [] },
					...(retyped
						? [
								{
									name: "reviewed",
									properties: [{ name: "first_note", label: "First note" }],
								},
							]
						: []),
				],
				modules: [
					{
						name: "Households",
						caseType: "household",
						caseListConfig: {
							...list(),
							...(!closed &&
								!retyped && {
									filter: eq(prop("household", "first_note"), literal("Open")),
								}),
						},
						forms: [
							{
								name: "Review",
								type: "followup",
								fields: [f({ kind: "text", id: "review" })],
							},
						],
					},
					{
						uuid: members,
						name: "Members",
						caseType: "member",
						caseListConfig: memberList,
						forms: [
							{
								uuid: visit,
								name: "Visit",
								type: "followup",
								postSubmit: "previous",
								fields: [
									f({ uuid: note, kind: "text", id: "note" }),
									...(skipped || retyped
										? [
												f({
													uuid: createFlag,
													kind: "hidden",
													id: "create_flag",
													calculate: term(
														skipped ? literal("Skip") : formField(note),
													),
												}),
											]
										: []),
								],
							},
							{
								name: "Other work",
								type: "survey",
								fields: [f({ kind: "text", id: "other" })],
							},
						],
					},
				],
			},
			(doc) => {
				const form = doc.forms[visit];
				form.caseSelections = [
					{
						uuid: home,
						name: "Household",
						tag: "home",
						caseType: "household",
						source: { kind: "choose", module: doc.moduleOrder[0] },
					},
					{
						uuid: person,
						name: "Member",
						tag: "person",
						caseType: "member",
						source: {
							kind: "choose",
							module: members,
							under: { selection: home, identifier: "parent" },
						},
					},
				];
				// Previous drops this last picker and keeps the Search result.
				if (searched)
					form.caseSelections.push({
						uuid: otherPerson,
						name: "Other member",
						tag: "other_person",
						caseType: "member",
						source: { kind: "choose", module: members },
					});
				form.caseOperations = [
					{
						...(closed
							? { action: "close" as const }
							: {
									action: "update" as const,
									...(retyped && {
										retype: "reviewed",
										condition: eq(formField(createFlag), literal("Done")),
									}),
								}),
						id: "finish_household",
						uuid: testUuid("finish-household"),
						caseType: "household",
						target: {
							kind: "expression",
							expr: term({
								kind: "session-datum",
								datum: { kind: "form-selection", selection: home },
							}),
						},
						writes: [{ property: "first_note", value: term(formField(note)) }],
					},
				];
				if (allocated)
					form.caseOperations.push({
						action: "create",
						id: "new_household",
						uuid: newHousehold,
						caseType: "household",
						...(skipped && {
							condition: eq(formField(createFlag), literal("Create")),
						}),
						target: { kind: "new" },
						name: term(formField(note)),
					});
				if (route !== "direct" && !closed && !retyped && !searched) {
					delete form.postSubmit;
					// Even when the create is skipped, only the exact allocated ID
					// reaches Otherwise. An empty session value takes the link.
					const compareId = active || skipped ? neq : eq;
					form.formLinks = [
						{
							uuid: testUuid("member-link"),
							target: { type: "module", moduleUuid: members },
							condition: allocated
								? compareId(
										{ kind: "session-datum", datum: allocation },
										literal(skipped ? allocatedId : "another-household"),
									)
								: eq(
										{
											kind: "session-datum",
											datum: { kind: "form-selection", selection: home },
										},
										literal(route === "otherwise" ? "b" : "a"),
									),
						},
					];
					form.otherwise = { kind: "destination", destination: "previous" };
				}
			},
		);
		const { pool, blueprintDigest, run, generation, submit } =
			await seedOpening(device, "dependent", doc);
		await pool.query(
			`INSERT INTO cases (app_id,project_id,case_id,case_type,case_name,status,owner_id,properties)
		VALUES ($1,$2,'a','household','A','open',$3,'{"first_note":"Open"}'),
		       ($1,$2,'b','household','B','open',$3,'{"first_note":"Open"}'),
		       ($1,$2,'c','household','C',$4,$3,'{"first_note":"Done"}'),
		       ($1,$2,'child-a','member','Amy','open',$3,'{}'),
		       ($1,$2,'child-b','member','Bea','open',$3,'{}')`,
			[app, project, member.id, retyped || closed ? "closed" : "open"],
		);
		await pool.query(
			`INSERT INTO case_indices (case_id,ancestor_id,target_case_type,identifier,relationship,depth)
		VALUES ('child-a','a','household','parent','child',1),
		       ('child-b','b','household','parent','child',1)`,
		);
		const request = {
			app,
			blueprintDigest,
			run,
			module: members,
			form: visit,
			entry,
		};
		const household = { selection: home, caseId: "a" };
		const found = { selection: person, caseId: "child-b" };
		const child = {
			selection: searched ? otherPerson : person,
			caseId: "child-a",
		};
		let opened = await readFormOpeningAction(request, device);
		if (opened.kind !== "opening") throw new Error(JSON.stringify(opened));
		const searchChoice = {
			...found,
			search: {
				moduleUuid: members,
				caseType: "member",
				answers: [{ name: "case_id", value: found.caseId }],
			},
		};
		const choices = searched
			? [household, searchChoice, child]
			: [household, child];
		for (const choice of choices) {
			expect(opened.next?.selectionUuid).toBe(choice.selection);
			if (choice === searchChoice) {
				expect(opened.next?.under).toMatchObject({
					caseId: "a",
					identifier: "parent",
				});
				expect(
					await readFormOpeningAction(
						{ ...request, previous: opened.evidence, choice: found },
						device,
					),
				).toMatchObject({ kind: "reopen" });
			}
			opened = await readFormOpeningAction(
				{ ...request, previous: opened.evidence, choice },
				device,
			);
			if (opened.kind !== "opening") throw new Error(JSON.stringify(opened));
		}
		expect(opened.projection.primaryCaseIds).toEqual(["child-a"]);
		if (allocated)
			expect(opened.projection.datums[datumRefKey(allocation)]).toBe(
				allocatedId,
			);
		const result = await submit(
			visit,
			request.entry,
			"child-a",
			note,
			"Done",
			{
				run,
				module: members,
				evidence: opened.evidence,
			},
			skipped || retyped
				? [{ fieldUuid: createFlag, value: skipped ? "Skip" : "Done" }]
				: [],
		);
		if (!result.caseDatabasePatch)
			throw new Error("Expected a household update");
		if (retyped)
			expect(
				result.caseDatabasePatch.rows.find((row) => row.case_id === "a")
					?.case_type,
			).toBe("reviewed");
		if (closed)
			expect(
				result.caseDatabasePatch.rows.find((row) => row.case_id === "a")
					?.status,
			).toBe("closed");
		expect(
			result.caseDatabasePatch.rows.find((row) => row.case_id === "a")
				?.properties.first_note,
		).toBe("Done");
		if (allocated) {
			const saved = result.caseDatabasePatch.rows.find(
				(row) => row.case_id === allocatedId,
			);
			if (skipped) expect(saved).toBeUndefined();
			else
				expect(saved).toMatchObject({
					case_type: "household",
					case_name: "Done",
				});
		}
		const task = resolvePreviousTask({
			doc,
			formUuid: visit,
			platform: device.platform,
			submittedCaseIds: result.caseIds,
			submittedRows: result.caseDatabasePatch.rows,
			selections: {},
			entryChoices: openingEntryChoices(opened.projection),
			caseDatabase: overlayCaseDatabasePatch(
				restoreOpeningCases(opened.projection.cases),
				result.caseDatabasePatch,
			),
		});
		expect(task.destination).toMatchObject({
			kind: "record-selection",
			formUuid: visit,
		});
		const carried = task.entryChoices.map(({ selectionUuid, caseId }) => ({
			selection: selectionUuid,
			caseId,
		}));
		expect(carried).toEqual(searched ? [household, found] : [household]);
		const again = {
			...request,
			entry: testUuid("next-member"),
			carried,
			receiptRange: { generation, last: request.entry },
		};
		const resumed = await readFormOpeningAction(again, device);
		if (active) {
			expect(resumed.kind).toBe("reopen");
			return;
		}
		if (resumed.kind !== "opening") throw new Error(JSON.stringify(resumed));
		expect(resumed.projection.primaryCaseIds).toEqual([]);
		if (device.platform === "web-apps") {
			expect(resumed.projection.choices).toEqual([]);
			expect(resumed.next?.selectionUuid).toBe(home);
			if (closed || retyped) {
				expect(
					await readFormOpeningAction(
						{ ...again, receiptRange: undefined },
						device,
					),
				).toMatchObject({ kind: "reopen" });
				const replacement = { selection: home, caseId: "b" };
				const swapped = await readFormOpeningAction(
					{
						...request,
						entry: again.entry,
						previous: resumed.evidence,
						choice: replacement,
					},
					device,
				);
				expect(swapped).toMatchObject({
					kind: "opening",
					projection: { choices: [replacement] },
					next: {
						selectionUuid: person,
						under: { caseId: "b", identifier: "parent" },
					},
				});
			}
			return;
		}
		expect(resumed.projection.choices).toEqual(carried);
		if (searched) {
			expect(resumed.next?.selectionUuid).toBe(otherPerson);
			return;
		}
		expect(resumed.next).toMatchObject({
			selectionUuid: person,
			under: { caseId: "a", identifier: "parent" },
		});
		for (const change of [
			{ carried: [{ selection: home, caseId: "c" }] },
			{ receiptRange: undefined },
		]) {
			expect(
				await readFormOpeningAction({ ...again, ...change }, device),
			).toMatchObject({ kind: "reopen" });
		}
		const continueVisit = {
			...request,
			entry: again.entry,
			previous: resumed.evidence,
		};
		expect(
			await readFormOpeningAction(
				{
					...continueVisit,
					choice: { selection: person, caseId: "child-b" },
				},
				device,
			),
		).toMatchObject({ kind: "reopen" });
		const openedAgain = await readFormOpeningAction(
			{ ...continueVisit, choice: child },
			device,
		);
		expect(openedAgain).toMatchObject({
			kind: "opening",
			projection: {
				choices: [household, child],
				primaryCaseIds: ["child-a"],
				complete: true,
			},
		});
		if (!retyped || openedAgain.kind !== "opening") return;
		// This time the household is already retyped at entry and the
		// conditional update is skipped. Previous keeps the same selection.
		const second = await submit(
			visit,
			again.entry,
			"child-a",
			note,
			"Next",
			{
				run,
				module: members,
				evidence: openedAgain.evidence,
			},
			[{ fieldUuid: createFlag, value: "Next" }],
		);
		const patch = second.caseDatabasePatch;
		if (!patch) throw new Error("Missing second submission");
		expect(patch.rows.some((row) => row.case_id === household.caseId)).toBe(
			false,
		);
		const before = restoreOpeningCases(openedAgain.projection.cases);
		const previous = resolvePreviousTask({
			doc,
			formUuid: visit,
			platform: device.platform,
			submittedCaseIds: second.caseIds,
			openingRows: before.rows,
			submittedRows: patch.rows,
			selections: {},
			entryChoices: openingEntryChoices(openedAgain.projection),
			caseDatabase: overlayCaseDatabasePatch(before, patch),
		});
		expect(previous.entryChoices).toEqual(task.entryChoices);
		expect(
			await readFormOpeningAction(
				{
					...again,
					entry: testUuid("third-member"),
					receiptRange: { generation, last: again.entry },
				},
				device,
			),
		).toMatchObject({
			kind: "opening",
			projection: { choices: [household] },
			next: {
				selectionUuid: person,
				under: { caseId: "a", identifier: "parent" },
			},
		});
	},
);

it.each([
	["survey", false],
	["survey on its own list", false],
	["survey", true],
	["survey with a shared picker", false],
	["survey with a shared picker", true],
	["survey with a shared picker on a shortcut", false],
	["survey with a shared picker on a shortcut", true],
	["registration with a shared picker", false],
] as const)(
	"resumes Android Previous from a %s with a named Search choice (fallback %s)",
	async (route, fallback) => {
		const device = androidDevice();
		const { doc, blueprintDigest, run, generation } = await seedVisits(
			device,
			route,
			{ fallback },
		);
		const viaShortcut = route === "survey with a shared picker on a shortcut";
		const request = {
			app,
			blueprintDigest,
			run,
			module: viaShortcut ? shortcut : reviews,
			form: review,
			entry: testUuid("survey-entry"),
		};
		// Standalone Search offers clinics. The ordinary visit picker cannot
		// accept a clinic, so resuming here requires the exact receipt.
		const sharedPicker = sharesReviewPicker(route);
		const register = route === "registration with a shared picker";
		const clinic = { selection: firstSearch, caseId: "clinic-1" };
		const other = {
			selection: second,
			caseId: route === "survey" ? "visit-1" : "household-1",
		};
		let opened = await readFormOpeningAction(request, device);
		if (opened.kind !== "opening") throw new Error(JSON.stringify(opened));
		for (const choice of [
			{
				...clinic,
				search: {
					moduleUuid: sharedPicker ? reviews : visits,
					caseType: "clinic",
					answers: [{ name: "case_id", value: clinic.caseId }],
				},
			},
			...(sharedPicker ? [] : [other]),
		]) {
			expect(opened.next?.selectionUuid).toBe(choice.selection);
			opened = await readFormOpeningAction(
				{ ...request, previous: opened.evidence, choice },
				device,
			);
			if (opened.kind !== "opening") throw new Error(JSON.stringify(opened));
		}
		expect(opened.projection).toMatchObject({
			choices: sharedPicker ? [clinic] : [clinic, other],
			complete: true,
		});
		if (route === "survey")
			expect(opened.projection.primaryCaseIds).toEqual([]);
		const result = await submitFormAction(
			{
				...(register
					? {
							kind: "registration" as const,
							operationAnswers: {
								root: [{ fieldUuid: reviewNote, value: "New visit" }],
								repeats: [],
							},
						}
					: { kind: "survey" as const }),
				entryKey: request.entry,
				formUuid: review,
				formOpening: { run, module: request.module, evidence: opened.evidence },
				attachmentRefs: [],
			},
			app,
			blueprintDigest,
			undefined,
			undefined,
			undefined,
			device,
			undefined,
			run,
			undefined,
			generation,
		);
		if (result.kind !== "survey" && result.kind !== "registration")
			throw new Error(JSON.stringify(result));
		expect(result.kind).toBe(register ? "registration" : "survey");
		expect(result.deviceJournal).toBeDefined();
		const opening = restoreOpeningCases(opened.projection.cases);
		if (result.kind === "registration") {
			expect(result.caseDatabasePatch?.rows).toContainEqual(
				expect.objectContaining({
					case_id: result.caseId,
					case_type: "visit",
					case_name: "New visit",
				}),
			);
		}
		const previous = {
			doc,
			formUuid: review,
			routeModuleUuid: request.module,
			platform: device.platform,
			submittedCaseIds: result.kind === "registration" ? [result.caseId] : [],
			submittedRows: result.caseDatabasePatch?.rows,
			openingRows: opening.rows,
			selections: {},
			entryChoices: openingEntryChoices(opened.projection),
			caseDatabase: result.caseDatabasePatch
				? overlayCaseDatabasePatch(opening, result.caseDatabasePatch)
				: opening,
		};
		if (register)
			expect(() =>
				resolvePreviousTask({ ...previous, entryChoices: [] }),
			).toThrow("The preceding task's selected records are unavailable.");
		const task = resolvePreviousTask(previous);
		if (sharedPicker) {
			expect(task.destination).toMatchObject({
				kind: "menu",
				moduleUuid: request.module,
			});
			const form = doc.formOrder[reviews][1];
			const choices = previousTaskFormChoices(
				doc,
				form,
				task.selections,
				task.sourceFormUuid,
				request.module,
			);
			expect(choices).toEqual([
				{ selectionUuid: reviewChoice, caseId: clinic.caseId },
			]);
			const sibling = {
				...request,
				form,
				entry: testUuid("survey-sibling"),
				carried: choices.map(({ selectionUuid, caseId }) => ({
					selection: selectionUuid,
					caseId,
				})),
				receiptRange: { generation, last: request.entry },
			};
			expect(await readFormOpeningAction(sibling, device)).toMatchObject({
				kind: "opening",
				projection: {
					complete: true,
					choices: sibling.carried,
					primaryCaseIds: [clinic.caseId],
				},
			});
			for (const change of [
				{ carried: [{ selection: reviewChoice, caseId: "clinic-2" }] },
				...(viaShortcut ? [{ module: reviews }] : []),
				{ receiptRange: undefined },
				{ receiptRange: { generation, last: testUuid("another-survey") } },
			])
				expect(
					await readFormOpeningAction({ ...sibling, ...change }, device),
					JSON.stringify(change),
				).toMatchObject({ kind: "reopen" });
			return;
		}
		expect(task.destination).toMatchObject({
			kind: "record-selection",
			formUuid: review,
		});
		const carried = task.entryChoices.map(({ selectionUuid, caseId }) => ({
			selection: selectionUuid,
			caseId,
		}));
		expect(carried).toEqual([clinic]);
		const again = {
			...request,
			entry: testUuid("next-survey"),
			carried,
			receiptRange: { generation, last: request.entry },
		};
		expect(await readFormOpeningAction(again, device)).toMatchObject({
			kind: "opening",
			next: { selectionUuid: second },
			projection: {
				choices: [clinic],
				...(route === "survey" && { primaryCaseIds: [] }),
				complete: false,
			},
		});
		for (const change of [
			{ carried: [{ ...clinic, caseId: "clinic-2" }] },
			{ carried: [clinic, other] },
			{ module: shortcut },
			{ run: testUuid("another-survey-run") },
			{ receiptRange: { generation, last: testUuid("another-survey") } },
			{ receiptRange: undefined },
		]) {
			expect(
				await readFormOpeningAction({ ...again, ...change }, device),
				JSON.stringify(change),
			).toMatchObject({ kind: "reopen" });
		}
	},
);

it("reopens only the ordered choices Android Previous retained before the last visit", async () => {
	const device = androidDevice();
	const { doc, blueprintDigest, run, generation, submit } = await seedVisits(
		device,
		"prefix",
	);
	const request = {
		app,
		blueprintDigest,
		run,
		module: reviews,
		form: review,
		entry: testUuid("previous-review"),
	};
	const prefix = [
		{ selection: firstSearch, caseId: "clinic-1" },
		{ selection: second, caseId: "visit-1" },
	];
	let opened = await readFormOpeningAction(request, device);
	if (opened.kind !== "opening") throw new Error(JSON.stringify(opened));
	for (const choice of [
		{
			...prefix[0],
			search: {
				moduleUuid: visits,
				caseType: "clinic",
				answers: [{ name: "case_id", value: "clinic-1" }],
			},
		},
		prefix[1],
		{ selection: reviewChoice, caseId: "visit-2" },
	]) {
		expect(opened.next?.selectionUuid).toBe(choice.selection);
		opened = await readFormOpeningAction(
			{ ...request, previous: opened.evidence, choice },
			device,
		);
		if (opened.kind !== "opening") throw new Error(JSON.stringify(opened));
	}
	expect(opened.projection.primaryCaseIds).toEqual(["visit-2"]);
	const result = await submit(
		review,
		request.entry,
		"visit-2",
		reviewNote,
		"Checked",
		{
			run,
			module: reviews,
			evidence: opened.evidence,
		},
	);
	if (!result.caseDatabasePatch) throw new Error("Expected the reviewed visit");
	const task = resolvePreviousTask({
		doc,
		formUuid: review,
		platform: device.platform,
		submittedCaseIds: result.caseIds,
		selections: {},
		entryChoices: openingEntryChoices(opened.projection),
		caseDatabase: overlayCaseDatabasePatch(
			restoreOpeningCases(opened.projection.cases),
			result.caseDatabasePatch,
		),
	});
	expect(task.destination).toMatchObject({
		kind: "record-selection",
		formUuid: review,
	});
	const carried = task.entryChoices.map(({ selectionUuid, caseId }) => ({
		selection: selectionUuid,
		caseId,
	}));
	expect(carried).toEqual(prefix);
	const again = {
		...request,
		entry: testUuid("next-review"),
		carried,
		receiptRange: { generation, last: request.entry },
	};
	expect(await readFormOpeningAction(again, device)).toMatchObject({
		kind: "opening",
		next: { selectionUuid: reviewChoice },
		projection: { choices: prefix, primaryCaseIds: [], complete: false },
	});
	for (const change of [
		{ carried: [{ selection: firstSearch, caseId: "clinic-2" }, prefix[1]] },
		{ carried: [prefix[1], prefix[0]] },
		{ carried: [prefix[0]] },
		{ carried: [prefix[0], prefix[0]] },
		{ module: shortcut },
		{ receiptRange: undefined },
	]) {
		expect(
			await readFormOpeningAction({ ...again, ...change }, device),
			JSON.stringify(change),
		).toMatchObject({ kind: "reopen" });
	}
});
