/**
 * A form check of a form that keeps its own opening choices opens the form
 * as a worker does: each choice the worker makes from a list holds the
 * record named for it, and the form's own record is the case it opens on.
 * The failure: the check binds `caseIds` to nothing the form reads, stops at
 * the first choice and still runs the form, reporting every opening-record
 * read blank as though it were the form's behaviour.
 */
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import type { BlueprintDoc, Uuid } from "@/lib/domain";
import {
	concat,
	formField,
	idOf,
	literal,
	term,
} from "@/lib/domain/expression";
import { assertAdmittedPreviewDoc } from "@/lib/preview/__tests__/fixtures/admittedDoc";
import { independentChoicesBlueprint } from "@/proof/targeted/documents/independentFormChoices";
import type { CaseRow } from "../caseDataBindingTypes";
import { entrySessionData } from "../entrySessionData";
import {
	evaluateAuthorizedFormOpeningSnapshot,
	evaluateFormSnapshot,
} from "../evaluateFormSnapshot";
import {
	type FormEvaluationContext,
	FormEvaluationInputError,
} from "../formEvaluationTypes";
import { previewAsMe, previewSessionValues } from "../identity";
import { webAppsDevice } from "./fixtures/previewDevices";

function person(caseId: string, name: string): CaseRow {
	return {
		case_id: caseId,
		app_id: "eval",
		case_type: "person",
		owner_id: "member",
		status: "open",
		opened_on: null,
		modified_on: null,
		closed_on: null,
		case_name: name,
		external_id: null,
		parent_case_id: null,
		properties: {},
	};
}

function fixture() {
	const doc = independentChoicesBlueprint("eval");
	const form = Object.values(doc.forms).find(
		(candidate) => candidate.name === "Visit with assigned contact",
	);
	const identity = previewAsMe({ id: "member", name: "Member" }, doc);
	if (!form || !identity) throw new Error("The fixture has the quick visit.");
	const context: FormEvaluationContext = {
		identity,
		device: webAppsDevice(),
		cases: {
			rows: [person("p-1", "Bo"), person("p-2", "Ada")],
			indices: [],
		},
		lookup: { projectRevision: "0", definitions: [], rowsByTable: new Map() },
		session: { appId: "eval", menuSelections: {} },
	};
	return { doc, formUuid: form.uuid, context };
}

function openVisit(doc: BlueprintDoc, formUuid: Uuid) {
	assertAdmittedPreviewDoc(doc);
	const identity = previewAsMe({ id: "member", name: "Member" }, doc);
	if (!identity) throw new Error("Expected the worker's identity.");
	const cases = { rows: [person("p-1", "after-HQ-preload")], indices: [] };
	const entryKey = "11111111-1111-4111-8111-111111111111";
	const device = webAppsDevice();
	return evaluateAuthorizedFormOpeningSnapshot(
		doc,
		{ formUuid, caseIds: ["p-1"], answers: [] },
		{
			identity,
			device,
			cases,
			lookup: { projectRevision: "0", definitions: [], rowsByTable: new Map() },
		},
		{
			entryKey,
			includeActivity: false,
			session: entrySessionData(doc, formUuid, {
				appId: doc.appId,
				entryKey,
				boundCases: [{ caseId: "p-1" }],
				menuSelections: {},
				caseDatabase: cases,
				session: previewSessionValues(identity, device),
			}),
		},
	);
}

