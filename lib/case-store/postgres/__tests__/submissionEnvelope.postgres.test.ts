// lib/case-store/postgres/__tests__/submissionEnvelope.postgres.test.ts
//
// Integration suite for `CaseStore.applySubmission`'s advanced
// case-operation program — the atomic submission envelope. Runs
// against per-test Postgres databases (the store's transaction-using
// methods reject the harness's outer BEGIN/ROLLBACK fixture).
//
// Every case change a form makes is an operation of its program, the form's
// own case first. This file owns the program's execution: the own case's
// lifecycle under the form's open and close conditions, writes through an
// index and writes saved only when changed, the worker's record, selected-case
// fan-out, in-transaction expression evaluation against the pre-submission
// snapshot, identity allocation (including the pinned TS↔XPath authored-id
// vector and the ids an entry's session minted), server-side target
// reauthorization, the resolved rolling-type proof, text-facet preparation,
// the wirePortable retype subset, identifier-keyed link CRUD with authored
// relationships, and whole-envelope rollback.

import { produce } from "immer";
import { Kysely, PostgresDialect, type PostgresPool, sql } from "kysely";
import { Client, Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { restoredCaseValue } from "@/lib/case-store/restoredCaseValue";
import {
	type CaseOperation,
	type CaseOperationWrite,
	type CaseType,
	calculatedColumn,
	type OrganizationLevel,
	type OwnCaseOperation,
	type TargetedCaseOperation,
	USERCASE_CASE_TYPE,
	type Uuid,
} from "@/lib/domain";
import { authoredCaseIdPrefix } from "@/lib/domain/caseOperationIdentity";
import { entryDatumCaseId } from "@/lib/domain/entryCaseIdentity";
import {
	actingUser,
	arith,
	coalesce,
	concat,
	dateCoerce,
	dateLiteral,
	datetimeLiteral,
	double,
	eq,
	fixedLocation,
	formatDate,
	formField,
	idOf,
	ifExpr,
	isBlank,
	literal,
	lt,
	matchAll,
	matchNone,
	ownerLocationAtLevel,
	prop,
	switchCase,
	switchExpr,
	term,
	unowned,
	valueList,
} from "@/lib/domain/expression";
import {
	CASEDB_READING,
	SEARCH_READING,
} from "@/lib/domain/expression/temporalType";
import type { Expression as DomainExpression } from "@/lib/domain/expression/types";
import { proseText } from "@/lib/domain/prose";
import { buildSimpleBlueprint } from "../../__tests__/fixtures/simpleBlueprint";
import {
	CaptureSubmissionRejectedError,
	CasePropertiesValidationError,
	SubmissionRejectedError,
	ViewerTimeZoneUnreadableError,
} from "../../errors";
import { HeuristicCaseGenerator } from "../../sample/heuristic";
import {
	buildIsolatedDb,
	setupPerTestDatabase,
} from "../../sql/__tests__/perTestDatabase";
import type { Database } from "../../sql/database";
import { buildCaseTypeMap } from "../../store";
import type {
	ApplySubmissionArgs,
	CaseOperationProgram,
	EnvelopeCaseOperation,
	OpeningReadSet,
	OwnCaseProgram,
	SubmissionReceiptClaim,
} from "../../submission";
import { PostgresCaseStore } from "../store";

// ---------------------------------------------------------------
// Per-test database + store construction
// ---------------------------------------------------------------

// App/schema/index preconditions are built once using the production store,
// then cloned per scenario. Submission effects still use real COMMIT/ROLLBACK.
const dbHandle = setupPerTestDatabase({
	schema: "migrated",
	databaseNamePrefix: "envelope_test_",
	prepareTemplate: async (db) => {
		await sql`
		INSERT INTO apps (id, owner, project_id, app_name, app_name_lower)
		VALUES
			(${APP_ID}, ${ACTOR}, ${PROJECT_A}, 'Envelope app', 'envelope app'),
			(${FOREIGN_APP_ID}, 'worker-2', ${PROJECT_B},
			 'Foreign envelope app', 'foreign envelope app')
	`.execute(db);
		await seedSchemas(
			makeStore(PROJECT_A, ACTOR, ACTOR, db as Kysely<Database>),
		);
	},
});

// `test-app` + the fixed form/operation uuids below reproduce the
// EXACT namespace tuple the domain identity suite pins, so the stored
// id can be asserted against the same literal UUIDv5 vector the XForm
// calculate implements.
const APP_ID = "test-app";
const FOREIGN_APP_ID = "test-app-foreign";
const PROJECT_A = "project-a";
const PROJECT_B = "project-b";
const ACTOR = "worker-1";
const FORM_UUID = testUuid("66666666-6666-4666-8666-666666666666");
const VECTOR_OP_UUID = testUuid("44444444-4444-4444-8444-444444444444");
const PINNED_VECTOR_PREFIX =
	"nova-case-v1:9ac52723-445f-54a7-8c1b-7e90c985637b:";

const OP_A = testUuid("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
const OP_B = testUuid("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
const OP_C = testUuid("cccccccc-cccc-4ccc-8ccc-cccccccccccc");
const REPEAT_UUID = testUuid("99999999-9999-4999-8999-999999999999");
const KEY_FIELD = testUuid("11111111-1111-4111-8111-111111111111");
const FLAG_FIELD = testUuid("22222222-2222-4222-8222-222222222222");
const MEDS_FIELD = testUuid("33333333-3333-4333-8333-333333333333");

const SESSION_CASE_ID = "00000000-0000-7000-8000-00000000aaaa";
const SECOND_SESSION_CASE_ID = "00000000-0000-7000-8000-00000000bbbb";
const THIRD_SESSION_CASE_ID = "00000000-0000-7000-8000-00000000cccc";

const PATIENT: CaseType = {
	name: "patient",
	properties: [
		{ name: "notes", label: proseText("Notes"), data_type: "text" },
		{ name: "copy", label: proseText("Copy"), data_type: "text" },
		{ name: "age", label: proseText("Age"), data_type: "int" },
		{ name: "prior_age", label: proseText("Prior age"), data_type: "int" },
		{ name: "weight", label: proseText("Weight"), data_type: "decimal" },
		{ name: "userid", label: proseText("User ID"), data_type: "text" },
		{ name: "meds", label: proseText("Meds"), data_type: "multi_select" },
		{ name: "seen_at", label: proseText("Seen at"), data_type: "datetime" },
		{ name: "seen_on", label: proseText("Seen on"), data_type: "date" },
		{ name: "hq_user_id", label: proseText("Worker ID"), data_type: "text" },
	],
};
// Every patient value has the same JSON representation here, including the
// date widened to text. The promoted case can also hold a severity.
const PATIENT_V2: CaseType = {
	name: "patient_v2",
	properties: [
		...PATIENT.properties.map((property) =>
			property.name === "seen_on"
				? { ...property, data_type: "text" as const }
				: property,
		),
		{ name: "severity", label: proseText("Severity"), data_type: "text" },
	],
};
const VISIT: CaseType = {
	name: "visit",
	properties: [
		{ name: "outcome", label: proseText("Outcome"), data_type: "text" },
	],
};
// A retained age can survive a move to this type, which only declares notes.
const NARROW: CaseType = {
	name: "narrow",
	properties: [{ name: "notes", label: proseText("Notes"), data_type: "text" }],
};

const SCORED: CaseType = {
	name: "scored",
	properties: PATIENT.properties.map((property) => {
		if (property.name === "notes") return { ...property, data_type: "int" };
		if (property.name === "copy") return { ...property, data_type: "decimal" };
		return property;
	}),
};
const CHOSEN: CaseType = {
	name: "chosen",
	properties: PATIENT.properties.map((property) =>
		property.name === "notes"
			? { ...property, data_type: "single_select" }
			: property,
	),
};
// One record type in three declarations: `score` and `kept` as a whole
// number, a decimal and text, `reading` as a decimal, a whole number and text.
const tally = (
	name: string,
	score: "int" | "decimal" | "text",
	reading: "int" | "decimal" | "text",
): CaseType => ({
	name,
	properties: [
		{ name: "score", label: proseText("Score"), data_type: score },
		{ name: "kept", label: proseText("Kept"), data_type: score },
		{ name: "reading", label: proseText("Reading"), data_type: reading },
	],
});
const TALLY_INT = tally("tally_int", "int", "decimal");
const TALLY_DECIMAL = tally("tally_decimal", "decimal", "int");
const TALLY_TEXT = tally("tally_text", "text", "text");

const ALL_TYPES = [
	PATIENT,
	PATIENT_V2,
	VISIT,
	NARROW,
	SCORED,
	CHOSEN,
	TALLY_INT,
	TALLY_DECIMAL,
	TALLY_TEXT,
];
const SCHEMAS = buildCaseTypeMap(buildSimpleBlueprint(ALL_TYPES, APP_ID));
let receiptSequence = 0;

function makeStore(
	projectId = PROJECT_A,
	actorUserId = ACTOR,
	ownerId = actorUserId,
	db: Kysely<Database> = dbHandle.db as Kysely<Database>,
) {
	return new PostgresCaseStore({
		projectId,
		actorUserId,
		ownerId,
		db,
		sampleGenerator: new HeuristicCaseGenerator(),
	});
}

type TestSubmissionArgs = Omit<ApplySubmissionArgs, "submissionReceipt"> & {
	readonly submissionReceipt?: SubmissionReceiptClaim;
};

function receiptFor(args: TestSubmissionArgs): SubmissionReceiptClaim {
	if (args.captureIntent !== undefined) {
		return {
			entryKey: args.captureIntent.entryKey,
			formUuid: args.captureIntent.formUuid,
			expectedAppMutationSeq: args.captureIntent.expectedAppMutationSeq,
			blueprintDigest: "0".repeat(64),
			requestDigest: args.captureIntent.requestDigest,
		};
	}
	receiptSequence += 1;
	return {
		entryKey: `submission-envelope-entry-${receiptSequence}`,
		formUuid: args.operations?.formUuid ?? FORM_UUID,
		expectedAppMutationSeq: 0,
		blueprintDigest: "0".repeat(64),
		requestDigest: `submission-envelope-request-${receiptSequence}`,
	};
}

function submit(
	store: PostgresCaseStore,
	args: TestSubmissionArgs,
): Promise<Awaited<ReturnType<PostgresCaseStore["applySubmission"]>>> {
	return store.applySubmission({
		...args,
		submissionReceipt: args.submissionReceipt ?? receiptFor(args),
	});
}

async function seedSchemas(
	store: PostgresCaseStore,
	appId = APP_ID,
): Promise<void> {
	for (const caseType of ALL_TYPES) {
		await store.applySchemaChange({
			appId,
			caseType: caseType.name,
			caseTypeSchemas: SCHEMAS,
		});
	}
}

async function seedSessionPatient(
	store: PostgresCaseStore,
	properties: Record<string, unknown> = { notes: "original" },
): Promise<void> {
	await seedPatient(store, SESSION_CASE_ID, "Alice", properties);
}

async function seedPatient(
	store: PostgresCaseStore,
	caseId: string,
	caseName: string,
	properties: Record<string, unknown> = { notes: "original" },
): Promise<void> {
	await store.insert({
		appId: APP_ID,
		row: {
			case_id: caseId,
			case_type: "patient",
			case_name: caseName,
			status: "open",
			properties: JSON.stringify(properties),
		},
	});
}

// ---------------------------------------------------------------
// Program construction sugar
// ---------------------------------------------------------------

function operation(partial: Partial<TargetedCaseOperation>): CaseOperation {
	return {
		uuid: OP_A,
		id: "op_a",
		action: "update",
		caseType: "patient",
		target: { kind: "session" },
		...partial,
	};
}

const OWN_UUID = testUuid("0000aaaa-0000-4000-8000-00000000a0a0");

/** The form's own case, first in the program: a registration's create or the
 * update of the case a follow-up or close form loaded. */
function ownOp(partial: Partial<OwnCaseOperation> = {}): EnvelopeCaseOperation {
	return envOp({ uuid: OWN_UUID, id: "patient", action: "own", ...partial });
}

/** Writes of literal values, in the order given. */
function literalWrites(
	values: Readonly<Record<string, string | number>>,
): CaseOperationWrite[] {
	return Object.entries(values).map(([property, value]) => ({
		property,
		value: term(literal(value)),
	}));
}

/** A follow-up, close or registration program whose own case is a patient. */
function ownProgram(
	formType: OwnCaseProgram["formType"],
	operations: EnvelopeCaseOperation[],
	opts?: Parameters<typeof rootProgram>[1] & {
		openCondition?: CaseOperationWrite["value"];
		closeCondition?: CaseOperationWrite["value"];
	},
): CaseOperationProgram {
	return {
		...rootProgram(operations, {
			...opts,
			...(formType === "registration" ? { sessionCaseId: null } : {}),
		}),
		ownCase: {
			caseType: "patient",
			formType,
			...(opts?.openCondition === undefined
				? {}
				: { openCondition: opts.openCondition }),
			...(opts?.closeCondition === undefined
				? {}
				: { closeCondition: opts.closeCondition }),
		},
	};
}

function envOp(
	op: CaseOperation,
	extras?: Partial<Omit<EnvelopeCaseOperation, "operation">>,
): EnvelopeCaseOperation {
	return {
		operation: op,
		guardConditions: [],
		expressionSnapshotTypes: { links: new Map() },
		...extras,
	};
}

function rootProgram(
	operations: EnvelopeCaseOperation[],
	opts?: {
		formFields?: ReadonlyArray<[string, string | readonly string[]]>;
		sessionCaseId?: string | null;
		organizationLevels?: Readonly<Record<string, OrganizationLevel>>;
		workerPlaceIds?: readonly string[];
	},
): CaseOperationProgram {
	const sessionCaseId =
		opts?.sessionCaseId === null
			? undefined
			: (opts?.sessionCaseId ?? SESSION_CASE_ID);
	return {
		formUuid: FORM_UUID,
		operations,
		scopes: [
			{
				iterations: [
					{
						formFields: new Map(
							(opts?.formFields ?? []).map(([k, v]) => [testUuid(k), v]),
						),
					},
				],
			},
		],
		...(sessionCaseId === undefined ? {} : { sessionCaseIds: [sessionCaseId] }),
		caseTypeSchemas: SCHEMAS,
		...(opts?.organizationLevels === undefined
			? {}
			: { organizationLevels: opts.organizationLevels }),
		...(opts?.workerPlaceIds === undefined
			? {}
			: { workerPlaceIds: opts.workerPlaceIds }),
	};
}

function followupOrdinary(
	kind: "followup" | "close" = "followup",
): Extract<ApplySubmissionArgs["ordinary"], { kind: "followup" | "close" }> {
	return {
		kind,
		caseIds: [SESSION_CASE_ID],
		selection: { kind: "single", maximum: 1 },
		caseType: "patient",
	};
}

async function rejection(
	promise: Promise<unknown>,
): Promise<SubmissionRejectedError> {
	try {
		await promise;
	} catch (err) {
		if (!(err instanceof SubmissionRejectedError)) throw err;
		return err;
	}
	throw new Error("expected the envelope to reject, but it resolved");
}

async function patientRow(store: PostgresCaseStore, caseId: string) {
	const rows = await store.query({
		reading: SEARCH_READING,
		appId: APP_ID,
		caseType: "patient",
		includeHeld: true,
	});
	return rows.find((row) => row.case_id === caseId);
}

// ---------------------------------------------------------------
// Authored identity — the pinned TS↔XPath vector via the executor
// ---------------------------------------------------------------

describe("authored create identity", () => {
	it.each([
		{ name: "no prior case" },
		{ name: "the same type", existingType: "patient" },
		{ name: "another type", existingType: "patient_v2" },
		{ name: "one legacy ID", existingType: "patient_v2", legacy: true },
		{
			name: "conflicting old and new IDs",
			existingType: "patient",
			conflict: true,
		},
	])(
		"merges separate imported keyed blocks with $name",
		async ({ existingType, legacy, conflict }) => {
			const store = makeStore();
			const prefix = "nova-case-v1:6a2a4ff6-d872-5db2-ad07-aa04dcf38390:";
			const legacyScopes = [OP_A, OP_B].map((operationUuid) => ({
				formUuid: FORM_UUID,
				operationUuid,
				caseType: "patient",
			}));
			const canonical = `${authoredCaseIdPrefix({
				appId: APP_ID,
				formUuid: FORM_UUID,
				operationUuid: OP_A,
				caseType: "patient",
				retainedPrefix: prefix,
			})}one`;
			const earlier = `${authoredCaseIdPrefix({
				appId: APP_ID,
				formUuid: FORM_UUID,
				operationUuid: OP_B,
				caseType: "patient",
			})}one`;
			const expected = legacy ? earlier : canonical;
			if (existingType) {
				for (const id of conflict ? [expected, earlier] : [expected]) {
					await store.insert({
						appId: APP_ID,
						row: {
							case_id: id,
							case_type: existingType,
							case_name: "Earlier name",
							status: "closed",
							properties: { notes: "Saved earlier" },
						},
					});
				}
			}
			const creates = ([OP_A, OP_B] as const).map((uuid, index) =>
				envOp(
					operation({
						uuid,
						id: `restore_${index}`,
						action: "create",
						caseType: "patient",
						target: { kind: "new", idFrom: KEY_FIELD },
						name: term(
							literal(
								index === 0 ? "First block" : "Same case from the next block",
							),
						),
						placement: {
							kind: "save-to-case",
							path: [`restore_${index}`],
							keyedCaseOrigin: { caseType: "patient", prefix, legacyScopes },
						},
					}),
				),
			);
			const save = submit(store, {
				appId: APP_ID,
				ordinary: { kind: "none" },
				operations: rootProgram(creates, {
					formFields: [[KEY_FIELD, "one"]],
					sessionCaseId: null,
				}),
			});
			if (conflict) {
				const error = await rejection(save);
				expect(error.rejection).toMatchObject({
					kind: "authored-key-conflict",
				});
				const kept = await store.query({
					appId: APP_ID,
					caseType: "patient",
					reading: SEARCH_READING,
					includeHeld: true,
				});
				expect(
					kept.map(({ case_id, case_name }) => [case_id, case_name]).sort(),
				).toEqual(
					[
						[canonical, "Earlier name"],
						[earlier, "Earlier name"],
					].sort(),
				);
				return;
			}
			await save;
			const cases = await store.query({
				appId: APP_ID,
				caseType: "patient",
				reading: SEARCH_READING,
				includeHeld: true,
			});
			expect(cases).toHaveLength(1);
			expect(cases[0]).toMatchObject({
				case_id: expected,
				case_name: "Same case from the next block",
				status: existingType ? "closed" : "open",
				properties: existingType ? { notes: "Saved earlier" } : {},
			});
			const earlierTypes = await store.query({
				appId: APP_ID,
				caseType: "patient_v2",
				reading: SEARCH_READING,
				includeHeld: true,
			});
			expect(earlierTypes).toHaveLength(0);
		},
	);
	it.each([
		{ flag: "yes", name: "  Renamed by worker  " },
		{ flag: "no", name: "Original name" },
	])(
		"saves a conditional rename and an unconditional second owner with flag $flag",
		async ({ flag, name }) => {
			const store = makeStore();
			const create = envOp(
				operation({
					action: "create",
					target: { kind: "new" },
					name: term(literal("Original name")),
					owner: term(literal("team-1")),
					rename: term(formField(KEY_FIELD)),
					renameCondition: eq(formField(FLAG_FIELD), literal("yes")),
					ownerAfterCreate: {
						value: term(literal("team-2")),
						nativeUpdate: { position: 1, raw: true },
					},
					writes: [{ property: "notes", value: term(formField(FLAG_FIELD)) }],
					placement: {
						kind: "save-to-case",
						path: ["record_change"],
						rawRename: true,
						noRenameGuard: true,
					},
				}),
			);
			const saved = await submit(store, {
				appId: APP_ID,
				ordinary: { kind: "none" },
				operations: rootProgram([create], {
					formFields: [
						[FLAG_FIELD, flag],
						...(flag === "yes"
							? [[KEY_FIELD, name] satisfies [string, string]]
							: []),
					],
					sessionCaseId: null,
				}),
			});
			expect(saved.operations).toHaveLength(1);
			expect(await patientRow(store, saved.operations[0].caseId)).toMatchObject(
				{
					case_name: name,
					owner_id: "team-2",
					properties: { notes: flag },
				},
			);
		},
	);

	it.each([
		["text", "external-123", "external-123"],
		["int", "-021", "-21"],
	] as const)(
		"derives the pinned nova-case-v1 %s id from %s",
		async (type, input, expected) => {
			const store = makeStore();

			await submit(store, {
				appId: APP_ID,
				ordinary: { kind: "none" },
				operations: {
					...rootProgram(
						[
							envOp(
								operation({
									uuid: VECTOR_OP_UUID,
									id: "make_visit",
									action: "create",
									caseType: "visit",
									target: { kind: "new", idFrom: KEY_FIELD },
									name: term(literal("Visit A")),
								}),
							),
						],
						{
							formFields: [[KEY_FIELD, input]],
							sessionCaseId: null,
						},
					),
					formFieldTypes: new Map([[KEY_FIELD, type]]),
				},
			});

			// The exact literal the domain identity suite and the XForm
			// calculate pin — the executor implements the same versioned
			// derivation, not a lookalike.
			const visits = await store.query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "visit",
			});
			expect(visits).toHaveLength(1);
			expect(visits[0]?.case_id).toBe(`${PINNED_VECTOR_PREFIX}${expected}`);
			expect(visits[0]?.case_name).toBe("Visit A");
			expect(visits[0]?.owner_id).toBe(ACTOR);
			expect(visits[0]?.status).toBe("open");
		},
	);

	it("merges repeated creates using the Core spelling of one outer whole number", async () => {
		const store = makeStore();
		const operationProgram = [
			envOp(
				operation({
					uuid: VECTOR_OP_UUID,
					id: "make_visit",
					action: "create",
					caseType: "visit",
					target: { kind: "new", idFrom: KEY_FIELD, shareKeyAcrossRows: true },
					name: term(formField(MEDS_FIELD)),
					forEach: { repeat: REPEAT_UUID },
				}),
			),
		];
		for (const key of ["0", "+000", "-7"]) {
			await submit(store, {
				appId: APP_ID,
				ordinary: { kind: "none" },
				operations: {
					formUuid: FORM_UUID,
					operations: operationProgram,
					formFieldTypes: new Map([[KEY_FIELD, "int"]]),
					caseTypeSchemas: SCHEMAS,
					scopes: [
						{ iterations: [{ formFields: new Map([[KEY_FIELD, key]]) }] },
						{
							repeat: REPEAT_UUID,
							iterations: [
								{ formFields: new Map([[MEDS_FIELD, "First row"]]) },
								{ formFields: new Map([[MEDS_FIELD, "Second row"]]) },
							],
						},
					],
				},
			});
		}
		const visits = await store.query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "visit",
		});
		expect(
			visits.map(({ case_id, case_name }) => [case_id, case_name]).sort(),
		).toEqual([
			[`${PINNED_VECTOR_PREFIX}-7`, "Second row"],
			[`${PINNED_VECTOR_PREFIX}0`, "Second row"],
		]);
	});

	it("keeps an existing case closed when a keyed repeat creates it again", async () => {
		const store = makeStore();
		const caseId = `${PINNED_VECTOR_PREFIX}shared`;
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: caseId,
				case_type: "visit",
				case_name: "Earlier name",
				status: "open",
				properties: "{}",
			},
		});
		const close = operation({
			uuid: OP_A,
			id: "shut",
			action: "close",
			caseType: "visit",
			target: { kind: "expression", expr: term(formField(FLAG_FIELD)) },
		});
		const renameFromRepeat = operation({
			uuid: VECTOR_OP_UUID,
			id: "make_visit",
			action: "create",
			caseType: "visit",
			target: { kind: "new", idFrom: KEY_FIELD },
			name: term(formField(MEDS_FIELD)),
			forEach: { repeat: REPEAT_UUID },
		});
		const result = await submit(store, {
			appId: APP_ID,
			ordinary: { kind: "none" },
			operations: {
				formUuid: FORM_UUID,
				operations: [envOp(close), envOp(renameFromRepeat)],
				caseTypeSchemas: SCHEMAS,
				scopes: [
					{ iterations: [{ formFields: new Map([[FLAG_FIELD, caseId]]) }] },
					{
						repeat: REPEAT_UUID,
						iterations: [
							{
								formFields: new Map([
									[KEY_FIELD, "shared"],
									[MEDS_FIELD, "First row"],
								]),
							},
							{
								formFields: new Map([
									[KEY_FIELD, "shared"],
									[MEDS_FIELD, "Last row"],
								]),
							},
						],
					},
				],
			},
		});
		expect(result.operations.map(({ caseId: id }) => id)).toEqual([
			caseId,
			caseId,
			caseId,
		]);
		const cases = await store.query({
			appId: APP_ID,
			reading: SEARCH_READING,
			caseType: "visit",
			includeHeld: true,
		});
		expect(cases).toEqual([
			expect.objectContaining({
				case_id: caseId,
				case_name: "Last row",
				status: "closed",
			}),
		]);
	});

	it("rejects a blank authored key without committing effects", async () => {
		const store = makeStore();

		const err = await rejection(
			submit(store, {
				appId: APP_ID,
				ordinary: { kind: "none" },
				operations: rootProgram(
					[
						envOp(
							operation({
								uuid: VECTOR_OP_UUID,
								action: "create",
								caseType: "visit",
								target: { kind: "new", idFrom: KEY_FIELD },
								name: term(literal("Visit A")),
							}),
						),
					],
					{ formFields: [[KEY_FIELD, ""]], sessionCaseId: null },
				),
			}),
		);
		expect(err.rejection).toMatchObject({
			kind: "authored-key",
			reason: "blank",
			operationUuid: VECTOR_OP_UUID,
		});
		expect(
			await store.query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "visit",
			}),
		).toHaveLength(0);
	});

	it("rejects an over-205-unit authored key without committing effects", async () => {
		const store = makeStore();

		const err = await rejection(
			submit(store, {
				appId: APP_ID,
				ordinary: { kind: "none" },
				operations: rootProgram(
					[
						envOp(
							operation({
								uuid: VECTOR_OP_UUID,
								action: "create",
								caseType: "visit",
								target: { kind: "new", idFrom: KEY_FIELD },
								name: term(literal("Visit A")),
							}),
						),
					],
					{
						formFields: [[KEY_FIELD, "x".repeat(206)]],
						sessionCaseId: null,
					},
				),
			}),
		);
		expect(err.rejection).toMatchObject({
			kind: "authored-key",
			reason: "too-long",
			maxKeyLength: 205,
		});
		expect(
			await store.query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "visit",
			}),
		).toHaveLength(0);
	});

	it("merges a duplicate authored id onto the existing row (create-of-existing)", async () => {
		const store = makeStore();
		const submitExisting = (name: string, notes: string) =>
			submit(store, {
				appId: APP_ID,
				ordinary: { kind: "none" },
				operations: rootProgram(
					[
						envOp(
							operation({
								uuid: VECTOR_OP_UUID,
								action: "create",
								caseType: "visit",
								target: { kind: "new", idFrom: KEY_FIELD },
								name: term(literal(name)),
								writes: [
									{ property: "outcome", value: term(literal(notes)) },
									{
										property: "external_id",
										value: term(literal(`external-${name}`)),
									},
								],
							}),
						),
					],
					{ formFields: [[KEY_FIELD, "repeat-key"]], sessionCaseId: null },
				),
			});

		await submitExisting("First", "started");
		await submitExisting("Second", "finished");

		// One row, the retry's facets applied over it — the same merge
		// Core and HQ perform for a create naming a known id.
		const visits = await store.query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "visit",
		});
		expect(visits).toHaveLength(1);
		expect(visits[0]?.case_id).toBe(`${PINNED_VECTOR_PREFIX}repeat-key`);
		expect(visits[0]?.case_name).toBe("Second");
		expect(visits[0]?.external_id).toBe("external-Second");
		expect(visits[0]?.properties).toMatchObject({ outcome: "finished" });
		expect(visits[0]?.properties).not.toHaveProperty("external_id");
	});

	it("creates a distinct device record when the server already has a newly shared keyed case", async () => {
		const store = makeStore();
		await seedSessionPatient(store);
		const cases = await store.readDeviceCaseDatabase({
			appId: APP_ID,
			restoreScope: { ownerIds: [ACTOR] },
		});
		const caseId = `${PINNED_VECTOR_PREFIX}parallel-key`;
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: caseId,
				case_type: "visit",
				case_name: "Other worker's visit",
				parent_case_id: SESSION_CASE_ID,
				status: "open",
				external_id: "other-external",
				properties: JSON.stringify({ outcome: "First worker's answer" }),
			},
		});
		const result = await submit(store, {
			appId: APP_ID,
			ordinary: { kind: "none" },
			operations: {
				...rootProgram(
					[
						envOp(
							operation({
								uuid: VECTOR_OP_UUID,
								action: "create",
								caseType: "visit",
								target: { kind: "new", idFrom: KEY_FIELD },
								name: term(literal("My second visit")),
							}),
						),
					],
					{ formFields: [[KEY_FIELD, "parallel-key"]], sessionCaseId: null },
				),
				openingReads: { cases, currentOwnerIds: [ACTOR] },
			},
		});
		const projected = result.caseDatabasePatch;
		expect(projected?.rows).toEqual([
			expect.objectContaining({
				case_id: caseId,
				case_name: "My second visit",
				status: "open",
				external_id: null,
				parent_case_id: null,
				properties: {},
				deviceLocalOpenedOn: true,
				deviceLocalModifiedOn: true,
			}),
		]);
		expect(projected?.indices).toEqual([]);
		const [stored] = await store.query({
			appId: APP_ID,
			reading: SEARCH_READING,
			caseType: "visit",
			caseIds: [caseId],
		});
		expect(stored).toMatchObject({
			case_name: "My second visit",
			parent_case_id: SESSION_CASE_ID,
			external_id: "other-external",
			properties: { outcome: "First worker's answer" },
		});
	});

	it("carries a non-UUID authored id through update, link, and close", async () => {
		const store = makeStore();
		await seedSessionPatient(store);
		const authoredId = `${PINNED_VECTOR_PREFIX}url unsafe/&?id`;

		await submit(store, {
			appId: APP_ID,
			ordinary: { kind: "none" },
			operations: rootProgram(
				[
					envOp(
						operation({
							uuid: VECTOR_OP_UUID,
							action: "create",
							caseType: "visit",
							target: { kind: "new", idFrom: KEY_FIELD },
							name: term(literal("Visit A")),
						}),
					),
				],
				{ formFields: [[KEY_FIELD, "url unsafe/&?id"]], sessionCaseId: null },
			),
		});

		// A later submission updates, links, and closes the authored-id
		// row through a runtime expression target — the opaque id is a
		// first-class identity on every arm.
		await submit(store, {
			appId: APP_ID,
			ordinary: { kind: "none" },
			operations: rootProgram([
				envOp(
					operation({
						uuid: OP_B,
						id: "op_b",
						action: "update",
						caseType: "visit",
						target: { kind: "expression", expr: term(literal(authoredId)) },
						writes: [{ property: "outcome", value: term(literal("complete")) }],
					}),
					{ expressionSnapshotTypes: { target: "visit", links: new Map() } },
				),
				envOp(
					operation({
						uuid: OP_C,
						id: "op_c",
						action: "update",
						caseType: "patient",
						target: { kind: "session" },
						links: [
							{
								identifier: "recent_visit",
								targetType: "visit",
								target: {
									kind: "expression",
									expr: term(literal(authoredId)),
								},
								relationship: "extension",
							},
						],
					}),
					{
						expressionSnapshotTypes: {
							links: new Map([[0, "visit"]]),
						},
					},
				),
				envOp(
					operation({
						uuid: OP_A,
						id: "op_close",
						action: "close",
						caseType: "visit",
						target: { kind: "expression", expr: term(literal(authoredId)) },
					}),
					{ expressionSnapshotTypes: { target: "visit", links: new Map() } },
				),
			]),
		});

		const visits = await store.query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "visit",
		});
		expect(visits[0]?.properties).toMatchObject({ outcome: "complete" });
		expect(visits[0]?.status).toBe("closed");
		expect(visits[0]?.closed_on).not.toBeNull();

		const edges = await dbHandle.pool.query(
			`SELECT ancestor_id, relationship FROM case_indices WHERE case_id = $1 AND identifier = 'recent_visit'`,
			[SESSION_CASE_ID],
		);
		expect(edges.rows).toEqual([
			{ ancestor_id: authoredId, relationship: "extension" },
		]);
	});
});

// ---------------------------------------------------------------
// Whole-envelope atomicity
// ---------------------------------------------------------------

describe("whole-envelope atomicity", () => {
	it("an unresolved target rejects the whole three-operation program", async () => {
		const store = makeStore();
		await seedSessionPatient(store);

		const program = (thirdTarget: string) =>
			rootProgram([
				envOp(
					operation({
						uuid: OP_A,
						id: "op_a",
						action: "create",
						caseType: "visit",
						target: { kind: "new" },
						name: term(literal("Visit A")),
					}),
				),
				envOp(
					operation({
						uuid: OP_B,
						id: "op_b",
						action: "update",
						caseType: "patient",
						target: { kind: "session" },
						writes: [{ property: "notes", value: term(literal("updated")) }],
					}),
				),
				envOp(
					operation({
						uuid: OP_C,
						id: "op_c",
						action: "close",
						caseType: "visit",
						target: { kind: "expression", expr: term(literal(thirdTarget)) },
					}),
					{ expressionSnapshotTypes: { target: "visit", links: new Map() } },
				),
			]);

		// Third operation's runtime target resolves nothing — the whole
		// program must roll back: no created visit, no patient write.
		const err = await rejection(
			submit(store, {
				appId: APP_ID,
				ordinary: { kind: "none" },
				operations: program("no-such-case"),
			}),
		);
		expect(err.rejection).toMatchObject({
			kind: "target",
			reason: "not-found-or-out-of-scope",
			operationUuid: OP_C,
		});
		expect(
			await store.query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "visit",
			}),
		).toHaveLength(0);
		expect(
			(await patientRow(store, SESSION_CASE_ID))?.properties,
		).toMatchObject({ notes: "original" });
	});

	it("rolls the whole program back when a child create after the close form's own case fails", async () => {
		const store = makeStore();
		await seedSessionPatient(store);

		await expect(
			submit(store, {
				appId: APP_ID,
				ordinary: followupOrdinary("close"),
				operations: ownProgram("close", [
					ownOp({ writes: literalWrites({ notes: "final" }) }),
					envOp(
						operation({
							uuid: OP_A,
							action: "create",
							caseType: "visit",
							target: { kind: "new" },
							name: term(literal("Visit A")),
						}),
					),
					envOp(
						operation({
							uuid: OP_B,
							id: "bad_child",
							action: "create",
							caseType: "visit",
							target: { kind: "new" },
							name: term(literal("Bad child")),
							// `outcome` is text; an unknown property fails the
							// schema's additionalProperties check.
							writes: literalWrites({ unknown_property: "boom" }),
						}),
					),
				]),
			}),
		).rejects.toThrow(CasePropertiesValidationError);

		// NOTHING landed: not the creates, not the own case's write, not the
		// lifecycle transition.
		expect(
			await store.query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "visit",
			}),
		).toHaveLength(0);
		const row = await patientRow(store, SESSION_CASE_ID);
		expect(row?.properties).toMatchObject({ notes: "original" });
		expect(row?.status).toBe("open");
		expect(row?.closed_on).toBeNull();
	});
});

