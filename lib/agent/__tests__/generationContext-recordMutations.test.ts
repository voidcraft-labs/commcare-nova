// lib/agent/__tests__/generationContext-recordMutations.test.ts
//
// Unit tests for the doc-mutating write surface on `GenerationContext` —
// `recordMutations`, `recordMutationStages`, and their private commit
// helper `commitBatch` — plus the unchanged `emitConversation`, `emit`,
// `emitError`, and `handleAgentStep` methods.
//
// The chat SA now commits AWAITED-INLINE through the unified guarded
// writer (`commitGuardedBatch`). The ordering flipped from the old
// fire-and-forget `emitMutations`: the `data-mutations` SSE frame is
// emitted AFTER the commit resolves and carries the committed `seq` +
// `batchId`; a `BlueprintCommitRejectedError` from the commit emits
// NOTHING. Both record methods return `{ events, committedDoc }` — the
// writer's hydrated `nextDoc` — and the SA continues against it.

import type { LanguageModelUsage } from "ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import type { ClassifiedError } from "@/lib/agent/errorClassifier";
import type { RecordMutationsOptions } from "@/lib/agent/toolExecutionContext";
import { applyBlueprintChange } from "@/lib/db/applyBlueprintChange";
import { commitGuardedBatch } from "@/lib/db/apps";
import {
	AppProjectChangedError,
	BlueprintCommitRejectedError,
	CommitReauthError,
} from "@/lib/db/commitGuard";
import {
	evaluatePreparedMutationCandidate,
	prepareMutationCandidate,
} from "@/lib/doc/commitVerdicts";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import {
	admitMutationBatch,
	admitMutationStages,
} from "@/lib/doc/mutationAdmission";
import type { Mutation } from "@/lib/doc/types";
import { blueprintDocSchema } from "@/lib/domain";
import { proseText } from "@/lib/domain/prose";
import { conversationPayloadSchema } from "@/lib/log/types";
import { log } from "@/lib/logger";
import { MODEL_ROLES } from "@/lib/models";
import type { GenerationContext } from "../generationContext";
import { makeTestContext as createTestContext } from "./fixtures";

const contexts: GenerationContext[] = [];
function makeTestContext(opts?: Parameters<typeof createTestContext>[0]) {
	const handles = createTestContext(opts);
	contexts.push(handles.ctx);
	return handles;
}
afterEach(async () => {
	await Promise.all(
		contexts.splice(0).map((context) => context.stopRunLeaseHeartbeat()),
	);
});

// These tests own context fan-out and state after a controlled persistence
// receipt. They do not establish Postgres atomicity, authority or concurrency;
// the actual guarded-writer suites own those contracts. Every proposal here
// starts and ends in a schema-admitted, validator-admitted document.
function fixtureDoc() {
	return buildDoc({
		appId: "test-app",
		appName: "Context fixture",
		modules: [
			{
				uuid: testUuid("module-uuid"),
				id: "survey",
				name: "Survey",
				forms: [
					{
						uuid: testUuid("form-uuid"),
						id: "intake",
						name: "Intake",
						type: "survey",
						fields: [
							f({
								uuid: testUuid("seed-field"),
								kind: "text",
								id: "seed",
								label: "Seed",
							}),
						],
					},
				],
			},
		],
	});
}
function preparedProposal(
	doc: ReturnType<typeof fixtureDoc>,
	mutations: unknown,
) {
	blueprintDocSchema.parse(toPersistableDoc(doc));
	const before = evaluatePreparedMutationCandidate(
		prepareMutationCandidate(doc, admitMutationBatch([])),
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	expect(before.ok, JSON.stringify(before)).toBe(true);
	const prepared = prepareMutationCandidate(doc, admitMutationBatch(mutations));
	const verdict = evaluatePreparedMutationCandidate(
		prepared,
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	expect(verdict.ok, JSON.stringify(verdict)).toBe(true);
	blueprintDocSchema.parse(toPersistableDoc(prepared.nextDoc));
	return prepared;
}

/* Both record methods await `commitGuardedBatch` (kind:'chat'). Mock the
 * unified writer at module scope so no Postgres transaction is touched;
 * each test tweaks the resolved `{ seq, committedDoc, deduped }`
 * via `mockResolvedValueOnce` / `mockRejectedValueOnce`. */
vi.mock("@/lib/db/apps", () => ({
	commitGuardedBatch: vi.fn(),
	refreshEditLease: vi.fn(() => Promise.resolve()),
	refreshBuildLiveness: vi.fn(() => Promise.resolve()),
}));

/* Explicit rename and case-type retirement compose their case-store state
 * into the guarded commit through this boundary. */
vi.mock("@/lib/db/applyBlueprintChange", () => ({
	applyBlueprintChange: vi.fn(),
}));

/* Mock the logger so `emitError`'s server-side cause-logging is silent in
 * test output and assertable. */
vi.mock("@/lib/logger", () => ({
	log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), critical: vi.fn() },
}));

const TEXT_FIELD_MUTATION: Mutation = {
	kind: "addField",
	parentUuid: testUuid("form-uuid"),
	field: {
		kind: "text",
		uuid: testUuid("field-uuid"),
		id: "patient_name",
		label: proseText("Patient name"),
	},
};

