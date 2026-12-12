// lib/case-store/__tests__/followupTouch.postgres.test.ts
//
// A follow-up whose own case writes nothing still touches its case. HQ's
// build gives a one-case follow-up a primary block that names the selected
// case, and HQ's case processing moves that case's `modified_on` for each
// submission. A several-case form has no primary block, so nothing moves
// there. The case store is Preview's copy of that processing, through the
// production store and real transactions.

import { type Kysely, sql } from "kysely";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { type CaseType, calculatedColumn } from "@/lib/domain";
import {
	coalesce,
	concat,
	dateCoerce,
	eq,
	formField,
	gt,
	ifExpr,
	isBlank,
	literal,
	prop,
	term,
} from "@/lib/domain/expression";
import {
	CASEDB_READING,
	SEARCH_READING,
} from "@/lib/domain/expression/temporalType";
import { proseText } from "@/lib/domain/prose";
import {
	caseRowDisplayValue,
	caseRowToFormPreload,
} from "@/lib/preview/engine/caseDataBindingClient";
import {
	type CaseDatabaseSnapshot,
	caseDatabaseXPathInstance,
} from "@/lib/preview/engine/xpathInstances";
import { PostgresCaseStore } from "../postgres/store";
import { HeuristicCaseGenerator } from "../sample/heuristic";
import { setupPerTestDatabase } from "../sql/__tests__/perTestDatabase";
import type { Database } from "../sql/database";
import { buildCaseTypeMap } from "../store";
import type {
	ApplySubmissionArgs,
	CaseOperationProgram,
	EnvelopeCaseOperation,
} from "../submission";
import { buildSimpleBlueprint } from "./fixtures/simpleBlueprint";

const APP_ID = "followup-touch-app";
const PROJECT_ID = "followup-touch-project";
const ACTOR = "worker-1";
const FORM_UUID = testUuid("66666666-6666-4666-8666-666666666666");
const ALICE = "00000000-0000-7000-8000-00000000aaaa";
const BOB = "00000000-0000-7000-8000-00000000bbbb";
const BEFORE = new Date("2001-01-01T00:00:00Z");

const PATIENT: CaseType = {
	name: "patient",
	properties: [
		{ name: "notes", label: proseText("Notes"), data_type: "text" },
		{ name: "userid", label: proseText("User"), data_type: "decimal" },
		{ name: "weight", label: proseText("Weight"), data_type: "decimal" },
		{ name: "numeric_cast", label: proseText("Cast"), data_type: "decimal" },
		{
			name: "numeric_remainder",
			label: proseText("Remainder"),
			data_type: "decimal",
		},
		{
			name: "missing_weight",
			label: proseText("Unused weight"),
			data_type: "decimal",
		},
		{ name: "case-id", label: proseText("Saved ID"), data_type: "text" },
	],
};
const VISIT: CaseType = { ...PATIENT, name: "visit" };
const SCHEMAS = buildCaseTypeMap(
	buildSimpleBlueprint([PATIENT, VISIT], APP_ID),
);

const dbHandle = setupPerTestDatabase({
	schema: "migrated",
	databaseNamePrefix: "followup_touch_",
	prepareTemplate: async (db) => {
		await sql`
			INSERT INTO apps (id, owner, project_id, app_name, app_name_lower)
			VALUES (${APP_ID}, ${ACTOR}, ${PROJECT_ID}, 'Touch app', 'touch app')
		`.execute(db);
		const store = makeStore(db as Kysely<Database>);
		for (const caseType of [PATIENT, VISIT]) {
			await store.applySchemaChange({
				appId: APP_ID,
				caseType: caseType.name,
				caseTypeSchemas: SCHEMAS,
			});
		}
	},
});

function makeStore(
	db: Kysely<Database> = dbHandle.db as Kysely<Database>,
	worker = ACTOR,
): PostgresCaseStore {
	return new PostgresCaseStore({
		projectId: PROJECT_ID,
		actorUserId: ACTOR,
		ownerId: worker,
		db,
		sampleGenerator: new HeuristicCaseGenerator(),
	});
}