describe("bounded flat close", () => {
	const selected = Array.from(
		{ length: 101 },
		(_, index) => `flat-close-${index}`,
	);
	const request = (caseIds = selected) => ({
		appId: APP_ID,
		caseIds,
		caseType: "patient",
		restoreScope: { ownerIds: [ACTOR] },
	});
	function observeSchemaTransfers() {
		const transfers: ("bounded" | "unguarded")[] = [];
		const db = (dbHandle.db as Kysely<Database>).withPlugin({
			transformQuery: ({ node }) => node,
			async transformResult({ result }) {
				for (const row of result.rows) {
					if (row.schema !== undefined && row.schema !== null)
						transfers.push(
							row._nova_within_budget === true ? "bounded" : "unguarded",
						);
				}
				return result;
			},
		});
		return { store: makeStore(PROJECT_A, ACTOR, ACTOR, db), transfers };
	}

	async function signedProgram(
		store: PostgresCaseStore,
		caseIds = selected,
	): Promise<TestSubmissionArgs> {
		const snapshot = await store.readFlatCloseSelection(request(caseIds));
		if (!snapshot)
			throw new Error("The signed selection fixture is missing its rows.");
		return {
			appId: APP_ID,
			ordinary: {
				kind: "close",
				caseType: "patient",
				caseIds,
				selection: { kind: "multiple", maximum: 101 },
			},
			boundedFlatClose: true,
			operations: {
				...ownProgram("close", [ownOp()]),
				sessionCaseIds: caseIds,
				openingReads: { currentOwnerIds: [ACTOR], cases: snapshot },
			},
		};
	}

	it("returns a bounded scoped projection and atomically closes 101 ordered cases", async () => {
		const store = makeStore();
		for (const id of selected) await seedPatient(store, id, id);
		const parent = "not-selected-parent";
		const otherWorker = makeStore(PROJECT_A, ACTOR, "another-worker");
		for (const id of [parent, "unrelated-other-worker"])
			await seedPatient(otherWorker, id, id);
		await sql`INSERT INTO case_indices (case_id, ancestor_id, depth, identifier, relationship, target_case_type)
			VALUES (${selected[0]}, ${parent}, 1, 'parent', 'child', 'patient')`.execute(
			dbHandle.db,
		);
		const scope = request();
		// The device holds the linked parent, so it can read 102 records.
		// The write budget still refuses a close that would touch all 102.
		const overflow = await signedProgram(store, [...selected, parent]);
		expect((await rejection(submit(store, overflow))).rejection).toMatchObject({
			kind: "selection",
			reason: "too-many",
			maximum: 101,
		});
		expect(
			await store.readFlatCloseSelection({
				...scope,
				caseIds: ["unrelated-other-worker"],
			}),
		).toBeUndefined();
		await sql`UPDATE cases AS c SET opened_on = now() + (selected.ordinality * interval '1 second')
			FROM unnest(${selected}::text[]) WITH ORDINALITY AS selected(case_id, ordinality)
			WHERE c.app_id = ${APP_ID} AND c.project_id = ${PROJECT_A} AND c.case_id = selected.case_id`.execute(
			dbHandle.db,
		);
		expect(
			await store.readFlatCloseSelection({
				...scope,
				automaticMaximum: 101,
			}),
		).toBeUndefined();
		await sql`UPDATE cases SET status = 'closed' WHERE app_id = ${APP_ID}
			AND project_id = ${PROJECT_A} AND case_id = ${parent}`.execute(
			dbHandle.db,
		);
		const datumOrder = selected;
		expect(
			await store.readFlatCloseSelection({
				...scope,
				caseIds: datumOrder,
				automaticMaximum: 101,
			}),
		).toBeDefined();
		expect(
			await store.readFlatCloseSelection({
				...scope,
				caseIds: datumOrder.toReversed(),
				automaticMaximum: 101,
			}),
		).toBeUndefined();
		await sql`UPDATE cases SET status = 'open' WHERE app_id = ${APP_ID}
			AND project_id = ${PROJECT_A} AND case_id = ${parent}`.execute(
			dbHandle.db,
		);
		const ordered = selected.toReversed();
		const args = await signedProgram(store, ordered);
		expect(args.operations?.openingReads?.cases).toMatchObject({
			rows: expect.not.arrayContaining([
				expect.objectContaining({ case_id: parent }),
			]),
			indices: [
				expect.objectContaining({ case_id: selected[0], ancestor_id: parent }),
			],
			propertyTypes: { patient: { notes: "text" } },
		});
		if (args.ordinary.kind !== "close" || !args.operations)
			throw new Error("Expected the bounded signed fixture.");
		const followup: TestSubmissionArgs = {
			...args,
			ordinary: { ...args.ordinary, kind: "followup" },
			operations: {
				...ownProgram("followup", [ownOp()]),
				sessionCaseIds: ordered,
				openingReads: args.operations.openingReads,
			},
		};
		const observedBefore = await store.readFlatCloseSelection(request(ordered));
		const followupClaim = {
			...followup,
			submissionReceipt: receiptFor(followup),
		};
		const finished = await submit(store, followupClaim);
		expect(finished.primaryCaseIds).toEqual(ordered);
		expect(finished.operations).toEqual([]);
		expect(await store.readFlatCloseSelection(request(ordered))).toEqual(
			observedBefore,
		);
		expect(await submit(store, followupClaim)).toEqual(finished);

		const claimed = { ...args, submissionReceipt: receiptFor(args) };
		const observed = observeSchemaTransfers();
		const closed = await submit(observed.store, claimed);
		expect(closed.primaryCaseIds).toEqual(ordered);
		expect(closed.operations.map(({ caseId }) => caseId)).toEqual(ordered);
		expect(closed.caseDatabasePatch?.rows).toHaveLength(101);
		expect(
			closed.caseDatabasePatch?.rows.every((row) => row.status === "closed"),
		).toBe(true);
		expect(closed.caseDatabasePatch?.indices).toEqual(
			args.operations?.openingReads?.cases.indices,
		);
		expect(await submit(observed.store, claimed)).toEqual(closed);
		// The preflight, locked check, and final patch each read the schema
		// within a bounded transfer. Neither the 101 writes nor replay reload it.
		expect(observed.transfers).toEqual(["bounded", "bounded", "bounded"]);
		expect((await patientRow(store, parent))?.status).toBe("open");
	});

	it("opens and submits 500 records without effects under a higher published selection limit", async () => {
		const store = makeStore();
		const records = Array.from(
			{ length: 501 },
			(_, index) => `followup-${index}`,
		);
		await sql`INSERT INTO cases (
			app_id, project_id, case_id, case_type, case_name, owner_id,
			status, opened_on, modified_on, properties
		)
		SELECT ${APP_ID}, ${PROJECT_A}, record.id, 'patient', record.id, ${ACTOR},
			'open', now() + record.ordinality * interval '1 second', now(), '{}'::jsonb
		FROM unnest(${records}::text[]) WITH ORDINALITY AS record(id, ordinality)`.execute(
			dbHandle.db,
		);
		const caseIds = records.slice(0, 500);
		const opening = await store.readFlatCloseSelection(request(caseIds));
		expect(opening?.rows.map((row) => row.case_id)).toEqual(caseIds);
		expect(
			await store.readFlatCloseSelection(request(records)),
		).toBeUndefined();
		if (!opening) throw new Error("Expected a 500-record snapshot.");

		const followup: TestSubmissionArgs = {
			appId: APP_ID,
			ordinary: {
				kind: "followup",
				caseType: "patient",
				caseIds,
				selection: { kind: "multiple", maximum: 501 },
			},
			boundedFlatClose: true,
			operations: {
				...ownProgram("followup", [ownOp()]),
				sessionCaseIds: caseIds,
				openingReads: { currentOwnerIds: [ACTOR], cases: opening },
			},
		};
		const saved = await submit(store, followup);
		expect(saved.primaryCaseIds).toEqual(caseIds);
		expect(saved.operations).toEqual([]);
		expect(await store.readFlatCloseSelection(request(caseIds))).toEqual(
			opening,
		);

		const excess: TestSubmissionArgs = {
			...followup,
			ordinary: {
				kind: "followup",
				caseType: "patient",
				caseIds: records,
				selection: { kind: "multiple", maximum: 501 },
			},
		};
		expect((await rejection(submit(store, excess))).rejection).toMatchObject({
			kind: "selection",
			reason: "too-many",
			maximum: 500,
		});
	});

	it.each(["case data", "schema metadata"] as const)(
		"rechecks growing %s after waiting for the case write locks",
		async (grown) => {
			const store = makeStore();
			await seedPatient(store, SESSION_CASE_ID, "Alice");
			const args = await signedProgram(store, [SESSION_CASE_ID]);
			const observed = observeSchemaTransfers();
			const blocker = new Client({ connectionString: dbHandle.uri });
			let pending: Promise<PromiseSettledResult<unknown>[]> | undefined;
			const lockScope = `nova:case-relationships:${PROJECT_A}:${APP_ID}`;
			try {
				await blocker.connect();
				await blocker.query(
					"SELECT pg_advisory_lock(hashtextextended($1, 0))",
					[lockScope],
				);
				pending = Promise.allSettled([submit(observed.store, args)]);
				await vi.waitFor(async () => {
					const waiters = await blocker.query<{ count: number }>(`
					SELECT count(*)::int AS count FROM pg_stat_activity
					WHERE datname = current_database() AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
				`);
					expect(waiters.rows[0]?.count).toBe(1);
				});
				if (grown === "case data")
					await blocker.query(
						`UPDATE cases SET properties=jsonb_build_object('notes',repeat('Ω',140000))
					WHERE app_id=$1 AND project_id=$2 AND case_id=$3`,
						[APP_ID, PROJECT_A, SESSION_CASE_ID],
					);
				else
					await blocker.query(
						`UPDATE case_type_schemas SET schema = schema || jsonb_build_object('description',repeat('Ω',300000))
					WHERE app_id=$1 AND case_type='patient'`,
						[APP_ID],
					);
				await blocker.query(
					"SELECT pg_advisory_unlock(hashtextextended($1, 0))",
					[lockScope],
				);
				expect(await pending).toEqual([
					{
						status: "rejected",
						reason: expect.objectContaining({
							message: "These records hold too much data to open together.",
						}),
					},
				]);
			} finally {
				await blocker.end();
				await pending;
			}
			expect((await patientRow(store, SESSION_CASE_ID))?.status).toBe("open");
			const receipts =
				await sql`SELECT 1 FROM form_submission_intents WHERE app_id = ${APP_ID}`.execute(
					dbHandle.db,
				);
			expect(receipts.rows).toEqual([]);
			if (grown === "schema metadata")
				expect(observed.transfers).toEqual(["bounded"]);
			await expect(
				store.readFlatCloseSelection(request([SESSION_CASE_ID])),
			).rejects.toThrow("too much data");
			if (grown === "case data") {
				await sql`UPDATE cases SET properties = jsonb_build_object('notes', repeat('Ω', 300000))
				WHERE app_id = ${APP_ID} AND project_id = ${PROJECT_A} AND case_id = ${SESSION_CASE_ID}`.execute(
					dbHandle.db,
				);
				await expect(
					store.readFlatCloseSelection(request([SESSION_CASE_ID])),
				).rejects.toThrow("too much data");
			}
		},
	);
});