const SECOND_MUTATION: Mutation = {
	kind: "addField",
	parentUuid: testUuid("form-uuid"),
	field: {
		kind: "text",
		uuid: testUuid("field-uuid-2"),
		id: "patient_age",
		label: proseText("Patient age"),
	},
};

/** Build a distinct committed doc the writer "returns" so tests can assert
 *  the SA adopts the writer's hydrated `nextDoc`, not its own candidate. */
function committedDocFor(appName: string) {
	return editDoc(
		preparedProposal(fixtureDoc(), [TEXT_FIELD_MUTATION, SECOND_MUTATION])
			.nextDoc,
		(draft) => {
			draft.appName = appName;
		},
	);
}

function renameableDoc() {
	return buildDoc({
		appId: "test-app",
		appName: "Renameable",
		caseTypes: [
			{
				name: "patient",
				properties: [{ name: "age", label: proseText("Age") }],
			},
		],
		modules: [
			{
				name: "Patients",
				caseType: "patient",
				caseListConfig: caseListConfig([{ field: "age", header: "Age" }]),
				forms: [
					{
						name: "Update",
						type: "followup",
						fields: [
							f({
								uuid: testUuid("renameable-age-field"),
								kind: "text",
								id: "age",
								label: proseText("Age"),
								caseWrite: { caseType: "patient", property: "age" },
							}),
						],
					},
				],
			},
		],
	});
}

function recordProposal(
	ctx: GenerationContext,
	mutations: unknown,
	doc: ReturnType<typeof fixtureDoc>,
	stage?: string,
	options?: RecordMutationsOptions,
) {
	return ctx.recordMutations(preparedProposal(doc, mutations), stage, options);
}

function recordStageProposals(
	ctx: GenerationContext,
	doc: ReturnType<typeof fixtureDoc>,
	stages: unknown,
) {
	const admitted = admitMutationStages(stages);
	return ctx.recordMutationStages(
		preparedProposal(doc, admitted.batch),
		admitted,
	);
}

