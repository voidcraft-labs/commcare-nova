// A Web Apps App Test opens a form past a registration's return that chose
// the new case as Preview's running app does (`registrationReturnSearch.ts`):
// the form runs its menu's search again from the Search screen's starting
// values, reads what that run finds and those answers, and opens only where
// the run finds the new case. Formplayer and the Web Apps client hold it
// (`proof/formplayer/test_search.py::
// test_the_visit_after_empty_search_registration_reads_the_return_query`,
// `proof/webapps/test_empty_search_registration.py`).

import { freeze } from "immer";
import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { addFixtureField } from "@/lib/__tests__/docHelpers";
import {
	FOLLOWUP_FORM,
	HOST_MODULE,
	NAME_INPUT,
	noMatchesWireFixture,
	REGISTER_FORM,
} from "@/lib/commcare/__tests__/noMatchesWireFixture";
import { setupAppStateTestDb } from "@/lib/db/__tests__/appStateTestDb";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import type { BlueprintDoc } from "@/lib/domain";
import { count, eq, input, literal, term } from "@/lib/domain/expression";
import {
	hiddenSearchInputDef,
	simpleSearchInputDef,
} from "@/lib/domain/modules";
import { proseText } from "@/lib/domain/prose";
import { settledCopyOf } from "@/lib/domain/settled";
import { REGISTERED_CASE_NOT_FOUND } from "../../registrationReturnSearch";
import { continueAppTest, startAppTest } from "../service";
import type { AppTestAction } from "../types";

const OPENED_INPUT = testUuid("registration-return-opened");
const ADDRESS_INPUT = testUuid("registration-return-address");
const HIDDEN_INPUT = testUuid("registration-return-hidden");
const h = setupAppStateTestDb("app_test_registration_return_", {
	authSchema: "migrated",
});
const scope = {
	appId: "registration-return-app",
	projectId: "registration-return-project",
	actorUserId: "author",
};

/** The fixture's host, whose Visit shows what its search found and the name
 *  it was searched for; `startingName` is the name field's starting value,
 *  which its filter reads, and `required` makes the name required. */