async function seedPatient(
	store: PostgresCaseStore,
	caseId: string,
	caseName: string,
): Promise<void> {
	await store.insert({
		appId: APP_ID,
		row: {
			case_id: caseId,
			case_type: "patient",
			case_name: caseName,
			status: "open",
			modified_on: BEFORE,
			properties: JSON.stringify({ notes: "original" }),
		},
	});
}

let receipt = 0;

const OWN_UUID = testUuid("0000aaaa-0000-4000-8000-00000000a0a0");

function envOp(operation: EnvelopeCaseOperation["operation"]) {
	return {
		operation,
		guardConditions: [],
		expressionSnapshotTypes: { links: new Map<number, string>() },
	};
}

/** The follow-up's program: its own case, which writes nothing, then
 * `rest`. */
function ownCaseProgram(
	formType: "followup" | "close",
	caseIds: readonly string[],
	rest: EnvelopeCaseOperation[] = [],
): CaseOperationProgram {
	return {
		formUuid: FORM_UUID,
		operations: [
			envOp({ uuid: OWN_UUID, id: "patient", action: "own" }),
			...rest,
		],
		ownCase: { caseType: "patient", formType },
		scopes: [{ iterations: [{ formFields: new Map() }] }],
		sessionCaseIds: caseIds,
		caseTypeSchemas: SCHEMAS,
	};
}

function submissionReceipt(entry: number) {
	return {
		entryKey: `followup-touch-${entry}`,
		formUuid: FORM_UUID,
		expectedAppMutationSeq: 0,
		blueprintDigest: "0".repeat(64),
		requestDigest: `followup-touch-request-${entry}`,
	};
}

function submit(
	store: PostgresCaseStore,
	ordinary: Extract<
		ApplySubmissionArgs["ordinary"],
		{ kind: "followup" | "close" }
	>,
	rest: EnvelopeCaseOperation[] = [],
	entry = ++receipt,
) {
	return store.applySubmission({
		appId: APP_ID,
		ordinary,
		operations: ownCaseProgram(ordinary.kind, ordinary.caseIds, rest),
		submissionReceipt: submissionReceipt(entry),
	});
}

async function modifiedOn(
	store: PostgresCaseStore,
	caseId: string,
): Promise<Date | null | undefined> {
	const rows = await store.query({
		reading: SEARCH_READING,
		appId: APP_ID,
		caseType: "patient",
		caseIds: [caseId],
	});
	return rows[0]?.modified_on;
}