describe("GenerationContext.recordMutations", () => {
	let ctx: GenerationContext;
	let writer: ReturnType<typeof makeTestContext>["writer"];
	let logWriter: ReturnType<typeof makeTestContext>["logWriter"];

	const DOC = fixtureDoc();

	beforeEach(() => {
		vi.mocked(commitGuardedBatch).mockReset();
		vi.mocked(applyBlueprintChange).mockReset();
		// Default: the writer commits at seq 1 and returns a distinct hydrated
		// doc so tests can distinguish "adopted committedDoc" from "kept DOC".
		vi.mocked(commitGuardedBatch).mockResolvedValue({
			seq: 1,
			committedDoc: committedDocFor("committed"),
			deduped: false,
		});
		const handles = makeTestContext();
		ctx = handles.ctx;
		writer = handles.writer;
		logWriter = handles.logWriter;
	});

	it("commits through the unified guarded writer with kind:'chat', the run's id, and the actor", async () => {
		await recordProposal(ctx, [TEXT_FIELD_MUTATION], DOC);
		expect(vi.mocked(commitGuardedBatch)).toHaveBeenCalledTimes(1);
		const args = vi.mocked(commitGuardedBatch).mock.calls[0]?.[0];
		expect(args).toMatchObject({
			appId: "test-app",
			runId: "run-1",
			chatRunHolder: {
				source: "chat",
				mode: "build",
				runId: "run-1",
				nonce: "00000000-0000-4000-8000-000000000001",
			},
			actorUserId: "user-1",
			kind: "chat",
			mutations: [TEXT_FIELD_MUTATION],
		});
		// A fresh uuid batchId per commit.
		expect(args?.batchId).toEqual(expect.any(String));
	});

	it("forwards an external organization read-set fence to the guarded writer", async () => {
		await recordProposal(ctx, [TEXT_FIELD_MUTATION], DOC, "automations", {
			expectedOrganizationRevision: "17",
		});

		expect(vi.mocked(commitGuardedBatch).mock.calls[0]?.[0]).toMatchObject({
			expectedOrganizationRevision: "17",
		});
	});

	it("derives edit holder authority from editLease instead of the attribution id alone", async () => {
		ctx = makeTestContext({ editLease: true }).ctx;

		await recordProposal(ctx, [TEXT_FIELD_MUTATION], DOC);

		expect(vi.mocked(commitGuardedBatch).mock.calls[0]?.[0]).toMatchObject({
			runId: "run-1",
			chatRunHolder: {
				source: "chat",
				mode: "edit",
				runId: "run-1",
				nonce: "00000000-0000-4000-8000-000000000001",
			},
		});
	});

	it("routes the explicit rename command through the cross-store boundary", async () => {
		vi.mocked(applyBlueprintChange).mockResolvedValue({
			seq: 3,
			committedDoc: committedDocFor("rename-committed"),
		});
		const rename: Mutation = {
			kind: "renameCaseProperties",
			referenceScope: "all" as const,
			renames: [{ caseType: "patient", from: "age", to: "years" }],
		};

		const result = await recordProposal(ctx, [rename], renameableDoc());

		expect(vi.mocked(commitGuardedBatch)).not.toHaveBeenCalled();
		expect(vi.mocked(applyBlueprintChange)).toHaveBeenCalledTimes(1);
		const args = vi.mocked(applyBlueprintChange).mock.calls[0]?.[0];
		expect(args).toMatchObject({
			appId: "test-app",
			runId: "run-1",
			chatRunHolder: {
				source: "chat",
				mode: "build",
				runId: "run-1",
				nonce: "00000000-0000-4000-8000-000000000001",
			},
			userId: "user-1",
			kind: "chat",
			guard: { mutations: [rename] },
		});
		expect(args?.batchId).toEqual(expect.any(String));
		expect(result.committedDoc?.appName).toBe("rename-committed");
		const frame = writer.write.mock.calls[0]?.[0] as {
			data: { seq: number };
		};
		expect(frame.data.seq).toBe(3);
	});

	it("routes any case-type retirement batch through the cross-store boundary", async () => {
		vi.mocked(applyBlueprintChange).mockResolvedValue({
			seq: 5,
			committedDoc: committedDocFor("retirement-committed"),
		});
		const retirement: Mutation = {
			kind: "retireCaseType",
			caseType: "patient",
		};
		const companion: Mutation = { kind: "setAppName", name: "After retire" };

		const result = await recordProposal(
			ctx,
			[companion, retirement],
			editDoc(fixtureDoc(), (draft) => {
				draft.caseTypes = [{ name: "patient", properties: [] }];
			}),
		);

		expect(vi.mocked(commitGuardedBatch)).not.toHaveBeenCalled();
		expect(vi.mocked(applyBlueprintChange)).toHaveBeenCalledTimes(1);
		expect(vi.mocked(applyBlueprintChange).mock.calls[0]?.[0]).toMatchObject({
			appId: "test-app",
			runId: "run-1",
			userId: "user-1",
			kind: "chat",
			guard: { mutations: [companion, retirement] },
		});
		expect(result.committedDoc?.appName).toBe("retirement-committed");
	});

	it("retains a rename's saved-data consequence for the tool wrapper", async () => {
		vi.mocked(applyBlueprintChange).mockResolvedValue({
			seq: 4,
			committedDoc: committedDocFor("rename-committed"),
			migration: {
				migrated: 2,
				reshaped: 0,
				retyped: 0,
				restored: 0,
				parkedCaseTypes: ["patient"],
				parked: 1,
				failureReasons: [
					'rename age→years set aside a value on case c1: it cannot live under the destination\'s `int` declaration: value "abc" is not a whole number',
				],
			},
		});
		const rename: Mutation = {
			kind: "renameCaseProperties",
			referenceScope: "all" as const,
			renames: [{ caseType: "patient", from: "age", to: "years" }],
		};

		await recordProposal(ctx, [rename], renameableDoc());

		expect(ctx.consumeSavedDataReview()).toEqual({
			values: 1,
			reasons: [expect.stringContaining("age→years")],
			additionalReasons: 0,
			location: "Case data",
		});
		expect(ctx.consumeSavedDataReview()).toBeUndefined();
	});

	it.each([
		{
			label: "field id edit",
			mutation: {
				kind: "updateField",
				uuid: testUuid("field-uuid"),
				targetKind: "text",
				patch: { id: "patient_full_name" },
			} as Mutation,
		},
		{
			label: "field move",
			mutation: {
				kind: "moveField",
				uuid: testUuid("field-uuid"),
				toParentUuid: testUuid("form-uuid"),
				after: null,
			} as Mutation,
		},
	])("does not infer a rename from a generic $label", async ({ mutation }) => {
		await recordProposal(
			ctx,
			[mutation],
			preparedProposal(DOC, [TEXT_FIELD_MUTATION]).nextDoc,
		);

		expect(vi.mocked(commitGuardedBatch)).toHaveBeenCalledTimes(1);
		expect(vi.mocked(applyBlueprintChange)).not.toHaveBeenCalled();
	});

	it("emits data-mutations AFTER the commit, carrying raw mutations + envelopes + seq + batchId", async () => {
		await recordProposal(ctx, [TEXT_FIELD_MUTATION], DOC);
		const call = writer.write.mock.calls[0]?.[0] as {
			type: string;
			data: {
				mutations: Mutation[];
				events: Array<Record<string, unknown>>;
				seq: number;
				batchId: string;
			};
			transient: boolean;
		};
		expect(call.type).toBe("data-mutations");
		expect(call.transient).toBe(true);
		expect(call.data.mutations).toEqual([TEXT_FIELD_MUTATION]);
		expect(call.data.events).toHaveLength(1);
		expect(call.data.events[0]).toEqual(
			expect.objectContaining({
				kind: "mutation",
				runId: "run-1",
				actor: "agent",
				mutation: TEXT_FIELD_MUTATION,
			}),
		);
		// The committed seq + the same batchId handed to the writer ride the frame
		// so the reconciler can dedup its own echoes + advance its cursor.
		expect(call.data.seq).toBe(1);
		const commitBatchId =
			vi.mocked(commitGuardedBatch).mock.calls[0]?.[0]?.batchId;
		expect(call.data.batchId).toBe(commitBatchId);
	});

	it("emits the data-mutations frame ONLY after the commit resolves (never before)", async () => {
		let resolveCommit: (v: {
			seq: number;
			committedDoc: ReturnType<typeof committedDocFor>;
			deduped: boolean;
		}) => void = () => {};
		vi.mocked(commitGuardedBatch).mockImplementationOnce(
			() =>
				new Promise((r) => {
					resolveCommit = r;
				}),
		);

		const pending = recordProposal(ctx, [TEXT_FIELD_MUTATION], DOC);
		try {
			await Promise.resolve();
			expect(writer.write).not.toHaveBeenCalled();
			expect(logWriter.logEvent).not.toHaveBeenCalled();
		} finally {
			resolveCommit({
				seq: 3,
				committedDoc: committedDocFor("late"),
				deduped: false,
			});
			await pending;
		}
		// Only now does the frame + log fan-out fire.
		expect(writer.write).toHaveBeenCalledTimes(1);
		expect(logWriter.logEvent).toHaveBeenCalledTimes(1);
	});

	it("carries the optional stage tag on the SSE payload AND on every envelope", async () => {
		await recordProposal(ctx, [TEXT_FIELD_MUTATION], DOC, "form:0-0");
		const call = writer.write.mock.calls[0]?.[0] as {
			data: {
				mutations: Mutation[];
				events: Array<{ stage?: string }>;
				stage?: string;
			};
		};
		expect(call.data.stage).toBe("form:0-0");
		expect(call.data.events).toHaveLength(1);
		expect(call.data.events[0]?.stage).toBe("form:0-0");
	});

	it("omits the stage key entirely from SSE when no stage is provided", async () => {
		await recordProposal(ctx, [TEXT_FIELD_MUTATION], DOC);
		const call = writer.write.mock.calls[0]?.[0] as {
			data: Record<string, unknown>;
		};
		expect("stage" in call.data).toBe(false);
	});

	it("writes one MutationEvent per mutation to the log with the supplied stage", async () => {
		await recordProposal(
			ctx,
			[TEXT_FIELD_MUTATION, SECOND_MUTATION],
			DOC,
			"form:0-0",
		);
		expect(logWriter.logEvent).toHaveBeenCalledTimes(2);
		expect(logWriter.logEvent).toHaveBeenNthCalledWith(
			1,
			expect.objectContaining({
				kind: "mutation",
				runId: "run-1",
				stage: "form:0-0",
				mutation: TEXT_FIELD_MUTATION,
			}),
		);
		expect(logWriter.logEvent).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({
				kind: "mutation",
				runId: "run-1",
				stage: "form:0-0",
				mutation: SECOND_MUTATION,
			}),
		);
	});

	it("assigns monotonically increasing seq to each emitted mutation event", async () => {
		await recordProposal(
			ctx,
			[TEXT_FIELD_MUTATION, SECOND_MUTATION],
			DOC,
			"form:0-0",
		);
		const first = logWriter.logEvent.mock.calls[0]?.[0] as { seq: number };
		const second = logWriter.logEvent.mock.calls[1]?.[0] as { seq: number };
		expect(second.seq).toBeGreaterThan(first.seq);
	});

	it("returns { events, committedDoc } — the writer's hydrated nextDoc, not the passed doc", async () => {
		const committed = committedDocFor("merged-peer-edit");
		vi.mocked(commitGuardedBatch).mockResolvedValueOnce({
			seq: 5,
			committedDoc: committed,
			deduped: false,
		});
		const { events, committedDoc } = await recordProposal(
			ctx,
			[TEXT_FIELD_MUTATION],
			DOC,
			"form:0-0",
		);
		expect(events).toHaveLength(1);
		// The SA adopts the writer's committed doc (a concurrent peer edit merged
		// in), NOT the local candidate it passed in.
		expect(committedDoc).toBe(committed);
		expect(committedDoc).not.toBe(DOC);
	});

	it("no-ops on empty batches — no commit, no SSE write, no log event; returns the passed doc", async () => {
		const result = await recordProposal(ctx, [], DOC, "form:0-0");
		expect(result.events).toEqual([]);
		expect(result.committedDoc).toBe(DOC);
		expect(vi.mocked(commitGuardedBatch)).not.toHaveBeenCalled();
		expect(writer.write).not.toHaveBeenCalled();
		expect(logWriter.logEvent).not.toHaveBeenCalled();
	});

	it("emits NOTHING and propagates when the guarded commit rejects (BlueprintCommitRejectedError)", async () => {
		vi.mocked(commitGuardedBatch).mockRejectedValueOnce(
			new BlueprintCommitRejectedError("removed by someone else"),
		);
		await expect(
			recordProposal(ctx, [TEXT_FIELD_MUTATION], DOC),
		).rejects.toBeInstanceOf(BlueprintCommitRejectedError);
		// The client never sees a batch the doc didn't absorb, and no log entry
		// records a batch that never committed.
		expect(writer.write).not.toHaveBeenCalled();
		expect(logWriter.logEvent).not.toHaveBeenCalled();
		// A retryable conflict is NOT a reauth loss — the finalize flag stays clear
		// so the run can complete after the SA reloads and retries.
		expect(ctx.reauthError()).toBeUndefined();
	});

	it("stashes the CommitReauthError on the context (for finalize) AND re-throws it", async () => {
		// The actor lost edit access mid-run. The tool + SA still see the throw and
		// stop, but the route can't key run failure on the (non-fatal) tool chunk —
		// it reads `reauthError()` after the drain to `failRun` instead of falsely
		// completing. So the context must record it before propagating.
		const reauth = new CommitReauthError("no longer a member");
		vi.mocked(commitGuardedBatch).mockRejectedValueOnce(reauth);

		expect(ctx.reauthError()).toBeUndefined();
		await expect(recordProposal(ctx, [TEXT_FIELD_MUTATION], DOC)).rejects.toBe(
			reauth,
		);
		expect(ctx.reauthError()).toBe(reauth);
		// Nothing committed → nothing emitted.
		expect(writer.write).not.toHaveBeenCalled();
		expect(logWriter.logEvent).not.toHaveBeenCalled();
	});

	it("stashes an AppProjectChangedError as terminal scope loss, re-throws it, and emits nothing", async () => {
		// A Project move is distinct from both a retryable blueprint conflict and
		// authorization loss: this run's admitted tenant scope is stale, so the
		// route must fail/refund it rather than letting the SA reload and continue.
		const projectChanged = new AppProjectChangedError();
		vi.mocked(commitGuardedBatch).mockRejectedValueOnce(projectChanged);

		expect(ctx.projectChangedError()).toBeUndefined();
		await expect(recordProposal(ctx, [TEXT_FIELD_MUTATION], DOC)).rejects.toBe(
			projectChanged,
		);
		expect(ctx.projectChangedError()).toBe(projectChanged);
		expect(ctx.reauthError()).toBeUndefined();
		// Nothing committed, so neither the client stream nor durable event log
		// may claim the rejected mutation happened.
		expect(writer.write).not.toHaveBeenCalled();
		expect(logWriter.logEvent).not.toHaveBeenCalled();
	});

	it("latestPersistedDoc + latestCommittedSeq reflect the committed batch (absent before any)", async () => {
		expect(ctx.latestPersistedDoc()).toBeUndefined();
		expect(ctx.latestCommittedSeq()).toBeUndefined();

		const committed = committedDocFor("committed-latest");
		vi.mocked(commitGuardedBatch).mockResolvedValueOnce({
			seq: 9,
			committedDoc: committed,
			deduped: false,
		});
		await recordProposal(ctx, [TEXT_FIELD_MUTATION], DOC);
		expect(ctx.latestPersistedDoc()).toBe(committed);
		expect(ctx.latestCommittedSeq()).toBe(9);
	});
});