describe("ordered selected-case batches", () => {
	it("rejects an invalid case schedule without waiting for case locks or leaving a receipt", async () => {
		const db = dbHandle.db as Kysely<Database>;
		const relationshipScope = `nova:case-relationships:${PROJECT_A}:${APP_ID}`;
		const selected = [SESSION_CASE_ID];
		const blocker = new Client({ connectionString: dbHandle.uri });
		try {
			await blocker.connect();
			await blocker.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [
				relationshipScope,
			]);

			await expect(
				db.transaction().execute(async (tx) => {
					// A lock attempt would fail with PostgreSQL 55P03. The structural
					// refusal has to win while the real write lock is still held.
					await sql`SET LOCAL lock_timeout = '500ms'`.execute(tx);
					await submit(makeStore(PROJECT_A, ACTOR, ACTOR, tx), {
						appId: APP_ID,
						ordinary: {
							kind: "followup",
							caseType: "patient",
							caseIds: selected,
							selection: { kind: "multiple", maximum: 100 },
						},
						operations: {
							...ownProgram("followup", [ownOp()]),
							sessionCaseIds: selected,
							effectOrder: [{ iteration: 0, operationUuids: [OP_B] }],
						},
					});
				}),
			).rejects.toThrow(/operation program must schedule each live row once/);
		} finally {
			await blocker.end();
		}
		const receipts =
			await sql`SELECT 1 FROM form_submission_intents WHERE app_id = ${APP_ID}`.execute(
				db,
			);
		expect(receipts.rows).toEqual([]);
	});

	it("refuses a 101-case selection before a shared write or receipt can land", {
		timeout: 25_000,
	}, async () => {
		const store = makeStore();
		const caseIds = Array.from(
			{ length: 101 },
			(_, index) => `bounded-case-${index}`,
		);
		for (const caseId of caseIds) await seedPatient(store, caseId, caseId);
		const apply = (selected: readonly string[], maximum: number) =>
			submit(store, {
				appId: APP_ID,
				ordinary: {
					kind: "followup",
					caseType: "patient",
					caseIds: selected,
					selection: { kind: "multiple", maximum },
				},
				operations: {
					...ownProgram("followup", [
						ownOp({
							writes: literalWrites({ notes: "from the selected form" }),
						}),
					]),
					sessionCaseIds: selected,
				},
			});
		for (const maximum of [100, 101]) {
			await expect(apply(caseIds, maximum)).rejects.toMatchObject({
				rejection: { kind: "selection", reason: "too-many", maximum: 100 },
			});
		}
		const read = () =>
			store.query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "patient",
			});
		expect((await read()).map((row) => row.properties.notes)).toEqual(
			caseIds.map(() => "original"),
		);
		const receipts = () =>
			sql`SELECT 1 FROM form_submission_intents WHERE app_id = ${APP_ID}`.execute(
				dbHandle.db,
			);
		expect((await receipts()).rows).toEqual([]);
		const selected = caseIds.slice(0, 100).reverse();
		expect(await apply(selected, 100)).toMatchObject({
			primaryCaseIds: selected,
		});
		const rows = await read();
		expect(
			rows
				.filter((row) => row.properties.notes === "from the selected form")
				.map((row) => row.case_id)
				.sort(),
		).toEqual(selected.toSorted());
		expect(
			rows.find((row) => row.case_id === caseIds[100])?.properties.notes,
		).toBe("original");
		expect((await receipts()).rows).toHaveLength(1);
	});
	it("applies the own case's shared answers to every selected case, then each later operation", async () => {
		const store = makeStore();
		await seedPatient(store, SESSION_CASE_ID, "Alice", { notes: "alice" });
		await seedPatient(store, SECOND_SESSION_CASE_ID, "Bob", { notes: "bob" });
		await seedPatient(store, THIRD_SESSION_CASE_ID, "Carol", {
			notes: "carol",
		});
		const caseIds = [
			THIRD_SESSION_CASE_ID,
			SESSION_CASE_ID,
			SECOND_SESSION_CASE_ID,
		];
		const submissionReceipt: SubmissionReceiptClaim = {
			entryKey: "shared-primary-patch",
			formUuid: FORM_UUID,
			expectedAppMutationSeq: 0,
			blueprintDigest: "0".repeat(64),
			requestDigest: "shared-primary-patch-request",
		};
		const args = {
			appId: APP_ID,
			submissionReceipt,
			ordinary: {
				kind: "followup" as const,
				caseIds,
				selection: { kind: "multiple" as const, maximum: 3 },
				caseType: "patient",
			},
			operations: {
				...ownProgram("followup", [
					ownOp({
						name: term(literal("Shared name")),
						writes: literalWrites({
							notes: "from-form",
							age: 33,
							external_id: "shared-external-id",
						}),
					}),
					envOp(
						operation({
							action: "update",
							caseType: "patient",
							target: { kind: "session" },
							writes: [{ property: "copy", value: term(literal("advanced")) }],
						}),
					),
				]),
				sessionCaseIds: caseIds,
			},
		};

		const result = await submit(store, args);
		expect(await submit(store, args)).toEqual(result);
		expect(result.primaryCaseIds).toEqual(caseIds);
		// Each selected case takes the own case's change and then the
		// operation after it, in selection order.
		expect(
			result.operations.map(({ action, selection, caseId }) => ({
				action,
				selection,
				caseId,
			})),
		).toEqual(
			caseIds.flatMap((caseId, selection) => [
				{ action: "own", selection, caseId },
				{ action: "update", selection, caseId },
			]),
		);
		for (const caseId of caseIds) {
			const row = await patientRow(store, caseId);
			expect(row?.case_name).toBe("Shared name");
			expect(row?.external_id).toBe("shared-external-id");
			expect(row?.properties).toMatchObject({
				notes: "from-form",
				age: 33,
				copy: "advanced",
			});
			expect(row?.properties).not.toHaveProperty("case_name");
			expect(row?.properties).not.toHaveProperty("external_id");
		}
		const receiptCount = await sql<{ count: string }>`
			SELECT count(*)::text AS count
			FROM form_submission_intents
			WHERE app_id = ${APP_ID} AND entry_key = ${submissionReceipt.entryKey}
		`.execute(dbHandle.db);
		expect(receiptCount.rows[0]?.count).toBe("1");
	});

	it("saves nothing to any selected case from a blank shared answer", async () => {
		const store = makeStore();
		await seedPatient(store, SESSION_CASE_ID, "Alice", { notes: "alice" });
		await seedPatient(store, SECOND_SESSION_CASE_ID, "Bob", { notes: "bob" });
		await store.update({
			appId: APP_ID,
			caseId: SESSION_CASE_ID,
			patch: { external_id: "alice-external" },
		});
		await store.update({
			appId: APP_ID,
			caseId: SECOND_SESSION_CASE_ID,
			patch: { external_id: "bob-external" },
		});
		const before = new Map(
			(
				await store.query({
					reading: SEARCH_READING,
					appId: APP_ID,
					caseType: "patient",
					caseIds: [SESSION_CASE_ID, SECOND_SESSION_CASE_ID],
				})
			).map((row) => [row.case_id, row]),
		);

		// One shared blank must not erase a value on every selected case,
		// so the own case saves nothing from it, as CommCare HQ writes such
		// an update only when the answer is present and not empty.
		await submit(store, {
			appId: APP_ID,
			ordinary: {
				kind: "followup",
				caseIds: [SECOND_SESSION_CASE_ID, SESSION_CASE_ID],
				selection: { kind: "multiple", maximum: 2 },
				caseType: "patient",
			},
			operations: {
				...ownProgram(
					"followup",
					[
						ownOp({
							name: term(formField(KEY_FIELD)),
							writes: [
								{ property: "external_id", value: term(formField(FLAG_FIELD)) },
								{ property: "notes", value: term(literal("")) },
								{ property: "meds", value: term(formField(MEDS_FIELD)) },
							],
						}),
					],
					{
						formFields: [
							["11111111-1111-4111-8111-111111111111", " \t\n"],
							// A control character Java's trim removes (no form answer
							// holds U+0000, which XML cannot carry).
							["22222222-2222-4222-8222-222222222222", "\u0001 \r"],
							["33333333-3333-4333-8333-333333333333", []],
						],
					},
				),
				sessionCaseIds: [SECOND_SESSION_CASE_ID, SESSION_CASE_ID],
			},
		});

		for (const caseId of [SESSION_CASE_ID, SECOND_SESSION_CASE_ID]) {
			const prior = before.get(caseId);
			const row = await patientRow(store, caseId);
			expect(row).toEqual(prior);
		}
	});

	describe("shared write conditions", () => {
		const caseIds = [SECOND_SESSION_CASE_ID, SESSION_CASE_ID];
		const priorTime = new Date("2025-01-01T00:00:00Z");
		const skippedNote = {
			property: "notes",
			value: term(literal("written")),
			condition: eq(literal("same"), literal("different")),
		};
		const invalidCount: DomainExpression = {
			kind: "call",
			fn: "count-selected",
			args: [term(literal(5))],
		};
		// XPathSubstrFunc adjusts -2 by the string length. On "x" the
		// result is still negative, so Java's substring fails.
		const invalidSubstring: DomainExpression = {
			kind: "call",
			fn: "substr",
			args: [term(literal("x")), term(literal(0)), term(literal(-2))],
		};

		async function sharedBatch() {
			const store = makeStore();
			for (const caseId of caseIds)
				await store.insert({
					appId: APP_ID,
					row: {
						case_id: caseId,
						case_type: "patient",
						case_name: caseId,
						status: "open",
						opened_on: priorTime,
						modified_on: priorTime,
						properties: { notes: caseId, age: 42 },
					},
				});
			const read = async () => {
				const rows = await store.query({
					reading: SEARCH_READING,
					appId: APP_ID,
					caseType: "patient",
					caseIds,
				});
				return new Map(rows.map((row) => [row.case_id, row]));
			};
			const apply = (own: Partial<OwnCaseOperation>, answer = "") =>
				submit(store, {
					appId: APP_ID,
					ordinary: {
						kind: "followup",
						caseIds,
						selection: { kind: "multiple", maximum: 2 },
						caseType: "patient",
					},
					operations: {
						...ownProgram("followup", [ownOp(own)], {
							formFields: [[KEY_FIELD, answer]],
						}),
						sessionCaseIds: caseIds,
					},
				});
			const before = await read();
			expect(before.size).toBe(caseIds.length);
			const expectRollback = async (
				attempt: Promise<unknown>,
				slot: string,
				code: string,
			) => {
				expect(await rejection(attempt)).toMatchObject({
					cause: { code },
					rejection: {
						kind: "expression",
						reason: "invalid-value",
						operationUuid: OWN_UUID,
						slot,
					},
				});
				expect(await read()).toEqual(before);
				const receipts =
					await sql`SELECT 1 FROM form_submission_intents WHERE app_id = ${APP_ID}`.execute(
						dbHandle.db,
					);
				expect(receipts.rows).toEqual([]);
			};
			return { apply, read, before, expectRollback };
		}

		it("stamps both selected cases only when a skipped write has a present source", async () => {
			const { apply, read, before } = await sharedBatch();
			await apply({ writes: [{ ...skippedNote, value: term(literal("")) }] });
			expect(await read()).toEqual(before);

			// A present group submits <update/> even when no leaf is relevant.
			const result = await apply({ writes: [skippedNote] });
			const after = await read();
			for (const caseId of caseIds) {
				const row = after.get(caseId);
				expect(row?.modified_on?.getTime()).toBeGreaterThan(
					priorTime.getTime(),
				);
				// HQ fills in a missing opening worker on any submitted block.
				expect(row).toEqual({
					...before.get(caseId),
					opened_by: ACTOR,
					modified_on: row?.modified_on,
				});
				const device = result.caseDatabasePatch?.rows.find(
					(item) => item.case_id === caseId,
				);
				expect(device?.modified_on).toEqual(row?.modified_on);
				expect(device?.properties).toEqual(row?.properties);
			}
		});

		// The first source satisfies the group's OR. A link removes that
		// test entirely. Either way the second row tests its own source
		// before its false condition.
		it.each([false, true])(
			"rolls back a failing shared source despite a false write condition (link %s)",
			async (linked) => {
				const { apply, expectRollback } = await sharedBatch();
				const links: OwnCaseOperation["links"] = linked
					? [
							{
								identifier: "parent",
								targetType: "patient_v2",
								target: null,
								relationship: "child",
							},
						]
					: undefined;
				for (const [property, value, code] of [
					["age", invalidCount, "22023"],
					["copy", invalidSubstring, "22011"],
				] as const) {
					await expectRollback(
						apply({
							writes: [
								skippedNote,
								{ property, value, condition: skippedNote.condition },
							],
							links,
						}),
						`property: ${property}`,
						code,
					);
				}
			},
		);

		it("short-circuits a failing write condition only for a blank shared source", async () => {
			const { apply, read, before, expectRollback } = await sharedBatch();
			// Keep the group present so only the blank row can skip its test.
			const writes = [
				skippedNote,
				{
					property: "copy",
					value: term(formField(KEY_FIELD)),
					condition: eq(invalidCount, literal(1)),
				},
			];
			await expectRollback(
				apply({ writes }, "present"),
				"write condition: copy",
				"22023",
			);
			await apply({ writes }, "");
			const after = await read();
			for (const caseId of caseIds) {
				const row = after.get(caseId);
				expect(row?.modified_on?.getTime()).toBeGreaterThan(
					priorTime.getTime(),
				);
				expect(row?.properties).toEqual(before.get(caseId)?.properties);
			}
		});
	});

	it("evaluates a case write against the dates in the continuing device's signed case data", async () => {
		const store = makeStore();
		await seedPatient(store, SESSION_CASE_ID, "Alice");
		const stamp = new Date("2026-01-02T03:00:00Z");
		await sql`
			update cases set opened_on = ${stamp}, modified_on = ${stamp}
			where app_id = ${APP_ID} and case_id = ${SESSION_CASE_ID}
		`.execute(dbHandle.db);
		const restored = await store.readDeviceCaseDatabase({
			appId: APP_ID,
			restoreScope: { ownerIds: [ACTOR] },
		});
		const cases = {
			...restored,
			rows: restored.rows.map((row) =>
				row.case_id === SESSION_CASE_ID
					? { ...row, deviceLocalModifiedOn: true as const }
					: row,
			),
		};
		const day = (property: string) =>
			formatDate(term(prop("patient", property)), "%Y-%m-%d");
		await submit(store, {
			appId: APP_ID,
			ordinary: followupOrdinary("followup"),
			operations: {
				...ownProgram("followup", [
					ownOp({
						writes: [
							{
								property: "notes",
								value: concat(
									day("date_opened"),
									term(literal(" / ")),
									day("last_modified"),
								),
							},
						],
					}),
				]),
				viewerTimeZone: "America/New_York",
				openingReads: { cases, currentOwnerIds: [ACTOR] },
			},
		});
		expect((await patientRow(store, SESSION_CASE_ID))?.properties.notes).toBe(
			"2026-01-02 / 2026-01-01",
		);
	});

	it.each([false, true])(
		"applies the last submitted owner alias (owner facet last: %s)",
		async (sharedOwnerFollowsUserId) => {
			const store = makeStore();
			const caseIds = [SESSION_CASE_ID, SECOND_SESSION_CASE_ID];
			for (const id of caseIds) await seedPatient(store, id, id, {});
			const cases = await store.readDeviceCaseDatabase({
				appId: APP_ID,
				restoreScope: { ownerIds: [ACTOR] },
			});
			const answer = ownOp({
				owner: term(literal("assigned-owner")),
				writes: [{ property: "userid", value: term(literal("answered-user")) }],
			});
			const result = await submit(store, {
				appId: APP_ID,
				ordinary: {
					kind: "followup",
					caseIds,
					caseType: "patient",
					selection: { kind: "multiple", maximum: 2 },
				},
				operations: {
					...ownProgram("followup", [{ ...answer, sharedOwnerFollowsUserId }]),
					sessionCaseIds: caseIds,
					openingReads: { cases, currentOwnerIds: [ACTOR] },
				},
			});
			const owner = sharedOwnerFollowsUserId
				? "assigned-owner"
				: "answered-user";
			expect(result.caseDatabasePatch?.rows).toHaveLength(2);
			for (const row of result.caseDatabasePatch?.rows ?? []) {
				expect(row.owner_id).toBe(owner);
				expect(row.properties.userid).toBe(owner);
				const stored = await patientRow(store, row.case_id);
				expect(stored?.owner_id).toBe("assigned-owner");
				expect(stored?.properties.userid).toBe("answered-user");
			}
		},
	);

	it.each([
		{
			flag: "transfer",
			position: 0,
			rawOwner: "  assigned-owner  ",
			deviceOwner: "answered-user",
		},
		{
			flag: "transfer",
			position: 1,
			rawOwner: "  assigned-owner  ",
			deviceOwner: "assigned-owner",
		},
		{
			flag: "keep",
			position: 1,
			rawOwner: "  assigned-owner  ",
			deviceOwner: "answered-user",
		},
		{ flag: "transfer", position: 1, rawOwner: "", deviceOwner: "" },
		{ flag: "keep", position: 1, rawOwner: "", deviceOwner: "answered-user" },
	])(
		"preserves native owner '$rawOwner' with flag $flag and position $position",
		async ({ flag, position, rawOwner, deviceOwner }) => {
			const store = makeStore();
			// A submitted empty owner clears the device value and falls back to
			// the submitting worker at HQ. An omitted owner keeps the old team.
			const prior = "earlier-team";
			const seed = makeStore(PROJECT_A, ACTOR, prior);
			const caseIds = [SESSION_CASE_ID, SECOND_SESSION_CASE_ID];
			for (const id of caseIds) await seedPatient(seed, id, id, {});
			const cases = await store.readDeviceCaseDatabase({
				appId: APP_ID,
				restoreScope: { ownerIds: [ACTOR, prior] },
			});
			const update = envOp(
				operation({
					action: "update",
					target: { kind: "session" },
					caseType: "patient",
					owner: term(literal(rawOwner)),
					ownerCondition: eq(formField(FLAG_FIELD), literal("transfer")),
					writes: [
						{ property: "userid", value: term(literal("answered-user")) },
					],
					placement: {
						kind: "save-to-case",
						path: ["selected_update"],
						nativeOwnerUpdate: { position, raw: true },
					},
				}),
			);
			const result = await submit(store, {
				appId: APP_ID,
				ordinary: {
					kind: "followup",
					caseIds,
					caseType: "patient",
					selection: { kind: "multiple", maximum: 2 },
				},
				operations: {
					...rootProgram([update], { formFields: [[FLAG_FIELD, flag]] }),
					sessionCaseIds: caseIds,
					openingReads: { cases, currentOwnerIds: [ACTOR, prior] },
				},
			});
			expect(result.caseDatabasePatch?.rows).toHaveLength(2);
			for (const row of result.caseDatabasePatch?.rows ?? []) {
				expect(row.owner_id).toBe(deviceOwner);
				expect(row.properties.userid).toBe(deviceOwner);
				expect(await patientRow(store, row.case_id)).toMatchObject({
					owner_id: flag === "transfer" ? rawOwner || ACTOR : prior,
					properties: { userid: "answered-user" },
				});
			}
		},
	);

	it.each(["hq_user_id", "notes"] as const)(
		"checks shared %s presence before Core trims the submitted leaf",
		async (property) => {
			const store = makeStore();
			const trimmed = property === "hq_user_id";
			const caseIds = [SECOND_SESSION_CASE_ID, SESSION_CASE_ID];
			for (const id of caseIds)
				await seedPatient(store, id, id, { [property]: "old value" });
			const cases = await store.readDeviceCaseDatabase({
				appId: APP_ID,
				restoreScope: { ownerIds: [ACTOR] },
			});
			const answer = ownOp({
				writes: [
					{
						property,
						value: trimmed ? term(formField(FLAG_FIELD)) : term(literal(" ")),
					},
				],
			});
			const result = await submit(store, {
				appId: APP_ID,
				ordinary: {
					kind: "followup",
					caseIds,
					caseType: "patient",
					selection: { kind: "multiple", maximum: 2 },
				},
				operations: {
					...ownProgram(
						"followup",
						[
							{
								...answer,
								sharedTrimmedProperties: new Set(trimmed ? [property] : []),
							},
						],
						{ formFields: [[FLAG_FIELD, " "]] },
					),
					sessionCaseIds: caseIds,
					openingReads: { cases, currentOwnerIds: [ACTOR] },
				},
			});
			expect(result.caseDatabasePatch?.unchangedCaseIds).toBe(
				trimmed ? "all" : undefined,
			);
			for (const projected of result.caseDatabasePatch?.rows ?? []) {
				expect(
					restoredCaseValue(
						projected,
						property,
						projected.properties[property],
					),
				).toBe(trimmed ? "old value" : "");
				expect(
					(await patientRow(store, projected.case_id))?.properties[property],
				).toBe(trimmed ? "old value" : " ");
			}
			expect(result.caseDatabasePatch?.rows).toHaveLength(2);
		},
	);

	it("rolls every selected case's own change back when a child create fails", async () => {
		const store = makeStore();
		await seedPatient(store, SESSION_CASE_ID, "Alice", { notes: "alice" });
		await seedPatient(store, SECOND_SESSION_CASE_ID, "Bob", { notes: "bob" });
		const submissionReceipt: SubmissionReceiptClaim = {
			entryKey: "shared-primary-patch-rollback",
			formUuid: FORM_UUID,
			expectedAppMutationSeq: 0,
			blueprintDigest: "0".repeat(64),
			requestDigest: "shared-primary-patch-rollback-request",
		};

		await expect(
			submit(store, {
				appId: APP_ID,
				submissionReceipt,
				ordinary: {
					kind: "followup",
					caseIds: [SECOND_SESSION_CASE_ID, SESSION_CASE_ID],
					selection: { kind: "multiple", maximum: 2 },
					caseType: "patient",
				},
				operations: {
					...ownProgram("followup", [
						ownOp({
							name: term(literal("Must roll back")),
							writes: literalWrites({
								external_id: "must-roll-back",
								notes: "must roll back",
							}),
						}),
						envOp(
							operation({
								uuid: OP_B,
								id: "invalid_child",
								action: "create",
								caseType: "visit",
								target: { kind: "new" },
								name: term(literal("Invalid child")),
								writes: literalWrites({ unknown_property: "boom" }),
							}),
						),
					]),
					sessionCaseIds: [SECOND_SESSION_CASE_ID, SESSION_CASE_ID],
				},
			}),
		).rejects.toThrow(CasePropertiesValidationError);

		expect(await patientRow(store, SESSION_CASE_ID)).toMatchObject({
			case_name: "Alice",
			external_id: null,
			properties: { notes: "alice" },
		});
		expect(await patientRow(store, SECOND_SESSION_CASE_ID)).toMatchObject({
			case_name: "Bob",
			external_id: null,
			properties: { notes: "bob" },
		});
		expect(
			await store.query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "visit",
			}),
		).toHaveLength(0);
		const receiptCount = await sql<{ count: string }>`
			SELECT count(*)::text AS count
			FROM form_submission_intents
			WHERE app_id = ${APP_ID} AND entry_key = ${submissionReceipt.entryKey}
		`.execute(dbHandle.db);
		expect(receiptCount.rows[0]?.count).toBe("0");
	});

	it("rejects a retype of any selected case before the own case's change lands", async () => {
		const store = makeStore();
		await seedPatient(store, SESSION_CASE_ID, "Alice", { notes: "alice" });
		await seedPatient(store, SECOND_SESSION_CASE_ID, "Bob", { notes: "bob" });
		const caseIds = [SESSION_CASE_ID, SECOND_SESSION_CASE_ID];

		const err = await rejection(
			submit(store, {
				appId: APP_ID,
				ordinary: {
					kind: "followup",
					caseIds,
					selection: { kind: "multiple", maximum: 2 },
					caseType: "patient",
				},
				operations: {
					...ownProgram("followup", [
						ownOp({ writes: literalWrites({ notes: "must not land" }) }),
						envOp(
							operation({
								action: "update",
								caseType: "patient",
								target: {
									kind: "expression",
									expr: term(literal(SECOND_SESSION_CASE_ID)),
								},
								retype: "patient_v2",
							}),
							{
								expressionSnapshotTypes: {
									target: "patient",
									links: new Map(),
								},
							},
						),
					]),
					sessionCaseIds: caseIds,
				},
			}),
		);

		expect(err.rejection).toMatchObject({
			kind: "sequence",
			reason: "rolling-case-type-mismatch",
		});
		for (const [caseId, notes] of [
			[SESSION_CASE_ID, "alice"],
			[SECOND_SESSION_CASE_ID, "bob"],
		] as const) {
			const row = await patientRow(store, caseId);
			expect(row?.case_type).toBe("patient");
			expect(row?.properties).toMatchObject({ notes });
		}
	});

	it("runs form-level creates once per repeat before selected-case operations", async () => {
		const store = makeStore();
		await seedPatient(store, SESSION_CASE_ID, "Alice");
		await seedPatient(store, SECOND_SESSION_CASE_ID, "Bob");
		const caseIds = [SECOND_SESSION_CASE_ID, SESSION_CASE_ID];

		const result = await submit(store, {
			appId: APP_ID,
			ordinary: {
				kind: "followup",
				caseIds,
				selection: { kind: "multiple", maximum: 2 },
				caseType: "patient",
			},
			operations: {
				formUuid: FORM_UUID,
				sessionCaseIds: caseIds,
				operations: [
					envOp(
						operation({
							uuid: OP_A,
							id: "make_visit",
							action: "create",
							caseType: "visit",
							target: { kind: "new" },
							name: term(formField(KEY_FIELD)),
							forEach: { repeat: REPEAT_UUID },
						}),
					),
					envOp(
						operation({
							uuid: OP_B,
							id: "record_visit",
							action: "update",
							caseType: "patient",
							target: { kind: "session" },
							writes: [{ property: "copy", value: idOf(OP_A) }],
							forEach: { repeat: REPEAT_UUID },
						}),
					),
				],
				scopes: [
					{ iterations: [{ formFields: new Map() }] },
					{
						repeat: REPEAT_UUID,
						iterations: [
							{ formFields: new Map([[KEY_FIELD, "Intake"]]) },
							{ formFields: new Map([[KEY_FIELD, "Exit"]]) },
						],
					},
				],
				caseTypeSchemas: SCHEMAS,
			},
		});

		expect(result.primaryCaseIds).toEqual(caseIds);
		expect(
			result.operations.map(
				({ operationUuid, iteration, selection, caseId }) => ({
					operationUuid,
					iteration,
					selection,
					caseId,
				}),
			),
		).toEqual([
			{
				operationUuid: OP_A,
				iteration: 0,
				selection: 0,
				caseId: expect.any(String),
			},
			{
				operationUuid: OP_B,
				iteration: 0,
				selection: 0,
				caseId: SECOND_SESSION_CASE_ID,
			},
			{
				operationUuid: OP_B,
				iteration: 0,
				selection: 1,
				caseId: SESSION_CASE_ID,
			},
			{
				operationUuid: OP_A,
				iteration: 1,
				selection: 0,
				caseId: expect.any(String),
			},
			{
				operationUuid: OP_B,
				iteration: 1,
				selection: 0,
				caseId: SECOND_SESSION_CASE_ID,
			},
			{
				operationUuid: OP_B,
				iteration: 1,
				selection: 1,
				caseId: SESSION_CASE_ID,
			},
		]);
		const createdCaseIds = result.operations
			.filter(({ operationUuid }) => operationUuid === OP_A)
			.map(({ caseId }) => caseId);
		expect(createdCaseIds).toHaveLength(2);
		expect(new Set(createdCaseIds).size).toBe(2);
		expect(
			await store.query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "visit",
			}),
		).toHaveLength(2);
		for (const caseId of caseIds) {
			expect((await patientRow(store, caseId))?.properties).toMatchObject({
				copy: createdCaseIds[1],
			});
		}
	});

	it.each([false, true])(
		"keeps Advanced load history when its separate close leaf is %s",
		async (closes) => {
			const store = makeStore();
			await seedSessionPatient(store);
			const before = new Date("2025-09-30T10:00:00Z");
			await sql`UPDATE cases SET modified_on = ${before} WHERE case_id = ${SESSION_CASE_ID}`.execute(
				dbHandle.db,
			);
			const opening = await store.readDeviceCaseDatabase({
				appId: APP_ID,
				restoreScope: { ownerIds: [ACTOR] },
			});
			const operation: TargetedCaseOperation = {
				uuid: OP_A,
				id: "close_patient",
				action: "close",
				caseType: "patient",
				target: { kind: "expression", expr: term(literal(SESSION_CASE_ID)) },
				condition: eq(literal(closes ? "yes" : "no"), literal("yes")),
			};
			const result = await submit(store, {
				appId: APP_ID,
				ordinary: { kind: "none" },
				operations: {
					...rootProgram(
						[{ ...envOp(operation), advancedLoadBlock: "childless" }],
						{ sessionCaseId: null },
					),
					openingReads: { cases: opening, currentOwnerIds: [ACTOR] },
				},
			});
			const stored = await patientRow(store, SESSION_CASE_ID);
			expect(stored?.modified_on?.getTime()).toBeGreaterThan(before.getTime());
			expect(stored?.status).toBe(closes ? "closed" : "open");
			expect(result.operations[0]).toMatchObject(
				closes ? { executed: true } : { executed: false, childlessBlock: true },
			);
			const device = result.caseDatabasePatch?.rows.find(
				(row) => row.case_id === SESSION_CASE_ID,
			);
			expect(device?.modified_on).toEqual(
				closes ? stored?.modified_on : before,
			);
			expect(result.caseDatabasePatch?.unchangedCaseIds).toEqual(
				closes ? undefined : "all",
			);
		},
	);

	it("separates a childless close's server history from an active close and an absent block", async () => {
		const store = makeStore();
		await seedSessionPatient(store);
		const older = new Date("2025-01-01T00:00:00Z");
		await (dbHandle.db as Kysely<Database>)
			.updateTable("cases")
			.set({ modified_on: older })
			.where("case_id", "=", SESSION_CASE_ID)
			.execute();
		const existingTarget = {
			kind: "expression",
			expr: term(literal(SESSION_CASE_ID)),
		} as const;
		const predicate = (matches: boolean) =>
			eq(literal(matches ? "yes" : "no"), literal("yes"));
		const close: TargetedCaseOperation = {
			uuid: OP_A,
			id: "close_patient",
			action: "close",
			caseType: "patient",
			target: existingTarget,
			closeCondition: predicate(false),
		};
		const request = (
			targeted: TargetedCaseOperation,
			opening?: OpeningReadSet,
		): TestSubmissionArgs => ({
			appId: APP_ID,
			ordinary: { kind: "none" },
			operations: {
				...rootProgram([envOp(targeted)], { sessionCaseId: null }),
				...(opening && { openingReads: opening }),
			},
		});
		const absent = await submit(
			store,
			request({ ...close, condition: predicate(false) }),
		);
		expect(absent.operations).toEqual([
			expect.objectContaining({ caseId: "", executed: false }),
		]);
		expect(absent.operations[0]).not.toHaveProperty("childlessBlock");
		expect((await patientRow(store, SESSION_CASE_ID))?.modified_on).toEqual(
			older,
		);

		const opening: OpeningReadSet = {
			cases: { rows: [], indices: [], propertyTypes: {} },
			currentOwnerIds: [ACTOR],
		};
		// The typed lookup finds no case at entry and submits an empty ID.
		// Even a block without a close action needs a nonempty ID on Core.
		await expect(submit(store, request(close, opening))).rejects.toMatchObject({
			rejection: { kind: "target", reason: "not-found-or-out-of-scope" },
		});
		const direct: TargetedCaseOperation = {
			...close,
			placement: {
				kind: "save-to-case",
				path: ["nova_operations", "close_patient"],
				keepTargetId: true,
				noImplicitUpdate: true,
			},
		};
		await expect(
			submit(
				makeStore(PROJECT_A, "worker-2"),
				request(direct, { ...opening, currentOwnerIds: ["worker-2"] }),
			),
		).rejects.toMatchObject({
			rejection: { kind: "target", reason: "not-found-or-out-of-scope" },
		});
		await expect(
			submit(
				store,
				request(
					{
						...direct,
						target: { kind: "expression", expr: term(literal("unknown-case")) },
					},
					opening,
				),
			),
		).rejects.toMatchObject({
			rejection: { kind: "target", reason: "not-found-or-out-of-scope" },
		});
		expect(await patientRow(store, "unknown-case")).toBeUndefined();

		expect((await patientRow(store, SESSION_CASE_ID))?.modified_on).toEqual(
			older,
		);
		const childlessRequest = request(direct, opening);
		const childlessClaim = {
			...childlessRequest,
			submissionReceipt: receiptFor(childlessRequest),
		};
		const childless = await store.applySubmission(childlessClaim);
		expect(childless.operations).toEqual([
			expect.objectContaining({
				caseId: SESSION_CASE_ID,
				executed: false,
				childlessBlock: true,
			}),
		]);
		expect(childless.caseDatabasePatch?.rows).toEqual([]);
		const afterChildless = await patientRow(store, SESSION_CASE_ID);
		expect(afterChildless?.status).toBe("open");
		expect(afterChildless?.modified_on?.getTime()).toBeGreaterThan(
			older.getTime(),
		);
		expect(await store.applySubmission(childlessClaim)).toEqual(childless);

		const activeRequest = request(
			{ ...direct, closeCondition: predicate(true) },
			opening,
		);
		const activeClaim = {
			...activeRequest,
			submissionReceipt: receiptFor(activeRequest),
		};
		await expect(store.applySubmission(activeClaim)).rejects.toMatchObject({
			rejection: { kind: "target", reason: "not-found-or-out-of-scope" },
		});
		expect((await patientRow(store, SESSION_CASE_ID))?.modified_on).toEqual(
			afterChildless?.modified_on,
		);
		if (!activeClaim.operations || !afterChildless?.modified_on)
			throw new Error("Expected case and program");
		// Retry the same claim with the signed device row restored.
		const recovered = await store.applySubmission({
			...activeClaim,
			operations: {
				...activeClaim.operations,
				openingReads: {
					...opening,
					cases: { ...opening.cases, rows: [afterChildless] },
				},
			},
		});
		expect(recovered.operations).toEqual([
			expect.objectContaining({ caseId: SESSION_CASE_ID, executed: true }),
		]);
		expect(recovered.operations[0]).not.toHaveProperty("childlessBlock");
		expect(recovered.caseDatabasePatch?.rows[0]?.status).toBe("closed");
		expect(
			recovered.caseDatabasePatch?.rows[0]?.modified_on?.getTime(),
		).toBeGreaterThan(afterChildless.modified_on.getTime());

		const irrelevantUpdate = await submit(
			store,
			request({
				...close,
				closeCondition: predicate(false),
				writes: literalWrites({ notes: "never saved" }).map((write) => ({
					...write,
					condition: predicate(false),
				})),
			}),
		);
		expect(irrelevantUpdate.caseDatabasePatch?.rows[0]).toMatchObject({
			status: "closed",
			properties: { notes: "original" },
		});
		expect(
			irrelevantUpdate.caseDatabasePatch?.rows[0]?.modified_on?.getTime(),
		).toBeGreaterThan(
			recovered.caseDatabasePatch?.rows[0]?.modified_on?.getTime() ?? 0,
		);

		const writtenAndClosed = await submit(
			store,
			request({
				...close,
				action: "update",
				closeAfter: true,
				closeCondition: predicate(true),
				writes: literalWrites({ notes: "saved before closing" }),
				rename: term(literal("Renamed before closing")),
			}),
		);
		expect(writtenAndClosed.caseDatabasePatch?.rows[0]).toMatchObject({
			status: "closed",
			case_name: "Renamed before closing",
			properties: { notes: "saved before closing" },
		});
	});

	it("applies nested repeat case effects within each enclosing row and replays that state", async () => {
		const store = makeStore();
		await seedSessionPatient(store);
		const inner = testUuid("nested-iteration");
		const record = (
			uuid: Uuid,
			repeat: Uuid,
			id: string,
			condition?: TargetedCaseOperation["condition"],
		) =>
			operation({
				uuid,
				id,
				action: "update",
				caseType: "patient",
				target: { kind: "session" },
				forEach: { repeat },
				...(condition !== undefined && { condition }),
				writes: [{ property: "notes", value: term(formField(KEY_FIELD)) }],
			});
		const program = rootProgram([
			envOp(record(OP_A, inner, "inner_notes")),
			envOp(
				record(
					OP_B,
					REPEAT_UUID,
					"outer_notes",
					eq(formField(KEY_FIELD), literal("outer row one")),
				),
			),
		]);
		const request = {
			appId: APP_ID,
			ordinary: followupOrdinary(),
			operations: {
				...program,
				scopes: [
					...program.scopes,
					{
						repeat: inner,
						iterations: ["inner row one", "inner row two"].map((value) => ({
							formFields: new Map([[KEY_FIELD, value]]),
						})),
					},
					{
						repeat: REPEAT_UUID,
						iterations: ["outer row one", "skip outer row two"].map(
							(value) => ({ formFields: new Map([[KEY_FIELD, value]]) }),
						),
					},
				],
				scopeOrder: [
					{ iteration: 0 },
					{ repeat: inner, iteration: 0 },
					{ repeat: REPEAT_UUID, iteration: 0 },
					{ repeat: inner, iteration: 1 },
					{ repeat: REPEAT_UUID, iteration: 1 },
				],
			},
		};
		const claim = { ...request, submissionReceipt: receiptFor(request) };
		await expect(
			store.applySubmission({
				...claim,
				operations: {
					...claim.operations,
					scopeOrder: claim.operations.scopeOrder.slice(0, -1),
				},
			}),
		).rejects.toThrow("schedule each live row once");
		expect(
			(await patientRow(store, SESSION_CASE_ID))?.properties,
		).toMatchObject({
			notes: "original",
		});
		const saved = await store.applySubmission(claim);
		expect(
			saved.operations.map((effect) => [
				effect.operationUuid,
				effect.iteration,
				effect.executed,
			]),
		).toEqual([
			[OP_A, 0, true],
			[OP_B, 0, true],
			[OP_A, 1, true],
			[OP_B, 1, false],
		]);
		expect(
			(await patientRow(store, SESSION_CASE_ID))?.properties,
		).toMatchObject({
			notes: "inner row two",
		});
		expect(await store.applySubmission(claim)).toEqual(saved);
	});

	it("writes to the case created in the enclosing row, including across repeated outer rows", async () => {
		const store = makeStore();
		const middle = testUuid("parent-case-repeat");
		const inner = testUuid("child-case-repeat");
		const create = operation({
			uuid: OP_A,
			id: "new_patient",
			action: "create",
			caseType: "patient",
			target: { kind: "new" },
			name: term(formField(KEY_FIELD)),
			forEach: { repeat: middle },
		});
		const follow = operation({
			uuid: OP_B,
			id: "follow_parent_case",
			action: "update",
			caseType: "patient",
			target: { kind: "op", opUuid: OP_A },
			writes: [
				{ property: "notes", value: term(formField(KEY_FIELD)) },
				{ property: "copy", value: { kind: "id-of", opUuid: OP_A } },
			],
			forEach: { repeat: inner },
		});
		const program = rootProgram([envOp(create), envOp(follow)], {
			sessionCaseId: null,
		});
		const iterationOf = (outer: number, value: string, child?: number) => ({
			formFields: new Map([[KEY_FIELD, value]]),
			repeatPositions: new Map([
				[REPEAT_UUID, outer],
				[middle, 0],
				...(child === undefined ? [] : [[inner, child] as const]),
			]),
		});
		const request: TestSubmissionArgs = {
			appId: APP_ID,
			ordinary: { kind: "none" },
			operations: {
				...program,
				scopes: [
					...program.scopes,
					{
						repeat: REPEAT_UUID,
						iterations: [0, 1].map((position) => ({
							formFields: new Map(),
							repeatPositions: new Map([[REPEAT_UUID, position]]),
						})),
					},
					{
						repeat: middle,
						iterations: [iterationOf(0, "Case A"), iterationOf(1, "Case B")],
					},
					{
						repeat: inner,
						iterations: [
							iterationOf(0, "First A", 0),
							iterationOf(0, "Last A", 1),
							iterationOf(1, "Only B", 0),
						],
					},
				],
				scopeOrder: [
					{ iteration: 0 },
					{ repeat: REPEAT_UUID, iteration: 0 },
					{ repeat: middle, iteration: 0 },
					{ repeat: inner, iteration: 0 },
					{ repeat: inner, iteration: 1 },
					{ repeat: REPEAT_UUID, iteration: 1 },
					{ repeat: middle, iteration: 1 },
					{ repeat: inner, iteration: 2 },
				],
			},
		};
		const claim = { ...request, submissionReceipt: receiptFor(request) };
		const result = await store.applySubmission(claim);
		const [first, second] = result.operations.filter(
			({ operationUuid }) => operationUuid === OP_A,
		);
		if (!first?.caseId || !second?.caseId)
			throw new Error("Both enclosing rows must create a case.");
		expect(first.caseId).not.toBe(second.caseId);
		expect(
			result.operations.map(({ operationUuid, caseId, executed }) => [
				operationUuid,
				caseId,
				executed,
			]),
		).toEqual([
			[OP_A, first.caseId, true],
			[OP_B, first.caseId, true],
			[OP_B, first.caseId, true],
			[OP_A, second.caseId, true],
			[OP_B, second.caseId, true],
		]);
		expect(await patientRow(store, first.caseId)).toMatchObject({
			case_name: "Case A",
			properties: { notes: "Last A", copy: first.caseId },
		});
		expect(await patientRow(store, second.caseId)).toMatchObject({
			case_name: "Case B",
			properties: { notes: "Only B", copy: second.caseId },
		});
		expect(await store.applySubmission(claim)).toEqual(result);
	});

	it("reads a blank ID from a hidden enclosing create without borrowing its sibling's ID", async () => {
		const store = makeStore();
		const child = testUuid("copy-case-id-repeat");
		const parent = envOp(
			operation({
				uuid: OP_A,
				id: "enclosing_case",
				action: "create",
				caseType: "patient",
				target: { kind: "new" },
				name: term(literal("Enclosing case")),
				forEach: { repeat: REPEAT_UUID },
			}),
		);
		const copy = envOp(
			operation({
				uuid: OP_B,
				id: "copy_enclosing_id",
				action: "create",
				caseType: "patient",
				target: { kind: "new" },
				name: term(literal("Nested case")),
				links: [
					{
						identifier: "parent",
						relationship: "child",
						targetType: "patient",
						target: { kind: "op", opUuid: OP_A },
					},
				],
				writes: [{ property: "copy", value: { kind: "id-of", opUuid: OP_A } }],
				forEach: { repeat: child },
			}),
		);
		const program = rootProgram([parent, copy], { sessionCaseId: null });
		const row = (position: number, step?: Uuid) => ({
			formFields: new Map(),
			repeatPositions: new Map([
				[REPEAT_UUID, position],
				...(step === undefined ? [] : [[step, 0] as const]),
			]),
		});
		const request: TestSubmissionArgs = {
			appId: APP_ID,
			ordinary: { kind: "none" },
			operations: {
				...program,
				scopes: [
					...program.scopes,
					{ repeat: REPEAT_UUID, iterations: [row(0), row(1)] },
					{ repeat: child, iterations: [row(0, child), row(1, child)] },
				],
				effectOrder: [
					{ repeat: REPEAT_UUID, iteration: 0, operationUuids: [OP_A] },
					{ repeat: child, iteration: 0, operationUuids: [OP_B] },
					{
						repeat: REPEAT_UUID,
						iteration: 1,
						operationUuids: [OP_A],
						absent: true,
					},
					{ repeat: child, iteration: 1, operationUuids: [OP_B] },
				],
			},
		};
		const claim = { ...request, submissionReceipt: receiptFor(request) };
		const result = await store.applySubmission(claim);
		expect(result.operations.map(({ operationUuid }) => operationUuid)).toEqual(
			[OP_A, OP_B, OP_B],
		);
		const [enclosing, live, hidden] = result.operations;
		expect(await patientRow(store, live.caseId)).toMatchObject({
			parent_case_id: enclosing.caseId,
			properties: { copy: enclosing.caseId },
		});
		const hiddenCase = await patientRow(store, hidden.caseId);
		expect(hiddenCase?.parent_case_id).toBeNull();
		expect(hiddenCase?.properties.copy ?? "").toBe("");
		expect(await store.applySubmission(claim)).toEqual(result);
	});

	it("commits a root's opening ID even after the answer changes", async () => {
		const store = makeStore();
		const exact = operation({
			uuid: OP_A,
			id: "opened_patient",
			action: "create",
			caseType: "patient",
			target: { kind: "new", expr: term(formField(KEY_FIELD)) },
			name: term(literal("Opened patient")),
		});
		const program = rootProgram([envOp(exact)], {
			sessionCaseId: null,
			formFields: [[KEY_FIELD, "later-worker-answer"]],
		});
		const request: TestSubmissionArgs = {
			appId: APP_ID,
			ordinary: { kind: "none" },
			operations: {
				...program,
				openingCreateIds: new Map([[OP_A, "opened-case-id"]]),
			},
		};
		const claim = { ...request, submissionReceipt: receiptFor(request) };
		const result = await store.applySubmission(claim);
		expect(result.operations[0]).toMatchObject({
			caseId: "opened-case-id",
			operationUuid: OP_A,
			executed: true,
		});
		expect(await patientRow(store, "later-worker-answer")).toBeUndefined();
		expect(await store.applySubmission(claim)).toEqual(result);
	});

	it("evaluates exact create IDs for each live repeat row and reuses only authorized cases", async () => {
		const store = makeStore();
		await seedSessionPatient(store);
		const known = await patientRow(store, SESSION_CASE_ID);
		if (!known) throw new Error("Expected the authorized case.");
		const condition = eq(formField(FLAG_FIELD), literal("create"));
		const operationWithExactId = operation({
			uuid: OP_A,
			id: "exact_patient",
			action: "create",
			caseType: "patient",
			target: { kind: "new", expr: term(formField(KEY_FIELD)) },
			name: term(literal("New name")),
			forEach: { repeat: REPEAT_UUID },
			condition,
		});
		const program = rootProgram([envOp(operationWithExactId)], {
			sessionCaseId: null,
		});
		const request: TestSubmissionArgs = {
			appId: APP_ID,
			ordinary: { kind: "none" },
			operations: {
				...program,
				openingReads: {
					cases: { rows: [], indices: [], propertyTypes: {} },
					currentOwnerIds: [ACTOR],
				},
				scopes: [
					...program.scopes,
					{
						repeat: REPEAT_UUID,
						iterations: [
							{
								formFields: new Map([
									[KEY_FIELD, "raw-exact-id"],
									[FLAG_FIELD, "create"],
								]),
							},
							{
								formFields: new Map([
									[KEY_FIELD, SESSION_CASE_ID],
									[FLAG_FIELD, "create"],
								]),
							},
							{
								formFields: new Map([
									[KEY_FIELD, ""],
									[FLAG_FIELD, "skip"],
								]),
							},
						],
					},
				],
			},
		};
		const claim = { ...request, submissionReceipt: receiptFor(request) };
		await expect(store.applySubmission(claim)).rejects.toMatchObject({
			rejection: { kind: "target", reason: "not-found-or-out-of-scope" },
		});
		expect(await patientRow(store, "raw-exact-id")).toBeUndefined();
		expect((await patientRow(store, SESSION_CASE_ID))?.case_name).toBe("Alice");

		const operations = request.operations;
		if (!operations?.openingReads)
			throw new Error("Expected the form's signed opening reads.");
		const withKnown = {
			...claim,
			operations: {
				...operations,
				openingReads: {
					...operations.openingReads,
					cases: { ...operations.openingReads.cases, rows: [known] },
				},
			},
		};
		const saved = await store.applySubmission(withKnown);
		expect(
			saved.operations.map(({ caseId, executed }) => [caseId, executed]),
		).toEqual([
			["raw-exact-id", true],
			[SESSION_CASE_ID, true],
			["", false],
		]);
		expect((await patientRow(store, SESSION_CASE_ID))?.case_name).toBe(
			"New name",
		);
		expect((await patientRow(store, "raw-exact-id"))?.case_name).toBe(
			"New name",
		);
		expect(await store.applySubmission(withKnown)).toEqual(saved);
	});

	it("omits a conditional create owner before evaluation and keeps each row's resolved owner on replay", async () => {
		const store = makeStore();
		const root = operation({
			uuid: OP_A,
			id: "group_patient",
			action: "create",
			caseType: "patient",
			target: { kind: "new" },
			name: term(literal("Group patient")),
		});
		const repeating = operation({
			uuid: OP_B,
			id: "repeat_patient",
			action: "create",
			caseType: "patient",
			target: { kind: "new" },
			name: term(literal("Repeated patient")),
			forEach: { repeat: REPEAT_UUID },
			owner: term(formField(KEY_FIELD)),
			ownerCondition: eq(formField(FLAG_FIELD), literal("assign")),
		});
		const program = rootProgram([envOp(root), envOp(repeating)], {
			sessionCaseId: null,
		});
		const request: TestSubmissionArgs = {
			appId: APP_ID,
			ordinary: { kind: "none" },
			operations: {
				...program,
				groupDefaults: { owner: "team-1", operations: [OP_A, OP_B] },
				scopes: [
					...program.scopes,
					{
						repeat: REPEAT_UUID,
						iterations: [
							{ formFields: new Map([[FLAG_FIELD, "skip"]]) },
							{
								formFields: new Map([
									[FLAG_FIELD, "assign"],
									[KEY_FIELD, "supervisor-9"],
								]),
							},
						],
					},
				],
			},
		};
		const claim = { ...request, submissionReceipt: receiptFor(request) };
		const saved = await store.applySubmission(claim);
		expect(
			saved.operations.map(({ operationUuid, iteration }) => [
				operationUuid,
				iteration,
			]),
		).toEqual([
			[OP_A, 0],
			[OP_B, 0],
			[OP_B, 1],
		]);
		const rows = await Promise.all(
			saved.operations.map(({ caseId }) => patientRow(store, caseId)),
		);
		expect(rows.map((row) => row?.owner_id)).toEqual([
			"team-1",
			ACTOR,
			"supervisor-9",
		]);
		expect(await store.applySubmission(claim)).toEqual(saved);
	});

	it("keeps the existing update owner when its condition is false and still saves other values", async () => {
		const store = makeStore();
		await seedSessionPatient(store);
		const originalOwner = (await patientRow(store, SESSION_CASE_ID))?.owner_id;
		const update = envOp(
			operation({
				action: "update",
				caseType: "patient",
				target: { kind: "session" },
				owner: term(formField(KEY_FIELD)),
				ownerCondition: eq(formField(FLAG_FIELD), literal("transfer")),
				writes: [{ property: "notes", value: term(formField(FLAG_FIELD)) }],
			}),
		);
		const submitUpdate = (
			formFields: NonNullable<Parameters<typeof rootProgram>[1]>["formFields"],
		) =>
			submit(store, {
				appId: APP_ID,
				ordinary: followupOrdinary(),
				operations: rootProgram([update], { formFields }),
			});

		await submitUpdate([[FLAG_FIELD, "keep"]]);
		expect(await patientRow(store, SESSION_CASE_ID)).toMatchObject({
			owner_id: originalOwner,
			properties: { notes: "keep" },
		});
		await expect(
			submitUpdate([
				[FLAG_FIELD, "transfer"],
				[KEY_FIELD, ""],
			]),
		).rejects.toBeInstanceOf(SubmissionRejectedError);
		expect(await patientRow(store, SESSION_CASE_ID)).toMatchObject({
			owner_id: originalOwner,
			properties: { notes: "keep" },
		});
		await submitUpdate([
			[FLAG_FIELD, "transfer"],
			[KEY_FIELD, "supervisor-9"],
		]);
		expect(await patientRow(store, SESSION_CASE_ID)).toMatchObject({
			owner_id: "supervisor-9",
			properties: { notes: "transfer" },
		});
	});

	it.each([
		[null, "keep", ACTOR],
		["earlier-team", "keep", "earlier-team"],
		["earlier-team", "assign", "next-team"],
	])(
		"matches omitted and conditional create owners for an existing value %s and answer %s",
		async (prior, answer, storedOwner) => {
			const store = makeStore();
			const caseId = "conditional-create-record";
			if (prior !== null) {
				await seedPatient(store, caseId, "Existing name");
				await sql`update cases set owner_id = ${prior}
				where app_id = ${APP_ID} and case_id = ${caseId}`.execute(dbHandle.db);
			}
			const cases = await store.readDeviceCaseDatabase({
				appId: APP_ID,
				restoreScope: { ownerIds: [ACTOR, "earlier-team"] },
			});
			const create = envOp(
				operation({
					action: "create",
					caseType: "patient",
					target: { kind: "new", expr: term(literal(caseId)) },
					name: term(literal("Submitted name")),
					owner: term(literal("next-team")),
					ownerCondition: eq(formField(FLAG_FIELD), literal("assign")),
					placement: {
						kind: "save-to-case",
						path: ["create_patient"],
						createScalars: { noTextGuard: true, rawName: true, rawOwner: true },
					},
				}),
			);
			const request = {
				appId: APP_ID,
				ordinary: { kind: "none" } as const,
				operations: {
					...rootProgram([create], {
						sessionCaseId: null,
						formFields: [[FLAG_FIELD, answer]],
					}),
					openingCreateIds: new Map([[OP_A, caseId]]),
					openingReads: { cases, currentOwnerIds: [ACTOR, "earlier-team"] },
				},
			};
			const result = await submit(store, {
				...request,
				submissionReceipt: receiptFor(request),
			});
			const device = result.caseDatabasePatch?.rows.find(
				({ case_id }) => case_id === caseId,
			);
			expect(device).toMatchObject({
				case_name: "Submitted name",
				owner_id: answer === "assign" ? "next-team" : ACTOR,
			});
			expect(await patientRow(store, caseId)).toMatchObject({
				case_name: "Submitted name",
				owner_id: storedOwner,
			});
		},
	);

	it("keeps the initial owner and applies an optional later owner on the same fresh case", async () => {
		const store = makeStore();
		const create = envOp(
			operation({
				action: "create",
				caseType: "patient",
				target: { kind: "new" },
				name: term(literal("New patient")),
				owner: term(literal("team-1")),
				ownerAfterCreate: {
					value: term(formField(KEY_FIELD)),
					condition: eq(formField(FLAG_FIELD), literal("transfer")),
				},
				writes: [{ property: "notes", value: term(formField(FLAG_FIELD)) }],
			}),
		);
		const submitCreate = (
			formFields: NonNullable<Parameters<typeof rootProgram>[1]>["formFields"],
		) =>
			submit(store, {
				appId: APP_ID,
				ordinary: { kind: "none" },
				operations: rootProgram([create], { formFields, sessionCaseId: null }),
			});

		const kept = await submitCreate([[FLAG_FIELD, "keep"]]);
		const keptId = kept.operations[0].caseId;
		expect(kept.operations).toHaveLength(1);
		expect(await patientRow(store, keptId)).toMatchObject({
			owner_id: "team-1",
			properties: { notes: "keep" },
		});
		await expect(
			submitCreate([
				[FLAG_FIELD, "transfer"],
				[KEY_FIELD, ""],
			]),
		).rejects.toBeInstanceOf(SubmissionRejectedError);
		const rowsAfterRefusal = await store.query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "patient",
			includeHeld: true,
		});
		expect(rowsAfterRefusal.map((row) => row.case_id)).toEqual([keptId]);
		expect(await patientRow(store, keptId)).toMatchObject({
			owner_id: "team-1",
			properties: { notes: "keep" },
		});
		const transferred = await submitCreate([
			[FLAG_FIELD, "transfer"],
			[KEY_FIELD, "team-2"],
		]);
		const transferredId = transferred.operations[0].caseId;
		expect(transferred.operations).toHaveLength(1);
		expect(transferredId).not.toBe(keptId);
		expect(await patientRow(store, transferredId)).toMatchObject({
			owner_id: "team-2",
			properties: { notes: "transfer" },
		});
	});

	it("applies authored case changes within a row and omits absent positions on replay", async () => {
		const store = makeStore();
		await seedSessionPatient(store);
		const write = (uuid: Uuid, id: string) =>
			envOp(
				operation({
					uuid,
					id,
					action: "update",
					caseType: "patient",
					target: { kind: "session" },
					forEach: { repeat: REPEAT_UUID },
					writes: [{ property: "notes", value: term(literal(id)) }],
				}),
			);
		const program = rootProgram([
			write(OP_A, "generated"),
			write(OP_B, "positioned"),
		]);
		const request: TestSubmissionArgs = {
			appId: APP_ID,
			ordinary: followupOrdinary(),
			operations: {
				...program,
				scopes: [
					...program.scopes,
					{
						repeat: REPEAT_UUID,
						iterations: [{ formFields: new Map() }, { formFields: new Map() }],
					},
				],
				effectOrder: [
					{ repeat: REPEAT_UUID, iteration: 0, operationUuids: [OP_B] },
					{ repeat: REPEAT_UUID, iteration: 0, operationUuids: [OP_A] },
					{
						repeat: REPEAT_UUID,
						iteration: 1,
						operationUuids: [OP_B],
						absent: true,
					},
					{ repeat: REPEAT_UUID, iteration: 1, operationUuids: [OP_A] },
				],
			},
		};
		const claim = { ...request, submissionReceipt: receiptFor(request) };
		const effects = await store.applySubmission(claim);
		expect(
			effects.operations.map((effect) => [
				effect.operationUuid,
				effect.iteration,
			]),
		).toEqual([
			[OP_B, 0],
			[OP_A, 0],
			[OP_A, 1],
		]);
		expect(await patientRow(store, SESSION_CASE_ID)).toMatchObject({
			properties: { notes: "generated" },
		});
		expect(await store.applySubmission(claim)).toEqual(effects);
	});

	it("runs repeat outer by selected case inner with one session anchor per case", async () => {
		const store = makeStore();
		await seedPatient(store, SESSION_CASE_ID, "Alice");
		await seedPatient(store, SECOND_SESSION_CASE_ID, "Bob");
		const caseIds = [SESSION_CASE_ID, SECOND_SESSION_CASE_ID];

		const result = await submit(store, {
			appId: APP_ID,
			ordinary: {
				kind: "followup",
				caseIds,
				selection: { kind: "multiple", maximum: 2 },
				caseType: "patient",
			},
			operations: {
				formUuid: FORM_UUID,
				sessionCaseIds: caseIds,
				operations: [
					envOp(
						operation({
							action: "update",
							caseType: "patient",
							target: { kind: "session" },
							writes: [
								{ property: "notes", value: term(formField(KEY_FIELD)) },
							],
							forEach: { repeat: REPEAT_UUID },
						}),
					),
				],
				scopes: [
					{ iterations: [{ formFields: new Map() }] },
					{
						repeat: REPEAT_UUID,
						iterations: [
							{ formFields: new Map([[KEY_FIELD, "first"]]) },
							{ formFields: new Map([[KEY_FIELD, "second"]]) },
						],
					},
				],
				caseTypeSchemas: SCHEMAS,
			},
		});

		expect(result.primaryCaseIds).toEqual(caseIds);
		expect(
			result.operations.map(({ iteration, selection, caseId }) => ({
				iteration,
				selection,
				caseId,
			})),
		).toEqual([
			{ iteration: 0, selection: 0, caseId: SESSION_CASE_ID },
			{ iteration: 0, selection: 1, caseId: SECOND_SESSION_CASE_ID },
			{ iteration: 1, selection: 0, caseId: SESSION_CASE_ID },
			{ iteration: 1, selection: 1, caseId: SECOND_SESSION_CASE_ID },
		]);
		for (const caseId of caseIds) {
			expect((await patientRow(store, caseId))?.properties).toMatchObject({
				notes: "second",
			});
		}
	});

	it("closes every selected case in selection order after its own change", async () => {
		const store = makeStore();
		await seedPatient(store, SESSION_CASE_ID, "Alice");
		await seedPatient(store, SECOND_SESSION_CASE_ID, "Bob");
		const caseIds = [SECOND_SESSION_CASE_ID, SESSION_CASE_ID];

		const result = await submit(store, {
			appId: APP_ID,
			ordinary: {
				kind: "close",
				caseIds,
				selection: { kind: "multiple", maximum: 4 },
				caseType: "patient",
			},
			operations: {
				...ownProgram("close", [
					ownOp({ writes: literalWrites({ notes: "final" }) }),
				]),
				sessionCaseIds: caseIds,
			},
		});

		expect(result.primaryCaseIds).toEqual(caseIds);
		expect(result.createdChildren).toEqual([]);
		expect(
			result.operations.map(({ action, selection, caseId, executed }) => ({
				action,
				selection,
				caseId,
				executed,
			})),
		).toEqual(
			caseIds.map((caseId, selection) => ({
				action: "own",
				selection,
				caseId,
				executed: true,
			})),
		);
		for (const caseId of caseIds) {
			const row = await patientRow(store, caseId);
			expect(row?.status).toBe("closed");
			expect(row?.properties).toMatchObject({ notes: "final" });
		}
	});

	it("rolls back the receipt on stale selection and accepts an exact retry", async () => {
		const store = makeStore();
		await seedPatient(store, SESSION_CASE_ID, "Alice");
		const submissionReceipt: SubmissionReceiptClaim = {
			entryKey: "multi-selection-retry",
			formUuid: FORM_UUID,
			expectedAppMutationSeq: 0,
			blueprintDigest: "0".repeat(64),
			requestDigest: "multi-selection-retry-request",
		};
		const caseIds = [SESSION_CASE_ID, SECOND_SESSION_CASE_ID];
		const args = {
			appId: APP_ID,
			submissionReceipt,
			ordinary: {
				kind: "close" as const,
				caseIds,
				selection: { kind: "multiple" as const, maximum: 2 },
				caseType: "patient",
			},
			operations: {
				...ownProgram("close", [
					ownOp({ writes: literalWrites({ notes: "done" }) }),
				]),
				sessionCaseIds: caseIds,
			},
		};

		const firstError = await rejection(submit(store, args));
		expect(firstError.rejection).toMatchObject({
			kind: "selection",
			reason: "not-found-or-out-of-scope",
			caseId: SECOND_SESSION_CASE_ID,
		});
		expect((await patientRow(store, SESSION_CASE_ID))?.status).toBe("open");
		const receiptCount = await sql<{ count: string }>`
			SELECT count(*)::text AS count
			FROM form_submission_intents
			WHERE app_id = ${APP_ID} AND entry_key = ${submissionReceipt.entryKey}
		`.execute(dbHandle.db);
		expect(receiptCount.rows[0]?.count).toBe("0");

		await seedPatient(store, SECOND_SESSION_CASE_ID, "Bob");
		const accepted = await submit(store, args);
		expect(await submit(store, args)).toEqual(accepted);
		const acceptedReceipt = await sql<{ result: unknown }>`
			SELECT result
			FROM form_submission_intents
			WHERE app_id = ${APP_ID} AND entry_key = ${submissionReceipt.entryKey}
		`.execute(dbHandle.db);
		expect(acceptedReceipt.rows[0]?.result).toMatchObject({
			createdChildren: [],
			operations: accepted.operations,
		});
		expect(acceptedReceipt.rows[0]?.result).not.toHaveProperty("childCaseIds");
		for (const caseId of caseIds) {
			expect((await patientRow(store, caseId))?.status).toBe("closed");
		}
	});
});

// ---------------------------------------------------------------
// Pre-submission snapshot semantics
// ---------------------------------------------------------------