it.each([
	{ positioned: false, volatile: false },
	{ positioned: true, volatile: false },
	{ positioned: true, volatile: true },
])(
	"runs root case IDs in the data order (positioned=$positioned, volatile=$volatile)",
	async ({ positioned, volatile }) => {
		const key = testUuid("ready-case-key");
		const computed = testUuid("ready-case-computed");
		const first = testUuid("ready-case-first");
		const second = testUuid("ready-case-second");
		const built = buildDoc({
			appId: "eval",
			caseTypes: [{ name: "person", properties: [] }],
			modules: [
				{
					name: "People",
					caseType: "person",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							name: "Visit",
							type: "followup",
							fields: [
								f({
									uuid: key,
									id: "key",
									kind: "text",
									default_value: volatile
										? { kind: "call", fn: "uuid", args: [] }
										: term(literal("initial")),
								}),
								f({
									uuid: computed,
									id: "computed",
									kind: "hidden",
									calculate: concat(
										term(formField(key)),
										term(literal("-computed")),
									),
								}),
								...(positioned
									? [
											f({
												kind: "case_change",
												id: "first",
												operationUuid: first,
											}),
											f({
												kind: "case_change",
												id: "second",
												operationUuid: second,
											}),
										]
									: []),
							],
						},
					],
				},
			],
		});
		const formUuid = built.formOrder[built.moduleOrder[0]][0];
		const doc = editDoc(built, (doc) => {
			const form = doc.forms[formUuid];
			if (!volatile)
				form.openingAssignments = [
					{
						uuid: testUuid("ready-case-preload"),
						field: key,
						source: { kind: "own" },
						property: "case_name",
					},
				];
			form.caseOperations = [
				...(form.caseOperations ?? []),
				{
					uuid: first,
					id: "first",
					action: "create",
					caseType: "person",
					...(positioned && {
						placement: { kind: "save-to-case", path: ["first"] },
					}),
					target: {
						kind: "new",
						expr: concat(term(literal("case-")), term(formField(computed))),
					},
					name: term(literal("First case")),
				},
				{
					uuid: second,
					id: "second",
					action: "create",
					caseType: "person",
					...(positioned && {
						placement: { kind: "save-to-case", path: ["second"] },
					}),
					target: {
						kind: "new",
						expr: concat(idOf(first), term(literal("-detail"))),
					},
					name: term(literal("Second case")),
				},
			];
		});
		const opened = await openVisit(doc, formUuid);
		const defaultAnswer = opened.openingCheckpoint?.state["/data/key"]?.value;
		if (volatile) expect(defaultAnswer).toMatch(/^[0-9a-f-]{36}$/);
		else expect(defaultAnswer).toBe("after-HQ-preload");
		const id = volatile
			? `case-${defaultAnswer}-computed`
			: positioned
				? "case-initial-computed"
				: "case-";
		expect(opened.caseCreateIds).toEqual({
			[first]: id,
			[second]: `${id}-detail`,
		});
	},
);

it("keeps the digits of a generated total as the root case ID at opening", async () => {
	const formUuid = testUuid("total-visit");
	const answer = testUuid("total-answer");
	const save = testUuid("save-total");
	const create = testUuid("create-person");
	const digits = "3000000000";
	const total = term({
		kind: "form-node",
		node: {
			kind: "form-case-effect",
			operation: save,
			facet: { role: "property", name: "total" },
		},
		spelling: "absolute",
	});
	const doc = buildDoc(
		{
			appId: "eval",
			caseTypes: [
				{
					name: "person",
					properties: [{ name: "total", label: "Total", data_type: "text" }],
				},
			],
			modules: [
				{
					name: "People",
					caseType: "person",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							uuid: formUuid,
							name: "Visit",
							type: "followup",
							fields: [
								f({
									kind: "text",
									uuid: answer,
									id: "answer",
									default_value: term(literal(digits)),
								}),
								f({
									kind: "case_change",
									id: "save_total",
									operationUuid: save,
								}),
								f({
									kind: "case_change",
									id: "create_person",
									operationUuid: create,
								}),
								f({
									kind: "hidden",
									id: "formatted",
									default_value: concat(term(literal("ID-")), total),
								}),
							],
						},
					],
				},
			],
		},
		(draft) => {
			const form = draft.forms[formUuid];
			form.caseOperations = [
				{
					uuid: save,
					id: "save_total",
					action: "update",
					caseType: "person",
					target: { kind: "session" },
					writes: [
						{
							property: "total",
							value: {
								kind: "call",
								fn: "number",
								args: [term(formField(answer))],
							},
						},
					],
				},
				{
					uuid: create,
					id: "create_person",
					action: "create",
					caseType: "person",
					target: { kind: "new", expr: total },
					name: term(literal("New person")),
				},
			];
			form.openingAssignments = [
				{
					uuid: testUuid("total-preload"),
					field: answer,
					source: { kind: "own" },
					property: "case_name",
				},
			];
		},
	);
	const opened = await openVisit(doc, formUuid);
	// SetValueAction casts the total through LongData. XPath concat formats
	// the same number before the later preload replaces the original answer.
	const checkpoint = opened.openingCheckpoint;
	expect(checkpoint?.state["/data/answer"]?.value).toBe("after-HQ-preload");
	expect(checkpoint?.state["/data/formatted"]?.value).toBe("ID-3.0E9");
	expect(opened.caseCreateIds).toEqual({ [create]: digits });
	expect(checkpoint?.caseCreateIds).toEqual({ [create]: digits });
});

async function refusal(promise: Promise<unknown>): Promise<string> {
	try {
		await promise;
	} catch (error) {
		if (error instanceof FormEvaluationInputError) return error.message;
		throw error;
	}
	throw new Error("The check ran the form.");
}