describe("GenerationContext.recordMutationStages", () => {
	let ctx: GenerationContext;
	let writer: ReturnType<typeof makeTestContext>["writer"];
	let logWriter: ReturnType<typeof makeTestContext>["logWriter"];

	beforeEach(() => {
		vi.mocked(commitGuardedBatch).mockReset();
		vi.mocked(commitGuardedBatch).mockResolvedValue({
			seq: 1,
			committedDoc: committedDocFor("committed"),
			deduped: false,
		});
		const handles = makeTestContext();
		ctx = handles.ctx;
		writer = handles.writer;
		logWriter = handles.logWriter;
	});

	it("commits the whole sequence as ONE batch (one batchId, one seq) preserving editField atomicity", async () => {
		const committed = committedDocFor("committed-final");
		vi.mocked(commitGuardedBatch).mockResolvedValueOnce({
			seq: 4,
			committedDoc: committed,
			deduped: false,
		});

		const { events, committedDoc } = await recordStageProposals(
			ctx,
			fixtureDoc(),
			[
				{ mutations: [TEXT_FIELD_MUTATION], stage: "convert:0-0" },
				{ mutations: [SECOND_MUTATION], stage: "edit:0-0" },
			],
		);

		// Exactly ONE commit over the concatenated batch.
		expect(vi.mocked(commitGuardedBatch)).toHaveBeenCalledTimes(1);
		const args = vi.mocked(commitGuardedBatch).mock.calls[0]?.[0];
		expect(args?.mutations).toEqual([TEXT_FIELD_MUTATION, SECOND_MUTATION]);
		expect(args?.kind).toBe("chat");

		// ONE data-mutations frame carrying the whole batch + the single seq +
		// the single batchId.
		expect(writer.write).toHaveBeenCalledTimes(1);
		const frame = writer.write.mock.calls[0]?.[0] as {
			data: { mutations: Mutation[]; seq: number; batchId: string };
		};
		expect(frame.data.mutations).toEqual([
			TEXT_FIELD_MUTATION,
			SECOND_MUTATION,
		]);
		expect(frame.data.seq).toBe(4);
		expect(frame.data.batchId).toBe(args?.batchId);

		// Per-stage envelopes keep their own tags, in order, with distinct seqs.
		expect(events.map((e) => e.stage)).toEqual(["convert:0-0", "edit:0-0"]);
		expect(events.map((e) => e.seq)).toEqual([0, 1]);
		// The SA continues against the writer's committed doc.
		expect(committedDoc).toBe(committed);
	});

	it("no-ops when every stage is empty — the last stage's doc is the current state", async () => {
		const currentDoc = editDoc(fixtureDoc(), (draft) => {
			draft.appName = "unchanged";
		});
		const { events, committedDoc } = await recordStageProposals(
			ctx,
			currentDoc,
			[
				{ mutations: [], stage: "a" },
				{ mutations: [], stage: "b" },
			],
		);
		expect(events).toEqual([]);
		expect(committedDoc).toBe(currentDoc);
		expect(vi.mocked(commitGuardedBatch)).not.toHaveBeenCalled();
		expect(writer.write).not.toHaveBeenCalled();
		expect(logWriter.logEvent).not.toHaveBeenCalled();
	});

	it("emits nothing when the single staged commit rejects", async () => {
		vi.mocked(commitGuardedBatch).mockRejectedValueOnce(
			new BlueprintCommitRejectedError("rejected"),
		);
		await expect(
			recordStageProposals(ctx, fixtureDoc(), [
				{ mutations: [TEXT_FIELD_MUTATION], stage: "convert:0-0" },
			]),
		).rejects.toBeInstanceOf(BlueprintCommitRejectedError);
		expect(writer.write).not.toHaveBeenCalled();
		expect(logWriter.logEvent).not.toHaveBeenCalled();
	});
});