describe("pre-submission snapshot", () => {
	it("keeps one selected case in scope for every operation and preserves authored order", async () => {
		const store = makeStore();
		await seedSessionPatient(store, { notes: "original" });
		const result = await submit(store, {
			appId: APP_ID,
			ordinary: followupOrdinary(),
			operations: rootProgram([
				envOp(
					operation({
						uuid: OP_A,
						writes: [{ property: "notes", value: term(literal("first")) }],
					}),
				),
				envOp(
					operation({
						uuid: OP_B,
						id: "create_visit",
						action: "create",
						caseType: "visit",
						target: { kind: "new" },
						condition: eq(prop("patient", "notes"), literal("original")),
						name: term(prop("patient", "case_name")),
						writes: [
							{ property: "outcome", value: term(prop("patient", "notes")) },
						],
						links: [
							{
								identifier: "parent",
								targetType: "patient",
								target: { kind: "session" },
								relationship: "child",
							},
						],
					}),
				),
				envOp(
					operation({
						uuid: OP_C,
						id: "last_write",
						target: {
							kind: "expression",
							expr: term(literal(SESSION_CASE_ID)),
						},
						writes: [{ property: "notes", value: term(literal("last")) }],
					}),
					{ expressionSnapshotTypes: { target: "patient", links: new Map() } },
				),
			]),
		});
		expect(result.operations.map((item) => item.operationUuid)).toEqual([
			OP_A,
			OP_B,
			OP_C,
		]);
		expect((await patientRow(store, SESSION_CASE_ID))?.properties.notes).toBe(
			"last",
		);
		const visits = await store.query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "visit",
		});
		expect(visits).toHaveLength(1);
		expect(visits[0]).toMatchObject({
			case_name: "Alice",
			parent_case_id: SESSION_CASE_ID,
			properties: { outcome: "original" },
		});
	});

	it.each(["parent", "my-parent"])(
		"makes one child under each selected case using the %s connection",
		async (identifier) => {
			const store = makeStore();
			await seedPatient(store, SESSION_CASE_ID, "Alice", { notes: "alice" });
			await seedPatient(store, SECOND_SESSION_CASE_ID, "Bob", { notes: "bob" });
			const caseIds = [SECOND_SESSION_CASE_ID, SESSION_CASE_ID];
			const result = await submit(store, {
				appId: APP_ID,
				ordinary: {
					kind: "followup",
					caseIds,
					selection: { kind: "multiple", maximum: 2 },
					caseType: "patient",
				},
				operations: {
					...rootProgram([
						envOp(
							operation({
								uuid: OP_A,
								id: "visit",
								action: "create",
								caseType: "visit",
								target: { kind: "new" },
								name: term(literal("Visit")),
								links: [
									{
										identifier,
										targetType: "patient",
										target: { kind: "session" },
										relationship: "child",
									},
								],
							}),
						),
					]),
					sessionCaseIds: caseIds,
				},
			});
			expect(result.operations.map((item) => item.operationUuid)).toEqual([
				OP_A,
				OP_A,
			]);
			const visits = await store.query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "visit",
			});
			expect(visits.map((visit) => visit.parent_case_id).sort()).toEqual(
				identifier === "parent" ? [...caseIds].sort() : [null, null],
			);
			const visitIds = visits.map(({ case_id }) => case_id);
			expect(new Set(visitIds).size).toBe(2);
			const device = await store.readCaseDatabasePatch({
				appId: APP_ID,
				caseIds: visitIds,
			});
			const links = device.indices.filter(({ case_id }) =>
				visitIds.includes(case_id),
			);
			expect(links.map(({ identifier }) => identifier)).toEqual([
				identifier,
				identifier,
			]);
			expect(links.map(({ ancestor_id }) => ancestor_id).sort()).toEqual(
				[...caseIds].sort(),
			);
		},
	);

	it("refuses a link to the loaded case on a batch operation that runs once for the form", async () => {
		const store = makeStore();
		await seedSessionPatient(store);
		const ordinary = followupOrdinary();
		const error = await rejection(
			submit(store, {
				appId: APP_ID,
				ordinary: { ...ordinary, selection: { kind: "multiple", maximum: 2 } },
				operations: rootProgram([
					envOp(
						operation({
							action: "update",
							caseType: "patient",
							target: {
								kind: "expression",
								expr: term(literal(SESSION_CASE_ID)),
							},
							writes: [{ property: "notes", value: term(literal("linked")) }],
							links: [
								{
									identifier: "parent",
									targetType: "patient",
									target: { kind: "session" },
									relationship: "child",
								},
							],
						}),
					),
				]),
			}),
		);
		expect(error.rejection).toMatchObject({
			kind: "selection",
			reason: "session-link-not-supported",
		});
		expect((await patientRow(store, SESSION_CASE_ID))?.properties.notes).toBe(
			"original",
		);
	});

	it("every expression evaluates against pre-effect values", async () => {
		const store = makeStore();
		await seedSessionPatient(store, { notes: "original" });

		await submit(store, {
			appId: APP_ID,
			ordinary: { kind: "none" },
			operations: rootProgram([
				envOp(
					operation({
						uuid: OP_A,
						id: "op_a",
						action: "update",
						caseType: "patient",
						target: { kind: "session" },
						writes: [{ property: "notes", value: term(literal("changed")) }],
					}),
				),
				envOp(
					operation({
						uuid: OP_B,
						id: "op_b",
						action: "update",
						caseType: "patient",
						target: { kind: "session" },
						// Reads the SNAPSHOT value of `notes`, not op_a's
						// effect — the device's calculates all run against the
						// immutable pre-submission casedb.
						writes: [
							{ property: "copy", value: term(prop("patient", "notes")) },
						],
					}),
				),
			]),
		});

		const row = await patientRow(store, SESSION_CASE_ID);
		expect(row?.properties).toMatchObject({
			notes: "changed",
			copy: "original",
		});
	});
});

// ---------------------------------------------------------------
// Blank writes — the wire's '' projected onto typed storage
// ---------------------------------------------------------------

describe("blank writes", () => {
	it("an explicit blank external_id write stores an empty scalar, never a JSONB removal", async () => {
		const store = makeStore();
		await seedSessionPatient(store);

		await submit(store, {
			appId: APP_ID,
			ordinary: { kind: "none" },
			operations: rootProgram([
				envOp(
					operation({
						uuid: OP_A,
						action: "update",
						caseType: "patient",
						target: { kind: "session" },
						writes: [
							{ property: "external_id", value: term(literal(" \t\r\n ")) },
						],
					}),
				),
			]),
		});

		const row = await patientRow(store, SESSION_CASE_ID);
		expect(row?.external_id).toBe("");
		expect(row?.properties).not.toHaveProperty("external_id");
	});

	it("an emitted blank replaces the previous number with empty text", async () => {
		const store = makeStore();
		// `age` holds a value; `prior_age` is absent, so the int→int
		// write below evaluates SQL NULL — the device's calculate writes
		// an empty leaf, which HQ stores as empty text.
		await seedSessionPatient(store, { notes: "original", age: 30 });

		await submit(store, {
			appId: APP_ID,
			ordinary: { kind: "none" },
			operations: rootProgram([
				envOp(
					operation({
						uuid: OP_A,
						action: "update",
						caseType: "patient",
						target: { kind: "session" },
						writes: [
							{ property: "age", value: term(prop("patient", "prior_age")) },
							{ property: "notes", value: term(literal("still here")) },
						],
					}),
				),
			]),
		});

		const row = await patientRow(store, SESSION_CASE_ID);
		expect(row?.properties).toMatchObject({ notes: "still here" });
		expect(row?.properties).toHaveProperty("age", "");
	});

	it.each([true, false])(
		"keeps submitted emptiness and numeric spelling on the device (signed opening: %s)",
		async (signed) => {
			const store = makeStore();
			await seedSessionPatient(store, {
				notes: "Original",
				seen_at: "2026-04-17T18:00:00.000000Z",
			});
			const cases = await store.readDeviceCaseDatabase({
				appId: APP_ID,
				restoreScope: { ownerIds: [ACTOR] },
			});
			const result = await submit(store, {
				appId: APP_ID,
				ordinary: followupOrdinary("followup"),
				operations: {
					...ownProgram(
						"followup",
						[
							ownOp({
								writes: [
									{ property: "seen_at", value: term(formField(FLAG_FIELD)) },
									{ property: "weight", value: term(literal(21)) },
								],
							}),
						],
						{ formFields: [[FLAG_FIELD, ""]] },
					),
					formFieldTypes: new Map([[FLAG_FIELD, "datetime"]]),
					...(signed && { openingReads: { cases, currentOwnerIds: [ACTOR] } }),
				},
			});
			expect(result.caseDatabasePatch?.rows[0]?.properties).toEqual({
				notes: "Original",
				seen_at: "",
				weight: "21",
			});
			const restored = await store.readDeviceCaseDatabase({
				appId: APP_ID,
				restoreScope: { ownerIds: [ACTOR] },
			});
			expect(restored.rows[0]?.properties).toEqual({
				notes: "Original",
				seen_at: "",
				weight: "21",
			});
			expect(
				restoredCaseValue(
					restored.rows[0],
					"weight",
					restored.rows[0].properties.weight,
				),
			).toBe("21");
		},
	);

	it("reads a present empty number in the next signed form without a storage cast error", async () => {
		const store = makeStore();
		await seedSessionPatient(store, { age: 30, prior_age: 15 });
		const restore = () =>
			store.readDeviceCaseDatabase({
				appId: APP_ID,
				restoreScope: { ownerIds: [ACTOR] },
			});
		const opened = await restore();
		const first = await submit(store, {
			appId: APP_ID,
			ordinary: followupOrdinary("followup"),
			operations: {
				...ownProgram(
					"followup",
					[
						ownOp({
							writes: [{ property: "age", value: term(formField(FLAG_FIELD)) }],
						}),
					],
					{ formFields: [[FLAG_FIELD, ""]] },
				),
				formFieldTypes: new Map([[FLAG_FIELD, "int"]]),
				openingReads: { cases: opened, currentOwnerIds: [ACTOR] },
			},
		});
		const cases = first.caseDatabasePatch;
		if (cases === undefined)
			throw new Error("Expected the case change on the device");
		expect(cases.rows[0]?.properties).toEqual({ age: "", prior_age: 15 });
		expect((await patientRow(store, SESSION_CASE_ID))?.properties).toEqual({
			age: "",
			prior_age: 15,
		});
		const synced = await restore();
		expect(synced.rows[0]?.properties).toEqual({ age: "", prior_age: 15 });
		const second = await submit(store, {
			appId: APP_ID,
			ordinary: followupOrdinary("followup"),
			operations: {
				...ownProgram("followup", [
					ownOp({
						writes: [
							{ property: "prior_age", value: term(prop("patient", "age")) },
						],
					}),
				]),
				openingReads: { cases: synced, currentOwnerIds: [ACTOR] },
			},
		});
		expect(second.caseDatabasePatch?.rows[0]?.properties).toEqual({
			age: "",
			prior_age: "",
		});
		expect((await patientRow(store, SESSION_CASE_ID))?.properties).toEqual({
			age: "",
			prior_age: "",
		});
	});

	it("finds a cleared choice list as blank and as a present term after the next restore", async () => {
		const store = makeStore();
		await seedSessionPatient(store, { meds: ["rifampin"] });
		await seedPatient(store, SECOND_SESSION_CASE_ID, "Never had medication");
		await seedPatient(store, THIRD_SESSION_CASE_ID, "Active medication", {
			meds: ["isoniazid"],
		});
		const result = await submit(store, {
			appId: APP_ID,
			ordinary: followupOrdinary("followup"),
			operations: ownProgram(
				"followup",
				[
					ownOp({
						writes: [{ property: "meds", value: term(formField(MEDS_FIELD)) }],
					}),
				],
				{ formFields: [[MEDS_FIELD, []]] },
			),
		});
		expect(result.caseDatabasePatch?.rows[0]?.properties).toEqual({ meds: [] });
		const restored = await store.readDeviceCaseDatabase({
			appId: APP_ID,
			restoreScope: { ownerIds: [ACTOR] },
		});
		expect(
			restored.rows.find((row) => row.case_id === SESSION_CASE_ID)?.properties,
		).toEqual({ meds: [] });
		const meds = prop("patient", "meds");
		const ordinary = await store.query({
			appId: APP_ID,
			caseType: "patient",
			reading: SEARCH_READING,
			caseTypeSchemas: SCHEMAS,
			predicate: isBlank(meds),
		});
		expect(ordinary.map((row) => row.case_id).sort()).toEqual([
			SESSION_CASE_ID,
			SECOND_SESSION_CASE_ID,
		]);
		const exact = await store.query({
			appId: APP_ID,
			caseType: "patient",
			reading: SEARCH_READING,
			caseTypeSchemas: SCHEMAS,
			predicate: eq(meds, valueList(term(literal("")))),
		});
		expect(exact.map((row) => row.case_id)).toEqual([SESSION_CASE_ID]);
	});

	it("an emitted blank on a fresh create introduces the property", async () => {
		const store = makeStore();

		await submit(store, {
			appId: APP_ID,
			ordinary: { kind: "none" },
			operations: rootProgram(
				[
					envOp(
						operation({
							uuid: OP_A,
							action: "create",
							caseType: "visit",
							target: { kind: "new" },
							name: term(literal("Visit A")),
							writes: [{ property: "outcome", value: term(literal("")) }],
						}),
					),
				],
				{ sessionCaseId: null },
			),
		});

		const visits = await store.query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "visit",
		});
		expect(visits).toHaveLength(1);
		expect(visits[0]?.properties).toHaveProperty("outcome", "");
	});

	it("a create's write saved only when changed saves a given answer and nothing for a blank one", async () => {
		// HQ's `edit` compares the new case's casedb leaf, which a new case
		// lacks, so its empty text differs from any answer but a blank one
		// (`XFormCaseBlock.add_case_updates`).
		const store = makeStore();
		const create = (name: string, outcome: string) =>
			submit(store, {
				appId: APP_ID,
				ordinary: { kind: "none" },
				operations: rootProgram(
					[
						envOp(
							operation({
								uuid: OP_A,
								action: "create",
								caseType: "visit",
								target: { kind: "new" },
								name: term(literal(name)),
								writes: [
									{
										property: "outcome",
										value: term(literal(outcome)),
										onlyIfChanged: true,
									},
								],
							}),
						),
					],
					{ sessionCaseId: null },
				),
			});
		await create("Blank", "");
		await create("Seen", "seen");
		const visits = await store.query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "visit",
		});
		const byName = new Map(visits.map((row) => [row.case_name, row]));
		expect(byName.get("Blank")?.properties).not.toHaveProperty("outcome");
		expect(byName.get("Seen")?.properties.outcome).toBe("seen");
	});
});

// ---------------------------------------------------------------
// Conditions and guards
// ---------------------------------------------------------------

describe("conditions", () => {
	it("a false condition skips the operation and its guarded consumers", async () => {
		const store = makeStore();
		const condition = eq(formField(FLAG_FIELD), literal("yes"));

		const result = await submit(store, {
			appId: APP_ID,
			ordinary: { kind: "none" },
			operations: rootProgram(
				[
					envOp(
						operation({
							uuid: OP_A,
							id: "op_a",
							action: "create",
							caseType: "visit",
							target: { kind: "new" },
							name: term(literal("Conditional visit")),
							condition,
						}),
					),
					// The consumer inherits the producer's condition — a
					// skipped create never leaks its allocated id into a
					// dangling update.
					envOp(
						operation({
							uuid: OP_B,
							id: "op_b",
							action: "update",
							caseType: "visit",
							target: { kind: "op", opUuid: OP_A },
							writes: [
								{ property: "outcome", value: term(literal("visited")) },
							],
						}),
						{ guardConditions: [condition] },
					),
				],
				{ formFields: [[FLAG_FIELD, "no"]], sessionCaseId: null },
			),
		});

		expect(
			await store.query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "visit",
			}),
		).toHaveLength(0);
		expect(result.operations.map((entry) => entry.executed)).toEqual([
			false,
			false,
		]);
	});

	it("a skipped authored-key create holds its blank-key failure", async () => {
		const store = makeStore();

		// The wire never runs an irrelevant block's calculate, so a blank
		// key on a false-conditioned create must not reject the envelope
		// — the allocation holds the failure and discards it with the
		// skip.
		const result = await submit(store, {
			appId: APP_ID,
			ordinary: { kind: "none" },
			operations: rootProgram(
				[
					envOp(
						operation({
							uuid: OP_A,
							action: "create",
							caseType: "visit",
							target: { kind: "new", idFrom: KEY_FIELD },
							name: term(literal("Never made")),
							condition: eq(formField(FLAG_FIELD), literal("yes")),
						}),
					),
				],
				{
					formFields: [
						[KEY_FIELD, ""],
						[FLAG_FIELD, "no"],
					],
					sessionCaseId: null,
				},
			),
		});

		expect(result.operations).toEqual([
			expect.objectContaining({ executed: false }),
		]);
		expect(
			await store.query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "visit",
			}),
		).toHaveLength(0);
	});

	it("a true condition executes the chain", async () => {
		const store = makeStore();
		const condition = eq(formField(FLAG_FIELD), literal("yes"));

		const result = await submit(store, {
			appId: APP_ID,
			ordinary: { kind: "none" },
			operations: rootProgram(
				[
					envOp(
						operation({
							uuid: OP_A,
							id: "op_a",
							action: "create",
							caseType: "visit",
							target: { kind: "new" },
							name: term(literal("Conditional visit")),
							condition,
						}),
					),
					envOp(
						operation({
							uuid: OP_B,
							id: "op_b",
							action: "update",
							caseType: "visit",
							target: { kind: "op", opUuid: OP_A },
							writes: [
								{ property: "outcome", value: term(literal("visited")) },
							],
						}),
						{ guardConditions: [condition] },
					),
				],
				{ formFields: [[FLAG_FIELD, "yes"]], sessionCaseId: null },
			),
		});

		const visits = await store.query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "visit",
		});
		expect(visits).toHaveLength(1);
		expect(visits[0]?.properties).toMatchObject({ outcome: "visited" });
		expect(result.operations.map((entry) => entry.executed)).toEqual([
			true,
			true,
		]);
	});

	it("a false write condition skips just that write", async () => {
		const store = makeStore();
		await seedSessionPatient(store);

		await submit(store, {
			appId: APP_ID,
			ordinary: { kind: "none" },
			operations: rootProgram(
				[
					envOp(
						operation({
							uuid: OP_A,
							action: "update",
							caseType: "patient",
							target: { kind: "session" },
							writes: [
								{ property: "notes", value: term(literal("kept")) },
								{
									property: "copy",
									value: term(literal("dropped")),
									condition: eq(formField(FLAG_FIELD), literal("yes")),
								},
							],
						}),
					),
				],
				{ formFields: [[FLAG_FIELD, "no"]] },
			),
		});

		const row = await patientRow(store, SESSION_CASE_ID);
		expect(row?.properties).toMatchObject({ notes: "kept" });
		expect(row?.properties).not.toHaveProperty("copy");
	});
});

// ---------------------------------------------------------------
// Target reauthorization
// ---------------------------------------------------------------

describe("expression target reauthorization", () => {
	it("a foreign-Project id collapses to not-found", async () => {
		const storeB = makeStore(PROJECT_B, "worker-2");
		await seedSchemas(storeB, FOREIGN_APP_ID);
		const foreign = await storeB.insert({
			appId: FOREIGN_APP_ID,
			row: {
				case_type: "patient",
				case_name: "Foreign",
				status: "open",
				properties: "{}",
			},
		});

		const storeA = makeStore();
		const err = await rejection(
			submit(storeA, {
				appId: APP_ID,
				ordinary: { kind: "none" },
				operations: rootProgram(
					[
						envOp(
							operation({
								uuid: OP_A,
								action: "update",
								caseType: "patient",
								target: {
									kind: "expression",
									expr: term(literal(foreign.caseId)),
								},
								writes: [{ property: "notes", value: term(literal("x")) }],
							}),
							{
								expressionSnapshotTypes: {
									target: "patient",
									links: new Map(),
								},
							},
						),
					],
					{ sessionCaseId: null },
				),
			}),
		);
		expect(err.rejection).toMatchObject({
			kind: "target",
			reason: "not-found-or-out-of-scope",
		});
	});

	it("a wrong-type row reports case-type-mismatch after Project authorization", async () => {
		const store = makeStore();
		const visit = await store.insert({
			appId: APP_ID,
			row: {
				case_type: "visit",
				case_name: "V",
				status: "open",
				properties: "{}",
			},
		});

		const err = await rejection(
			submit(store, {
				appId: APP_ID,
				ordinary: { kind: "none" },
				operations: rootProgram(
					[
						envOp(
							operation({
								uuid: OP_A,
								action: "update",
								caseType: "patient",
								target: {
									kind: "expression",
									expr: term(literal(visit.caseId)),
								},
								writes: [{ property: "notes", value: term(literal("x")) }],
							}),
							{
								expressionSnapshotTypes: {
									target: "patient",
									links: new Map(),
								},
							},
						),
					],
					{ sessionCaseId: null },
				),
			}),
		);
		expect(err.rejection).toMatchObject({
			kind: "target",
			reason: "case-type-mismatch",
		});
	});

	it("a held case is unreachable as an expression target", async () => {
		const store = makeStore();
		await seedSessionPatient(store);
		// Park a value on the session case — an active kept entry HOLDS
		// the case out of every runtime read, this resolution included.
		await dbHandle.pool.query(
			`INSERT INTO parked_case_values (app_id, case_id, case_type, property, original_value, reason, from_type, to_type)
			 VALUES ($1, $2, 'patient', 'age', '"x"', 'test park', 'text', 'int')`,
			[APP_ID, SESSION_CASE_ID],
		);

		const err = await rejection(
			submit(store, {
				appId: APP_ID,
				ordinary: { kind: "none" },
				operations: rootProgram(
					[
						envOp(
							operation({
								uuid: OP_A,
								action: "update",
								caseType: "patient",
								target: {
									kind: "expression",
									expr: term(literal(SESSION_CASE_ID)),
								},
								writes: [{ property: "notes", value: term(literal("x")) }],
							}),
							{
								expressionSnapshotTypes: {
									target: "patient",
									links: new Map(),
								},
							},
						),
					],
					{ sessionCaseId: null },
				),
			}),
		);
		expect(err.rejection).toMatchObject({
			kind: "target",
			reason: "not-found-or-out-of-scope",
		});
	});
});

// ---------------------------------------------------------------
// Rolling type proof over the resolved sequence
// ---------------------------------------------------------------

describe("resolved sequence proof", () => {
	it("rejects a self-link", async () => {
		const store = makeStore();
		await seedSessionPatient(store);

		const err = await rejection(
			submit(store, {
				appId: APP_ID,
				ordinary: { kind: "none" },
				operations: rootProgram([
					envOp(
						operation({
							uuid: OP_A,
							action: "update",
							caseType: "patient",
							target: { kind: "session" },
							links: [
								{
									identifier: "buddy",
									targetType: "patient",
									target: { kind: "session" },
									relationship: "child",
								},
							],
						}),
					),
				]),
			}),
		);
		expect(err.rejection).toMatchObject({
			kind: "sequence",
			reason: "case-link-target-is-self",
			slot: "link:buddy",
		});
	});

	it("rejects a post-retype consumer expecting the old type", async () => {
		const store = makeStore();
		await seedSessionPatient(store);

		const err = await rejection(
			submit(store, {
				appId: APP_ID,
				ordinary: { kind: "none" },
				operations: rootProgram([
					envOp(
						operation({
							uuid: OP_A,
							id: "op_retype",
							action: "update",
							caseType: "patient",
							target: { kind: "session" },
							retype: "patient_v2",
						}),
					),
					envOp(
						operation({
							uuid: OP_B,
							id: "op_stale",
							action: "update",
							caseType: "patient",
							target: { kind: "session" },
							writes: [{ property: "notes", value: term(literal("x")) }],
						}),
					),
				]),
			}),
		);
		expect(err.rejection).toMatchObject({
			kind: "sequence",
			reason: "rolling-case-type-mismatch",
			operationUuid: OP_B,
		});
		// Nothing applied — the proof runs before the first effect.
		expect((await patientRow(store, SESSION_CASE_ID))?.case_type).toBe(
			"patient",
		);
	});

	it.each(["yes", "no"])(
		"replays a guarded retype after a native type change (%s)",
		async (answer) => {
			const store = makeStore();
			const caseId = `${PINNED_VECTOR_PREFIX}selected`;
			await seedPatient(store, caseId, "Earlier patient");
			const condition = eq(formField(FLAG_FIELD), literal("yes"));
			const target = { kind: "session" } as const;
			const outcome = submit(store, {
				appId: APP_ID,
				ordinary: { kind: "none" },
				operations: rootProgram(
					[
						envOp(
							operation({
								uuid: OP_A,
								action: "update",
								caseType: "patient",
								target,
								retype: "patient_v2",
								placement: {
									kind: "save-to-case",
									path: ["native_type"],
									noRetypeKeyGuard: true,
								},
							}),
						),
						envOp(
							operation({
								uuid: OP_B,
								action: "update",
								caseType: "patient",
								target,
								retype: "patient_v2",
								retypeCondition: condition,
								writes: [
									{ property: "notes", value: term(literal("After both")) },
								],
							}),
							{ directTargetTypes: new Set(["patient", "patient_v2"]) },
						),
					],
					{ sessionCaseId: caseId, formFields: [[FLAG_FIELD, answer]] },
				),
			});
			if (answer === "yes") {
				const result = await rejection(outcome);
				expect(result.rejection).toMatchObject({
					kind: "sequence",
					reason: "authored-key-identity-is-type-stable",
					operationUuid: OP_B,
				});
			} else {
				await outcome;
			}
			expect(await patientRow(store, caseId)).toMatchObject({
				case_type: "patient",
				properties: { notes: answer === "yes" ? "original" : "After both" },
			});
		},
	);

	it.each([false, true])(
		"projects a retained guard's case type into signed Preview (with a sibling write: %s)",
		async (writesNote) => {
			const store = makeStore();
			const caseId = `${PINNED_VECTOR_PREFIX}selected`;
			await seedPatient(store, caseId, "Opening patient");
			const cases = await store.readDeviceCaseDatabase({
				appId: APP_ID,
				restoreScope: { ownerIds: [ACTOR] },
			});
			const request = {
				appId: APP_ID,
				ordinary: { kind: "none" } as const,
				operations: {
					...rootProgram(
						[
							envOp(
								operation({
									uuid: OP_B,
									action: "update",
									caseType: "patient",
									target: { kind: "session" },
									retype: "patient_v2",
									retypeCondition: eq(formField(FLAG_FIELD), literal("yes")),
									placement: {
										kind: "save-to-case",
										path: ["change_type"],
										fixedRetypeGuardType: "patient_v2",
									},
									...(writesNote && {
										writes: [
											{
												property: "notes",
												value: term(literal("Kept sibling")),
											},
										],
									}),
								}),
							),
						],
						{ sessionCaseId: caseId, formFields: [[FLAG_FIELD, "no"]] },
					),
					openingReads: { cases, currentOwnerIds: [ACTOR] },
				},
			};
			const result = await submit(store, {
				...request,
				submissionReceipt: receiptFor(request),
			});
			const onDevice = result.caseDatabasePatch?.rows.find(
				(row) => row.case_id === caseId,
			);
			expect(onDevice).toMatchObject({
				case_type: "patient_v2",
				properties: { notes: writesNote ? "Kept sibling" : "original" },
			});
			const stored = await store.query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "patient_v2",
				includeHeld: true,
			});
			expect(stored.find((row) => row.case_id === caseId)).toMatchObject({
				case_type: onDevice?.case_type,
				properties: onDevice?.properties,
			});
		},
	);

	it.each([false, true])(
		"projects a saved guard type after a create with a separate link guard: %s",
		async (withLink) => {
			const store = makeStore();
			if (withLink) await seedSessionPatient(store);
			const cases = await store.readDeviceCaseDatabase({
				appId: APP_ID,
				restoreScope: { ownerIds: [ACTOR] },
			});
			const create = envOp(
				operation({
					action: "create",
					caseType: "patient",
					target: { kind: "new" },
					name: term(literal("Name from the create")),
					writes: literalWrites({ notes: "Saved before the guard" }),
					...(withLink && {
						links: [
							{
								identifier: "parent",
								targetType: "patient",
								target: {
									kind: "expression",
									expr: term(literal(SESSION_CASE_ID)),
								},
								relationship: "child",
							},
						],
					}),
					placement: {
						kind: "save-to-case",
						path: ["record_visit"],
						...(withLink
							? { fixedGuardTypes: { type: "scored", text: "patient_v2" } }
							: { fixedRetypeGuardType: "patient_v2" }),
					},
				}),
			);
			const request = {
				appId: APP_ID,
				ordinary: { kind: "none" } as const,
				operations: {
					...rootProgram([create], { sessionCaseId: null }),
					openingReads: { cases, currentOwnerIds: [ACTOR] },
				},
			};
			const result = await submit(store, {
				...request,
				submissionReceipt: receiptFor(request),
			});
			const [created] = result.operations;
			const expected = {
				case_type: "patient_v2",
				case_name: "Name from the create",
				properties: { notes: "Saved before the guard" },
			};
			expect(
				result.caseDatabasePatch?.rows.find(
					({ case_id }) => case_id === created.caseId,
				),
			).toMatchObject(expected);
			const stored = await store.query({
				appId: APP_ID,
				caseType: "patient_v2",
				reading: SEARCH_READING,
				includeHeld: true,
			});
			expect(
				stored.find(({ case_id }) => case_id === created.caseId),
			).toMatchObject(expected);
		},
	);

	it("keeps a reordered update's submitted property types when HQ applies a different create type first", async () => {
		const store = makeStore();
		const replacement: CaseType = {
			name: "reordered_person",
			properties: [
				{ name: "notes", label: proseText("Number note"), data_type: "int" },
				{ name: "age", label: proseText("Decimal age"), data_type: "decimal" },
			],
		};
		const catalog = new Map([...SCHEMAS, [replacement.name, replacement]]);
		await seedSessionPatient(store, { notes: "Before", age: 7 });
		await store.applySchemaChange({
			appId: APP_ID,
			caseType: replacement.name,
			caseTypeSchemas: catalog,
		});
		const cases = await store.readDeviceCaseDatabase({
			appId: APP_ID,
			restoreScope: { ownerIds: [ACTOR] },
		});
		const updateBefore = envOp(
			operation({
				action: "update",
				target: { kind: "session" },
				writes: literalWrites({ notes: "Update before create", age: 8 }),
			}),
		);
		const createAfter = envOp(
			operation({
				uuid: OP_B,
				id: "replace_patient",
				action: "create",
				caseType: replacement.name,
				target: { kind: "new", expr: term(literal(SESSION_CASE_ID)) },
				name: term(literal("Create name")),
			}),
		);
		const request = {
			appId: APP_ID,
			ordinary: { kind: "none" } as const,
			operations: {
				...rootProgram([updateBefore, createAfter]),
				caseTypeSchemas: catalog,
				openingCreateIds: new Map([[OP_B, SESSION_CASE_ID]]),
				openingReads: { cases, currentOwnerIds: [ACTOR] },
			},
		};
		const result = await submit(store, {
			...request,
			submissionReceipt: receiptFor(request),
		});
		const expected = {
			case_type: replacement.name,
			case_name: "Create name",
			properties: { notes: "Update before create", age: "8" },
		};
		expect(
			result.caseDatabasePatch?.rows.find(
				({ case_id }) => case_id === SESSION_CASE_ID,
			),
		).toMatchObject(expected);
		const stored = await store.query({
			appId: APP_ID,
			caseType: replacement.name,
			reading: SEARCH_READING,
		});
		expect(
			stored.find(({ case_id }) => case_id === SESSION_CASE_ID),
		).toMatchObject(expected);
	});

	it("keeps the device's name until sync and HQ's create-first name in the store", async () => {
		// A rename sent before a create of the same existing case: the device
		// applies the blocks in the order sent, so the create's name stands
		// on it; HQ applies the create first, so the rename's name stands in
		// the store (`casexml/apps/case/xform.py::order_updates`).
		const store = makeStore();
		await seedSessionPatient(store, { notes: "Before" });
		const cases = await store.readDeviceCaseDatabase({
			appId: APP_ID,
			restoreScope: { ownerIds: [ACTOR] },
		});
		const renameBefore = envOp(
			operation({
				action: "update",
				target: { kind: "session" },
				rename: term(literal("Root name")),
				writes: literalWrites({ notes: "From the rename" }),
			}),
		);
		const createAfter = envOp(
			operation({
				uuid: OP_B,
				id: "repeat_patient",
				action: "create",
				caseType: "patient",
				target: { kind: "new", expr: term(literal(SESSION_CASE_ID)) },
				name: term(literal("Create name")),
			}),
		);
		const request = {
			appId: APP_ID,
			ordinary: { kind: "none" } as const,
			operations: {
				...rootProgram([renameBefore, createAfter]),
				openingCreateIds: new Map([[OP_B, SESSION_CASE_ID]]),
				openingReads: { cases, currentOwnerIds: [ACTOR] },
			},
		};
		const result = await submit(store, {
			...request,
			submissionReceipt: receiptFor(request),
		});
		expect(
			result.caseDatabasePatch?.rows.find(
				({ case_id }) => case_id === SESSION_CASE_ID,
			),
		).toMatchObject({
			case_name: "Create name",
			properties: { notes: "From the rename" },
		});
		const stored = await store.query({
			appId: APP_ID,
			caseType: "patient",
			reading: SEARCH_READING,
		});
		expect(
			stored.find(({ case_id }) => case_id === SESSION_CASE_ID),
		).toMatchObject({
			case_name: "Root name",
			properties: { notes: "From the rename" },
		});
	});

	it("rejects a retype of a merged duplicate-repeat authored identity", async () => {
		const store = makeStore();

		// Two iterations carrying the SAME key: both creates resolve to
		// one concrete id. The correlated retype then makes iteration
		// two's create meet a transitioned identity — exactly the
		// Core-vs-HQ divergence the resolved fold refuses. The authored
		// key's type-stability arm fires first, on the retype itself.
		const err = await rejection(
			submit(store, {
				appId: APP_ID,
				ordinary: { kind: "none" },
				operations: {
					formUuid: FORM_UUID,
					operations: [
						envOp(
							operation({
								uuid: OP_A,
								id: "op_make",
								action: "create",
								caseType: "patient",
								target: { kind: "new", idFrom: KEY_FIELD },
								name: term(literal("Made")),
								forEach: { repeat: REPEAT_UUID },
							}),
						),
						envOp(
							operation({
								uuid: OP_B,
								id: "op_retype",
								action: "update",
								caseType: "patient",
								target: { kind: "op", opUuid: OP_A },
								retype: "patient_v2",
								forEach: { repeat: REPEAT_UUID },
							}),
						),
					],
					scopes: [
						{ iterations: [{ formFields: new Map() }] },
						{
							repeat: REPEAT_UUID,
							iterations: [
								{ formFields: new Map([[KEY_FIELD, "same-key"]]) },
								{ formFields: new Map([[KEY_FIELD, "same-key"]]) },
							],
						},
					],
					caseTypeSchemas: SCHEMAS,
				},
			}),
		);
		expect(err.rejection).toMatchObject({
			kind: "sequence",
			reason: "authored-key-identity-is-type-stable",
		});
		expect(
			await store.query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "patient",
			}),
		).toHaveLength(0);
	});

	it("expands distinct iterations with their own bindings, iteration-major", async () => {
		const store = makeStore();

		// Two iterations with DISTINCT keys, values, and condition
		// outcomes: iteration one's consumer is skipped, iteration two's
		// executes. Pins per-iteration binding wiring, iteration-correlated
		// op-id resolution, and the iteration-major effect-record order
		// (A@0, B@0, A@1, B@1).
		const result = await submit(store, {
			appId: APP_ID,
			ordinary: { kind: "none" },
			operations: {
				formUuid: FORM_UUID,
				operations: [
					envOp(
						operation({
							uuid: OP_A,
							id: "op_make",
							action: "create",
							caseType: "visit",
							target: { kind: "new", idFrom: KEY_FIELD },
							name: term(formField(KEY_FIELD)),
							forEach: { repeat: REPEAT_UUID },
						}),
					),
					envOp(
						operation({
							uuid: OP_B,
							id: "op_note",
							action: "update",
							caseType: "visit",
							target: { kind: "op", opUuid: OP_A },
							condition: eq(formField(FLAG_FIELD), literal("yes")),
							writes: [
								{ property: "outcome", value: term(formField(MEDS_FIELD)) },
							],
							forEach: { repeat: REPEAT_UUID },
						}),
					),
				],
				scopes: [
					{ iterations: [{ formFields: new Map() }] },
					{
						repeat: REPEAT_UUID,
						iterations: [
							{
								formFields: new Map([
									[KEY_FIELD, "key-1"],
									[FLAG_FIELD, "no"],
									[MEDS_FIELD, "n1"],
								]),
							},
							{
								formFields: new Map([
									[KEY_FIELD, "key-2"],
									[FLAG_FIELD, "yes"],
									[MEDS_FIELD, "n2"],
								]),
							},
						],
					},
				],
				caseTypeSchemas: SCHEMAS,
			},
		});

		// Iteration-major physical order with per-iteration outcomes.
		expect(
			result.operations.map((entry) => ({
				uuid: entry.operationUuid,
				iteration: entry.iteration,
				executed: entry.executed,
			})),
		).toEqual([
			{ uuid: OP_A, iteration: 0, executed: true },
			{ uuid: OP_B, iteration: 0, executed: false },
			{ uuid: OP_A, iteration: 1, executed: true },
			{ uuid: OP_B, iteration: 1, executed: true },
		]);

		// Two rows, each named by ITS iteration's key; the conditional
		// write landed only on iteration two's correlated create.
		const visits = await store.query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "visit",
		});
		expect(visits).toHaveLength(2);
		const byName = new Map(visits.map((row) => [row.case_name, row]));
		expect(byName.get("key-1")?.properties).not.toHaveProperty("outcome");
		expect(byName.get("key-2")?.properties).toMatchObject({ outcome: "n2" });
		expect(byName.get("key-1")?.case_id).not.toBe(byName.get("key-2")?.case_id);
		// The correlated update addressed each iteration's own create.
		expect(result.operations[3]?.caseId).toBe(byName.get("key-2")?.case_id);
	});

	it("merges duplicate repeat keys without a type transition", async () => {
		const store = makeStore();

		const result = await submit(store, {
			appId: APP_ID,
			ordinary: { kind: "none" },
			operations: {
				formUuid: FORM_UUID,
				operations: [
					envOp(
						operation({
							uuid: OP_A,
							id: "op_make",
							action: "create",
							caseType: "patient",
							target: { kind: "new", idFrom: KEY_FIELD },
							name: term(literal("Made")),
							forEach: { repeat: REPEAT_UUID },
						}),
					),
				],
				scopes: [
					{ iterations: [{ formFields: new Map() }] },
					{
						repeat: REPEAT_UUID,
						iterations: [
							{ formFields: new Map([[KEY_FIELD, "same-key"]]) },
							{ formFields: new Map([[KEY_FIELD, "same-key"]]) },
						],
					},
				],
				caseTypeSchemas: SCHEMAS,
			},
		});

		// Duplicate keys for one create definition intentionally merge —
		// one row, two executed instances addressing it.
		expect(
			await store.query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "patient",
			}),
		).toHaveLength(1);
		expect(result.operations).toHaveLength(2);
		expect(new Set(result.operations.map((entry) => entry.caseId)).size).toBe(
			1,
		);
	});

	it("writes the form's own case by ID after its type changes", async () => {
		const store = makeStore();
		await seedSessionPatient(store, { notes: "original", copy: "007" });
		await seedPatient(store, SECOND_SESSION_CASE_ID, "Baraka", {
			notes: "leave this",
		});

		const cases = await store.readDeviceCaseDatabase({
			appId: APP_ID,
			restoreScope: { ownerIds: [ACTOR] },
		});
		const result = await submit(store, {
			appId: APP_ID,
			ordinary: followupOrdinary(),
			operations: {
				...ownProgram("followup", [
					envOp(
						operation({
							uuid: OP_A,
							action: "update",
							caseType: "patient",
							target: { kind: "session" },
							retype: "patient_v2",
						}),
					),
					ownOp({ writes: literalWrites({ notes: "patched" }) }),
				]),
				openingReads: { cases, currentOwnerIds: [ACTOR] },
			},
		});

		const expected = {
			case_id: SESSION_CASE_ID,
			case_type: "patient_v2",
			case_name: "Alice",
			properties: { notes: "patched", copy: "007" },
		};
		expect(result.caseDatabasePatch?.rows).toEqual([
			expect.objectContaining(expected),
		]);
		const rows = await store.query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "patient_v2",
			includeHeld: true,
		});
		expect(rows).toEqual([expect.objectContaining(expected)]);
		expect(await patientRow(store, SECOND_SESSION_CASE_ID)).toMatchObject({
			case_type: "patient",
			case_name: "Baraka",
			properties: { notes: "leave this" },
		});
	});
});