describe("a follow-up that writes nothing", () => {
	it.each([null, "original-worker"])(
		"records the modifying worker and time with the original opening worker %j",
		async (openedBy) => {
			const store = makeStore();
			await seedPatient(
				makeStore(undefined, "original-worker"),
				ALICE,
				"Alice",
			);
			if (openedBy)
				await (dbHandle.db as Kysely<Database>)
					.updateTable("cases")
					.set({ opened_by: openedBy })
					.where("app_id", "=", APP_ID)
					.where("case_id", "=", ALICE)
					.execute();
			const [before] = await store.query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "patient",
				caseIds: [ALICE],
			});

			await submit(store, {
				kind: "followup",
				caseIds: [ALICE],
				selection: { kind: "single", maximum: 1 },
				caseType: "patient",
			});

			const [after] = await store.query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "patient",
				caseIds: [ALICE],
			});
			expect(after?.modified_on?.getTime()).toBeGreaterThan(BEFORE.getTime());
			expect(before?.modified_by).toBe("original-worker");
			expect({ ...after, modified_on: null }).toEqual({
				...before,
				modified_by: ACTOR,
				opened_by: openedBy ?? ACTOR,
				modified_on: null,
			});
		},
	);

	it("keeps an unassigned parent's device owner until sync and assigns the submitted case in HQ", async () => {
		const store = makeStore();
		await seedPatient(store, ALICE, "Parent");
		await store.insert({
			appId: APP_ID,
			row: {
				case_type: "patient",
				case_id: BOB,
				case_name: "Child",
				status: "open",
				parent_case_id: ALICE,
				properties: "{}",
			},
		});
		await sql`update cases set owner_id = null, modified_by = 'former-worker' where app_id = ${APP_ID} and case_id = ${ALICE}`.execute(
			dbHandle.db,
		);
		const restore = () =>
			store.readDeviceCaseDatabase({
				appId: APP_ID,
				restoreScope: { ownerIds: [ACTOR] },
			});
		const before = await restore();
		expect(before.rows.find((row) => row.case_id === ALICE)).toMatchObject({
			owner_id: null,
			modified_by: "former-worker",
		});
		const visit = await submit(store, {
			kind: "followup",
			caseIds: [ALICE],
			selection: { kind: "single", maximum: 1 },
			caseType: "patient",
		});
		expect(
			visit.caseDatabasePatch?.rows.find((row) => row.case_id === ALICE)
				?.owner_id,
		).toBe("former-worker");
		await submit(store, {
			kind: "close",
			caseIds: [BOB],
			selection: { kind: "single", maximum: 1 },
			caseType: "patient",
		});
		const after = await restore();
		expect(
			after.rows.map((row) => [row.case_id, row.owner_id, row.modified_by]),
		).toEqual([[ALICE, ACTOR, ACTOR]]);
	});

	it("a fresh close records its worker on an already closed case and a receipt replay leaves later edits alone", async () => {
		const store = makeStore();
		await seedPatient(store, ALICE, "Parent");
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: BOB,
				case_type: "patient",
				case_name: "Child",
				status: "open",
				parent_case_id: ALICE,
				properties: "{}",
			},
		});
		await sql`update cases set status='closed', closed_on=${BEFORE}, owner_id=null, modified_by='former' where case_id=${ALICE}`.execute(
			dbHandle.db,
		);
		const restore = await store.readDeviceCaseDatabase({
			appId: APP_ID,
			restoreScope: { ownerIds: [ACTOR] },
		});
		expect(restore.rows.find((row) => row.case_id === ALICE)?.modified_by).toBe(
			"former",
		);
		const close = {
			kind: "close",
			caseIds: [ALICE],
			caseType: "patient",
			selection: { kind: "single", maximum: 1 },
		} as const;
		const entry = ++receipt;
		await submit(store, close, [], entry);
		const db = dbHandle.db as Kysely<Database>;
		const row = () =>
			db
				.selectFrom("cases")
				.select(["owner_id", "modified_by", "closed_on"])
				.where("case_id", "=", ALICE)
				.executeTakeFirstOrThrow();
		const first = await row();
		expect(first).toMatchObject({ owner_id: ACTOR, modified_by: ACTOR });
		expect(first.closed_on?.getTime()).toBeGreaterThan(BEFORE.getTime());
		await sql`update cases set modified_by='later' where case_id=${ALICE}`.execute(
			dbHandle.db,
		);
		await submit(store, close, [], entry);
		expect(await row()).toEqual({ ...first, modified_by: "later" });
	});

	it.each([
		[7, "7"],
		[10000000.5, "1.00000005E7"],
	])(
		"restores the submitted spelling of decimal owner %s",
		async (value, spelling) => {
			const store = makeStore();
			await seedPatient(store, ALICE, "Alice");
			await sql`update cases set properties = properties || '{"userid":7, "weight":10000000}'::jsonb where app_id = ${APP_ID} and case_id = ${ALICE}`.execute(
				dbHandle.db,
			);
			const ordinary = {
				kind: "followup",
				caseType: "patient",
				caseIds: [ALICE],
				selection: { kind: "single", maximum: 1 },
			} as const;
			const fields = (snapshot: CaseDatabaseSnapshot | undefined) => {
				if (!snapshot)
					throw new Error("Expected the submitting device's case data");
				const entry = caseDatabaseXPathInstance(snapshot, [PATIENT])
					.root()
					.children("casedb")[0]
					.children("case")[0];
				return [
					entry.attributes("owner_id")[0].value(),
					entry.children("userid").map((node) => node.value()),
					entry.children("case-id").map((node) => node.value()),
				];
			};
			const initial = await store.readDeviceCaseDatabase({
				appId: APP_ID,
				restoreScope: { ownerIds: [ACTOR] },
			});
			expect(fields(initial)).toEqual(["7.0", ["7.0"], []]);
			const preload = caseRowToFormPreload(initial.rows[0]);
			expect([
				preload.get("weight"),
				preload.get("userid"),
				preload.get("owner_id"),
				caseRowDisplayValue(initial.rows[0], "owner_id", "casedb"),
			]).toEqual(["1.0E7", "7.0", "7.0", "7.0"]);
			const unchanged = await submit(store, ordinary);
			expect(fields(unchanged.caseDatabasePatch)).toEqual(["7.0", ["7.0"], []]);
			const written = await submit(store, ordinary, [
				envOp({
					uuid: testUuid("write-numeric-device-user"),
					id: "set_user",
					action: "update",
					caseType: "patient",
					target: { kind: "session" },
					writes: [
						{
							property: "userid",
							value: {
								kind: "term",
								term: { kind: "literal", value },
							},
						},
					],
				}),
			]);
			expect(fields(written.caseDatabasePatch)).toEqual([
				spelling,
				[spelling],
				[],
			]);
			expect(
				fields(
					await store.readDeviceCaseDatabase({
						appId: APP_ID,
						restoreScope: { ownerIds: [ACTOR] },
					}),
				),
			).toEqual([spelling, [spelling], []]);
			const cleared = await submit(store, ordinary, [
				envOp({
					uuid: testUuid("clear-device-case-keys"),
					id: "clear_keys",
					action: "update",
					caseType: "patient",
					target: { kind: "session" },
					writes: ["userid", "case-id"].map((property) => ({
						property,
						value: { kind: "term", term: { kind: "literal", value: "" } },
					})),
				}),
			]);
			expect(fields(cleared.caseDatabasePatch)).toEqual(["", [""], [ALICE]]);
		},
	);

	it.each([
		["owner_id", "a-new-owner", "a-new-owner"],
		["userid", 21, "21"],
	] as const)(
		"updates the shared owner slot from a signed opening via %s",
		async (property, answer, expected) => {
			const store = makeStore();
			await seedPatient(store, ALICE, "Alice");
			await sql`update cases set properties = properties || '{"userid":7}'::jsonb where case_id = ${ALICE}`.execute(
				dbHandle.db,
			);
			const cases = await store.readDeviceCaseDatabase({
				appId: APP_ID,
				restoreScope: { ownerIds: [ACTOR] },
			});
			expect(caseRowToFormPreload(cases.rows[0]).get("userid")).toBe("7.0");
			await sql`update cases set properties = properties - 'userid' where case_id = ${ALICE}`.execute(
				dbHandle.db,
			);
			const ordinary = {
				kind: "followup",
				caseType: "patient",
				caseIds: [ALICE],
				selection: { kind: "single", maximum: 1 },
			} as const;
			const value = {
				kind: "term",
				term: { kind: "literal", value: answer },
			} as const;
			const entry = ++receipt;
			const result = await store.applySubmission({
				appId: APP_ID,
				ordinary,
				operations: {
					...ownCaseProgram("followup", ordinary.caseIds, [
						envOp({
							uuid: testUuid("signed-device-owner-write"),
							id: "set_owner",
							action: "update",
							caseType: "patient",
							target: { kind: "session" },
							...(property === "owner_id"
								? { owner: value }
								: { writes: [{ property, value }] }),
						}),
					]),
					openingReads: { cases, currentOwnerIds: [ACTOR] },
				},
				submissionReceipt: {
					entryKey: `followup-touch-${entry}`,
					formUuid: FORM_UUID,
					expectedAppMutationSeq: 0,
					blueprintDigest: "0".repeat(64),
					requestDigest: `followup-touch-request-${entry}`,
				},
			});
			const patch = result.caseDatabasePatch;
			if (patch === undefined)
				throw new Error("The follow-up did not carry its owner.");
			const [row] = patch.rows;
			expect(row.owner_id).toBe(expected);
			const node = caseDatabaseXPathInstance(patch, [PATIENT])
				.root()
				.children("casedb")[0]
				.children("case")[0];
			expect(node.attributes("owner_id")[0].value()).toBe(expected);
			expect(node.children("userid")[0].value()).toBe(expected);
			const persisted = await (dbHandle.db as Kysely<Database>)
				.selectFrom("cases")
				.select(["owner_id", "properties"])
				.where("case_id", "=", ALICE)
				.executeTakeFirstOrThrow();
			expect(persisted.owner_id).toBe(
				property === "owner_id" ? expected : ACTOR,
			);
			if (property === "userid")
				expect(persisted.properties).toMatchObject({ userid: expected });
		},
	);

	it.each([
		["string", "007", "7", "007"],
		["string", "blue", "7", "blue"],
		["string", "1.0E7", "7", "1.0E7"],
		["string", "1234567890123457", "7", "1234567890123457"],
		["number", "7", "007", "007"],
		["number", "9", "007", "9"],
	] as const)(
		"saves a bound %s answer %j over retained %j through the change guard",
		async (held, answer, original, expected) => {
			const store = makeStore();
			await seedPatient(store, ALICE, "Alice");
			await sql`update cases set properties = properties || ${JSON.stringify({ userid: original, weight: answer })}::jsonb where app_id = ${APP_ID} and case_id = ${ALICE}`.execute(
				dbHandle.db,
			);
			const question = testUuid("held-numeric-answer");
			const answerValue = term(formField(question));
			await store.applySubmission({
				appId: APP_ID,
				submissionReceipt: submissionReceipt(++receipt),
				ordinary: {
					kind: "followup",
					caseType: "patient",
					caseIds: [ALICE],
					selection: { kind: "single", maximum: 1 },
				},
				operations: {
					...ownCaseProgram(
						"followup",
						[ALICE],
						[
							envOp({
								uuid: testUuid("save-held-copy"),
								id: "save_held_copy",
								action: "update",
								caseType: "patient",
								target: { kind: "session" },
								writes: [
									{
										property: "userid",
										value: answerValue,
										onlyIfChanged: true,
									},
									{
										property: "notes",
										condition: eq(answerValue, term(prop("patient", "userid"))),
										value: term(literal("Same answer")),
									},
									{
										property: "numeric_cast",
										value: coalesce(
											{ kind: "double", value: answerValue },
											term(literal(-1)),
										),
									},
									{
										property: "numeric_remainder",
										value: coalesce(
											{
												kind: "arith",
												op: "mod",
												left: answerValue,
												right: term(literal(2)),
											},
											term(literal(-1)),
										),
									},
								],
							}),
						],
					),
					formFieldTypes: new Map([[question, "decimal"]]),
					formFieldHeld: new Map([[question, held]]),
					scopes: [
						{
							iterations: [
								{
									formFields: new Map([[question, answer]]),
									// This change has no untyped-answer mark. Only the
									// declared class can govern its comparison.
									untypedAnswerClasses: new Map([
										[question, held === "number" ? "string" : "number"],
									]),
								},
							],
						},
					],
				},
			});
			const restored = await store.readDeviceCaseDatabase({
				appId: APP_ID,
				restoreScope: { ownerIds: [ACTOR] },
			});
			expect(restored.rows[0]?.properties).toEqual({
				notes: held === "number" && answer === "7" ? "Same answer" : "original",
				weight: answer,
				userid: expected,
				numeric_cast: /^\d+$/.test(answer) ? String(Number(answer)) : "-1",
				numeric_remainder: /^\d+$/.test(answer)
					? String(Number(answer) % 2)
					: "-1",
			});
		},
	);

	it.each([
		["string", "2024-02-29", "2024-02-29"],
		["number", "4", "1970-01-05"],
	] as const)(
		"converts a calculated %s by its actual value class",
		async (held, answer, day) => {
			const store = makeStore();
			await seedPatient(store, ALICE, "Alice");
			const question = testUuid("bound-date-calculation");
			const operation = envOp({
				uuid: testUuid("write-bound-day"),
				id: "write_day",
				action: "update",
				caseType: "patient",
				target: { kind: "session" },
				writes: [
					{ property: "notes", value: dateCoerce(term(formField(question))) },
				],
			});
			await store.applySubmission({
				appId: APP_ID,
				submissionReceipt: submissionReceipt(++receipt),
				ordinary: {
					kind: "followup",
					caseType: "patient",
					caseIds: [ALICE],
					selection: { kind: "single", maximum: 1 },
				},
				operations: {
					...ownCaseProgram("followup", [ALICE], [operation]),
					formFieldTypes: new Map([[question, "decimal"]]),
					formFieldHeld: new Map([[question, held]]),
					scopes: [
						{ iterations: [{ formFields: new Map([[question, answer]]) }] },
					],
				},
			});
			const [row] = await store.query({
				appId: APP_ID,
				caseType: "patient",
				reading: SEARCH_READING,
			});
			expect(row.properties.notes).toBe(day);
		},
	);

	it.each([
		[7, true, "7.0"],
		[10_000_000, true, "1.0E7"],
		["007", true, "007"],
		["blue", true, "blue"],
		["", true, "21"],
		["007", false, "21"],
	] as const)(
		"restores the text of a copied decimal leaf (stored %j, copy %j)",
		async (stored, copy, expected) => {
			const store = makeStore();
			await seedPatient(store, ALICE, "Alice");
			await sql`update cases set properties = properties || ${JSON.stringify({ weight: stored })}::jsonb where app_id = ${APP_ID} and case_id = ${ALICE}`.execute(
				dbHandle.db,
			);
			await submit(
				store,
				{
					kind: "followup",
					caseType: "patient",
					caseIds: [ALICE],
					selection: { kind: "single", maximum: 1 },
				},
				[
					envOp({
						uuid: testUuid("copy-decimal-property"),
						id: "copy_decimal",
						action: "update",
						caseType: "patient",
						target: { kind: "session" },
						writes: ["userid", "notes"].map((property) => ({
							property,
							value: ifExpr(
								eq(literal(copy ? "yes" : "no"), literal("yes")),
								coalesce(term(prop("patient", "weight")), term(literal(21))),
								term(literal(21)),
							),
						})),
					}),
				],
			);
			const restored = await store.readDeviceCaseDatabase({
				appId: APP_ID,
				restoreScope: { ownerIds: [ACTOR] },
			});
			expect(restored.rows[0]?.properties).toEqual({
				notes: expected,
				weight: stored,
				userid: expected,
			});
			const label = concat(
				term(literal("ID ")),
				coalesce(term(prop("patient", "userid")), term(literal("unknown"))),
			);
			const recoveredValue = coalesce(
				{ kind: "double", value: term(prop("patient", "missing_weight")) },
				term(prop("patient", "userid")),
			);
			const dose = concat(
				term(literal("Dose ")),
				coalesce(term(prop("patient", "weight")), term(literal(0.0001))),
			);
			const displayed = await store.query({
				appId: APP_ID,
				caseType: "patient",
				reading: CASEDB_READING,
				caseTypeSchemas: SCHEMAS,
				calculated: [
					calculatedColumn(
						testUuid("copied-case-value"),
						"Value",
						term(prop("patient", "userid")),
					),
					calculatedColumn(testUuid("calculated-case-label"), "Label", label),
					calculatedColumn(testUuid("calculated-dose"), "Dose", dose),
					calculatedColumn(
						testUuid("case-nan-fallback"),
						"Recovered value",
						recoveredValue,
					),
				],
			});
			expect(displayed[0]?.calculated).toEqual({
				[testUuid("copied-case-value")]: expected,
				[testUuid("calculated-case-label")]: `ID ${expected}`,
				[testUuid("case-nan-fallback")]: expected,
				[testUuid("calculated-dose")]:
					`Dose ${stored === "" ? "1.0E-4" : stored === 7 ? "7.0" : stored === 10_000_000 ? "1.0E7" : stored}`,
			});
			expect(caseRowToFormPreload(restored.rows[0]).get("userid")).toBe(
				expected,
			);
			for (const reading of [CASEDB_READING, SEARCH_READING]) {
				const matches = await store.query({
					appId: APP_ID,
					caseType: "patient",
					reading,
					caseTypeSchemas: SCHEMAS,
					predicate: gt(prop("patient", "userid"), literal(0)),
				});
				expect(matches.map((row) => row.case_id)).toEqual(
					expected === "blue" ||
						(reading === CASEDB_READING && expected === "1.0E7")
						? []
						: [ALICE],
				);
			}
			const fallback = coalesce(
				term(prop("patient", "weight")),
				term(literal(21)),
			);
			const reused = await store.query({
				appId: APP_ID,
				caseType: "patient",
				reading: CASEDB_READING,
				caseTypeSchemas: SCHEMAS,
				predicate: gt(fallback, literal(0)),
			});
			expect(reused.map((row) => row.case_id)).toEqual(
				stored === "blue" || stored === 10_000_000 ? [] : [ALICE],
			);
			const blank = await store.query({
				appId: APP_ID,
				caseType: "patient",
				reading: CASEDB_READING,
				caseTypeSchemas: SCHEMAS,
				predicate: isBlank(fallback),
			});
			expect(blank.map((row) => row.case_id)).toEqual([]);
			const retained = await store.query({
				appId: APP_ID,
				caseType: "patient",
				reading: CASEDB_READING,
				caseTypeSchemas: SCHEMAS,
				predicate: gt(prop("patient", "weight"), literal(0)),
			});
			expect(retained.map((row) => row.case_id)).toEqual(
				stored === "" || stored === "blue" || stored === 10_000_000
					? []
					: [ALICE],
			);
			const selectedBranch = ifExpr(
				eq(literal("read"), literal("read")),
				term(prop("patient", "weight")),
				term(literal(7)),
			);
			const resultComparison = calculatedColumn(
				testUuid("result-case-leaves"),
				"Compared values",
				ifExpr(
					eq(selectedBranch, term(prop("patient", "userid"))),
					term(literal("Same")),
					term(literal("Different")),
				),
			);
			const results = await store.query({
				appId: APP_ID,
				caseType: "patient",
				reading: SEARCH_READING,
				caseTypeSchemas: SCHEMAS,
				calculated: [resultComparison],
			});
			expect(caseRowDisplayValue(results[0], "weight", "results")).toBe(
				stored === 7 ? "7.0" : stored === 10_000_000 ? "1.0E7" : stored,
			);
			expect(results[0]?.calculated?.[resultComparison.uuid]).toBe(
				copy && stored !== "" ? "Same" : "Different",
			);
			for (const [other, matches] of [
				[term(prop("patient", "userid")), copy && stored !== ""],
				[term(literal(7)), stored === 7 || stored === "007"],
				[term(literal("7")), false],
			] as const) {
				const cases = await store.query({
					appId: APP_ID,
					caseType: "patient",
					reading: CASEDB_READING,
					caseTypeSchemas: SCHEMAS,
					predicate: eq(selectedBranch, other),
				});
				expect(cases.map((row) => row.case_id)).toEqual(matches ? [ALICE] : []);
			}
			await submit(
				store,
				{
					kind: "followup",
					caseType: "patient",
					caseIds: [ALICE],
					selection: { kind: "single", maximum: 1 },
				},
				[
					envOp({
						uuid: testUuid("retype-with-copied-decimal"),
						id: "retype_decimal",
						action: "update",
						caseType: "patient",
						target: { kind: "session" },
						retype: "visit",
						writes: [
							{ property: "notes", value: term(literal("Changed type")) },
						],
					}),
				],
			);
			const retyped = await store.query({
				appId: APP_ID,
				caseType: "visit",
				reading: SEARCH_READING,
			});
			expect(retyped).toEqual([
				expect.objectContaining({
					case_id: ALICE,
					properties: {
						notes: "Changed type",
						weight: stored,
						userid: expected,
					},
				}),
			]);
		},
	);

	it.each([
		["weight", "007", "replacement", 7, 8],
		["weight", "007", "replacement", 5, "7"],
		["external_id", "7", "replacement", 7, 8],
		["external_id", "007", "7", 7, 8],
	] as const)(
		"checks a decimal answer against the node emitted for %s (opening external ID %s)",
		async (property, openingId, finalId, openingWeight, finalWeight) => {
			const store = makeStore();
			await seedPatient(store, ALICE, "Alice");
			const db = dbHandle.db as Kysely<Database>;
			const save = (value: number, externalId: string) =>
				sql`UPDATE cases
			SET properties = properties || jsonb_build_object('weight', ${value}::float8),
				external_id = ${externalId}
			WHERE app_id = ${APP_ID} AND case_id = ${ALICE}`.execute(db);
			await save(openingWeight, openingId);
			const cases = await store.readDeviceCaseDatabase({
				appId: APP_ID,
				restoreScope: { ownerIds: [ACTOR] },
			});
			await save(8, "replacement");
			const declared = {
				kind: "followup",
				caseType: "patient",
				caseIds: [ALICE],
				selection: { kind: "single", maximum: 1 },
			} as const;
			const weight = testUuid("retained-decimal-answer");
			const coreProgram = ownCaseProgram("followup", [ALICE]);
			await store.applySubmission({
				appId: APP_ID,
				ordinary: declared,
				operations: {
					...coreProgram,
					operations: [
						envOp({
							uuid: OWN_UUID,
							id: "patient",
							action: "own",
							writes: [
								{
									property,
									value: {
										kind: "term",
										term: { kind: "field", uuid: weight },
									},
									onlyIfChanged: true,
								},
							],
						}),
					],
					openingReads: { currentOwnerIds: [ACTOR], cases },
					formFieldHeld: new Map([[weight, "number"]]),
					formFieldTypes: new Map([[weight, "decimal"]]),
					scopes: [{ iterations: [{ formFields: new Map([[weight, "7"]]) }] }],
				},
				submissionReceipt: {
					entryKey: "unchanged-decimal",
					formUuid: FORM_UUID,
					expectedAppMutationSeq: 0,
					blueprintDigest: "0".repeat(64),
					requestDigest: "unchanged-decimal-request",
				},
			});
			const row = await db
				.selectFrom("cases")
				.select(["properties", "external_id"])
				.where("case_id", "=", ALICE)
				.executeTakeFirstOrThrow();
			expect(row.properties.weight).toBe(finalWeight);
			const next = await store.readDeviceCaseDatabase({
				appId: APP_ID,
				restoreScope: { ownerIds: [ACTOR] },
			});
			expect(caseRowToFormPreload(next.rows[0]).get("weight")).toBe(
				typeof finalWeight === "string" ? finalWeight : "8.0",
			);
			expect(row.external_id).toBe(finalId);
		},
	);

	it("moves its case's modified_on when its only writes are child cases", async () => {
		const store = makeStore();
		await seedPatient(store, ALICE, "Alice");

		await submit(
			store,
			{
				kind: "followup",
				caseIds: [ALICE],
				selection: { kind: "single", maximum: 1 },
				caseType: "patient",
			},
			[
				envOp({
					uuid: testUuid("0000bbbb-0000-4000-8000-00000000b0b0"),
					id: "visit",
					action: "create",
					caseType: "visit",
					target: { kind: "new" },
					name: { kind: "term", term: { kind: "literal", value: "Visit" } },
					writes: [
						{
							property: "notes",
							value: { kind: "term", term: { kind: "literal", value: "x" } },
						},
					],
				}),
			],
		);

		expect((await modifiedOn(store, ALICE))?.getTime()).toBeGreaterThan(
			BEFORE.getTime(),
		);
	});

	it("leaves every case of a several-case submission as it was", async () => {
		const store = makeStore();
		await seedPatient(store, ALICE, "Alice");
		await seedPatient(store, BOB, "Bob");

		await submit(store, {
			kind: "followup",
			caseIds: [ALICE, BOB],
			selection: { kind: "multiple", maximum: 2 },
			caseType: "patient",
		});

		expect(await modifiedOn(store, ALICE)).toEqual(BEFORE);
		expect(await modifiedOn(store, BOB)).toEqual(BEFORE);
	});
});