describe("GenerationContext.emitConversation", () => {
	it("writes a ConversationEvent to the log AND emits data-conversation-event on SSE", () => {
		const { ctx, writer, logWriter } = makeTestContext();
		ctx.emitConversation({ type: "assistant-text", text: "hi" });

		expect(logWriter.logEvent).toHaveBeenCalledTimes(1);
		const logCall = logWriter.logEvent.mock.calls[0]?.[0];
		expect(logCall).toEqual(
			expect.objectContaining({
				kind: "conversation",
				runId: "run-1",
				payload: { type: "assistant-text", text: "hi" },
			}),
		);

		expect(writer.write).toHaveBeenCalledTimes(1);
		const writerCall = writer.write.mock.calls[0]?.[0] as {
			type: string;
			data: unknown;
			transient: boolean;
		};
		expect(writerCall.type).toBe("data-conversation-event");
		expect(writerCall.transient).toBe(true);
		expect(writerCall.data).toBe(logCall);
	});

	it("carries the constructor-seeded runId on every event", () => {
		const { ctx, logWriter } = makeTestContext();
		ctx.emitConversation({ type: "assistant-text", text: "a" });
		ctx.emitConversation({ type: "assistant-reasoning", text: "b" });
		const calls = logWriter.logEvent.mock.calls.map(
			(c) => (c[0] as { runId: string }).runId,
		);
		expect(calls).toEqual(["run-1", "run-1"]);
	});
});