// ---------------------------------------------------------------
// Text facets
// ---------------------------------------------------------------

describe("text facets", () => {
	it.each([
		{ name: "from an answer", prefix: "", expected: ["", "\u00a0East\u00a0"] },
		{
			name: "with a fixed prefix",
			prefix: "Mrs ",
			expected: ["Mrs", "Mrs   \u00a0East\u00a0"],
		},
	])(
		"checks raw submitted length and stores the device case name $name",
		async ({ prefix, expected }) => {
			const store = makeStore();
			const rootAnswer = term(formField(KEY_FIELD));
			const run = (answer: string) =>
				submit(store, {
					appId: APP_ID,
					ordinary: { kind: "none" },
					operations: rootProgram(
						[
							envOp(
								operation({
									action: "create",
									caseType: "visit",
									target: { kind: "new" },
									keepNameText: true,
									name: prefix
										? concat(term(literal(prefix)), rootAnswer)
										: rootAnswer,
								}),
							),
						],
						{ sessionCaseId: null, formFields: [[KEY_FIELD, answer]] },
					),
				});
			const answer = "  \u00a0East\u00a0  ";
			await run(answer);
			await run("   ");
			expect(
				(await rejection(run(` ${"N".repeat(254)} `))).rejection,
			).toMatchObject({
				kind: "text-value",
				facet: "name",
				reason: "too-long",
			});
			const rows = await store.query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "visit",
			});
			expect(rows.map((row) => row.case_name).sort()).toEqual(expected);
		},
	);

	it("rejects a whitespace-only create name without committing effects", async () => {
		const store = makeStore();

		const err = await rejection(
			submit(store, {
				appId: APP_ID,
				ordinary: { kind: "none" },
				operations: rootProgram(
					[
						envOp(
							operation({
								uuid: OP_A,
								action: "create",
								caseType: "visit",
								target: { kind: "new" },
								name: term(literal("  \t\n  ")),
							}),
						),
					],
					{ sessionCaseId: null },
				),
			}),
		);
		expect(err.rejection).toMatchObject({
			kind: "text-value",
			facet: "name",
			reason: "blank",
		});
		expect(
			await store.query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "visit",
			}),
		).toHaveLength(0);
	});

	it("rejects an over-255-unit rename", async () => {
		const store = makeStore();
		await seedSessionPatient(store);

		const err = await rejection(
			submit(store, {
				appId: APP_ID,
				ordinary: { kind: "none" },
				operations: rootProgram([
					envOp(
						operation({
							uuid: OP_A,
							action: "update",
							caseType: "patient",
							target: { kind: "session" },
							rename: term(literal("x".repeat(256))),
						}),
					),
				]),
			}),
		);
		expect(err.rejection).toMatchObject({
			kind: "text-value",
			facet: "rename",
			reason: "too-long",
		});
		expect((await patientRow(store, SESSION_CASE_ID))?.case_name).toBe("Alice");
	});

	it("normalizes boundary whitespace while preserving the interior", async () => {
		const store = makeStore();
		await seedSessionPatient(store);

		await submit(store, {
			appId: APP_ID,
			ordinary: { kind: "none" },
			operations: rootProgram([
				envOp(
					operation({
						uuid: OP_A,
						action: "update",
						caseType: "patient",
						target: { kind: "session" },
						rename: term(literal("  Alice   B.  ")),
					}),
				),
			]),
		});
		expect((await patientRow(store, SESSION_CASE_ID))?.case_name).toBe(
			"Alice   B.",
		);
	});

	it("rejects an over-255-unit external_id before any effect", async () => {
		const store = makeStore();
		await seedSessionPatient(store);

		const err = await rejection(
			submit(store, {
				appId: APP_ID,
				ordinary: { kind: "none" },
				operations: rootProgram([
					envOp(
						operation({
							uuid: OP_A,
							action: "update",
							caseType: "patient",
							target: { kind: "session" },
							writes: [
								{
									property: "external_id",
									value: term(literal("x".repeat(256))),
								},
							],
						}),
					),
				]),
			}),
		);
		expect(err.rejection).toMatchObject({
			kind: "text-value",
			facet: "external_id",
			reason: "too-long",
		});
		expect((await patientRow(store, SESSION_CASE_ID))?.external_id).toBeNull();
	});
});

// ---------------------------------------------------------------
// Owner semantics
// ---------------------------------------------------------------

describe("owner stamping", () => {
	it("evaluates fixed and owner-relative place destinations in Preview", async () => {
		const store = makeStore();
		await seedSessionPatient(store);
		const regionUuid = testUuid("11111111-1111-4111-8111-111111111119");
		const facilityLevelUuid = testUuid("22222222-2222-4222-8222-222222222229");
		const regionLocationUuid = testUuid("33333333-3333-4333-8333-333333333339");
		const facilityLocationUuid = testUuid(
			"44444444-4444-4444-8444-444444444449",
		);
		const levels: Record<string, OrganizationLevel> = {
			[regionUuid]: {
				uuid: regionUuid,
				code: "region",
				name: "Region",
				caseFlow: { workers: "none", ownsCases: true },
				addressBook: { reach: "own-branch" },
			},
			[facilityLevelUuid]: {
				uuid: facilityLevelUuid,
				code: "facility",
				name: "Facility",
				parentLevelUuid: regionUuid,
				caseFlow: { workers: "none", ownsCases: false },
				addressBook: { reach: "own-branch" },
			},
		};
		await sql`
			INSERT INTO app_locations
				(id, app_id, level_uuid, parent_id, site_code, name, order_key)
			VALUES
				(${regionLocationUuid}, ${APP_ID}, ${regionUuid}, NULL,
					'region', 'Region', 'a'),
				(${facilityLocationUuid}, ${APP_ID}, ${facilityLevelUuid},
					${regionLocationUuid}, 'facility', 'Facility', 'a')
		`.execute(dbHandle.db);

		await submit(store, {
			appId: APP_ID,
			ordinary: { kind: "none" },
			operations: rootProgram(
				[
					envOp(
						operation({
							owner: term(fixedLocation(facilityLocationUuid)),
						}),
					),
				],
				{ organizationLevels: levels },
			),
		});
		expect((await patientRow(store, SESSION_CASE_ID))?.owner_id).toBe(
			facilityLocationUuid,
		);

		await sql`
			UPDATE cases
			SET owner_id = ${regionLocationUuid}
			WHERE app_id = ${APP_ID} AND case_id = ${SESSION_CASE_ID}
		`.execute(dbHandle.db);
		await submit(store, {
			appId: APP_ID,
			ordinary: { kind: "none" },
			operations: rootProgram(
				[
					envOp(
						operation({
							owner: term(ownerLocationAtLevel(facilityLevelUuid, "patient")),
						}),
					),
				],
				// The worker's own places, as its `locations` fixture holds them:
				// a device picks the destination among these.
				{ organizationLevels: levels, workerPlaceIds: [facilityLocationUuid] },
			),
		});
		expect((await patientRow(store, SESSION_CASE_ID))?.owner_id).toBe(
			facilityLocationUuid,
		);
	});

	it("defaults a create's owner to the acting user and honors unowned", async () => {
		const store = makeStore();

		await submit(store, {
			appId: APP_ID,
			ordinary: { kind: "none" },
			operations: rootProgram(
				[
					envOp(
						operation({
							uuid: OP_A,
							id: "op_default",
							action: "create",
							caseType: "visit",
							target: { kind: "new" },
							name: term(literal("Owned")),
						}),
					),
					envOp(
						operation({
							uuid: OP_B,
							id: "op_unowned",
							action: "create",
							caseType: "patient",
							target: { kind: "new" },
							name: term(literal("Unowned")),
							owner: unowned(),
						}),
					),
				],
				{ sessionCaseId: null },
			),
		});

		const visits = await store.query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "visit",
		});
		expect(visits[0]?.owner_id).toBe(ACTOR);
		const patients = await store.query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "patient",
		});
		expect(patients[0]?.owner_id).toBe("-");
	});

	it("writes an explicit update owner and resolves acting-user as the worker, not the authorizing member", async () => {
		const workerId = "persona-asha";
		const store = makeStore(PROJECT_A, ACTOR, workerId);
		await seedSessionPatient(store);

		await submit(store, {
			appId: APP_ID,
			ordinary: { kind: "none" },
			operations: rootProgram([
				envOp(
					operation({
						uuid: OP_A,
						action: "update",
						caseType: "patient",
						target: { kind: "session" },
						owner: term(literal("supervisor-9")),
						writes: [{ property: "notes", value: actingUser() }],
					}),
				),
			]),
		});

		const row = await patientRow(store, SESSION_CASE_ID);
		expect(row?.owner_id).toBe("supervisor-9");
		expect(row?.properties).toMatchObject({ notes: workerId });
	});
});

// ---------------------------------------------------------------
// wirePortable retype
// ---------------------------------------------------------------

describe("retype", () => {
	it.each(["tally_decimal", "tally_text"] as const)(
		"keeps the text a worker read when a whole number and a decimal change declaration (to %s)",
		async (toCaseType) => {
			const store = makeStore();
			await store.insert({
				appId: APP_ID,
				row: {
					case_id: SESSION_CASE_ID,
					case_type: "tally_int",
					case_name: "Tally",
					status: "open",
					properties: JSON.stringify({ score: 7, reading: 7 }),
				},
			});
			// Text a whole-number declaration holds, as a retype keeps it.
			await (dbHandle.db as Kysely<Database>)
				.updateTable("cases")
				.set({
					properties: JSON.stringify({ score: 7, kept: "007", reading: 7 }),
				})
				.where("case_id", "=", SESSION_CASE_ID)
				.execute();
			const deviceText = async (caseType: string) => {
				const columns = ["score", "kept", "reading"].map((property) =>
					calculatedColumn(
						testUuid(`tally-${property}`),
						property,
						term(prop(caseType, property)),
					),
				);
				const [row] = await store.query({
					reading: CASEDB_READING,
					appId: APP_ID,
					caseType,
					caseTypeSchemas: SCHEMAS,
					calculated: columns,
				});
				return columns.map((column) => row?.calculated?.[column.uuid]);
			};
			// A whole number reads `7`, a decimal's 7 reads `7.0`.
			expect(await deviceText("tally_int")).toEqual(["7", "007", "7.0"]);

			await submit(store, {
				appId: APP_ID,
				ordinary: { kind: "none" },
				operations: rootProgram([
					envOp(
						operation({
							uuid: OP_A,
							action: "update",
							caseType: "tally_int",
							target: { kind: "session" },
							retype: toCaseType,
						}),
					),
				]),
			});

			expect(await deviceText(toCaseType)).toEqual(["7", "007", "7.0"]);
			const stored = await (dbHandle.db as Kysely<Database>)
				.selectFrom("cases")
				.select(["case_type", "properties"])
				.where("case_id", "=", SESSION_CASE_ID)
				.executeTakeFirstOrThrow();
			expect(stored).toEqual({
				case_type: toCaseType,
				properties: { score: "7", kept: "007", reading: "7.0" },
			});
		},
	);

	it("keeps a value outside the question choices when retyping between Text and Single Answer in either direction", async () => {
		const store = makeStore();
		await seedSessionPatient(store, { notes: "Other clinic" });
		for (const [from, to] of [
			["patient", "chosen"],
			["chosen", "patient"],
		] as const) {
			await submit(store, {
				appId: APP_ID,
				ordinary: { kind: "none" },
				operations: rootProgram([
					envOp(
						operation({
							uuid: OP_A,
							action: "update",
							caseType: from,
							target: { kind: "session" },
							retype: to,
						}),
					),
				]),
			});
			const rows = await store.query({
				reading: CASEDB_READING,
				appId: APP_ID,
				caseType: to,
				caseTypeSchemas: SCHEMAS,
				predicate: eq(prop(to, "notes"), literal("Other clinic")),
			});
			expect(rows.map((row) => [row.case_id, row.properties.notes])).toEqual([
				[SESSION_CASE_ID, "Other clinic"],
			]);
		}
	});

	it.each(["007", "blue", "7.5"])(
		"retains %s on an existing case and reads it under both numeric declarations",
		async (value) => {
			const store = makeStore();
			await seedSessionPatient(store, { notes: value, copy: value, age: 2 });
			await seedPatient(store, SECOND_SESSION_CASE_ID, "Untouched", {
				notes: value,
			});
			await submit(store, {
				appId: APP_ID,
				ordinary: { kind: "none" },
				operations: rootProgram([
					envOp(
						operation({
							uuid: OP_A,
							action: "update",
							caseType: "patient",
							target: { kind: "session" },
							retype: "scored",
						}),
					),
				]),
			});
			const query = {
				reading: CASEDB_READING,
				appId: APP_ID,
				caseType: "scored",
				caseTypeSchemas: SCHEMAS,
			};
			for (const key of ["notes", "copy"]) {
				const field = term(prop("scored", key));
				const selected = ifExpr(matchAll(), field, term(literal(9)));
				const fallback = coalesce(field, term(literal(9)));
				const numericFallback = ifExpr(
					matchNone(),
					field,
					arith("div", term(literal(1)), term(literal(2))),
				);
				const tolerance = switchExpr(
					field,
					[switchCase(literal(7.0000000000005), term(literal("match")))],
					term(literal("other")),
				);
				for (const [predicate, matches] of [
					[eq(concat(field), literal(value)), true],
					[eq(concat(numericFallback), literal("0.5")), true],
					[eq(tolerance, literal("match")), value === "007"],
					[eq(field, double(field)), value !== "blue"],
					[eq(concat(selected), literal(value)), true],
					[eq(concat(fallback), literal(value)), true],
					[eq(double(fallback), literal(9)), false],
					[eq(field, term(prop("scored", "copy"))), true],
					[eq(selected, term(prop("scored", "copy"))), true],
					[eq(double(field), literal(7)), value === "007"],
					[lt(double(field), literal(8)), value !== "blue"],
				] as const) {
					const rows = await store.query({ ...query, predicate });
					expect(rows.map((row) => row.case_id)).toEqual(
						matches ? [SESSION_CASE_ID] : [],
					);
				}
			}
			const searchList = (text: string) =>
				store.query({
					...query,
					reading: SEARCH_READING,
					predicate: eq(prop("scored", "notes"), {
						kind: "value-list",
						items: [term(literal(text))],
					}),
				});
			expect((await searchList(value)).map((row) => row.case_id)).toEqual([
				SESSION_CASE_ID,
			]);
			if (value === "007") expect(await searchList("7")).toEqual([]);

			await submit(store, {
				appId: APP_ID,
				ordinary: { kind: "none" },
				operations: rootProgram([
					envOp(
						operation({
							uuid: OP_B,
							action: "create",
							caseType: "visit",
							target: { kind: "new" },
							name: term(literal("Follow up")),
							writes: [
								{ property: "outcome", value: term(prop("scored", "notes")) },
							],
						}),
					),
				]),
			});
			expect(
				(await store.query({ ...query, caseType: "visit" }))[0]?.properties,
			).toEqual({ outcome: value });
			const update = (properties: Record<string, unknown>) =>
				store.update({
					appId: APP_ID,
					caseId: SESSION_CASE_ID,
					patch: { properties: JSON.stringify(properties) },
				});
			await update({ age: 3 });
			await expect(update({ notes: value })).rejects.toBeInstanceOf(
				CasePropertiesValidationError,
			);
			expect((await store.query(query))[0]?.properties).toEqual({
				notes: value,
				copy: value,
				age: 3,
			});
			await update({ copy: 7 });
			const decimal = term(prop("scored", "copy"));
			for (const [predicate, matches] of [
				// The Project editor stored a JSON number in a Decimal column.
				// Its device restore uses Double's spelling. The string from a
				// submitted XForm and the retained original text keep their own.
				[eq(concat(decimal), literal("7.0")), true],
				[eq(decimal, literal("7.0")), true],
				[eq(decimal, literal("7")), false],
				[eq(decimal, literal(7)), true],
			] as const) {
				expect((await store.query({ ...query, predicate })).length).toBe(
					matches ? 1 : 0,
				);
			}
			const missing = term(prop("scored", "prior_age"));
			for (const [predicate, matches] of [
				[eq(missing, double(missing)), false],
				[
					eq(
						concat(ifExpr(matchAll(), missing, term(literal(9)))),
						literal(""),
					),
					true,
				],
				[eq(coalesce(missing, term(literal(9))), literal(9)), true],
			] as const) {
				expect((await store.query({ ...query, predicate })).length).toBe(
					matches ? 1 : 0,
				);
			}
			await update({ notes: 4 });
			expect(await searchList("004")).toEqual([]);
			expect(await searchList("4.0")).toEqual([]);
			expect((await searchList("4")).map((row) => row.case_id)).toEqual([
				SESSION_CASE_ID,
			]);
			expect((await store.query(query))[0]?.properties).toEqual({
				notes: 4,
				copy: 7,
				age: 3,
			});
			expect(
				(await patientRow(store, SECOND_SESSION_CASE_ID))?.properties,
			).toEqual({ notes: value });
		},
	);
	it.each(["007", "blue", "7.5"])(
		"copies the selected case leaf %s or saves a freshly answered number",
		async (original) => {
			const store = makeStore();
			await seedSessionPatient(store, { notes: original });
			await submit(store, {
				appId: APP_ID,
				ordinary: { kind: "none" },
				operations: rootProgram([envOp(operation({ retype: "scored" }))]),
			});
			const input = term(formField(KEY_FIELD));
			const leaf = term(prop("scored", "notes"));
			await seedPatient(store, SECOND_SESSION_CASE_ID, "Selected source", {
				notes: original,
			});
			const queried: DomainExpression = {
				kind: "project",
				of: {
					kind: "cases",
					source: "casedb",
					where: [
						eq(
							term({ kind: "prop", property: "case_id" }),
							term(formField(FLAG_FIELD)),
						),
					],
				},
				value: { kind: "restored-property", name: "notes" },
			};
			for (const age of [18, 19, 20, 21]) {
				const value = ifExpr(
					lt(literal(20), input),
					input,
					coalesce(leaf, term(literal(42))),
				);
				const selected: DomainExpression = {
					kind: "call",
					fn: "cond",
					args: [
						lt(literal(20), input),
						input,
						eq(input, literal(19)),
						queried,
						coalesce(queried, term(literal(42))),
					],
				};
				await submit(store, {
					appId: APP_ID,
					ordinary: { kind: "none" },
					operations: {
						...rootProgram(
							[
								envOp(
									operation({
										uuid: OP_B,
										action: "create",
										caseType: "scored",
										target: { kind: "new" },
										name: term(literal(`Copy ${age}`)),
										writes: [
											{ property: "notes", value },
											{ property: "copy", value: selected },
											{ property: "age", value: term(formField(MEDS_FIELD)) },
										],
									}),
								),
							],
							{
								formFields: [
									[KEY_FIELD, String(age)],
									[FLAG_FIELD, age === 18 ? "missing" : SECOND_SESSION_CASE_ID],
									[
										MEDS_FIELD,
										age === 18 ? "42" : age === 21 ? "21" : original,
									],
								],
							},
						),
						formFieldCalculations: new Map([[MEDS_FIELD, selected]]),
						formFieldTypes: new Map([
							[MEDS_FIELD, "int"],
							[KEY_FIELD, "int"],
							[FLAG_FIELD, "text"],
						]),
						formFieldHeld: new Map([
							[MEDS_FIELD, "string"],
							[KEY_FIELD, "number"],
							[FLAG_FIELD, "string"],
						]),
					},
				});
			}
			expect(
				(await patientRow(store, SECOND_SESSION_CASE_ID))?.properties,
			).toEqual({ notes: original });
			const rows = await store.query({
				reading: CASEDB_READING,
				appId: APP_ID,
				caseType: "scored",
				caseTypeSchemas: SCHEMAS,
			});
			expect(
				rows.find((row) => row.case_name === "Copy 18")?.properties,
			).toEqual({ notes: original, copy: "42", age: 42 });
			expect(
				rows.find((row) => row.case_name === "Copy 20")?.properties,
			).toEqual({ notes: original, copy: original, age: original });
			expect(
				rows.find((row) => row.case_name === "Copy 19")?.properties,
			).toEqual({ notes: original, copy: original, age: original });
			expect(
				rows.find((row) => row.case_name === "Copy 21")?.properties,
			).toEqual({ notes: 21, copy: "21", age: 21 });
			expect(
				rows.find((row) => row.case_id === SESSION_CASE_ID)?.properties,
			).toEqual({ notes: original });
			await expect(
				store.update({
					appId: APP_ID,
					caseId: SESSION_CASE_ID,
					patch: { properties: { notes: original } },
				}),
			).rejects.toBeInstanceOf(CasePropertiesValidationError);
		},
	);
	it("copies a lexical case leaf into a date but validates a new date answer", async () => {
		const store = makeStore();
		await seedSessionPatient(store, {
			notes: "unknown",
			seen_on: "2026-04-17",
		});
		const source = term(prop("patient", "notes"));
		const fresh = term(formField(MEDS_FIELD));
		const checked = ifExpr(
			eq(term(formField(FLAG_FIELD)), literal("copy")),
			source,
			fresh,
		);
		const create = (mode: string, answer: string) =>
			submit(store, {
				appId: APP_ID,
				ordinary: { kind: "none" },
				operations: {
					...rootProgram(
						[
							envOp(
								operation({
									uuid: OP_B,
									action: "create",
									caseType: "patient",
									target: { kind: "new" },
									name: term(literal(mode)),
									writes: [{ property: "seen_on", value: checked }],
								}),
							),
						],
						{
							formFields: [
								[FLAG_FIELD, mode],
								[MEDS_FIELD, answer],
							],
						},
					),
					formFieldTypes: new Map([
						[FLAG_FIELD, "text"],
						[MEDS_FIELD, "date"],
					]),
					formFieldHeld: new Map([
						[FLAG_FIELD, "string"],
						[MEDS_FIELD, "date"],
					]),
				},
			});
		await create("copy", "2026-08-05");
		await create("answer", "2026-08-05");
		const rows = await store.query({
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "patient",
		});
		expect(
			rows.find(({ case_name }) => case_name === "copy")?.properties,
		).toEqual({ seen_on: "unknown" });
		expect(
			rows.find(({ case_name }) => case_name === "answer")?.properties,
		).toEqual({ seen_on: "2026-08-05" });
		expect((await patientRow(store, SESSION_CASE_ID))?.properties).toEqual({
			notes: "unknown",
			seen_on: "2026-04-17",
		});
		await expect(
			store.update({
				appId: APP_ID,
				caseId: SESSION_CASE_ID,
				patch: { properties: { seen_on: "unknown" } },
			}),
		).rejects.toBeInstanceOf(CasePropertiesValidationError);
	});

	it("retypes the case and keeps its original date string in the text property", async () => {
		const store = makeStore();
		const properties = { notes: "kept", age: 30, seen_on: "2026-04-17" };
		await seedSessionPatient(store, properties);

		await submit(store, {
			appId: APP_ID,
			ordinary: { kind: "none" },
			operations: rootProgram([
				envOp(
					operation({
						uuid: OP_A,
						action: "update",
						caseType: "patient",
						target: { kind: "session" },
						retype: "patient_v2",
					}),
				),
			]),
		});

		const rows = await store.query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "patient_v2",
		});
		expect(rows).toHaveLength(1);
		expect(rows[0]?.case_id).toBe(SESSION_CASE_ID);
		expect(rows[0]?.properties).toEqual(properties);
	});

	it.each(["main block", "saved guard"] as const)(
		"keeps the old spelling when an integer or decimal survives a type change in a %s",
		async (block) => {
			const store = makeStore();
			const changed: CaseType = {
				name: "numeric_promotion",
				properties: [
					{ name: "age", label: proseText("Age"), data_type: "decimal" },
					{ name: "weight", label: proseText("Weight"), data_type: "text" },
				],
			};
			await seedSessionPatient(store, { age: 7, weight: 7, prior_age: 9 });
			const catalog = new Map([...SCHEMAS, [changed.name, changed]]);
			await store.applySchemaChange({
				appId: APP_ID,
				caseType: changed.name,
				caseTypeSchemas: catalog,
			});
			const initial = await store.readDeviceCaseDatabase({
				appId: APP_ID,
				restoreScope: { ownerIds: [ACTOR] },
			});
			const row = initial.rows.find(
				(candidate) => candidate.case_id === SESSION_CASE_ID,
			);
			if (!row) throw new Error("The source case was not restored.");
			expect(restoredCaseValue(row, "weight", row.properties.weight)).toBe(
				"7.0",
			);
			await submit(store, {
				appId: APP_ID,
				ordinary: { kind: "none" },
				operations: {
					...rootProgram([
						envOp(
							operation({
								uuid: OP_A,
								action: "update",
								caseType: "patient",
								target: { kind: "session" },
								...(block === "main block"
									? { retype: changed.name }
									: {
											rename: term(literal("Guarded rename")),
											placement: {
												kind: "save-to-case",
												path: ["adjust_patient"],
												fixedRetypeGuardType: changed.name,
											},
										}),
							}),
						),
					]),
					caseTypeSchemas: catalog,
				},
			});
			const restored = await store.readDeviceCaseDatabase({
				appId: APP_ID,
				restoreScope: { ownerIds: [ACTOR] },
			});
			expect(restored.rows).toMatchObject([
				{
					case_id: SESSION_CASE_ID,
					case_type: changed.name,
					properties: { age: "7", weight: "7.0", prior_age: "9" },
					...(block === "saved guard" && { case_name: "Guarded rename" }),
				},
			]);
		},
	);

	it("applies destination-typed writes and the type change as one unit", async () => {
		const store = makeStore();
		await seedSessionPatient(store, { notes: "kept" });

		// `severity` is declared ONLY on the destination type — the
		// validator resolves a retyping operation's writes against the
		// destination, and the wire emits the write and the `case_type`
		// change in one <update> block the server applies together.
		await submit(store, {
			appId: APP_ID,
			ordinary: { kind: "none" },
			operations: rootProgram([
				envOp(
					operation({
						uuid: OP_A,
						action: "update",
						caseType: "patient",
						target: { kind: "session" },
						retype: "patient_v2",
						rename: term(literal("Alice v2")),
						writes: [
							{ property: "severity", value: term(literal("high")) },
							{
								property: "external_id",
								value: term(literal("  PATIENT-2  ")),
							},
						],
					}),
				),
			]),
		});

		const rows = await store.query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "patient_v2",
		});
		expect(rows).toHaveLength(1);
		expect(rows[0]?.case_id).toBe(SESSION_CASE_ID);
		expect(rows[0]?.case_name).toBe("Alice v2");
		expect(rows[0]?.external_id).toBe("PATIENT-2");
		expect(rows[0]?.properties).toMatchObject({
			notes: "kept",
			severity: "high",
		});
		expect(rows[0]?.properties).not.toHaveProperty("external_id");
	});

	it.each([
		["required", "answered", "2025-12-01"],
		["required", "blank", ""],
		["optional", "answered", "2025-12-01"],
		["optional", "blank", ""],
	] as const)(
		"applies the fresh retype's %s date with a %s answer",
		async (presence, _, date) => {
			const store = makeStore();
			await seedSessionPatient(store, { notes: "an unrelated case" });
			const envelope = {
				appId: APP_ID,
				ordinary: { kind: "none" } as const,
				operations: rootProgram([
					envOp(
						operation({
							uuid: OP_A,
							id: "made",
							action: "create",
							caseType: "patient_v2",
							target: { kind: "new" },
							name: term(literal("Fresh case")),
							writes: [{ property: "seen_on", value: term(literal("blue")) }],
						}),
					),
					envOp(
						operation({
							uuid: OP_B,
							id: "retyped",
							action: "update",
							caseType: "patient_v2",
							target: { kind: "op", opUuid: OP_A },
							retype: "patient",
							writes: [{ property: "seen_on", value: term(literal(date)) }],
						}),
						presence === "required"
							? { requiredDateRetypeProperty: "seen_on" }
							: { optionalDateRetypeProperty: "seen_on" },
					),
				]),
			};
			const patients = () =>
				store.query({
					reading: SEARCH_READING,
					appId: APP_ID,
					caseType: "patient",
				});
			if (presence === "required" && date === "") {
				const err = await rejection(submit(store, envelope));
				expect(err.rejection).toMatchObject({
					kind: "retype-not-portable",
					operationUuid: OP_B,
					failures: [
						{ path: "/seen_on", message: "The required date was missing." },
					],
				});
				expect(await patients()).toMatchObject([{ case_id: SESSION_CASE_ID }]);
				expect(
					await store.query({
						reading: SEARCH_READING,
						appId: APP_ID,
						caseType: "patient_v2",
					}),
				).toEqual([]);
			} else {
				const result = await submit(store, envelope);
				const id = result.operations[0]?.caseId;
				expect(result.operations[1]?.caseId).toBe(id);
				expect(
					(await patients()).find((row) => row.case_id === id)?.properties,
				).toEqual({ seen_on: date });
			}
			expect((await patientRow(store, SESSION_CASE_ID))?.properties).toEqual({
				notes: "an unrelated case",
			});
		},
	);

	it.each(["007", "blue", "2025-10-31", ""])(
		"keeps %j on a retyped Date property until a relevant Date write replaces it",
		async (original) => {
			const store = makeStore();
			const properties = { seen_on: original, notes: "retained text" };
			await store.insert({
				appId: APP_ID,
				row: {
					case_id: SESSION_CASE_ID,
					case_type: "patient_v2",
					case_name: "Existing",
					status: "open",
					properties: JSON.stringify(properties),
				},
			});
			const retype = operation({
				uuid: OP_A,
				action: "update",
				caseType: "patient_v2",
				target: { kind: "session" },
				retype: "patient",
				writes: [
					{
						property: "seen_on",
						value: term(literal("2025-12-01")),
						condition: eq(literal("stay"), literal("replace")),
					},
				],
			});
			const changed = await submit(store, {
				appId: APP_ID,
				ordinary: { kind: "none" },
				operations: rootProgram([envOp(retype)]),
			});
			expect(changed.caseDatabasePatch?.rows).toMatchObject([
				{ case_id: SESSION_CASE_ID, case_type: "patient", properties },
			]);
			expect(
				await store.query({
					reading: SEARCH_READING,
					appId: APP_ID,
					caseType: "patient_v2",
				}),
			).toEqual([]);
			const read = () =>
				store.query({
					reading: SEARCH_READING,
					appId: APP_ID,
					caseType: "patient",
				});
			expect(await read()).toMatchObject([
				{ case_id: SESSION_CASE_ID, properties },
			]);
			await expect(
				store.update({
					appId: APP_ID,
					caseId: SESSION_CASE_ID,
					patch: { properties: { seen_on: "invalid date answer" } },
				}),
			).rejects.toBeInstanceOf(CasePropertiesValidationError);
			expect(await read()).toMatchObject([
				{ case_id: SESSION_CASE_ID, properties },
			]);
			await submit(store, {
				appId: APP_ID,
				ordinary: { kind: "none" },
				operations: rootProgram([
					envOp(
						operation({
							action: "update",
							caseType: "patient",
							target: { kind: "session" },
							writes: [
								{ property: "seen_on", value: term(literal("2025-12-01")) },
							],
						}),
					),
				]),
			});
			expect(await read()).toMatchObject([
				{
					case_id: SESSION_CASE_ID,
					properties: { ...properties, seen_on: "2025-12-01" },
				},
			]);
		},
	);

	it("keeps a previously saved property when the destination type does not declare it", async () => {
		const store = makeStore();
		await seedSessionPatient(store, { notes: "kept", age: 30 });

		await submit(store, {
			appId: APP_ID,
			ordinary: { kind: "none" },
			operations: rootProgram([
				envOp(
					operation({
						uuid: OP_A,
						action: "update",
						caseType: "patient",
						target: { kind: "session" },
						retype: "narrow",
					}),
				),
			]),
		});
		const rows = await store.query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "narrow",
		});
		expect(rows).toMatchObject([
			{ case_id: SESSION_CASE_ID, properties: { notes: "kept", age: "30" } },
		]);
	});
});

// ---------------------------------------------------------------
// Links
// ---------------------------------------------------------------