describe("a form check of a form that keeps its own opening choices", () => {
	it.each(["expression", "worker-record"] as const)(
		"evaluates a shared form on the record its %s replacement reaches",
		async (source) => {
			const { doc: built, formUuid, context } = fixture();
			const menu = built.moduleOrder[0];
			const shared = testUuid("evaluate-shared-entry");
			const parent = built.forms[formUuid];
			const choices = parent.caseSelections;
			const primary = choices?.findLast(
				({ source }) => source.kind === "choose",
			);
			if (!choices || !primary)
				throw new Error("The fixture needs a primary selection.");
			const doc = editDoc(built, (doc) => {
				doc.forms[shared] = {
					uuid: shared,
					name: "Shared visit",
					id: "shared_visit",
					type: parent.type,
					shadowOf: {
						form: formUuid,
						selections: choices.map((choice) => ({
							kind: "replace",
							selection: choice.uuid,
							caseType:
								choice === primary && source === "worker-record"
									? "commcare-user"
									: choice.caseType,
							source:
								choice === primary
									? source === "worker-record"
										? { kind: "worker-record" }
										: {
												kind: "expression",
												value: term(literal("replacement")),
											}
									: choice.source,
						})),
					},
				};
				doc.formOrder[menu].push(shared);
				doc.fieldOrder[shared] = [];
			});
			const actual: CaseRow = {
				...person("replacement", "Emergency visit"),
				case_type: source === "worker-record" ? "commcare-user" : "visit",
				properties: source === "worker-record" ? { hq_user_id: "member" } : {},
			};
			const result = await evaluateFormSnapshot(
				doc,
				{
					formUuid: shared,
					answers: [{ path: "quick_note", value: "Seen" }],
					openingRecords: [{ name: "Person to visit", caseId: "p-1" }],
				},
				{
					...context,
					cases: { ...context.cases, rows: [...context.cases.rows, actual] },
				},
			);
			expect(result.valid).toBe(true);
			expect(result.submission).toMatchObject({
				kind: "followup",
				caseIds: ["replacement"],
			});
		},
	);

	it("opens on the records named for its choices, its own record the one it opens on", async () => {
		const { doc, formUuid, context } = fixture();
		const result = await evaluateFormSnapshot(
			doc,
			{
				formUuid,
				answers: [{ path: "quick_note", value: "Seen" }],
				openingRecords: [
					{ name: "Person to visit", caseId: "p-1" },
					{ name: "Assigned contact", caseId: "p-2" },
				],
			},
			context,
		);
		expect(result.valid).toBe(true);
		expect(result.submission).toMatchObject({
			kind: "followup",
			caseIds: ["p-2"],
		});
	});

	it("refuses a choice left without a record, naming it", async () => {
		const { doc, formUuid, context } = fixture();
		expect(
			await refusal(
				evaluateFormSnapshot(
					doc,
					{
						formUuid,
						answers: [],
						openingRecords: [{ name: "Person to visit", caseId: "p-1" }],
					},
					context,
				),
			),
		).toBe(
			"This form opens with “Assigned contact”, a record the worker chooses from a list. Name a record for it in openingRecords.",
		);
	});

	it("refuses caseIds, which bind no choice the form makes", async () => {
		const { doc, formUuid, context } = fixture();
		expect(
			await refusal(
				evaluateFormSnapshot(
					doc,
					{ formUuid, answers: [], caseIds: ["p-2"] },
					context,
				),
			),
		).toBe(
			"This form chooses its own opening records. Name each one in openingRecords instead of caseIds.",
		);
	});

	it("refuses a name that is no choice of the form, and a record of another type", async () => {
		const { doc, formUuid, context } = fixture();
		const run = (openingRecords: { name: string; caseId: string }[]) =>
			refusal(
				evaluateFormSnapshot(
					doc,
					{ formUuid, answers: [], openingRecords },
					{
						...context,
						cases: {
							...context.cases,
							rows: [
								...context.cases.rows,
								{ ...person("v-1", "Visit"), case_type: "visit" },
							],
						},
					},
				),
			);
		expect(await run([{ name: "Someone", caseId: "p-1" }])).toBe(
			"“Someone” isn’t an opening record this form chooses from a list. Get the form to see its opening records.",
		);
		expect(await run([{ name: "Person to visit", caseId: "v-1" }])).toBe(
			"The record named for “Person to visit” is unavailable to this worker or isn’t a person record.",
		);
	});
});