describe("GenerationContext.emit", () => {
	it("writes SSE only — no log write — for non-mutation events", () => {
		const { ctx, writer, logWriter } = makeTestContext();
		ctx.emit("data-done", { doc: {} });
		expect(writer.write).toHaveBeenCalledWith({
			type: "data-done",
			data: { doc: {} },
			transient: true,
		});
		expect(logWriter.logEvent).not.toHaveBeenCalled();
	});
});

describe("GenerationContext.emitError", () => {
	it("writes a conversation error event that flows to both log and SSE", () => {
		const { ctx, writer, logWriter } = makeTestContext();
		const classified: ClassifiedError = {
			type: "internal",
			message: "boom",
			recoverable: false,
		};
		ctx.emitError(classified, "test:context");

		expect(logWriter.logEvent).toHaveBeenCalledTimes(1);
		expect(logWriter.logEvent).toHaveBeenCalledWith(
			expect.objectContaining({
				kind: "conversation",
				runId: "run-1",
				payload: {
					type: "error",
					error: { type: "internal", message: "boom", fatal: true },
				},
			}),
		);
		expect(writer.write).toHaveBeenCalledTimes(1);
		const writerCall = writer.write.mock.calls[0]?.[0] as { type: string };
		expect(writerCall.type).toBe("data-conversation-event");
	});

	it("marks an automatic retry warning as non-terminal", () => {
		const { ctx, logWriter } = makeTestContext();
		ctx.emitError(
			{
				type: "api_server",
				message: "Trying again",
				recoverable: true,
			},
			"route:turn-retry",
			{ runContinues: true },
		);

		expect(logWriter.logEvent).toHaveBeenCalledWith(
			expect.objectContaining({
				payload: {
					type: "error",
					error: {
						type: "api_server",
						message: "Trying again",
						fatal: false,
						runContinues: true,
					},
				},
			}),
		);
	});

	it("logs an internal error's raw cause server-side so it isn't swallowed", () => {
		vi.mocked(log.error).mockClear();
		const { ctx } = makeTestContext();
		ctx.emitError(
			{
				type: "internal",
				message: "Something went wrong during generation.",
				recoverable: false,
				raw: "Cloud SQL case store is missing required environment variables: NOVA_DB_NAME",
			},
			"route:finalize",
		);
		expect(log.error).toHaveBeenCalledWith(
			expect.stringContaining("internal error"),
			undefined,
			expect.objectContaining({
				raw: expect.stringContaining("missing required environment variables"),
				context: "route:finalize",
			}),
		);
	});

	it("logs known external errors at warn, not error", () => {
		vi.mocked(log.warn).mockClear();
		vi.mocked(log.error).mockClear();
		const { ctx } = makeTestContext();
		ctx.emitError(
			{
				type: "api_rate_limit",
				message: "Nova is rate limited right now.",
				recoverable: false,
				raw: "429 Too Many Requests",
			},
			"route:stream",
		);
		expect(log.warn).toHaveBeenCalledWith(
			expect.stringContaining("api_rate_limit"),
			expect.objectContaining({ raw: "429 Too Many Requests" }),
		);
		expect(log.error).not.toHaveBeenCalled();
	});

	it("does not duplicate an operational report already emitted at the source", () => {
		vi.mocked(log.warn).mockClear();
		vi.mocked(log.error).mockClear();
		const { ctx, logWriter } = makeTestContext();
		ctx.emitError(
			{
				type: "internal",
				message: "The design stopped safely.",
				recoverable: true,
				raw: "design-terminal-omission",
			},
			"route:design-build",
			{ reportedAtSource: true },
		);

		expect(log.error).not.toHaveBeenCalled();
		expect(log.warn).not.toHaveBeenCalled();
		expect(logWriter.logEvent).toHaveBeenCalledWith(
			expect.objectContaining({
				payload: {
					type: "error",
					error: {
						type: "internal",
						message: "The design stopped safely.",
						fatal: false,
					},
				},
			}),
		);
	});
});