describe("links", () => {
	it("upserts an identifier-keyed edge to an earlier create and removes it on null", async () => {
		const store = makeStore();
		await seedSessionPatient(store);

		const first = await submit(store, {
			appId: APP_ID,
			ordinary: { kind: "none" },
			operations: rootProgram([
				envOp(
					operation({
						uuid: OP_A,
						id: "op_make",
						action: "create",
						caseType: "visit",
						target: { kind: "new" },
						name: term(literal("Visit A")),
					}),
				),
				envOp(
					operation({
						uuid: OP_B,
						id: "op_link",
						action: "update",
						caseType: "patient",
						target: { kind: "session" },
						links: [
							{
								identifier: "recent_visit",
								targetType: "visit",
								target: { kind: "op", opUuid: OP_A },
								relationship: "extension",
							},
						],
					}),
				),
			]),
		});
		const createdId = first.operations[0]?.caseId;
		const edges = await dbHandle.pool.query(
			`SELECT ancestor_id, relationship FROM case_indices WHERE case_id = $1 AND identifier = 'recent_visit'`,
			[SESSION_CASE_ID],
		);
		expect(edges.rows).toEqual([
			{ ancestor_id: createdId, relationship: "extension" },
		]);

		// Null target removes the identifier's edge — the wire's
		// empty-index-value unlink.
		await submit(store, {
			appId: APP_ID,
			ordinary: { kind: "none" },
			operations: rootProgram([
				envOp(
					operation({
						uuid: OP_B,
						id: "op_unlink",
						action: "update",
						caseType: "patient",
						target: { kind: "session" },
						links: [
							{
								identifier: "recent_visit",
								targetType: "visit",
								target: null,
								relationship: "extension",
							},
						],
					}),
				),
			]),
		});
		const after = await dbHandle.pool.query(
			`SELECT 1 FROM case_indices WHERE case_id = $1 AND identifier = 'recent_visit'`,
			[SESSION_CASE_ID],
		);
		expect(after.rows).toHaveLength(0);
	});

	it("a link-only operation advances the case's modified time", async () => {
		const store = makeStore();
		await seedSessionPatient(store);
		const before = new Date("2001-01-01T00:00:00Z");
		await sql`UPDATE cases SET modified_on=${before} WHERE case_id=${SESSION_CASE_ID}`.execute(
			dbHandle.db,
		);

		// Every emitted case block carries @date_modified — a pure index
		// write still advances the case's modified time on device/HQ, and
		// `last_modified` is a queryable standard property.
		const visit = await store.insert({
			appId: APP_ID,
			row: {
				case_type: "visit",
				case_name: "V",
				status: "open",
				properties: "{}",
			},
		});
		await submit(store, {
			appId: APP_ID,
			ordinary: { kind: "none" },
			operations: rootProgram([
				envOp(
					operation({
						uuid: OP_A,
						action: "update",
						caseType: "patient",
						target: { kind: "session" },
						links: [
							{
								identifier: "recent_visit",
								targetType: "visit",
								target: {
									kind: "expression",
									expr: term(literal(visit.caseId)),
								},
								relationship: "extension",
							},
						],
					}),
					{
						expressionSnapshotTypes: { links: new Map([[0, "visit"]]) },
					},
				),
			]),
		});

		const after = (await patientRow(store, SESSION_CASE_ID))?.modified_on;
		expect(after?.getTime()).toBeGreaterThan(before.getTime());
	});

	it("a parent-identifier link maintains the denormalized first parent", async () => {
		const store = makeStore();
		await seedSessionPatient(store);
		const household = await store.insert({
			appId: APP_ID,
			row: {
				case_type: "patient_v2",
				case_name: "Household",
				status: "open",
				properties: "{}",
			},
		});

		await submit(store, {
			appId: APP_ID,
			ordinary: { kind: "none" },
			operations: rootProgram([
				envOp(
					operation({
						uuid: OP_A,
						action: "update",
						caseType: "patient",
						target: { kind: "session" },
						links: [
							{
								identifier: "parent",
								targetType: "patient_v2",
								target: {
									kind: "expression",
									expr: term(literal(household.caseId)),
								},
								relationship: "child",
							},
						],
					}),
					{
						expressionSnapshotTypes: {
							links: new Map([[0, "patient_v2"]]),
						},
					},
				),
			]),
		});
		expect((await patientRow(store, SESSION_CASE_ID))?.parent_case_id).toBe(
			household.caseId,
		);

		await submit(store, {
			appId: APP_ID,
			ordinary: { kind: "none" },
			operations: rootProgram([
				envOp(
					operation({
						uuid: OP_A,
						action: "update",
						caseType: "patient",
						target: { kind: "session" },
						links: [
							{
								identifier: "parent",
								targetType: "patient_v2",
								target: null,
								relationship: "child",
							},
						],
					}),
				),
			]),
		});
		expect(
			(await patientRow(store, SESSION_CASE_ID))?.parent_case_id,
		).toBeNull();
	});
});

// ---------------------------------------------------------------
// Multi-select serialization
// ---------------------------------------------------------------

describe("multi-select writes", () => {
	it("serializes a multi-select form answer to a JSONB array explicitly", async () => {
		const store = makeStore();
		await seedSessionPatient(store);

		await submit(store, {
			appId: APP_ID,
			ordinary: { kind: "none" },
			operations: rootProgram(
				[
					envOp(
						operation({
							uuid: OP_A,
							action: "update",
							caseType: "patient",
							target: { kind: "session" },
							writes: [
								{ property: "meds", value: term(formField(MEDS_FIELD)) },
							],
						}),
					),
				],
				{ formFields: [[MEDS_FIELD, ["rifampin", "isoniazid"]]] },
			),
		});

		const row = await patientRow(store, SESSION_CASE_ID);
		expect(row?.properties.meds).toEqual(["rifampin", "isoniazid"]);
	});
});

// ---------------------------------------------------------------
// The form's own case
// ---------------------------------------------------------------

describe("the form's own case", () => {
	async function patients(store: PostgresCaseStore) {
		return store.query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "patient",
			includeHeld: true,
		});
	}

	it.each([
		["false", false],
		["true", true],
	] as const)(
		"creates a registration's case only when its open condition holds (%s)",
		async (_label, holds) => {
			const store = makeStore();
			const result = await submit(store, {
				appId: APP_ID,
				ordinary: { kind: "registration" },
				operations: ownProgram(
					"registration",
					[
						ownOp({
							name: term(literal("Amina")),
							writes: literalWrites({ notes: "registered" }),
						}),
					],
					{
						openCondition: eq(formField(FLAG_FIELD), literal("yes")),
						formFields: [
							["22222222-2222-4222-8222-222222222222", holds ? "yes" : "no"],
						],
					},
				),
			});

			expect(result.operations).toEqual([
				expect.objectContaining({
					operationUuid: OWN_UUID,
					action: "own",
					executed: holds,
				}),
			]);
			const rows = await patients(store);
			expect(rows).toHaveLength(holds ? 1 : 0);
			if (holds) {
				expect(rows[0]).toMatchObject({
					case_name: "Amina",
					status: "open",
					properties: { notes: "registered" },
				});
				expect(result.primaryCaseIds).toEqual([rows[0]?.case_id]);
			}
		},
	);

	it("skips every operation that names a registration's case when its open condition fails", async () => {
		const store = makeStore();
		const result = await submit(store, {
			appId: APP_ID,
			ordinary: { kind: "registration" },
			operations: ownProgram(
				"registration",
				[
					ownOp({ name: term(literal("Amina")) }),
					envOp(
						operation({
							uuid: OP_B,
							id: "first_visit",
							action: "create",
							caseType: "visit",
							target: { kind: "new" },
							name: term(literal("First visit")),
							links: [
								{
									identifier: "parent",
									targetType: "patient",
									target: { kind: "op", opUuid: OWN_UUID },
									relationship: "child",
								},
							],
						}),
						{
							guardConditions: [eq(formField(FLAG_FIELD), literal("yes"))],
						},
					),
				],
				{
					openCondition: eq(formField(FLAG_FIELD), literal("yes")),
					formFields: [["22222222-2222-4222-8222-222222222222", "no"]],
				},
			),
		});

		expect(result.operations.map((record) => record.executed)).toEqual([
			false,
			false,
		]);
		expect(await patients(store)).toHaveLength(0);
		expect(
			await store.query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "visit",
			}),
		).toHaveLength(0);
	});

	it("creates a registration's case under the id its entry minted, and refuses an id already taken", async () => {
		const store = makeStore();
		const receipt = (entryKey: string): SubmissionReceiptClaim => ({
			entryKey,
			formUuid: FORM_UUID,
			expectedAppMutationSeq: 0,
			blueprintDigest: "0".repeat(64),
			requestDigest: `${entryKey}-request`,
		});
		const program = (name: string): CaseOperationProgram => ({
			...ownProgram("registration", [ownOp({ name: term(literal(name)) })]),
			entryCaseKeys: new Map([[OWN_UUID, "new-case"]]),
		});

		const minted = entryDatumCaseId(APP_ID, "entry-named", "new-case");
		const result = await submit(store, {
			appId: APP_ID,
			ordinary: { kind: "registration" },
			operations: program("Amina"),
			submissionReceipt: receipt("entry-named"),
		});
		expect(result.primaryCaseIds).toEqual([minted]);
		expect((await patientRow(store, minted))?.case_name).toBe("Amina");
		const createdOnDevice = result.caseDatabasePatch?.rows.find(
			({ case_id }) => case_id === minted,
		);
		expect(createdOnDevice).toMatchObject({
			deviceLocalOpenedOn: true,
			deviceLocalModifiedOn: true,
		});
		expect(createdOnDevice?.opened_on).toEqual(createdOnDevice?.modified_on);
		const restored = await store.readDeviceCaseDatabase({
			appId: APP_ID,
			restoreScope: { ownerIds: [ACTOR] },
		});
		const restoredCase = restored.rows.find(
			({ case_id }) => case_id === minted,
		);
		expect(restoredCase?.deviceLocalOpenedOn).toBeUndefined();
		expect(restoredCase?.deviceLocalModifiedOn).toBeUndefined();

		// A case already holding the id the next entry minted refuses that
		// submission rather than merging onto it.
		const taken = entryDatumCaseId(APP_ID, "entry-taken", "new-case");
		await seedPatient(store, taken, "Already here");
		const err = await rejection(
			submit(store, {
				appId: APP_ID,
				ordinary: { kind: "registration" },
				operations: program("Someone else"),
				submissionReceipt: receipt("entry-taken"),
			}),
		);
		expect(err.rejection).toMatchObject({
			kind: "new-case",
			reason: "case-id-taken",
			caseId: taken,
		});
		expect((await patientRow(store, taken))?.case_name).toBe("Already here");
	});

	it("creates the externally named case once and rejects a second entry with the same supplied ID", async () => {
		const store = makeStore();
		const caseId = "registration-record-224";
		const program = (name: string): CaseOperationProgram => ({
			...ownProgram("registration", [ownOp({ name: term(literal(name)) })]),
			entryCaseKeys: new Map([[OWN_UUID, "new-case"]]),
			suppliedCaseIds: new Map([[OWN_UUID, caseId]]),
		});
		const receipt = (entryKey: string): SubmissionReceiptClaim => ({
			entryKey,
			formUuid: FORM_UUID,
			expectedAppMutationSeq: 0,
			blueprintDigest: "0".repeat(64),
			requestDigest: `${entryKey}-request`,
		});
		const first = {
			appId: APP_ID,
			ordinary: { kind: "registration" as const },
			operations: program("Amina"),
			submissionReceipt: receipt("first-supplied-entry"),
		};
		expect((await submit(store, first)).primaryCaseIds).toEqual([caseId]);
		expect((await submit(store, first)).primaryCaseIds).toEqual([caseId]);
		const other = await rejection(
			submit(store, {
				...first,
				operations: program("Second entry"),
				submissionReceipt: receipt("second-supplied-entry"),
			}),
		);
		expect(other.rejection).toMatchObject({
			kind: "new-case",
			reason: "case-id-taken",
			caseId,
		});
		expect((await patientRow(store, caseId))?.case_name).toBe("Amina");
	});

	it("refuses a resumed entry when a concurrent save took the new ID its form also reads", async () => {
		const caseId = "registration-after-form-open";
		const store = makeStore();
		expect(await patientRow(store, caseId)).toBeUndefined();
		const winner = receiptFor({
			appId: APP_ID,
			ordinary: { kind: "registration" },
		});
		const resumed = receiptFor({
			appId: APP_ID,
			ordinary: { kind: "registration" },
		});
		const creation = (
			name: string,
			operations: EnvelopeCaseOperation[] = [],
		): CaseOperationProgram => ({
			...ownProgram(
				"registration",
				[ownOp({ name: term(literal(name)) }), ...operations],
				{
					formFields: [[KEY_FIELD, caseId]],
				},
			),
			entryCaseKeys: new Map([[OWN_UUID, "new-case"]]),
			suppliedCaseIds: new Map([[OWN_UUID, caseId]]),
		});
		const raced = buildIsolatedDb<Database>(dbHandle.uri);
		const gate = new Client({ connectionString: dbHandle.uri });
		let pending: Promise<PromiseSettledResult<unknown>[]> | undefined;
		try {
			await gate.connect();
			const scope = `nova-form-attachment-entry:${APP_ID}:${ACTOR}:${resumed.entryKey}`;
			await gate.query("SELECT pg_advisory_lock(hashtextextended($1,0))", [
				scope,
			]);
			const otherStore = makeStore(PROJECT_A, ACTOR, ACTOR, raced.db);
			pending = Promise.allSettled([
				submit(otherStore, {
					appId: APP_ID,
					ordinary: { kind: "registration" },
					operations: creation("Resumed form", [
						envOp(
							operation({
								target: {
									kind: "expression",
									expr: term(formField(KEY_FIELD)),
								},
								writes: literalWrites({ notes: "Should not be saved" }),
							}),
							{
								expressionSnapshotTypes: {
									target: "patient",
									links: new Map(),
								},
							},
						),
					]),
					submissionReceipt: resumed,
				}),
			]);
			await vi.waitFor(async () => {
				const waiters = await gate.query<{ count: number }>(`
					SELECT count(*)::int AS count FROM pg_stat_activity
					WHERE datname = current_database() AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
				`);
				expect(waiters.rows[0]?.count).toBe(1);
			});
			const first = await submit(store, {
				appId: APP_ID,
				ordinary: { kind: "registration" },
				operations: creation("Concurrent winner"),
				submissionReceipt: winner,
			});
			expect(first.primaryCaseIds).toEqual([caseId]);
			const saved = await patientRow(store, caseId);
			await gate.query("SELECT pg_advisory_unlock(hashtextextended($1,0))", [
				scope,
			]);

			const [other] = await pending;
			expect(other).toMatchObject({
				status: "rejected",
				reason: {
					rejection: { kind: "new-case", reason: "case-id-taken", caseId },
				},
			});
			expect(await patientRow(store, caseId)).toEqual(saved);
			const receipts = await dbHandle.pool.query(
				"SELECT entry_key FROM form_submission_intents WHERE app_id = $1",
				[APP_ID],
			);
			expect(receipts.rows).toEqual([{ entry_key: winner.entryKey }]);
		} finally {
			try {
				await gate.end();
				await pending;
			} finally {
				await raced.destroy();
			}
		}
	});

	it.each(["before", "after"] as const)(
		"refuses a new entry ID that equals a keyed create %s it in the same submission",
		async (placement) => {
			const store = makeStore();
			const key = "same-envelope";
			const caseId = `${PINNED_VECTOR_PREFIX}${key}`;
			const named = envOp(
				operation({
					action: "create",
					caseType: "visit",
					target: { kind: "new" },
					name: term(literal("Named visit")),
				}),
			);
			const keyed = envOp(
				operation({
					uuid: VECTOR_OP_UUID,
					id: "keyed_visit",
					action: "create",
					caseType: "visit",
					target: { kind: "new", idFrom: KEY_FIELD },
					name: term(literal("Keyed visit")),
				}),
			);
			const operations =
				placement === "before" ? [keyed, named] : [named, keyed];
			const refused = await rejection(
				submit(store, {
					appId: APP_ID,
					ordinary: { kind: "none" },
					operations: {
						...rootProgram(operations, {
							formFields: [[KEY_FIELD, key]],
							sessionCaseId: null,
						}),
						entryCaseKeys: new Map([[OP_A, "new-child-case:visit"]]),
						suppliedCaseIds: new Map([[OP_A, caseId]]),
					},
				}),
			);
			expect(refused.rejection).toEqual({
				kind: "new-case",
				reason: "case-id-taken",
				caseId,
			});
			expect(
				await store.query({
					reading: SEARCH_READING,
					appId: APP_ID,
					caseType: "visit",
				}),
			).toEqual([]);
			expect(
				(
					await dbHandle.pool.query(
						"SELECT entry_key FROM form_submission_intents WHERE app_id = $1",
						[APP_ID],
					)
				).rows,
			).toEqual([]);
		},
	);

	it("creates every case the entry gives a datum under its own minted id, an advanced open action's extension included", async () => {
		// An advanced registration: its own case and two visits made as its
		// extensions, each an open action outside a repeat with a datum of its
		// own (`new-child-case:visit`, then `new-child-case:visit:1`), and a
		// third visit no datum names.
		const store = makeStore();
		const entryKey = "entry-open-actions";
		const visit = (uuid: Uuid, id: string, name: string) =>
			envOp(
				operation({
					uuid,
					id,
					action: "create",
					caseType: "visit",
					target: { kind: "new" },
					name: term(literal(name)),
					links: [
						{
							identifier: "host",
							targetType: "patient",
							target: { kind: "op", opUuid: OWN_UUID },
							relationship: "extension",
						},
					],
				}),
			);
		const result = await submit(store, {
			appId: APP_ID,
			ordinary: { kind: "registration" },
			operations: {
				...ownProgram("registration", [
					ownOp({ name: term(literal("Amina")) }),
					visit(OP_A, "first_visit", "First visit"),
					visit(OP_B, "second_visit", "Second visit"),
					visit(OP_C, "unnamed_visit", "Unnamed visit"),
				]),
				entryCaseKeys: new Map([
					[OWN_UUID, "new-case"],
					[OP_A, "new-child-case:visit"],
					[OP_B, "new-child-case:visit:1"],
				]),
			},
			submissionReceipt: {
				entryKey,
				formUuid: FORM_UUID,
				expectedAppMutationSeq: 0,
				blueprintDigest: "0".repeat(64),
				requestDigest: `${entryKey}-request`,
			},
		});

		const household = entryDatumCaseId(APP_ID, entryKey, "new-case");
		const first = entryDatumCaseId(APP_ID, entryKey, "new-child-case:visit");
		const second = entryDatumCaseId(APP_ID, entryKey, "new-child-case:visit:1");
		const ids = result.operations.map((record) => record.caseId);
		expect(ids.slice(0, 3)).toEqual([household, first, second]);
		// The create no datum names keeps a fresh id of its own.
		expect(ids[3]).toEqual(expect.any(String));
		expect(new Set(ids).size).toBe(4);

		const visits = await store.query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "visit",
		});
		const byId = new Map(visits.map((row) => [row.case_id, row]));
		expect(byId.get(first)?.case_name).toBe("First visit");
		expect(byId.get(second)?.case_name).toBe("Second visit");
		// Preview owns each carried extension by the worker, as the device's
		// `nova_owner_<op>` node does.
		expect(byId.get(first)?.owner_id).toBe(ACTOR);
		expect(byId.get(second)?.owner_id).toBe(ACTOR);
		const edges = await dbHandle.pool.query(
			`SELECT case_id, ancestor_id, relationship FROM case_indices WHERE identifier = 'host' AND case_id = ANY($1) ORDER BY case_id`,
			[[first, second]],
		);
		expect(edges.rows).toEqual(
			[first, second].sort().map((caseId) => ({
				case_id: caseId,
				ancestor_id: household,
				relationship: "extension",
			})),
		);
	});

	it("uses a later native Open Case ID for an earlier formula and repeated index", async () => {
		const store = makeStore();
		const entry = "advanced-root-after-repeat";
		const datum = "new-child-case:patient";
		const patientId = entryDatumCaseId(APP_ID, entry, datum);
		await seedPatient(store, SESSION_CASE_ID, "Existing patient", {});
		const rootOpen = envOp(
			operation({
				uuid: OP_C,
				id: "open_patient",
				action: "create",
				target: { kind: "new" },
				name: term(literal("New patient")),
				placement: { kind: "advanced", tag: "open_patient" },
			}),
		);
		const repeated = envOp(
			operation({
				uuid: OP_B,
				id: "open_visit",
				action: "create",
				caseType: "visit",
				target: { kind: "new" },
				name: term(formField(MEDS_FIELD)),
				forEach: { repeat: REPEAT_UUID },
				placement: { kind: "advanced", tag: "open_visit" },
				links: [
					{
						identifier: "parent",
						targetType: "patient",
						target: { kind: "op", opUuid: OP_C },
						relationship: "child",
					},
				],
			}),
		);
		const copy = envOp(
			operation({
				writes: [{ property: "copy", value: idOf(OP_C) }],
			}),
		);
		const program = rootProgram([copy, repeated, rootOpen]);
		const result = await submit(store, {
			appId: APP_ID,
			ordinary: { kind: "none" },
			operations: {
				...program,
				entryCaseKeys: new Map([[OP_C, datum]]),
				effectOrder: [
					{ iteration: 0, operationUuids: [OP_A] },
					{ repeat: REPEAT_UUID, iteration: 0, operationUuids: [OP_B] },
					{ repeat: REPEAT_UUID, iteration: 1, operationUuids: [OP_B] },
					{ iteration: 0, operationUuids: [OP_C] },
				],
				scopes: [
					...program.scopes,
					{
						repeat: REPEAT_UUID,
						iterations: [
							{ formFields: new Map([[MEDS_FIELD, "Visit A"]]) },
							{ formFields: new Map([[MEDS_FIELD, "Visit B"]]) },
						],
					},
				],
			},
			submissionReceipt: {
				entryKey: entry,
				formUuid: FORM_UUID,
				expectedAppMutationSeq: 0,
				blueprintDigest: "0".repeat(64),
				requestDigest: entry,
			},
		});
		expect(result.operations.map(({ caseId }) => caseId)).toEqual([
			SESSION_CASE_ID,
			expect.any(String),
			expect.any(String),
			patientId,
		]);
		const { rows } = await dbHandle.pool.query(
			`SELECT c.case_name, i.ancestor_id FROM cases c
			 JOIN case_indices i USING (case_id)
			 WHERE c.app_id=$1 AND c.case_type='visit' AND i.identifier='parent' ORDER BY c.case_name`,
			[APP_ID],
		);
		expect(rows).toEqual([
			{ case_name: "Visit A", ancestor_id: patientId },
			{ case_name: "Visit B", ancestor_id: patientId },
		]);
		const { rows: copies } = await dbHandle.pool.query(
			"SELECT properties->>'copy' AS copy FROM cases WHERE app_id=$1 AND case_id=$2",
			[APP_ID, SESSION_CASE_ID],
		);
		expect(copies).toEqual([{ copy: patientId }]);
	});

	it("closes the case a registration creates when its close condition holds", async () => {
		const store = makeStore();
		await submit(store, {
			appId: APP_ID,
			ordinary: { kind: "registration" },
			operations: ownProgram(
				"registration",
				[ownOp({ name: term(literal("Closed at once")) })],
				{
					closeCondition: eq(formField(FLAG_FIELD), literal("yes")),
					formFields: [["22222222-2222-4222-8222-222222222222", "yes"]],
				},
			),
		});
		const rows = await patients(store);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			case_name: "Closed at once",
			status: "closed",
		});
		expect(rows[0]?.closed_on).not.toBeNull();
	});

	it.each([
		["holds", "done", "closed"],
		["fails", "pending", "open"],
	] as const)(
		"closes a close form's case after its writes only when its close condition %s",
		async (_label, answer, status) => {
			const store = makeStore();
			await seedSessionPatient(store);
			await submit(store, {
				appId: APP_ID,
				ordinary: followupOrdinary("close"),
				operations: ownProgram(
					"close",
					[ownOp({ writes: literalWrites({ notes: "final" }) })],
					{
						closeCondition: eq(formField(FLAG_FIELD), literal("done")),
						formFields: [["22222222-2222-4222-8222-222222222222", answer]],
					},
				),
			});
			const row = await patientRow(store, SESSION_CASE_ID);
			// The writes land either way; only the close follows the condition.
			expect(row?.properties).toMatchObject({ notes: "final" });
			expect(row?.status).toBe(status);
		},
	);

	it("closes a close form's case on every submission when it has no close condition", async () => {
		const store = makeStore();
		await seedSessionPatient(store);
		await submit(store, {
			appId: APP_ID,
			ordinary: followupOrdinary("close"),
			operations: ownProgram("close", [ownOp()]),
		});
		expect((await patientRow(store, SESSION_CASE_ID))?.status).toBe("closed");
	});

	it.each([
		["followup", true],
		["close", true],
		["close", false],
	] as const)(
		"keeps the %s form's device clock separate from HQ's later modified time (writes note %s)",
		async (kind, writesNote) => {
			const store = makeStore();
			await seedSessionPatient(store, {
				notes: "original",
				copy: "on the device",
			});
			await store.update({
				appId: APP_ID,
				caseId: SESSION_CASE_ID,
				patch: { external_id: "original-id" },
			});
			const future = new Date("2099-09-30T10:00:00Z");
			await sql`UPDATE cases SET modified_on=${future} WHERE case_id=${SESSION_CASE_ID}`.execute(
				dbHandle.db,
			);
			await store.insert({
				appId: APP_ID,
				row: {
					case_type: "visit",
					case_name: "Open visit",
					status: "open",
					parent_case_id: SESSION_CASE_ID,
					properties: "{}",
				},
			});
			const restore = () =>
				store.readDeviceCaseDatabase({
					appId: APP_ID,
					restoreScope: { ownerIds: [ACTOR] },
				});
			const opening = await restore();
			await sql`
				update cases set external_id = 'server-id',
					properties = properties || '{"copy":"edited on the server"}'::jsonb
				where app_id = ${APP_ID} and case_id = ${SESSION_CASE_ID}
			`.execute(dbHandle.db);
			const request = {
				appId: APP_ID,
				ordinary: followupOrdinary(kind),
				operations: {
					...ownProgram(kind, [
						ownOp(
							writesNote
								? { writes: literalWrites({ notes: "Worker edit" }) }
								: {},
						),
					]),
					openingReads: { cases: opening, currentOwnerIds: [ACTOR] },
				},
			};
			const submissionReceipt = receiptFor(request);
			const before = await sql<{
				at: Date;
			}>`SELECT clock_timestamp() AS at`.execute(dbHandle.db);
			const result = await submit(store, { ...request, submissionReceipt });
			const after = await sql<{
				at: Date;
			}>`SELECT clock_timestamp() AS at`.execute(dbHandle.db);
			const onDevice = result.caseDatabasePatch?.rows.find(
				({ case_id }) => case_id === SESSION_CASE_ID,
			);
			const stored = (await restore()).rows.find(
				({ case_id }) => case_id === SESSION_CASE_ID,
			);
			const notes = writesNote ? "Worker edit" : "original";
			expect(stored).toMatchObject({
				modified_on: future,
				external_id: "server-id",
				properties: { notes, copy: "edited on the server" },
			});
			expect(onDevice).toMatchObject({
				external_id: "original-id",
				deviceLocalModifiedOn: true,
				properties: { notes, copy: "on the device" },
			});
			expect(onDevice?.modified_on?.getTime()).toBeGreaterThanOrEqual(
				before.rows[0].at.getTime(),
			);
			expect(onDevice?.modified_on?.getTime()).toBeLessThanOrEqual(
				after.rows[0].at.getTime(),
			);
			expect(onDevice?.modified_on?.getTime()).toBeLessThan(future.getTime());
			if (kind === "close") {
				expect(onDevice?.status).toBe("closed");
				expect(onDevice?.closed_on).toEqual(onDevice?.modified_on);
				expect(stored?.closed_on).toEqual(onDevice?.closed_on);
			}
			expect(await submit(store, { ...request, submissionReceipt })).toEqual(
				result,
			);
		},
	);

	it("keeps a bounded no-effect follow-up within its opening budget at 300 records", async () => {
		const store = makeStore();
		const caseIds = Array.from(
			{ length: 300 },
			(_, index) =>
				`00000000-0000-7000-8000-${String(index).padStart(12, "0")}`,
		);
		await sql`
			insert into cases (app_id, project_id, case_id, case_type, case_name, status, owner_id, modified_by, modified_on, properties)
			select ${APP_ID}, ${PROJECT_A}, id, 'patient', 'Training case', 'open', ${ACTOR}, ${ACTOR}, now(), '{"notes":""}'::jsonb
			from unnest(${caseIds}::text[]) as id
		`.execute(dbHandle.db);
		const read = () =>
			store.readFlatCloseSelection({
				appId: APP_ID,
				caseType: "patient",
				caseIds,
				restoreScope: { ownerIds: [ACTOR] },
			});
		const empty = await read();
		if (empty === undefined) throw new Error("Expected the bounded opening.");
		const width = Math.floor(
			(250_900 - Buffer.byteLength(JSON.stringify(empty))) / caseIds.length,
		);
		await sql`
			update cases set properties = jsonb_build_object('notes', repeat('x', ${width}))
			where app_id = ${APP_ID} and case_id = any(${caseIds}::text[])
		`.execute(dbHandle.db);
		const cases = await read();
		if (cases === undefined)
			throw new Error("Expected the populated bounded opening.");
		expect(
			Buffer.byteLength(
				JSON.stringify({ ...cases, unchangedCaseIds: caseIds }),
			),
		).toBeGreaterThan(256 * 1024);
		const request = {
			appId: APP_ID,
			ordinary: {
				kind: "followup",
				caseIds,
				caseType: "patient",
				selection: { kind: "multiple", maximum: caseIds.length },
			},
			boundedFlatClose: true,
			operations: {
				...ownProgram("followup", [ownOp()]),
				sessionCaseIds: caseIds,
				openingReads: { cases, currentOwnerIds: [ACTOR] },
			},
		} as const;
		const receipt = receiptFor(request);
		const result = await submit(store, {
			...request,
			submissionReceipt: receipt,
		});
		expect(result.caseDatabasePatch).toEqual({
			...cases,
			unchangedCaseIds: "all",
		});
		expect(
			await submit(store, { ...request, submissionReceipt: receipt }),
		).toEqual(result);
	});

	it.each([false, true])(
		"retains the signed childless primary and ancestor edges (ancestor write %s)",
		async (writesAncestor) => {
			const store = makeStore();
			const parentId = "device-clock-parent";
			const grandparentId = "device-clock-grandparent";
			await seedPatient(store, grandparentId, "Grandparent");
			await seedPatient(store, parentId, "Parent");
			await store.update({
				appId: APP_ID,
				caseId: parentId,
				patch: {
					external_id: "device-original",
					parent_case_id: grandparentId,
				},
				parentRelationship: "child",
			});
			await store.insert({
				appId: APP_ID,
				row: {
					case_id: SESSION_CASE_ID,
					case_type: "patient",
					case_name: "Child",
					status: "open",
					parent_case_id: parentId,
					properties: "{}",
				},
			});
			const before = new Date("2025-09-30T10:00:00Z");
			await sql`UPDATE cases SET modified_on = ${before} WHERE case_id IN (${parentId}, ${SESSION_CASE_ID})`.execute(
				dbHandle.db,
			);
			const opening = await store.readDeviceCaseDatabase({
				appId: APP_ID,
				restoreScope: { ownerIds: [ACTOR] },
			});
			await store.update({
				appId: APP_ID,
				caseId: parentId,
				patch: { external_id: "server-edit", parent_case_id: null },
			});
			const result = await submit(store, {
				appId: APP_ID,
				ordinary: followupOrdinary(),
				operations: {
					...ownProgram("followup", [
						ownOp({
							writes: [
								{
									property: "notes",
									value: term(literal("Worker edit")),
									via: [{ identifier: "parent" }],
									condition: eq(
										literal("yes"),
										literal(writesAncestor ? "yes" : "no"),
									),
								},
							],
						}),
					]),
					openingReads: { cases: opening, currentOwnerIds: [ACTOR] },
				},
			});
			const patch = result.caseDatabasePatch;
			expect(patch?.unchangedCaseIds).toEqual([SESSION_CASE_ID]);
			expect(
				patch?.rows.find((row) => row.case_id === SESSION_CASE_ID),
			).toEqual(opening.rows.find((row) => row.case_id === SESSION_CASE_ID));
			expect(patch?.indices).toHaveLength(opening.indices.length);
			for (const id of [SESSION_CASE_ID, parentId])
				expect(patch?.indices.filter((edge) => edge.case_id === id)).toEqual(
					opening.indices.filter((edge) => edge.case_id === id),
				);
			const linked = patch?.rows.find((row) => row.case_id === parentId);
			expect(linked?.modified_on?.getTime()).toBeGreaterThan(before.getTime());
			expect(linked?.external_id).toBe("device-original");
			expect(linked?.properties).toEqual({
				notes: writesAncestor ? "Worker edit" : "original",
			});
			expect(
				(await patientRow(store, SESSION_CASE_ID))?.modified_on?.getTime(),
			).toBeGreaterThan(before.getTime());
			expect(await patientRow(store, parentId)).toMatchObject({
				modified_on: linked?.modified_on,
				external_id: "server-edit",
				parent_case_id: null,
			});
		},
	);

	it.each(["parent", "user"] as const)(
		"saves through the %s index to the linked case",
		async (identifier) => {
			const store = makeStore();
			const HOUSEHOLD_ID = "00000000-0000-7000-8000-00000000dddd";
			await seedPatient(store, HOUSEHOLD_ID, "The household", {
				notes: "household",
			});
			await seedSessionPatient(store);
			await submit(store, {
				appId: APP_ID,
				ordinary: { kind: "none" },
				operations: rootProgram([
					envOp(
						operation({
							uuid: OP_A,
							id: "index_household",
							action: "update",
							caseType: "patient",
							target: { kind: "session" },
							links: [
								{
									identifier,
									targetType: "patient",
									target: {
										kind: "expression",
										expr: term(literal(HOUSEHOLD_ID)),
									},
									relationship: "child",
								},
							],
						}),
						{
							expressionSnapshotTypes: {
								links: new Map([[0, "patient"]]),
							},
						},
					),
				]),
			});

			const viaIndex = (value: string): EnvelopeCaseOperation =>
				ownOp({
					writes: [
						{
							property: "notes",
							value: term(literal(value)),
							via: [{ identifier }],
						},
						{ property: "copy", value: term(literal(value)) },
					],
				});
			const withVia = (program: CaseOperationProgram) => ({
				...program,
				operations: program.operations.map((entry) =>
					entry.operation.uuid === OWN_UUID
						? { ...entry, viaCaseTypes: new Map([[0, "patient"]]) }
						: entry,
				),
			});
			const request = {
				appId: APP_ID,
				ordinary: followupOrdinary(),
				operations: withVia(ownProgram("followup", [viaIndex("from child")])),
			};
			const claim = { ...request, submissionReceipt: receiptFor(request) };
			const saved = await store.applySubmission(claim);
			expect(saved.caseDatabasePatch?.rows).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						case_id: HOUSEHOLD_ID,
						properties: expect.objectContaining({ notes: "from child" }),
					}),
				]),
			);
			expect((await store.applySubmission(claim)).caseDatabasePatch).toEqual(
				saved.caseDatabasePatch,
			);
			expect((await patientRow(store, HOUSEHOLD_ID))?.properties).toMatchObject(
				{
					notes: "from child",
				},
			);
			expect(
				(await patientRow(store, SESSION_CASE_ID))?.properties,
			).toMatchObject({ notes: "original", copy: "from child" });

			const missing = submit(store, {
				appId: APP_ID,
				ordinary: { ...followupOrdinary(), caseIds: [HOUSEHOLD_ID] },
				operations: {
					...withVia(ownProgram("followup", [viaIndex("nowhere")])),
					sessionCaseIds: [HOUSEHOLD_ID],
				},
			});
			if (identifier === "user") {
				expect((await rejection(missing)).rejection).toMatchObject({
					kind: "target",
					reason: "missing-connection",
				});
				expect((await patientRow(store, HOUSEHOLD_ID))?.properties).toEqual({
					notes: "from child",
				});
			} else {
				// Preserve the legacy envelope behavior when no signed opening is supplied.
				await missing;
				expect(
					(await patientRow(store, HOUSEHOLD_ID))?.properties,
				).toMatchObject({
					notes: "from child",
					copy: "nowhere",
				});
			}
		},
	);

	it("saves the name and the owner of the case its index reaches as that case's, and refuses a blank name", async () => {
		// HQ's build writes `parent/name` and `parent/owner_id` into the parent's
		// block as its `case_name` and `owner_id` (`XFormCaseBlock.add_case_updates`),
		// which Core and HQ's server set as the case's name and owner.
		const store = makeStore();
		const HOUSEHOLD_ID = "00000000-0000-7000-8000-00000000dde1";
		await seedPatient(store, HOUSEHOLD_ID, "The household", {});
		await seedSessionPatient(store);
		await submit(store, {
			appId: APP_ID,
			ordinary: { kind: "none" },
			operations: rootProgram([
				envOp(
					operation({
						uuid: OP_A,
						id: "index_household",
						action: "update",
						caseType: "patient",
						target: { kind: "session" },
						links: [
							{
								identifier: "parent",
								targetType: "patient",
								target: {
									kind: "expression",
									expr: term(literal(HOUSEHOLD_ID)),
								},
								relationship: "child",
							},
						],
					}),
					{ expressionSnapshotTypes: { links: new Map([[0, "patient"]]) } },
				),
			]),
		});
		const facets = (name: string, owner: string) =>
			ownProgram("followup", [
				{
					...ownOp({
						writes: [
							{
								property: "case_name",
								value: term(literal(name)),
								via: [{ identifier: "parent" }],
							},
							{
								property: "owner_id",
								value: term(literal(owner)),
								onlyIfChanged: true,
								via: [{ identifier: "parent" }],
							},
						],
					}),
					viaCaseTypes: new Map([
						[0, "patient"],
						[1, "patient"],
					]),
				},
			]);
		// A blank name is refused as every case name is, and nothing lands.
		expect(
			(
				await rejection(
					submit(store, {
						appId: APP_ID,
						ordinary: followupOrdinary(),
						operations: facets("   ", "group-a"),
					}),
				)
			).rejection,
		).toMatchObject({ kind: "text-value", facet: "rename" });
		expect((await patientRow(store, HOUSEHOLD_ID))?.case_name).toBe(
			"The household",
		);

		await sql`update cases set owner_id = null, modified_by = 'group-a' where app_id = ${APP_ID} and case_id = ${HOUSEHOLD_ID}`.execute(
			dbHandle.db,
		);
		await submit(store, {
			appId: APP_ID,
			ordinary: followupOrdinary(),
			operations: facets("  Renamed household ", "group-a"),
		});
		const household = await patientRow(store, HOUSEHOLD_ID);
		expect(household?.case_name).toBe("Renamed household");
		expect(household?.owner_id).toBe("group-a");
		expect(household?.properties).not.toHaveProperty("case_name");
		expect(household?.properties).not.toHaveProperty("owner_id");
		const own = await patientRow(store, SESSION_CASE_ID);
		expect(own?.case_name).not.toBe("Renamed household");
		expect(own?.owner_id).toBe(ACTOR);
	});

	it("compares edited answers with the opening leaf and writes to the original authorized parent after a relink", async () => {
		const store = makeStore();
		const first = "00000000-0000-7000-8000-000000001001";
		const second = "00000000-0000-7000-8000-000000001002";
		await seedSessionPatient(store);
		await seedPatient(store, first, "First household", { notes: "\t A  " });
		await seedPatient(store, second, "Second household", { notes: "neighbor" });
		const link = (target: string) =>
			submit(store, {
				appId: APP_ID,
				ordinary: { kind: "none" },
				operations: rootProgram([
					envOp(
						operation({
							uuid: OP_A,
							id: "choose_household",
							action: "update",
							caseType: "patient",
							target: { kind: "session" },
							links: [
								{
									identifier: "parent",
									targetType: "patient",
									relationship: "child",
									target: { kind: "expression", expr: term(literal(target)) },
								},
							],
						}),
						{ expressionSnapshotTypes: { links: new Map([[0, "patient"]]) } },
					),
				]),
			});
		const opening = async () => ({
			currentOwnerIds: [ACTOR],
			cases: await store.readDeviceCaseDatabase({
				appId: APP_ID,
				restoreScope: { ownerIds: [ACTOR] },
			}),
		});
		const missing = await opening();
		await link(first);
		const entered = await opening();
		await link(second);
		await submit(store, {
			appId: APP_ID,
			ordinary: { ...followupOrdinary(), caseIds: [first] },
			operations: {
				...ownProgram("followup", [
					ownOp({ writes: literalWrites({ notes: "B" }) }),
				]),
				sessionCaseIds: [first],
			},
		});
		const visit = (value: string, view: OpeningReadSet) => {
			const own = ownOp({
				writes: [
					{
						property: "notes",
						via: [{ identifier: "parent" }],
						value: term(literal(value)),
						onlyIfChanged: true,
					},
					{ property: "copy", value: term(literal(value)) },
					{
						property: "notes",
						value: term(
							prop("patient", "notes", {
								kind: "ancestor",
								via: [{ identifier: "parent", throughCaseType: "patient" }],
							}),
						),
					},
					{ property: "age", value: term(literal("42")), onlyIfChanged: true },
				],
			});
			return submit(store, {
				appId: APP_ID,
				ordinary: followupOrdinary(),
				operations: {
					...ownProgram("followup", [
						{ ...own, viaCaseTypes: new Map([[0, "patient"]]) },
					]),
					caseTypeSchemas: new Map([
						...SCHEMAS,
						["patient", { ...PATIENT, parent_type: "patient" }],
					]),
					openingReads: view,
				},
			});
		};
		await visit("A", entered);
		expect((await patientRow(store, SESSION_CASE_ID))?.properties.notes).toBe(
			"A",
		);
		expect((await patientRow(store, first))?.properties.notes).toBe("B");
		await visit("C", entered);
		expect((await patientRow(store, first))?.properties.notes).toBe("C");
		expect((await patientRow(store, second))?.properties.notes).toBe(
			"neighbor",
		);
		// The case never saved `age`. A device compares the empty leaf as "",
		// which differs from "42", so it saves the answer.
		expect(
			String((await patientRow(store, SESSION_CASE_ID))?.properties.age),
		).toBe("42");
		expect(
			(await rejection(visit("missing", missing))).rejection,
		).toMatchObject({ kind: "target", reason: "missing-connection" });
		await sql`UPDATE cases SET owner_id='other-worker' WHERE app_id=${APP_ID} AND case_id=${first}`.execute(
			dbHandle.db,
		);
		expect(
			(await rejection(visit("inaccessible", entered))).rejection,
		).toMatchObject({ kind: "target", reason: "not-found-or-out-of-scope" });
		expect((await patientRow(store, SESSION_CASE_ID))?.properties.copy).toBe(
			"C",
		);
		// A case this actor's own unsynced submission left on the device is
		// still the device's to write, though the current restore omits it.
		await visit("held", { ...entered, submittedCaseIds: [first] });
		expect((await patientRow(store, first))?.properties.notes).toBe("held");
	});

	it("saves an only-if-changed write only when the answer differs from the case's value", async () => {
		const store = makeStore();
		await seedSessionPatient(store, { notes: "same", age: 30 });
		const before = await patientRow(store, SESSION_CASE_ID);
		const changedOnly = (notes: string, age: string) =>
			ownProgram(
				"followup",
				[
					ownOp({
						writes: [
							{
								property: "notes",
								value: term(formField(KEY_FIELD)),
								onlyIfChanged: true,
							},
							{
								property: "age",
								value: term(formField(FLAG_FIELD)),
								onlyIfChanged: true,
							},
						],
					}),
				],
				{
					formFields: [
						["11111111-1111-4111-8111-111111111111", notes],
						["22222222-2222-4222-8222-222222222222", age],
					],
				},
			);

		// Both answers equal what the case holds, compared as text: nothing
		// is written.
		await submit(store, {
			appId: APP_ID,
			ordinary: followupOrdinary(),
			operations: changedOnly("same", "30"),
		});
		const unchanged = await patientRow(store, SESSION_CASE_ID);
		expect(unchanged?.properties).toEqual(before?.properties);

		await submit(store, {
			appId: APP_ID,
			ordinary: followupOrdinary(),
			operations: changedOnly("different", "30"),
		});
		expect((await patientRow(store, SESSION_CASE_ID))?.properties).toEqual({
			notes: "different",
			age: 30,
		});
	});

	it("saves a rename only when it differs from the name the form opened on, and an owner only when one is given", async () => {
		// HQ's `edit` on `name` compares the casedb `case_name` with the
		// answer, and on `owner_id` a leaf a case holds as an attribute, so
		// "" (`XFormCaseBlock.add_case_updates`, `XPathNodeset.unpack`).
		const store = makeStore();
		await seedSessionPatient(store);
		const entered = {
			currentOwnerIds: [ACTOR],
			cases: await store.readDeviceCaseDatabase({
				appId: APP_ID,
				restoreScope: { ownerIds: [ACTOR] },
			}),
		};
		// Another submission renames the case after this form opened on "Alice".
		await submit(store, {
			appId: APP_ID,
			ordinary: followupOrdinary(),
			operations: ownProgram("followup", [
				ownOp({ name: term(literal("Bob")) }),
			]),
		});
		const facets = (name: string, owner: string, flagged: boolean) =>
			submit(store, {
				appId: APP_ID,
				ordinary: followupOrdinary(),
				operations: {
					...ownProgram("followup", [
						ownOp({
							name: term(literal(name)),
							owner: term(literal(owner)),
							...(flagged && {
								nameOnlyIfChanged: true as const,
								ownerOnlyIfChanged: true as const,
							}),
						}),
					]),
					openingReads: entered,
				},
			});
		// The answer equals the name the form opened on, and the owner is
		// blank: neither is saved, so the other submission's name stands.
		await facets("Alice", "", true);
		let row = await patientRow(store, SESSION_CASE_ID);
		expect(row?.case_name).toBe("Bob");
		expect(row?.owner_id).toBe(ACTOR);
		// Saved every time, the same answers rename the case and a blank owner
		// is refused, as a blank owner always is.
		expect(
			(await rejection(facets("Alice", "", false))).rejection,
		).toMatchObject({ kind: "text-value", facet: "owner" });
		await facets("Carol", "group-a", true);
		row = await patientRow(store, SESSION_CASE_ID);
		expect(row?.case_name).toBe("Carol");
		expect(row?.owner_id).toBe("group-a");
	});

	it("leaves a new case with no owner where its owner saved only when given is blank", async () => {
		// HQ's build gives the create block `-` beside an `owner_id` update
		// (`autoset_owner_id_for_open_case`), which the update's leaf
		// overwrites only when the answer is given.
		const store = makeStore();
		const register = (name: string, owner: string) =>
			submit(store, {
				appId: APP_ID,
				ordinary: { kind: "none" },
				operations: ownProgram("registration", [
					ownOp({
						name: term(literal(name)),
						owner: term(literal(owner)),
						ownerOnlyIfChanged: true,
					}),
				]),
			});
		await register("Unowned", "");
		await register("Owned", "group-a");
		const patients = await store.query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "patient",
		});
		const byName = new Map(patients.map((one) => [one.case_name, one]));
		expect(byName.get("Unowned")?.owner_id).toBe("-");
		expect(byName.get("Owned")?.owner_id).toBe("group-a");
	});

	it("updates the acting worker's own record through the worker-record target", async () => {
		const store = makeStore();
		const usercaseBlueprintBase = buildSimpleBlueprint(
			[
				{
					name: USERCASE_CASE_TYPE,
					properties: [
						{ name: "visits", label: proseText("Visits"), data_type: "text" },
					],
				},
			],
			APP_ID,
		);
		const visitsUuid = testUuid("worker-record-visits-property");
		const usercaseBlueprint = produce(usercaseBlueprintBase, (draft) => {
			draft.userProperties = {
				[visitsUuid]: { uuid: visitsUuid, slug: "visits", label: "Visits" },
			};
			draft.userPropertyOrder = [visitsUuid];
		});
		const workerSchemas = buildCaseTypeMap(usercaseBlueprint);
		await store.applySchemaChange({
			appId: APP_ID,
			caseType: USERCASE_CASE_TYPE,
			caseTypeSchemas: workerSchemas,
		});
		const WORKER_RECORD_ID = "00000000-0000-7000-8000-00000000eeee";
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: WORKER_RECORD_ID,
				case_type: USERCASE_CASE_TYPE,
				case_name: "Worker one",
				status: "open",
				properties: JSON.stringify({ hq_user_id: ACTOR, visits: "1" }),
			},
		});

		const result = await submit(store, {
			appId: APP_ID,
			ordinary: { kind: "none" },
			operations: {
				...rootProgram(
					[
						envOp(
							operation({
								uuid: OP_A,
								id: "count_visit",
								action: "update",
								caseType: USERCASE_CASE_TYPE,
								target: { kind: "worker-record" },
								writes: [
									{ property: "visits", value: term(formField(KEY_FIELD)) },
								],
							}),
						),
					],
					{
						sessionCaseId: null,
						formFields: [["11111111-1111-4111-8111-111111111111", "2"]],
					},
				),
				caseTypeSchemas: workerSchemas,
			},
		});

		expect(result.operations).toEqual([
			expect.objectContaining({ caseId: WORKER_RECORD_ID, executed: true }),
		]);
		const [record] = await store.query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: USERCASE_CASE_TYPE,
		});
		expect(record?.properties).toEqual({ hq_user_id: ACTOR, visits: "2" });
		expect(result.caseDatabasePatch?.rows.map((row) => row.case_id)).toEqual([
			WORKER_RECORD_ID,
		]);

		// The case type or spelling of a source ID cannot turn another worker’s
		// record into an eligible target. Exercise each conjunct separately.
		const writeById = (caseId: string, property = "visits") =>
			submit(store, {
				appId: APP_ID,
				ordinary: { kind: "none" },
				operations: {
					...rootProgram(
						[
							envOp(
								operation({
									uuid: OP_A,
									id: "update_by_id",
									action: "update",
									caseType: USERCASE_CASE_TYPE,
									target: { kind: "expression", expr: term(literal(caseId)) },
									writes: [{ property, value: term(literal("3")) }],
								}),
								{
									expressionSnapshotTypes: {
										target: USERCASE_CASE_TYPE,
										links: new Map(),
									},
								},
							),
						],
						{ sessionCaseId: null },
					),
					caseTypeSchemas: workerSchemas,
				},
			});
		expect((await writeById(WORKER_RECORD_ID)).operations).toEqual([
			expect.objectContaining({ caseId: WORKER_RECORD_ID, executed: true }),
		]);
		expect((await writeById(WORKER_RECORD_ID, "username")).operations).toEqual([
			expect.objectContaining({ caseId: WORKER_RECORD_ID, executed: true }),
		]);
		for (const property of ["case_type", "undeclared_profile_value"]) {
			expect(
				(await rejection(writeById(WORKER_RECORD_ID, property))).rejection,
			).toMatchObject({
				kind: "target",
				reason: "managed-worker-record",
				slot: "write:0",
			});
		}
		const [unchangedProfile] = await store.query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: USERCASE_CASE_TYPE,
		});
		expect(unchangedProfile?.properties).toEqual({
			hq_user_id: ACTOR,
			username: "3",
			visits: "3",
		});
		for (const [owner, profile, status] of [
			["another-worker", ACTOR, "open"],
			[ACTOR, "another-worker", "open"],
			[ACTOR, ACTOR, "closed"],
		] as const) {
			const other = await makeStore(PROJECT_A, ACTOR, owner).insert({
				appId: APP_ID,
				row: {
					case_type: USERCASE_CASE_TYPE,
					case_name: "Other record",
					status,
					properties: JSON.stringify({ hq_user_id: profile, visits: "1" }),
				},
			});
			expect(
				(await rejection(writeById(other.caseId))).rejection,
			).toMatchObject({
				kind: "target",
				reason: "not-found-or-out-of-scope",
			});
			const held = await (dbHandle.db as Kysely<Database>)
				.selectFrom("cases")
				.select("properties")
				.where("case_id", "=", other.caseId)
				.where("app_id", "=", APP_ID)
				.executeTakeFirstOrThrow();
			expect(held.properties).toMatchObject({ visits: "1" });
		}
	});

	it("writes through a restored link to the acting worker's own record and refuses another worker's", async () => {
		const store = makeStore();
		const blueprintBase = buildSimpleBlueprint(
			[
				...ALL_TYPES,
				{
					name: USERCASE_CASE_TYPE,
					properties: [
						{ name: "visits", label: proseText("Visits"), data_type: "text" },
					],
				},
			],
			APP_ID,
		);
		const visitsUuid = testUuid("linked-worker-visits-property");
		const blueprint = produce(blueprintBase, (draft) => {
			draft.userProperties = {
				[visitsUuid]: { uuid: visitsUuid, slug: "visits", label: "Visits" },
			};
			draft.userPropertyOrder = [visitsUuid];
		});
		const schemas = buildCaseTypeMap(blueprint);
		await store.applySchemaChange({
			appId: APP_ID,
			caseType: USERCASE_CASE_TYPE,
			caseTypeSchemas: schemas,
		});
		const OWN_RECORD = "00000000-0000-7000-8000-00000000e001";
		const OTHER_RECORD = "00000000-0000-7000-8000-00000000e002";
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: OWN_RECORD,
				case_type: USERCASE_CASE_TYPE,
				case_name: "Worker one",
				status: "open",
				properties: JSON.stringify({ hq_user_id: ACTOR, visits: "1" }),
			},
		});
		await makeStore(PROJECT_A, ACTOR, "another-worker").insert({
			appId: APP_ID,
			row: {
				case_id: OTHER_RECORD,
				case_type: USERCASE_CASE_TYPE,
				case_name: "Worker two",
				status: "open",
				properties: JSON.stringify({ hq_user_id: "another-worker" }),
			},
		});
		await seedSessionPatient(store);
		await seedPatient(store, SECOND_SESSION_CASE_ID, "Bea");
		await sql`INSERT INTO case_indices (case_id, ancestor_id, depth, identifier, relationship, target_case_type)
			VALUES (${SESSION_CASE_ID}, ${OWN_RECORD}, 1, 'user', 'child', ${USERCASE_CASE_TYPE}),
				(${SECOND_SESSION_CASE_ID}, ${OTHER_RECORD}, 1, 'user', 'child', ${USERCASE_CASE_TYPE})`.execute(
			dbHandle.db,
		);
		const throughUser = (
			sessionCaseId: string,
			properties: readonly string[],
			cases: Awaited<ReturnType<PostgresCaseStore["readCaseDatabasePatch"]>>,
		) =>
			submit(store, {
				appId: APP_ID,
				ordinary: { kind: "none" },
				operations: {
					...rootProgram(
						[
							envOp(
								operation({
									uuid: OP_C,
									id: "visit_worker",
									writes: properties.map((property) => ({
										property,
										value: term(formField(FLAG_FIELD)),
										via: [{ identifier: "user" }],
										fromLinkedRecord: true,
									})),
								}),
							),
						],
						{ sessionCaseId, formFields: [[FLAG_FIELD, "2"]] },
					),
					caseTypeSchemas: schemas,
					formFieldTypes: new Map([[FLAG_FIELD, "text"]]),
					openingReads: { cases, currentOwnerIds: [ACTOR] },
				},
			});
		const ownOpening = await store.readCaseDatabasePatch({
			appId: APP_ID,
			caseIds: [SESSION_CASE_ID, OWN_RECORD],
		});
		// A declared worker property and a key the record learns, as a key
		// any other linked record learns.
		const written = await throughUser(
			SESSION_CASE_ID,
			["visits", "last_visit_note"],
			ownOpening,
		);
		expect(written.caseDatabasePatch?.rows).toContainEqual(
			expect.objectContaining({
				case_id: OWN_RECORD,
				case_type: USERCASE_CASE_TYPE,
				properties: expect.objectContaining({
					visits: "2",
					last_visit_note: "2",
				}),
			}),
		);
		const [record] = await store.query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: USERCASE_CASE_TYPE,
		});
		expect(record?.properties).toEqual({
			hq_user_id: ACTOR,
			visits: "2",
			last_visit_note: "2",
		});
		expect(await patientRow(store, SESSION_CASE_ID)).toMatchObject({
			properties: { notes: "original" },
		});

		// A transaction key keeps the worker record's own refusal.
		expect(
			(await rejection(throughUser(SESSION_CASE_ID, ["case_type"], ownOpening)))
				.rejection,
		).toMatchObject({
			kind: "target",
			reason: "managed-worker-record",
			slot: "write:0",
		});
		// Another worker's record is outside the acting worker's eligibility,
		// whatever link names it.
		const otherOpening = await store.readCaseDatabasePatch({
			appId: APP_ID,
			caseIds: [SECOND_SESSION_CASE_ID, OTHER_RECORD],
		});
		expect(
			(
				await rejection(
					throughUser(SECOND_SESSION_CASE_ID, ["visits"], otherOpening),
				)
			).rejection,
		).toMatchObject({
			kind: "target",
			reason: "not-found-or-out-of-scope",
			slot: "write:0",
		});
		const other = await (dbHandle.db as Kysely<Database>)
			.selectFrom("cases")
			.select("properties")
			.where("case_id", "=", OTHER_RECORD)
			.where("app_id", "=", APP_ID)
			.executeTakeFirstOrThrow();
		expect(other.properties).toEqual({ hq_user_id: "another-worker" });
	});
});