function visitReadsSearch(options: {
	readonly workflow?: "skipToResults";
	readonly startingName?: string;
	readonly required?: true;
	readonly countStartingAnswers?: true;
	/** A date range over the day a record opened, starting as `openedWithin`. */
	readonly openedWithin?: string;
}): BlueprintDoc {
	const doc = structuredClone(noMatchesWireFixture("new-case"));
	const host = doc.modules[HOST_MODULE];
	const config = host.caseListConfig;
	if (!config) throw new Error("The fixture's search is missing.");
	if (options.countStartingAnswers) {
		config.searchInputs.push(
			{
				uuid: ADDRESS_INPUT,
				kind: "address",
				type: "address",
				name: "village",
				label: "Village",
				savedDefault: "Market street",
				excludeFromRequest: true,
			},
			hiddenSearchInputDef(HIDDEN_INPUT, "region", "Region", term(literal(""))),
		);
		for (const [id, uuid] of [
			["address_count", ADDRESS_INPUT],
			["region_count", HIDDEN_INPUT],
		] as const)
			addFixtureField(doc, FOLLOWUP_FORM, {
				uuid: testUuid(`visit-${id}`),
				kind: "int",
				id,
				label: proseText(id),
				default_value: count(term(input(uuid))),
			});
	}
	const required = options.required
		? {}
		: options.countStartingAnswers
			? { when: eq(count(term(input(HIDDEN_INPUT))), literal(0)) }
			: undefined;
	doc.modules[HOST_MODULE] = {
		...host,
		caseSearchConfig: {
			...host.caseSearchConfig,
			...(options.workflow && { workflow: options.workflow }),
		},
		caseListConfig: {
			...config,
			searchInputs: [
				...(config.searchInputs ?? []),
				...(options.openedWithin === undefined
					? []
					: [
							simpleSearchInputDef(
								OPENED_INPUT,
								"date_opened",
								"Opened",
								"date-range",
								"date_opened",
								{ default: term(literal(options.openedWithin)) },
							),
						]),
			].map((field) =>
				field.uuid === NAME_INPUT
					? simpleSearchInputDef(
							NAME_INPUT,
							"patient_name",
							"Patient name",
							"text",
							"case_name",
							{
								...(options.startingName !== undefined && {
									default: term(literal(options.startingName)),
								}),
								...(required && { required }),
							},
						)
					: field,
			),
		},
	};
	addFixtureField(doc, FOLLOWUP_FORM, {
		uuid: testUuid("visit-found"),
		kind: "int",
		id: "found",
		label: proseText("Found"),
		default_value: {
			kind: "count",
			via: { kind: "cases", source: "search-results", where: [] },
		},
	});
	addFixtureField(doc, FOLLOWUP_FORM, {
		uuid: testUuid("visit-searched"),
		kind: "text",
		id: "searched",
		label: proseText("Searched"),
		default_value: term(input(NAME_INPUT)),
	});
	if (options.openedWithin !== undefined)
		addFixtureField(doc, FOLLOWUP_FORM, {
			uuid: testUuid("visit-opened"),
			kind: "text",
			id: "opened",
			label: proseText("Opened"),
			default_value: term(input(OPENED_INPUT)),
		});
	const verdict = mutationCommitVerdict(
		settledCopyOf(freeze(doc, true)),
		[],
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
	return verdict.nextDoc;
}

async function journey(
	doc: BlueprintDoc,
	records: readonly string[],
	label: string,
) {
	await h.seedProjectMember(scope.actorUserId, scope.projectId, "viewer");
	await h.seedAppWithBlueprint(doc, {
		id: scope.appId,
		owner: scope.actorUserId,
		projectId: scope.projectId,
	});
	let current = await startAppTest(scope, {
		requestId: `${label}-start`,
		expectedBlueprintSeq: 0,
		input: {
			purpose: "Visit the patient registered from an empty search",
			scenario: {
				records: records.map((name) => ({
					id: name.toLowerCase(),
					caseType: "patient",
					name,
				})),
			},
		},
	});
	let request = 0;
	const step = async (action: AppTestAction) => {
		current = await continueAppTest(scope, {
			testId: current.testId,
			requestId: `${label}-${++request}`,
			expectedStep: current.step,
			action,
		});
		return current.observation;
	};
	return step;
}

/** Register "Corrected name" from Results that found nothing, landing on the
 *  menu with the new case chosen, and open Visit there. */
async function registerThenVisit(
	step: Awaited<ReturnType<typeof journey>>,
	search: string | undefined,
) {
	const opened = await step({ kind: "menu", moduleUuid: HOST_MODULE });
	const results =
		search === undefined
			? opened
			: await step({
					kind: "search",
					answers: [{ name: "patient_name", value: search }],
				});
	expect(results).toMatchObject({
		results: { kind: "empty" },
		registration: { uuid: REGISTER_FORM },
	});
	await step({ kind: "form", formUuid: REGISTER_FORM });
	await step({
		kind: "answer",
		answers: [{ path: "case_name", value: "Corrected name" }],
	});
	expect(await step({ kind: "submit" })).toMatchObject({
		savedInTest: true,
		screen: "menu",
		selected: [expect.objectContaining({ caseName: "Corrected name" })],
	});
	return step({ kind: "form", formUuid: FOLLOWUP_FORM });
}

function shown(observation: Record<string, unknown>, id: string) {
	const questions = observation.questions as
		| readonly { readonly path: string; readonly value?: unknown }[]
		| undefined;
	return questions?.find((question) => question.path === id)?.value;
}

it("registers with the posted blank, omitted and typed answers from the same Search", async () => {
	const doc = structuredClone(noMatchesWireFixture("new-case"));
	const config = doc.modules[HOST_MODULE].caseListConfig;
	const patient = doc.caseTypes?.find((type) => type.name === "patient");
	if (!config || !patient) throw new Error("Missing patient Search.");
	for (const name of ["district", "ward"]) {
		const uuid = testUuid(`registration-${name}`);
		patient.properties.push({ name, label: proseText(name) });
		config.searchInputs.push(
			simpleSearchInputDef(uuid, name, name, "text", name, {
				allowBlank: true,
				default: term(literal("")),
			}),
		);
		addFixtureField(doc, REGISTER_FORM, {
			uuid: testUuid(`registration-count-${name}`),
			kind: "int",
			id: `${name}_count`,
			label: proseText(`Count of ${name} answers`),
			default_value: count(term(input(uuid))),
		});
	}
	const verdict = mutationCommitVerdict(
		settledCopyOf(freeze(doc, true)),
		[],
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
	const step = await journey(verdict.nextDoc, [], "search-blank");
	await step({ kind: "menu", moduleUuid: HOST_MODULE });
	expect(
		await step({
			kind: "search",
			answers: [
				{ name: "district:blank", value: "true" },
				{ name: "patient_name", value: "Maya" },
			],
		}),
	).toMatchObject({ registration: { uuid: REGISTER_FORM } });
	const form = await step({ kind: "form", formUuid: REGISTER_FORM });
	expect(shown(form, "case_name")).toBe("Maya");
	expect(shown(form, "district_count")).toBe("1");
	expect(shown(form, "ward_count")).toBe("0");
});

// Each test below drives one whole journey, and every action of it is the
// contract: the menu, the search that finds nothing, the registration, its
// answer and submission, and the Visit that runs the search again. Each action
// is its own locked transaction, and each list read and form evaluation in it
// runs in a fresh bounded worker thread (`engine/evaluateForm.ts::
// runEvaluationWorker`), about 0.3 s each on the hosted runner. The first
// journey runs about nine: nearly 3 s of the 3.2 to 4.1 s it took on an idle
// runner, against under 0.3 s of SQL, and 5.8 s on a busy shard. Give each
// journey the budget of the other complete App Test journeys.
it("reads the menu's search run again from its starting values, not what the worker searched", {
	timeout: 15_000,
}, async () => {
	const step = await journey(
		visitReadsSearch({ countStartingAnswers: true }),
		["Amina", "Beatriz", "Chen"],
		"from-start",
	);
	const visit = await registerThenVisit(step, "Maya");
	expect(visit).toMatchObject({ screen: "form" });
	// Every patient and the new one, as Formplayer's run finds them; the
	// name field has no starting value, so the form reads none.
	expect(shown(visit, "found")).toBe("4");
	expect(shown(visit, "searched")).toBe("");
	// The worker cleared the original query by registering. The new query
	// retains both initialized fields, so it does not require a name.
	expect(shown(visit, "address_count")).toBe("1");
	expect(shown(visit, "region_count")).toBe("1");
});

it("opens no form where the starting values find other patients", {
	timeout: 15_000,
}, async () => {
	const step = await journey(
		visitReadsSearch({ startingName: "Nobody registered" }),
		["Amina"],
		"missing",
	);
	expect(await registerThenVisit(step, "Maya")).toMatchObject({
		completed: false,
		error: REGISTERED_CASE_NOT_FOUND,
	});
});

it("runs a skip-to-results menu's search again as its default search", {
	timeout: 15_000,
}, async () => {
	const step = await journey(
		visitReadsSearch({
			workflow: "skipToResults",
			required: true,
			countStartingAnswers: true,
		}),
		[],
		"default",
	);
	// The menu's default search runs past the empty required name and finds
	// nothing, so its Results offer the form. Visit runs it again as the
	// default search: a run the Search screen's checks would stop opens the
	// form on the one patient there is.
	const visit = await registerThenVisit(step, undefined);
	expect(visit).toMatchObject({ screen: "form" });
	expect(shown(visit, "found")).toBe("1");
	expect(shown(visit, "searched")).toBe("");
	expect(shown(visit, "address_count")).toBe("1");
	expect(shown(visit, "region_count")).toBe("1");
});

it("reads a date range's starting answer in the search it runs again", {
	timeout: 15_000,
}, async () => {
	const step = await journey(
		visitReadsSearch({ openedWithin: "2000-01-01 to 2999-12-31" }),
		["Amina"],
		"range",
	);
	const visit = await registerThenVisit(step, "Maya");
	expect(visit).toMatchObject({ screen: "form" });
	expect(shown(visit, "opened")).toBe("__range__2000-01-01__2999-12-31");
});