describe("GenerationContext.handleAgentStep", () => {
	const TEST_MODEL = MODEL_ROLES.followUpEditor.modelId;
	const MINIMAL_USAGE: LanguageModelUsage = {
		inputTokens: 100,
		outputTokens: 50,
		totalTokens: 150,

		inputTokenDetails: {
			noCacheTokens: 100,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
		},
		outputTokenDetails: { textTokens: 50, reasoningTokens: 0 },
	};

	it("flags pausedOnInput when a step emits an askQuestions tool-call", () => {
		const { ctx } = makeTestContext();
		expect(ctx.pausedOnInput()).toBe(false);

		ctx.handleAgentStep(
			{
				usage: MINIMAL_USAGE,
				toolCalls: [
					{
						toolCallId: "q-1",
						toolName: "askQuestions",
						input: {
							header: "Workflow",
							questions: [{ question: "Who will use it?", options: [] }],
						},
					},
				],
			},
			"Solutions Architect",
			TEST_MODEL,
		);

		expect(ctx.pausedOnInput()).toBe(true);
	});

	it("does NOT flag pausedOnInput for an ordinary mutation tool-call", () => {
		const { ctx } = makeTestContext();
		ctx.handleAgentStep(
			{
				usage: MINIMAL_USAGE,
				toolCalls: [{ toolCallId: "tc-1", toolName: "addFields", input: {} }],
			},
			"Solutions Architect",
			TEST_MODEL,
		);
		expect(ctx.pausedOnInput()).toBe(false);
	});

	it("emits step-usage + reasoning + text + tool-call + tool-result events in order for a full step", () => {
		const { ctx, logWriter, usage } = makeTestContext();

		ctx.handleAgentStep(
			{
				usage: MINIMAL_USAGE,
				text: "the visible answer",
				reasoningText: "thinking about the answer",
				toolCalls: [
					{
						toolCallId: "tc-1",
						toolName: "addFields",
						input: { moduleIndex: 0 },
					},
				],
				toolResults: [{ toolCallId: "tc-1", output: { success: true } }],
			},
			"Solutions Architect",
			TEST_MODEL,
		);

		expect(logWriter.logEvent).toHaveBeenCalledTimes(5);
		const payloads = logWriter.logEvent.mock.calls.map((c) => {
			const ev = c[0] as { payload: unknown };
			return ev.payload;
		});
		expect(payloads).toEqual([
			/* step-usage leads the step's event burst — it acts as the step
			 * separator for log readers decomposing per-step billing. */
			{
				type: "step-usage",
				model: TEST_MODEL,
				pricingTier: "short",
				inputTokens: 100,
				outputTokens: 50,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				toolCallIds: ["tc-1"],
			},
			{ type: "assistant-reasoning", text: "thinking about the answer" },
			{ type: "assistant-text", text: "the visible answer" },
			{
				type: "tool-call",
				toolCallId: "tc-1",
				toolName: "addFields",
				input: { moduleIndex: 0 },
			},
			{
				type: "tool-result",
				toolCallId: "tc-1",
				toolName: "addFields",
				output: { success: true },
			},
		]);

		const snap = usage.snapshot();
		expect(snap.stepCount).toBe(1);
		expect(snap.toolCallCount).toBe(1);
		expect(snap.inputTokens).toBe(100);
		expect(snap.outputTokens).toBe(50);
	});

	it("step-usage omits the cache decomposition when the provider reports none, and the payload parses", () => {
		const { ctx, logWriter } = makeTestContext();

		ctx.handleAgentStep(
			{
				usage: {
					inputTokens: 10,
					outputTokens: 5,
					totalTokens: 15,
					inputTokenDetails: {
						noCacheTokens: undefined,
						cacheReadTokens: undefined,
						cacheWriteTokens: undefined,
					},
					outputTokenDetails: {
						textTokens: undefined,
						reasoningTokens: undefined,
					},
				},
			},
			"Solutions Architect",
			TEST_MODEL,
		);

		expect(logWriter.logEvent).toHaveBeenCalledTimes(1);
		const call = logWriter.logEvent.mock.calls[0];
		if (!call) throw new Error("logEvent was never called");
		const payload = (call[0] as { payload: unknown }).payload;
		expect(payload).toEqual({
			type: "step-usage",
			model: TEST_MODEL,
			pricingTier: "short",
			inputTokens: 10,
			outputTokens: 5,
		});
		/* The emitted payload must round-trip the stored-event schema —
		 * `readEvents` re-validates on read and DROPS drifted rows, so a
		 * payload the schema rejects would silently vanish from the log. */
		expect(conversationPayloadSchema.safeParse(payload).success).toBe(true);
	});

	it("no-ops when usage is undefined — no track, no events", () => {
		const { ctx, logWriter, usage } = makeTestContext();

		ctx.handleAgentStep(
			{
				usage: undefined,
				text: "ignored without usage",
				toolCalls: [{ toolCallId: "tc-x", toolName: "foo", input: {} }],
			},
			"Solutions Architect",
			TEST_MODEL,
		);

		expect(logWriter.logEvent).not.toHaveBeenCalled();
		const snap = usage.snapshot();
		expect(snap.stepCount).toBe(0);
		expect(snap.toolCallCount).toBe(0);
	});

	it("emits a tool-call without a paired result when no matching toolResult arrives", () => {
		const { ctx, logWriter, usage } = makeTestContext();

		ctx.handleAgentStep(
			{
				usage: MINIMAL_USAGE,
				toolCalls: [
					{ toolCallId: "tc-1", toolName: "askQuestions", input: {} },
				],
				toolResults: [],
			},
			"Solutions Architect",
			TEST_MODEL,
		);

		// step-usage always leads; the bare tool-call follows with no result.
		expect(logWriter.logEvent).toHaveBeenCalledTimes(2);
		const call = logWriter.logEvent.mock.calls[1];
		if (!call) throw new Error("logEvent was not called for the tool-call");
		const payload = (call[0] as { payload: unknown }).payload;
		expect(payload).toEqual({
			type: "tool-call",
			toolCallId: "tc-1",
			toolName: "askQuestions",
			input: {},
		});

		const snap = usage.snapshot();
		expect(snap.stepCount).toBe(1);
		expect(snap.toolCallCount).toBe(1);
	});

	it("logs a failed tool call's error as a paired tool-result", () => {
		const { ctx, logWriter } = makeTestContext();

		ctx.handleAgentStep(
			{
				usage: MINIMAL_USAGE,
				toolCalls: [
					{ toolCallId: "tc-1", toolName: "addFields", input: { fields: [] } },
				],
				toolResults: [],
				toolErrors: [
					{
						toolCallId: "tc-1",
						error: new Error("Invalid input: missing required field"),
					},
				],
			},
			"Solutions Architect",
			TEST_MODEL,
		);

		expect(logWriter.logEvent).toHaveBeenCalledTimes(3);
		const payloads = logWriter.logEvent.mock.calls
			.map((c) => (c[0] as { payload: { type: string } }).payload)
			.filter((p) => p.type !== "step-usage");
		expect(payloads).toEqual([
			{
				type: "tool-call",
				toolCallId: "tc-1",
				toolName: "addFields",
				input: { fields: [] },
			},
			{
				type: "tool-result",
				toolCallId: "tc-1",
				toolName: "addFields",
				output: { error: "Invalid input: missing required field" },
			},
		]);
	});

	it("prefers a real tool-result over a tool-error for the same call", () => {
		const { ctx, logWriter } = makeTestContext();

		ctx.handleAgentStep(
			{
				usage: MINIMAL_USAGE,
				toolCalls: [{ toolCallId: "tc-1", toolName: "addFields", input: {} }],
				toolResults: [{ toolCallId: "tc-1", output: { success: true } }],
				toolErrors: [{ toolCallId: "tc-1", error: "ignored" }],
			},
			"Solutions Architect",
			TEST_MODEL,
		);

		const resultPayload = logWriter.logEvent.mock.calls
			.map(
				(c) =>
					(c[0] as { payload: { type: string; output?: unknown } }).payload,
			)
			.find((p) => p.type === "tool-result");
		expect(resultPayload?.output).toEqual({ success: true });
	});

	it("keeps private design tool payloads out of events while retaining finish diagnostics", () => {
		const { ctx, logWriter, usage } = makeTestContext();

		ctx.handleAgentStep(
			{
				usage: MINIMAL_USAGE,
				finishReason: "length",
				rawFinishReason: "max_output_tokens",
				performance: {
					effectiveOutputTokensPerSecond: 10,
					outputTokensPerSecond: 11,
					inputTokensPerSecond: 12,
					effectiveTotalTokensPerSecond: 13,
					stepTimeMs: 321.75,
					responseTimeMs: 123.25,
					toolExecutionMs: { "private-1": 17 },
					timeToFirstOutputMs: 40,
				},
				toolEventMode: "metadata-only",
				toolCalls: [
					{
						toolCallId: "private-1",
						toolName: "stageContract",
						input: { customerDesign: "must-not-enter-the-log" },
					},
					{
						toolCallId: "question-1",
						toolName: "askQuestions",
						input: {
							questions: [
								{
									id: "clinic",
									question: "Which clinic should own the queue?",
									options: [],
								},
							],
						},
					},
				],
				toolResults: [
					{
						toolCallId: "private-1",
						output: { candidate: "must-not-enter-the-log" },
					},
				],
			},
			"Design agent",
			TEST_MODEL,
		);

		expect(logWriter.logEvent).toHaveBeenCalledTimes(2);
		const payloads = logWriter.logEvent.mock.calls.map(
			(call) => (call[0] as { payload: unknown }).payload,
		);
		expect(payloads[0]).toMatchObject({
			type: "step-usage",
			finishReason: "length",
			rawFinishReason: "max_output_tokens",
			stepTimeMs: 321.75,
			responseTimeMs: 123.25,
		});
		expect(payloads[1]).toMatchObject({
			type: "tool-call",
			toolCallId: "question-1",
			toolName: "askQuestions",
		});
		expect(JSON.stringify(payloads)).not.toContain("must-not-enter-the-log");
		expect(usage.snapshot().toolCallCount).toBe(2);
	});
});