// ---------------------------------------------------------------
// One envelope's selection
// ---------------------------------------------------------------

describe("combined submission", () => {
	it("a missing session anchor rejects the operation-only envelope", async () => {
		const store = makeStore();

		const err = await rejection(
			submit(store, {
				appId: APP_ID,
				ordinary: { kind: "none" },
				operations: rootProgram([
					envOp(
						operation({
							uuid: OP_A,
							action: "update",
							caseType: "patient",
							target: { kind: "session" },
							writes: [{ property: "notes", value: term(literal("x")) }],
						}),
					),
				]),
			}),
		);
		expect(err.rejection).toMatchObject({
			kind: "selection",
			reason: "not-found-or-out-of-scope",
			caseId: SESSION_CASE_ID,
		});
	});
});

describe("transaction-captured case database patch", () => {
	it("includes the worker record its update writes and replays its accepted state after a later write", async () => {
		const store = makeStore();
		const usercaseType: CaseType = {
			name: USERCASE_CASE_TYPE,
			properties: [
				{ name: "role", label: proseText("Role"), data_type: "text" },
			],
		};
		const usercaseBlueprintBase = buildSimpleBlueprint([usercaseType], APP_ID);
		const roleUuid = testUuid("usercase-role-property");
		const usercaseBlueprint = produce(usercaseBlueprintBase, (draft) => {
			draft.userProperties = {
				[roleUuid]: {
					uuid: roleUuid,
					slug: "role",
					label: "Role",
				},
			};
			draft.userPropertyOrder = [roleUuid];
		});
		await store.applySchemaChange({
			appId: APP_ID,
			caseType: USERCASE_CASE_TYPE,
			caseTypeSchemas: buildCaseTypeMap(usercaseBlueprint),
		});
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: ACTOR,
				case_type: USERCASE_CASE_TYPE,
				case_name: "Worker one",
				status: "open",
				properties: JSON.stringify({ hq_user_id: ACTOR, role: "nurse" }),
			},
		});
		const receipt: SubmissionReceiptClaim = {
			entryKey: "usercase-patch-entry",
			formUuid: FORM_UUID,
			expectedAppMutationSeq: 0,
			blueprintDigest: "0".repeat(64),
			requestDigest: "usercase-patch-request",
		};
		const args = {
			appId: APP_ID,
			ordinary: { kind: "none" } as const,
			operations: {
				...rootProgram(
					[
						envOp(
							operation({
								uuid: OP_A,
								id: "worker_role",
								action: "update",
								caseType: USERCASE_CASE_TYPE,
								target: { kind: "worker-record" },
								writes: literalWrites({ role: "supervisor" }),
							}),
						),
					],
					{ sessionCaseId: null },
				),
				caseTypeSchemas: buildCaseTypeMap(usercaseBlueprint),
			},
			submissionReceipt: receipt,
		};

		const first = await store.applySubmission(args);
		expect(first.caseDatabasePatch?.rows).toHaveLength(1);
		expect(first.caseDatabasePatch?.rows[0]).toMatchObject({
			case_id: ACTOR,
			case_type: USERCASE_CASE_TYPE,
			properties: { role: "supervisor" },
		});
		expect(first.caseDatabasePatch?.indices).toEqual([]);

		await store.update({
			appId: APP_ID,
			caseId: ACTOR,
			patch: { properties: JSON.stringify({ role: "director" }) },
		});
		const replay = await store.applySubmission(args);
		expect(replay).toEqual(first);
		expect(replay.caseDatabasePatch?.rows[0]?.properties).toEqual({
			hq_user_id: ACTOR,
			role: "supervisor",
		});
		const current = await store.query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: USERCASE_CASE_TYPE,
		});
		expect(current[0]?.properties).toEqual({
			hq_user_id: ACTOR,
			role: "director",
		});
	});
});

// ---------------------------------------------------------------
// Durable submission receipts
// ---------------------------------------------------------------

describe("durable text-only submission receipt", () => {
	it("claims the first registration, replays it without reallocating cases, and rejects a changed digest", async () => {
		const store = makeStore();
		const receipt: SubmissionReceiptClaim = {
			entryKey: "text-registration-entry",
			formUuid: FORM_UUID,
			expectedAppMutationSeq: 0,
			blueprintDigest: "0".repeat(64),
			requestDigest: "text-registration-request",
		};
		const location = { latitude: 12, longitude: -73, altitude: 7, accuracy: 4 };
		const first = await submit(store, {
			submissionLocation: location,
			appId: APP_ID,
			submissionReceipt: receipt,
			ordinary: { kind: "registration" },
			operations: ownProgram("registration", [
				ownOp({
					name: term(literal("First registration")),
					writes: literalWrites({ notes: "accepted" }),
				}),
			]),
		});

		const replay = await submit(store, {
			appId: APP_ID,
			submissionReceipt: receipt,
			ordinary: { kind: "registration" },
			operations: ownProgram("registration", [
				ownOp({
					name: term(literal("must not run")),
					writes: literalWrites({ notes: "must not run" }),
				}),
			]),
		});
		expect(first.submissionLocation).toEqual(location);
		expect(replay).toEqual(first);
		expect(first.primaryCaseIds).toEqual([expect.any(String)]);
		const primaryCaseId = first.primaryCaseIds[0];
		expect(primaryCaseId).toBeDefined();
		const patients = await store.query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "patient",
		});
		expect(patients).toHaveLength(1);
		expect(patients[0]).toMatchObject({
			case_id: primaryCaseId,
			case_name: "First registration",
			properties: { notes: "accepted" },
		});

		const stored = await sql<{
			app_mutation_seq: string;
			result: unknown;
		}>`
			SELECT app_mutation_seq::text, result
			FROM form_submission_intents
			WHERE app_id = ${APP_ID}
				AND project_id = ${PROJECT_A}
				AND created_by = ${ACTOR}
				AND entry_key = ${receipt.entryKey}
		`.execute(dbHandle.db);
		expect(stored.rows).toEqual([
			{
				app_mutation_seq: "0",
				result: JSON.parse(JSON.stringify(first)),
			},
		]);

		await expect(
			submit(store, {
				appId: APP_ID,
				submissionReceipt: {
					...receipt,
					requestDigest: "changed-text-registration-request",
				},
				ordinary: { kind: "registration" },
				operations: ownProgram("registration", [
					ownOp({
						name: term(literal("must not run")),
					}),
				]),
			}),
		).rejects.toBeInstanceOf(CaptureSubmissionRejectedError);
		expect(
			await store.query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "patient",
			}),
		).toHaveLength(1);
	});

	it("serializes concurrent first requests and allocates one generated advanced create", async () => {
		const store = makeStore();
		const receipt: SubmissionReceiptClaim = {
			entryKey: "text-advanced-create-entry",
			formUuid: FORM_UUID,
			expectedAppMutationSeq: 0,
			blueprintDigest: "0".repeat(64),
			requestDigest: "text-advanced-create-request",
		};
		const args: TestSubmissionArgs = {
			appId: APP_ID,
			submissionReceipt: receipt,
			ordinary: { kind: "none" },
			operations: rootProgram(
				[
					envOp(
						operation({
							uuid: OP_A,
							action: "create",
							caseType: "visit",
							target: { kind: "new" },
							name: term(literal("Generated visit")),
						}),
					),
				],
				{ sessionCaseId: null },
			),
		};

		const pool = new Pool({ connectionString: dbHandle.uri, max: 3 });
		const errors: Error[] = [];
		pool.on("error", (error) => errors.push(error));
		const db = new Kysely<Database>({
			dialect: new PostgresDialect({ pool: pool as unknown as PostgresPool }),
		});
		const gate = new Client({ connectionString: dbHandle.uri });
		const pending: Promise<PromiseSettledResult<unknown>[]>[] = [];
		try {
			await gate.connect();
			const scope = `nova-form-attachment-entry:${APP_ID}:${ACTOR}:${receipt.entryKey}`;
			await gate.query("SELECT pg_advisory_lock(hashtextextended($1,0))", [
				scope,
			]);
			const concurrentStore = makeStore(PROJECT_A, ACTOR, ACTOR, db);
			const work = Promise.allSettled([
				submit(concurrentStore, args),
				submit(concurrentStore, args),
			]);
			pending.push(work);
			await vi.waitFor(async () => {
				const waiters = await gate.query<{
					count: number;
				}>(`SELECT count(*)::int AS count FROM pg_stat_activity
                    WHERE datname=current_database() AND cardinality(pg_blocking_pids(pid))>0`);
				expect(waiters.rows[0]?.count).toBe(2);
			});
			await gate.query("SELECT pg_advisory_unlock(hashtextextended($1,0))", [
				scope,
			]);
			const results = (await work).map((result) => {
				if (result.status === "rejected") throw result.reason;
				return result.value;
			});
			const [first, retry] = results;
			expect(retry).toEqual(first);
			expect(first.operations).toHaveLength(1);
			expect(
				await store.query({
					reading: SEARCH_READING,
					appId: APP_ID,
					caseType: "visit",
				}),
			).toEqual([
				expect.objectContaining({
					case_id: first.operations[0]?.caseId,
					case_name: "Generated visit",
				}),
			]);
			const receipts = await dbHandle.pool.query(
				"SELECT entry_key FROM form_submission_intents WHERE app_id=$1",
				[APP_ID],
			);
			expect(receipts.rows).toEqual([{ entry_key: receipt.entryKey }]);
		} finally {
			await gate.end();
			await Promise.all(pending);
			await db.destroy();
		}
		expect(errors).toEqual([]);
	});

	it("rolls back an uncompleted receipt and every earlier case effect", async () => {
		const store = makeStore();
		const receipt: SubmissionReceiptClaim = {
			entryKey: "text-rollback-entry",
			formUuid: FORM_UUID,
			expectedAppMutationSeq: 0,
			blueprintDigest: "0".repeat(64),
			requestDigest: "text-rollback-request",
		};
		await expect(
			submit(store, {
				appId: APP_ID,
				submissionReceipt: receipt,
				ordinary: { kind: "registration" },
				operations: ownProgram("registration", [
					ownOp({
						name: term(literal("must roll back")),
						writes: literalWrites({ notes: "must roll back" }),
					}),
					envOp(
						operation({
							uuid: OP_B,
							id: "invalid_child",
							action: "create",
							caseType: "visit",
							target: { kind: "new" },
							name: term(literal("invalid child")),
							writes: literalWrites({ unknown: "reject" }),
							links: [
								{
									identifier: "parent",
									targetType: "patient",
									target: { kind: "op", opUuid: OWN_UUID },
									relationship: "child",
								},
							],
						}),
					),
				]),
			}),
		).rejects.toBeInstanceOf(CasePropertiesValidationError);

		expect(
			await store.query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "patient",
			}),
		).toHaveLength(0);
		expect(
			await store.query({
				reading: SEARCH_READING,
				appId: APP_ID,
				caseType: "visit",
			}),
		).toHaveLength(0);
		const rows = await sql<{ count: string }>`
			SELECT count(*)::text AS count
			FROM form_submission_intents
			WHERE app_id = ${APP_ID} AND entry_key = ${receipt.entryKey}
		`.execute(dbHandle.db);
		expect(rows.rows[0]?.count).toBe("0");
	});
});

// ---------------------------------------------------------------
// Atomic form-capture intent
// ---------------------------------------------------------------

async function seedPreparedCapture() {
	const attachmentId = "55555555-5555-4555-8555-555555555555";
	const entryKey = "77777777-7777-4777-8777-777777777777";
	const fieldUuid = testUuid("88888888-8888-4888-8888-888888888888");
	await sql`
		INSERT INTO form_attachments (
			attachment_id,
			attachment_name,
			app_id,
			project_id,
			created_by,
			entry_key,
			field_uuid,
			instance_path,
			original_filename,
			extension,
			content_type,
			size_bytes,
			gcs_object_key,
			object_generation,
			object_checksum,
			prepared_generation,
			status,
			expires_at
		) VALUES (
			${attachmentId},
			${`${attachmentId}.png`},
			${APP_ID},
			${PROJECT_A},
			${ACTOR},
			${entryKey},
			${fieldUuid},
			'/data/photo',
			'photo.png',
			'.png',
			'image/png',
			3,
			${`captures-staged/${PROJECT_A}/${attachmentId}.png`},
			'generation-1',
			'checksum-1',
			'prepared-generation-1',
			'prepared',
			now() + interval '1 day'
		)
	`.execute(dbHandle.db);
	return {
		entryKey,
		attachmentId,
		fieldUuid,
		intent: {
			entryKey,
			formUuid: FORM_UUID,
			expectedAppMutationSeq: 0,
			requestDigest: "capture-request-a",
			attachments: [
				{
					attachmentName: `${attachmentId}.png`,
					fieldUuid,
					instancePath: "/data/photo",
				},
			],
			allowedAttachments: [
				{
					fieldUuid,
					instancePathTemplate: "/data/photo",
					captureKind: "image" as const,
					acceptedFormats: [
						{ extension: ".jpg", contentType: "image/jpeg" },
						{ extension: ".jpeg", contentType: "image/jpeg" },
						{ extension: ".png", contentType: "image/png" },
					],
				},
			],
		},
	};
}

describe("atomic form-capture intent", () => {
	it("replays a nonempty accepted submission after current capture/form removal before case effects", async () => {
		const store = makeStore();
		const capture = await seedPreparedCapture();
		await seedSessionPatient(store);
		const args = {
			appId: APP_ID,
			ordinary: followupOrdinary(),
			operations: ownProgram("followup", [
				ownOp({ writes: literalWrites({ notes: "accepted" }) }),
			]),
			submissionReceipt: {
				entryKey: capture.intent.entryKey,
				formUuid: capture.intent.formUuid,
				expectedAppMutationSeq: capture.intent.expectedAppMutationSeq,
				blueprintDigest: "0".repeat(64),
				requestDigest: capture.intent.requestDigest,
			},
			captureIntent: capture.intent,
		};

		const first = await submit(store, args);
		const replay = await submit(store, {
			appId: APP_ID,
			ordinary: followupOrdinary(),
			operations: ownProgram("followup", [
				ownOp({ writes: literalWrites({ notes: "must not replay" }) }),
			]),
			// Simulates a retry after the form or its final capture question was
			// deleted: no current capture intent survives, only durable identity.
			submissionReceipt: args.submissionReceipt,
		});
		expect(replay).toEqual(first);
		expect(
			(await patientRow(store, SESSION_CASE_ID))?.properties,
		).toMatchObject({ notes: "accepted" });

		const attachment = await sql<{
			status: string;
			object_generation: string | null;
			prepared_generation: string | null;
		}>`
			SELECT status, object_generation, prepared_generation
			FROM form_attachments
			WHERE attachment_id = ${capture.attachmentId}
		`.execute(dbHandle.db);
		expect(attachment.rows[0]).toMatchObject({
			status: "submitted",
			object_generation: "prepared-generation-1",
			prepared_generation: null,
		});
		const intents = await sql<{ count: string; result: unknown }>`
			SELECT count(*) OVER ()::text AS count, result
			FROM form_submission_intents
			WHERE app_id = ${APP_ID} AND entry_key = ${capture.entryKey}
		`.execute(dbHandle.db);
		expect(intents.rows).toHaveLength(1);
		expect(intents.rows[0]).toMatchObject({
			count: "1",
			result: JSON.parse(JSON.stringify(first)),
		});

		await expect(
			submit(store, {
				appId: APP_ID,
				ordinary: followupOrdinary(),
				operations: ownProgram("followup", [
					ownOp({ writes: literalWrites({ notes: "must not replay" }) }),
				]),
				submissionReceipt: {
					...args.submissionReceipt,
					requestDigest: "capture-request-b",
				},
			}),
		).rejects.toBeInstanceOf(CaptureSubmissionRejectedError);
		expect(
			(await patientRow(store, SESSION_CASE_ID))?.properties,
		).toMatchObject({ notes: "accepted" });
	});

	it("replays an accepted submission after unrelated app mutations advance the fence", async () => {
		const store = makeStore();
		const capture = await seedPreparedCapture();
		const first = await submit(store, {
			appId: APP_ID,
			ordinary: { kind: "none" },
			captureIntent: capture.intent,
		});
		await sql`
			UPDATE apps
			SET mutation_seq = mutation_seq + 1
			WHERE id = ${APP_ID}
		`.execute(dbHandle.db);

		await expect(
			submit(store, {
				appId: APP_ID,
				ordinary: { kind: "none" },
				captureIntent: {
					...capture.intent,
					expectedAppMutationSeq: 1,
				},
			}),
		).resolves.toEqual(first);
	});

	it("refuses a confirmed image after the committed descriptor changes to audio", async () => {
		const store = makeStore();
		const capture = await seedPreparedCapture();

		await expect(
			submit(store, {
				appId: APP_ID,
				ordinary: { kind: "none" },
				captureIntent: {
					...capture.intent,
					allowedAttachments: [
						{
							fieldUuid: capture.fieldUuid,
							instancePathTemplate: "/data/photo",
							captureKind: "audio",
							acceptedFormats: [
								{ extension: ".mp3", contentType: "audio/mpeg" },
								{ extension: ".wav", contentType: "audio/wav" },
							],
						},
					],
				},
			}),
		).rejects.toBeInstanceOf(CaptureSubmissionRejectedError);

		const row = await sql<{ status: string }>`
			SELECT status
			FROM form_attachments
			WHERE attachment_id = ${capture.attachmentId}
		`.execute(dbHandle.db);
		expect(row.rows[0]?.status).toBe("prepared");
	});

	it("rolls the capture reservation and receipt back when the case envelope fails", async () => {
		const store = makeStore();
		const capture = await seedPreparedCapture();

		const err = await rejection(
			submit(store, {
				appId: APP_ID,
				ordinary: followupOrdinary(),
				operations: ownProgram("followup", [
					ownOp({ writes: literalWrites({ notes: "never lands" }) }),
				]),
				captureIntent: capture.intent,
			}),
		);
		expect(err.rejection).toMatchObject({
			kind: "selection",
			reason: "not-found-or-out-of-scope",
			caseId: SESSION_CASE_ID,
		});

		const attachment = await sql<{ status: string }>`
			SELECT status
			FROM form_attachments
			WHERE attachment_id = ${capture.attachmentId}
		`.execute(dbHandle.db);
		expect(attachment.rows[0]?.status).toBe("prepared");
		const intent = await sql<{ count: string }>`
			SELECT count(*)::text AS count
			FROM form_submission_intents
			WHERE app_id = ${APP_ID} AND entry_key = ${capture.entryKey}
		`.execute(dbHandle.db);
		expect(intent.rows[0]?.count).toBe("0");
	});

	it("rejects two staged rows forged into one concrete answer slot", async () => {
		const store = makeStore();
		const capture = await seedPreparedCapture();
		const secondAttachmentId = "99999999-9999-4999-8999-999999999999";
		await sql`
			INSERT INTO form_attachments (
				attachment_id,
				attachment_name,
				app_id,
				project_id,
				created_by,
				entry_key,
				field_uuid,
				instance_path,
				original_filename,
				extension,
				content_type,
				size_bytes,
				gcs_object_key,
				object_generation,
				object_checksum,
				prepared_generation,
				status,
				expires_at
			) VALUES (
				${secondAttachmentId},
				${`${secondAttachmentId}.png`},
				${APP_ID},
				${PROJECT_A},
				${ACTOR},
				${capture.entryKey},
				${capture.fieldUuid},
				'/data/photo',
				'other.png',
				'.png',
				'image/png',
				3,
				${`captures-staged/${PROJECT_A}/${secondAttachmentId}.png`},
				'generation-2',
				'checksum-2',
				'prepared-generation-2',
				'prepared',
				now() + interval '1 day'
			)
		`.execute(dbHandle.db);

		await expect(
			submit(store, {
				appId: APP_ID,
				ordinary: { kind: "none" },
				captureIntent: {
					...capture.intent,
					requestDigest: "two-files-one-answer",
					attachments: [
						...capture.intent.attachments,
						{
							attachmentName: `${secondAttachmentId}.png`,
							fieldUuid: capture.fieldUuid,
							instancePath: "/data/photo",
						},
					],
				},
			}),
		).rejects.toBeInstanceOf(CaptureSubmissionRejectedError);

		const rows = await sql<{ status: string }>`
			SELECT status
			FROM form_attachments
			WHERE entry_key = ${capture.entryKey}
			ORDER BY attachment_id
		`.execute(dbHandle.db);
		expect(rows.rows.map((row) => row.status)).toEqual([
			"prepared",
			"prepared",
		]);
	});
});

// ---------------------------------------------------------------
// A date and time saved to a case
// ---------------------------------------------------------------

describe("a date and time saved to a case", () => {
	const SEEN_FIELD = testUuid("seen-at-field");
	const seenWrite = (): CaseOperationWrite[] => [
		{ property: "seen_at", value: term(formField(SEEN_FIELD)) },
	];

	it("keeps a calculated short year on the case and formats the restored day", async () => {
		const store = makeStore();
		await seedSessionPatient(store, {});
		const day = dateCoerce(term(datetimeLiteral("0021-06-15T05:00:00Z")));
		const result = await submit(store, {
			appId: APP_ID,
			ordinary: followupOrdinary(),
			operations: {
				...ownProgram("followup", [
					ownOp({
						writes: [
							{
								property: "seen_on",
								value: coalesce(day, term(dateLiteral("2026-06-15"))),
							},
							{ property: "notes", value: day },
							{ property: "copy", value: term(dateLiteral("0021-06-15")) },
						],
					}),
				]),
				viewerTimeZone: "UTC",
			},
		});
		// The untyped update wraps a calculated day in DateData, including
		// when coalesce selects it. A quoted date keeps its original text.
		const expected = {
			seen_on: "21-06-15",
			notes: "21-06-15",
			copy: "0021-06-15",
		};
		const stored = await (dbHandle.db as Kysely<Database>)
			.selectFrom("cases")
			.select("properties")
			.where("case_id", "=", SESSION_CASE_ID)
			.executeTakeFirstOrThrow();
		expect(stored.properties).toEqual(expected);
		expect(
			result.caseDatabasePatch?.rows.find(
				({ case_id }) => case_id === SESSION_CASE_ID,
			)?.properties,
		).toEqual(expected);

		const formatted = calculatedColumn(
			testUuid("formatted-visit-date"),
			"Visit date",
			formatDate(term(prop("patient", "seen_on")), "%Y-%m-%d"),
		);
		const [row] = await store.query({
			reading: CASEDB_READING,
			appId: APP_ID,
			caseType: "patient",
			caseTypeSchemas: SCHEMAS,
			calculated: [formatted],
		});
		expect(row?.calculated?.[formatted.uuid]).toBe("0021-06-15");
		await expect(
			store.update({
				appId: APP_ID,
				caseId: SESSION_CASE_ID,
				patch: { properties: { seen_on: "21-02-29" } },
			}),
		).rejects.toBeInstanceOf(CasePropertiesValidationError);
	});

	it("keeps a short year only when the selected field is a verified calculated date", async () => {
		const store = makeStore();
		await seedSessionPatient(store, {});
		const entered = testUuid("entered-day-field");
		const hidden = term(formField(SEEN_FIELD));
		const selected = ifExpr(
			eq(term(formField(FLAG_FIELD)), literal("calculated")),
			hidden,
			term(formField(entered)),
		);
		const write = (
			value: DomainExpression,
			source: "calculated" | "entered",
			answer = "2026-06-15",
		) =>
			submit(store, {
				appId: APP_ID,
				ordinary: followupOrdinary(),
				operations: {
					...ownProgram("followup", [
						ownOp({ writes: [{ property: "seen_on", value }] }),
					]),
					scopes: [
						{
							iterations: [
								{
									formFields: new Map([
										[SEEN_FIELD, "21-06-15"],
										[entered, answer],
										[FLAG_FIELD, source],
									]),
									calculatedClasses: new Map([[SEEN_FIELD, "date"]]),
								},
							],
						},
					],
					formFieldCalculations: new Map([
						[SEEN_FIELD, dateCoerce(term(dateLiteral("0021-06-15")))],
					]),
					formFieldTypes: new Map([
						[SEEN_FIELD, "date"],
						[entered, "date"],
						[FLAG_FIELD, "text"],
					]),
					formFieldKinds: new Map([
						[SEEN_FIELD, "hidden"],
						[entered, "date"],
						[FLAG_FIELD, "text"],
					]),
					formFieldHeld: new Map([
						[SEEN_FIELD, "date"],
						[entered, "date"],
						[FLAG_FIELD, "string"],
					]),
					viewerTimeZone: "UTC",
				},
			});
		const storedDay = async () =>
			(await patientRow(store, SESSION_CASE_ID))?.properties.seen_on;
		await write(hidden, "calculated");
		expect(await storedDay()).toBe("21-06-15");
		await write(selected, "entered");
		expect(await storedDay()).toBe("2026-06-15");
		// The same bytes from an ordinary answer must still pass the date
		// schema, even if the other branch holds a verified calculated day.
		await expect(write(selected, "entered", "21-06-15")).rejects.toBeInstanceOf(
			CasePropertiesValidationError,
		);
		expect(await storedDay()).toBe("2026-06-15");
		await write(selected, "calculated");
		expect(await storedDay()).toBe("21-06-15");
	});

	it.for([
		// A wall clock entered in Nairobi (+03:00).
		["2026-01-02T12:30:00.000", "2026-01-02T09:30:00.000000Z"],
		// The device's own spelling of the same moment.
		["2026-01-02T12:30:00.000+03:00", "2026-01-02T09:30:00.000000Z"],
		// Text CommCare HQ already stored, kept exactly.
		["2026-01-02T09:30:00.123456Z", "2026-01-02T09:30:00.123456Z"],
	] as const)(
		"stores %s as CommCare HQ stores its moment, never in the viewer's offset",
		async ([answer, stored]) => {
			const store = makeStore();
			await seedSessionPatient(store);
			await submit(store, {
				appId: APP_ID,
				ordinary: followupOrdinary(),
				operations: {
					...ownProgram("followup", [ownOp({ writes: seenWrite() })], {
						formFields: [["seen-at-field", answer]],
					}),
					formFieldTypes: new Map([[SEEN_FIELD, "datetime"]]),
					viewerTimeZone: "Africa/Nairobi",
				},
			});
			const row = await patientRow(store, SESSION_CASE_ID);
			expect(row?.properties.seen_at).toBe(stored);
		},
	);

	// A date-and-time question saved to a `date` property keeps its day where
	// the device is (`Recalculate.wrapData` wraps the moment as `DateData`):
	// late evening in Los Angeles is already the next day in UTC.
	it.for([
		["2026-01-02T23:30:00.000", "2026-01-02"],
		["2026-01-02T23:30:00.000-08:00", "2026-01-02"],
		["2026-01-03T07:30:00.000Z", "2026-01-02"],
	] as const)(
		"stores %s saved to a day as its day in the viewer's zone",
		async ([answer, stored]) => {
			const store = makeStore();
			await seedSessionPatient(store);
			await submit(store, {
				appId: APP_ID,
				ordinary: followupOrdinary(),
				operations: {
					...ownProgram(
						"followup",
						[
							ownOp({
								writes: [
									{ property: "seen_on", value: term(formField(SEEN_FIELD)) },
								],
							}),
						],
						{ formFields: [["seen-at-field", answer]] },
					),
					formFieldTypes: new Map([[SEEN_FIELD, "datetime"]]),
					viewerTimeZone: "America/Los_Angeles",
				},
			});
			const row = await patientRow(store, SESSION_CASE_ID);
			expect(row?.properties.seen_on).toBe(stored);
		},
	);

	/* The day depends on the worker's zone. A zone the server cannot read
	 * refuses the submission (`ViewerTimeZoneUnreadableError`, which Preview
	 * tells the worker about) and saves nothing, never the day in UTC. */
	it("refuses to save a day in a time zone the server cannot read", async () => {
		const store = makeStore();
		await seedSessionPatient(store);
		await expect(
			submit(store, {
				appId: APP_ID,
				ordinary: followupOrdinary(),
				operations: {
					...ownProgram(
						"followup",
						[
							ownOp({
								writes: [
									{ property: "seen_on", value: term(formField(SEEN_FIELD)) },
								],
							}),
						],
						{ formFields: [["seen-at-field", "2026-01-03T07:30:00.000Z"]] },
					),
					formFieldTypes: new Map([[SEEN_FIELD, "datetime"]]),
					viewerTimeZone: "Nowhere/Land",
				},
			}),
		).rejects.toBeInstanceOf(ViewerTimeZoneUnreadableError);
		expect(
			(await patientRow(store, SESSION_CASE_ID))?.properties,
		).not.toHaveProperty("seen_on");
	});

	it("saves the signed opening's parent day beside the loaded case's instant", async () => {
		const store = makeStore();
		const parentId = "00000000-0000-7000-8000-00000000dde2";
		await seedPatient(store, parentId, "Parent");
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: SESSION_CASE_ID,
				case_type: "patient",
				case_name: "Member",
				status: "open",
				parent_case_id: parentId,
				properties: "{}",
			},
		});
		const cases = await store.readDeviceCaseDatabase({
			appId: APP_ID,
			restoreScope: { ownerIds: [ACTOR] },
		});
		const caseWrite = ownOp({
			writes: [
				...seenWrite(),
				{
					property: "seen_on",
					value: term(formField(SEEN_FIELD)),
					via: [{ identifier: "parent" }],
				},
			],
		});
		const result = await submit(store, {
			appId: APP_ID,
			ordinary: followupOrdinary(),
			operations: {
				...ownProgram(
					"followup",
					[{ ...caseWrite, viaCaseTypes: new Map([[1, "patient"]]) }],
					{ formFields: [["seen-at-field", "2026-01-03T07:30:00.000Z"]] },
				),
				openingReads: { currentOwnerIds: [ACTOR], cases },
				formFieldTypes: new Map([[SEEN_FIELD, "datetime"]]),
				viewerTimeZone: "America/Los_Angeles",
			},
		});
		expect((await patientRow(store, parentId))?.properties).toMatchObject({
			seen_on: "2026-01-02",
		});
		expect((await patientRow(store, SESSION_CASE_ID))?.properties).toEqual({
			seen_at: "2026-01-03T07:30:00.000000Z",
		});
		expect(
			result.caseDatabasePatch?.rows.find(({ case_id }) => case_id === parentId)
				?.properties,
		).toMatchObject({ seen_on: "2026-01-02" });
	});
});

// ---------------------------------------------------------------
// The keys CommCare HQ's server stores apart from a case's properties
// ---------------------------------------------------------------

// HQ's server applies a block's `<update>` key by key
// (`update_strategy.py::SqlCaseUpdateStrategy._apply_update_action`):
// `location_id` sets the case's location column and is no property, and
// `hq_user_id` is a property whose value it also copies into the external id,
// after the block's known keys (`external_id` among them). A device applies
// both as properties alone (`CaseXmlParser.updateCase`), so until its next
// sync it keeps its own external id. The plausible failures: the location
// saved as a JSONB property, the copy missing from the stored external id, or
// the submission's device patch showing the server's copy before a sync.
describe("location_id and hq_user_id", () => {
	const update = (writes: CaseOperationWrite[]) =>
		rootProgram([envOp(operation({ uuid: OP_A, writes }))]);
	const text = (value: string) => term(literal(value));

	it("stores the location in its column and copies hq_user_id into the external id the device keeps", async () => {
		const store = makeStore();
		await seedSessionPatient(store);
		await store.update({
			appId: APP_ID,
			caseId: SESSION_CASE_ID,
			patch: { external_id: "before" },
		});

		const result = await submit(store, {
			appId: APP_ID,
			ordinary: { kind: "none" },
			operations: update([
				{ property: "location_id", value: text("district-7") },
				{ property: "hq_user_id", value: text("worker-9") },
			]),
		});

		const row = await patientRow(store, SESSION_CASE_ID);
		expect(row?.location_id).toBe("district-7");
		expect(row?.properties).not.toHaveProperty("location_id");
		expect(row?.properties).toMatchObject({ hq_user_id: "worker-9" });
		expect(row?.external_id).toBe("worker-9");
		const patched = result.caseDatabasePatch?.rows.find(
			(one) => one.case_id === SESSION_CASE_ID,
		);
		expect(patched?.external_id).toBe("before");
		expect(patched?.location_id).toBe("district-7");
		expect(patched?.properties).toMatchObject({ hq_user_id: "worker-9" });

		const found = await store.query({
			reading: SEARCH_READING,
			appId: APP_ID,
			caseType: "patient",
			predicate: eq(prop("patient", "location_id"), literal("district-7")),
		});
		expect(found.map((one) => one.case_id)).toEqual([SESSION_CASE_ID]);
	});

	it("keeps the block's own external_id on the device and the hq_user_id copy on the server", async () => {
		const store = makeStore();
		await seedSessionPatient(store);

		const result = await submit(store, {
			appId: APP_ID,
			ordinary: { kind: "none" },
			operations: update([
				{ property: "external_id", value: text("written") },
				{ property: "hq_user_id", value: text("copied") },
			]),
		});

		expect((await patientRow(store, SESSION_CASE_ID))?.external_id).toBe(
			"copied",
		);
		expect(
			result.caseDatabasePatch?.rows.find(
				(one) => one.case_id === SESSION_CASE_ID,
			)?.external_id,
		).toBe("written");
	});

	it("gives a created case the hq_user_id copy on the server and no external id on the device", async () => {
		const store = makeStore();
		const result = await submit(store, {
			appId: APP_ID,
			ordinary: { kind: "none" },
			operations: rootProgram(
				[
					envOp(
						operation({
							uuid: OP_A,
							action: "create",
							target: { kind: "new" },
							name: text("Bea"),
							writes: [
								{ property: "hq_user_id", value: text("worker-3") },
								{ property: "location_id", value: text("") },
							],
						}),
					),
				],
				{ sessionCaseId: null },
			),
		});
		const created = result.operations[0]?.caseId;
		if (created === undefined) throw new Error("The create ran.");
		const row = await patientRow(store, created);
		expect(row?.external_id).toBe("worker-3");
		// A blank location is a real blank write, which reads as blank.
		expect(row?.location_id).toBe("");
		const patched = result.caseDatabasePatch?.rows.find(
			(one) => one.case_id === created,
		);
		expect(patched?.external_id).toBeNull();
	});

	it("uses the emitted property order when two owner spellings reach the same linked case", async () => {
		const store = makeStore();
		const parentId = SECOND_SESSION_CASE_ID;
		await seedPatient(store, parentId, "Parent");
		await store.insert({
			appId: APP_ID,
			row: {
				case_id: SESSION_CASE_ID,
				case_type: "patient",
				case_name: "Member",
				status: "open",
				parent_case_id: parentId,
				properties: {},
			},
			parentRelationship: "child",
		});
		const cases = await store.readDeviceCaseDatabase({
			appId: APP_ID,
			restoreScope: { ownerIds: [ACTOR] },
		});
		const via: [{ identifier: string }] = [{ identifier: "parent" }];
		const result = await submit(store, {
			appId: APP_ID,
			ordinary: followupOrdinary("followup"),
			operations: {
				...ownProgram("followup", [
					ownOp({
						writes: [
							{ property: "userid", via, value: text("alias-worker") },
							{ property: "owner_id", via, value: text("facet-worker") },
						],
					}),
				]),
				openingReads: { cases, currentOwnerIds: [ACTOR] },
			},
		});
		const parent = result.caseDatabasePatch?.rows.find(
			(row) => row.case_id === parentId,
		);
		expect(parent).toMatchObject({
			owner_id: "alias-worker",
			properties: { userid: "alias-worker" },
		});
		expect(await patientRow(store, parentId)).toMatchObject({
			owner_id: "facet-worker",
			properties: { userid: "alias-worker" },
		});
	});

	it("keeps both locally cleared scalar leaves until a fresh restore", async () => {
		const store = makeStore();
		await seedSessionPatient(store);
		const restore = () =>
			store.readDeviceCaseDatabase({
				appId: APP_ID,
				restoreScope: { ownerIds: [ACTOR] },
			});
		const cases = await restore();
		const result = await submit(store, {
			appId: APP_ID,
			ordinary: { kind: "none" },
			operations: {
				...update([
					{ property: "external_id", value: text("") },
					{ property: "location_id", value: text("") },
				]),
				openingReads: { cases, currentOwnerIds: [ACTOR] },
			},
		});
		expect(result.caseDatabasePatch?.rows[0]).toMatchObject({
			external_id: "",
			location_id: "",
			deviceEmptyExternalId: true,
			deviceEmptyLocationId: true,
		});
		const restored = (await restore()).rows[0];
		expect(restored).toMatchObject({ external_id: "", location_id: "" });
		expect(restored).not.toHaveProperty("deviceEmptyExternalId");
		expect(restored).not.toHaveProperty("deviceEmptyLocationId");
	});

	it("rejects a location past 255 characters before any effect", async () => {
		const store = makeStore();
		await seedSessionPatient(store);
		const err = await rejection(
			submit(store, {
				appId: APP_ID,
				ordinary: { kind: "none" },
				operations: update([
					{ property: "notes", value: text("changed") },
					{ property: "location_id", value: text("x".repeat(256)) },
				]),
			}),
		);
		expect(err.rejection).toMatchObject({
			kind: "text-value",
			facet: "location_id",
			reason: "too-long",
		});
		const row = await patientRow(store, SESSION_CASE_ID);
		expect(row?.location_id).toBeNull();
		expect(row?.properties).toMatchObject({ notes: "original" });
	});

	it("keeps the hq_user_id copy on a parent written through an index, whatever the authored order", async () => {
		// HQ's build gathers a form's writes through `parent` into one block,
		// so the copy lands after the block's known `external_id`.
		const store = makeStore();
		const parent = "00000000-0000-7000-8000-000000004601";
		await seedSessionPatient(store);
		await seedPatient(store, parent, "Household");
		await submit(store, {
			appId: APP_ID,
			ordinary: { kind: "none" },
			operations: rootProgram([
				envOp(
					operation({
						uuid: OP_A,
						id: "link_household",
						action: "update",
						caseType: "patient",
						target: { kind: "session" },
						links: [
							{
								identifier: "parent",
								targetType: "patient",
								relationship: "child",
								target: { kind: "expression", expr: text(parent) },
							},
						],
					}),
					{ expressionSnapshotTypes: { links: new Map([[0, "patient"]]) } },
				),
			]),
		});
		const opening = {
			currentOwnerIds: [ACTOR],
			cases: await store.readDeviceCaseDatabase({
				appId: APP_ID,
				restoreScope: { ownerIds: [ACTOR] },
			}),
		};
		const own = ownOp({
			writes: [
				{
					property: "hq_user_id",
					via: [{ identifier: "parent" }],
					value: text("worker-7"),
				},
				{
					property: "external_id",
					via: [{ identifier: "parent" }],
					value: text("explicit"),
				},
			],
		});
		await submit(store, {
			appId: APP_ID,
			ordinary: followupOrdinary(),
			operations: {
				...ownProgram("followup", [
					{
						...own,
						viaCaseTypes: new Map([
							[0, "patient"],
							[1, "patient"],
						]),
					},
				]),
				openingReads: opening,
			},
		});
		const row = await patientRow(store, parent);
		expect(row?.external_id).toBe("worker-7");
		expect(row?.properties).toMatchObject({ hq_user_id: "worker-7" });
	});
});

// One choice saved to a list of choices: the writers agree on the list
// (`ruleSets.ts::isValueStorageAssignable`), and the stored list is the one a
// device reads from the text it stores, the values split on spaces. The
// plausible failure: the scalar refused at storage, or stored as one string a
// several-choice read takes apart differently.
describe("a single choice saved to a list of choices", () => {
	it("stores the choice as a one-element list and an emitted blank as an empty list", async () => {
		const store = makeStore();
		await seedSessionPatient(store, { notes: "original", meds: ["old"] });
		await submit(store, {
			appId: APP_ID,
			ordinary: { kind: "none" },
			operations: rootProgram([
				envOp(
					operation({
						uuid: OP_A,
						writes: [{ property: "meds", value: term(literal("aspirin")) }],
					}),
				),
			]),
		});
		expect(
			(await patientRow(store, SESSION_CASE_ID))?.properties,
		).toMatchObject({ meds: ["aspirin"] });
		await submit(store, {
			appId: APP_ID,
			ordinary: { kind: "none" },
			operations: rootProgram([
				envOp(
					operation({
						uuid: OP_A,
						writes: [{ property: "meds", value: term(literal("")) }],
					}),
				),
			]),
		});
		expect(
			(await patientRow(store, SESSION_CASE_ID))?.properties,
		).toHaveProperty("meds", []);
	});
});

it("resolves a dynamic create type from this submission and rolls back an invalid declared range", async () => {
	const store = makeStore();
	const create: TargetedCaseOperation = {
		uuid: OP_A,
		id: "op_a",
		action: "create",
		caseType: "patient",
		target: { kind: "new" },
		name: term(literal("Case selected at submit")),
		writes: literalWrites({ notes: "same saved property" }),
		typeChoice: {
			condition: eq(formField(FLAG_FIELD), literal("patient")),
			otherwise: "narrow",
		},
	};
	const request = (type: string, other = "narrow") => ({
		appId: APP_ID,
		ordinary: { kind: "none" } as const,
		operations: rootProgram(
			[
				envOp({
					...create,
					typeChoice: {
						condition: eq(formField(FLAG_FIELD), literal("patient")),
						otherwise: other,
					},
				}),
			],
			{ sessionCaseId: null, formFields: [[FLAG_FIELD, type]] },
		),
	});
	const valid = request("narrow");
	const invalid = request("narrow", "unknown");
	const receipt = receiptFor(valid);
	await expect(
		store.applySubmission({ ...invalid, submissionReceipt: receipt }),
	).rejects.toMatchObject({
		rejection: {
			kind: "expression",
			reason: "invalid-value",
			slot: "case type",
		},
	});
	const result = await store.applySubmission({
		...valid,
		submissionReceipt: receipt,
	});
	expect(result.caseDatabasePatch?.rows).toEqual([
		expect.objectContaining({
			case_type: "narrow",
			properties: { notes: "same saved property" },
		}),
	]);
	expect(
		await store.applySubmission({ ...valid, submissionReceipt: receipt }),
	).toEqual(result);
	const direct = await submit(store, request("patient"));
	expect(direct.caseDatabasePatch?.rows[0]?.case_type).toBe("patient");
});

it.each([
	["late_arrival", "late_arrival"],
	["  east region  ", "  east region  "],
	["20250102T030405Z", "2025-01-02T03:04:05.000000Z"],
	["", ""],
])(
	"closes an open-ended calculated case by the created ID (%s)",
	async (answer, storedType) => {
		const store = makeStore();
		const create = envOp({
			uuid: OP_A,
			id: "calculated_case",
			action: "create",
			caseType: "",
			target: { kind: "new" },
			typeExpression: term(formField(FLAG_FIELD)),
			name: term(literal("Case selected at submit")),
			writes: literalWrites({ notes: "Keep this value" }),
		});
		const close = envOp({
			uuid: OP_B,
			id: "close_calculated_case",
			action: "close",
			caseType: "",
			target: { kind: "op", opUuid: OP_A },
		});
		const result = await submit(store, {
			appId: APP_ID,
			ordinary: { kind: "none" },
			operations: rootProgram([create, close], {
				sessionCaseId: null,
				formFields: [[FLAG_FIELD, answer]],
			}),
		});
		const row = result.caseDatabasePatch?.rows[0];
		if (!row) throw new Error("The device did not receive its closed case.");
		expect(row).toMatchObject({
			case_type: answer.trim(),
			status: "closed",
			properties: { notes: "Keep this value" },
		});
		const stored = await dbHandle.pool.query(
			"select case_type, status, closed_on from cases where app_id=$1 and case_id=$2",
			[APP_ID, row.case_id],
		);
		expect(stored.rows).toEqual([
			{ case_type: storedType, status: "closed", closed_on: expect.any(Date) },
		]);
	},
);

it.each([
	"fixed create",
	"branch create",
	"formula create",
	"fixed retype",
] as const)(
	"keeps the device type and HQ's received datetime spelling for a %s",
	async (shape) => {
		const deviceType = "20250102T030405Z";
		const receivedType = "2025-01-02T03:04:05.000000Z";
		const store = makeStore();
		const schemas = buildCaseTypeMap(
			buildSimpleBlueprint(
				[...ALL_TYPES, { ...NARROW, name: deviceType }],
				APP_ID,
			),
		);
		await store.applySchemaChange({
			appId: APP_ID,
			caseType: deviceType,
			caseTypeSchemas: schemas,
		});
		const create: TargetedCaseOperation = {
			uuid: OP_A,
			id: "store_visit",
			action: "create",
			caseType: deviceType,
			target: { kind: "new" },
			name: term(literal("Visit")),
			writes: literalWrites({ notes: "Position kept" }),
		};
		if (shape === "branch create")
			create.typeChoice = {
				condition: eq(formField(FLAG_FIELD), literal("yes")),
				otherwise: "narrow",
			};
		if (shape === "formula create") {
			create.caseType = "";
			create.typeExpression = term(literal(deviceType));
		}
		const isRetype = shape === "fixed retype";
		if (isRetype) await seedSessionPatient(store);
		const write = isRetype
			? operation({ uuid: OP_A, retype: deviceType, writes: create.writes })
			: create;
		const { caseDatabasePatch } = await submit(store, {
			appId: APP_ID,
			ordinary: { kind: "none" },
			operations: {
				...rootProgram([envOp(write)], {
					sessionCaseId: isRetype ? SESSION_CASE_ID : null,
					formFields: [[FLAG_FIELD, "yes"]],
				}),
				caseTypeSchemas: schemas,
			},
		});
		expect(caseDatabasePatch?.rows).toEqual([
			expect.objectContaining({
				case_type: deviceType,
				properties: expect.objectContaining({ notes: "Position kept" }),
			}),
		]);
		const caseId = caseDatabasePatch?.rows[0]?.case_id;
		if (caseId === undefined)
			throw new Error("The device did not get a case ID.");
		const rows = await (dbHandle.db as Kysely<Database>)
			.selectFrom("cases")
			.select(["case_type", "properties"])
			.where("app_id", "=", APP_ID)
			.where("case_id", "=", caseId)
			.execute();
		expect(rows).toEqual([
			{ case_type: receivedType, properties: { notes: "Position kept" } },
		]);

		const patch = caseDatabasePatch;
		if (!patch) throw new Error("The device did not receive its case data.");
		const updated = await submit(store, {
			appId: APP_ID,
			ordinary: {
				...followupOrdinary(),
				caseIds: [caseId],
				caseType: deviceType,
			},
			operations: {
				...ownProgram(
					"followup",
					[
						ownOp({
							writes: literalWrites({ notes: "Followed up before sync" }),
						}),
					],
					{ sessionCaseId: caseId },
				),
				ownCase: { formType: "followup", caseType: deviceType },
				caseTypeSchemas: schemas,
				openingReads: { cases: patch, currentOwnerIds: [ACTOR] },
			},
		});
		expect(updated.caseDatabasePatch?.rows).toEqual([
			expect.objectContaining({
				case_id: caseId,
				case_type: deviceType,
				properties: expect.objectContaining({
					notes: "Followed up before sync",
				}),
			}),
		]);
		expect(
			await store.readCaseDatabasePatch({ appId: APP_ID, caseIds: [caseId] }),
		).toMatchObject({
			rows: [
				{
					case_type: receivedType,
					properties: { notes: "Followed up before sync" },
				},
			],
		});
		if (shape !== "branch create") return;
		const opening = await store.readFlatCloseSelection({
			appId: APP_ID,
			caseIds: [caseId],
			caseType: deviceType,
			restoreScope: { ownerIds: [ACTOR] },
			deviceCasePatch: updated.caseDatabasePatch,
		});
		if (!opening)
			throw new Error("The worker could not select the case to close.");
		const closed = await submit(store, {
			appId: APP_ID,
			ordinary: {
				kind: "close",
				caseIds: [caseId],
				caseType: deviceType,
				selection: { kind: "multiple", maximum: 101 },
			},
			boundedFlatClose: true,
			operations: {
				...ownProgram("close", [ownOp()], { sessionCaseId: caseId }),
				ownCase: { formType: "close", caseType: deviceType },
				caseTypeSchemas: schemas,
				openingReads: { cases: opening, currentOwnerIds: [ACTOR] },
			},
		});
		expect(closed.caseDatabasePatch?.rows).toMatchObject([
			{ case_id: caseId, case_type: deviceType, status: "closed" },
		]);
		expect(
			await store.readCaseDatabasePatch({ appId: APP_ID, caseIds: [caseId] }),
		).toMatchObject({ rows: [{ case_type: receivedType, status: "closed" }] });
	},
);

it("keeps raw index type on the device and writes through that index before sync", async () => {
	const deviceType = "20250102T030405Z";
	const receivedType = "2025-01-02T03:04:05.000000Z";
	const store = makeStore();
	const schemas = buildCaseTypeMap(
		buildSimpleBlueprint(
			[...ALL_TYPES, { ...NARROW, name: deviceType }],
			APP_ID,
		),
	);
	await store.applySchemaChange({
		appId: APP_ID,
		caseType: deviceType,
		caseTypeSchemas: schemas,
	});
	const create = rootProgram(
		[
			envOp(
				operation({
					uuid: OP_A,
					action: "create",
					caseType: deviceType,
					target: { kind: "new" },
					name: term(literal("Clinic")),
				}),
			),
			envOp(
				operation({
					uuid: OP_B,
					action: "create",
					caseType: "visit",
					target: { kind: "new" },
					name: term(literal("Visit")),
					links: [
						{
							identifier: "parent",
							targetType: deviceType,
							relationship: "child",
							target: { kind: "op", opUuid: OP_A },
						},
					],
				}),
			),
		],
		{ sessionCaseId: null },
	);
	const { caseDatabasePatch: cases } = await submit(store, {
		appId: APP_ID,
		ordinary: { kind: "none" },
		operations: { ...create, caseTypeSchemas: schemas },
	});
	const parent = cases?.rows.find((row) => row.case_type === deviceType);
	const child = cases?.rows.find((row) => row.case_type === "visit");
	if (!cases || !parent || !child)
		throw new Error("Missing the device's linked cases.");
	const edge = {
		case_id: child.case_id,
		ancestor_id: parent.case_id,
		identifier: "parent",
	};
	expect(cases.indices).toMatchObject([
		{ ...edge, target_case_type: deviceType },
	]);
	expect(
		await store.readCaseDatabasePatch({
			appId: APP_ID,
			caseIds: [child.case_id, parent.case_id],
		}),
	).toMatchObject({ indices: [{ ...edge, target_case_type: receivedType }] });

	const write = rootProgram(
		[
			envOp(
				operation({
					uuid: OP_C,
					action: "update",
					caseType: "visit",
					writes: [
						{
							property: "notes",
							value: term(formField(FLAG_FIELD)),
							via: [{ identifier: "parent" }],
							fromLinkedRecord: true,
						},
					],
				}),
			),
		],
		{
			sessionCaseId: child.case_id,
			formFields: [[FLAG_FIELD, "Recorded through parent"]],
		},
	);
	const updated = await submit(store, {
		appId: APP_ID,
		ordinary: { kind: "none" },
		operations: {
			...write,
			caseTypeSchemas: schemas,
			formFieldTypes: new Map([[FLAG_FIELD, "text"]]),
			openingReads: { cases, currentOwnerIds: [ACTOR] },
		},
	});
	expect(updated.caseDatabasePatch?.rows).toContainEqual(
		expect.objectContaining({
			case_id: parent.case_id,
			case_type: deviceType,
			properties: { notes: "Recorded through parent" },
		}),
	);
	expect(
		await store.readCaseDatabasePatch({
			appId: APP_ID,
			caseIds: [parent.case_id],
		}),
	).toMatchObject({
		rows: [
			{
				case_type: receivedType,
				properties: { notes: "Recorded through parent" },
			},
		],
	});
});

// A native Save to Case block whose case ID is calculated keeps the text a
// case value holds (`keepsCaseLeaf`): the compiler hands that back as
// `{ caseLeaf }`. Every reader of the evaluated value takes its text, as a
// device and HQ read the block's `@case_id`, `@user_id` and the copied value.
// Plausible failure: a reader that prints the object (`[object Object]`), so
// the block names no case and the submission is refused.
describe("a Save to Case block whose case ID copies a case value", () => {
	it("updates the case the selected case names", async () => {
		const store = makeStore();
		const namedCaseId = "named-by-the-selected-case";
		await seedSessionPatient(store, { notes: namedCaseId });
		await seedPatient(store, namedCaseId, "Named patient");
		const cases = await store.readDeviceCaseDatabase({
			appId: APP_ID,
			restoreScope: { ownerIds: [ACTOR] },
		});
		const update = envOp(
			operation({
				action: "update",
				caseType: "patient",
				target: { kind: "expression", expr: term(prop("patient", "notes")) },
				placement: {
					kind: "save-to-case",
					path: ["update_named"],
					keepTargetId: true,
				},
				writes: [
					{ property: "copy", value: term(literal("written")) },
					{ property: "notes", value: term(prop("patient", "notes")) },
				],
			}),
		);
		const result = await submit(store, {
			appId: APP_ID,
			ordinary: followupOrdinary(),
			operations: {
				...rootProgram([update]),
				openingReads: { cases, currentOwnerIds: [ACTOR] },
			},
		});
		expect(result.operations[0]).toMatchObject({
			executed: true,
			caseId: namedCaseId,
		});
		const named = await patientRow(store, namedCaseId);
		expect(named?.properties).toMatchObject({
			copy: "written",
			notes: namedCaseId,
		});
		const selected = await patientRow(store, SESSION_CASE_ID);
		expect(selected?.properties).toMatchObject({ notes: namedCaseId });
		expect(selected?.properties).not.toHaveProperty("copy");
	});
});
