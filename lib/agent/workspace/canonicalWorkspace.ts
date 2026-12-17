/**
 * `CanonicalMutationWorkspace` — the workspace both canonical surfaces (chat
 * SA, MCP) execute shared tools through.
 *
 * It owns the current document and the serialized invocation order the SA's
 * closure-`doc` + promise-chain mutex used to own, with the ordering made
 * EXPLICIT: `invoke` allocates the invocation ordinal synchronously (before
 * any await), enqueues strictly by that ordinal, and asserts bodies START in
 * allocation order — a refactor that broke the queue's FIFO would fail
 * loudly instead of silently corrupting the working document, and every body
 * observes the doc as left by the previous one. The ordinal captures
 * DISPATCH order; whether dispatch matches model-emit order remains the
 * SDK-boundary property it always was (an await inserted upstream of
 * `invoke` reorders dispatch itself — sibling-dependent calls then miss
 * their target visibly rather than corrupting state). Each invocation reads
 * one frozen snapshot and may perform at most one workspace mutation
 * operation, verified against the exact revision it read.
 *
 * The optimistic validity gate lives HERE (not in tool bodies): `applyBatch`
 * runs the whole-document verdict against the invocation's snapshot before
 * anything reaches the host, and the host's canonical commit re-applies the
 * admitted batch to fresh locked state — the same two-layer discipline
 * `guardedMutate` + `commitGuardedBatch` always had, with the same outcomes.
 *
 * Identity moves are planned here too: before the verdict, both write paths
 * hand the admitted batch to `lib/doc/identityMoves.ts::withIdentityMoves`,
 * which appends the one `holdPlacements` an edit that strands a held
 * placement needs, and the invocation's tool result carries each move's
 * sentence as `identityMoves`.
 *
 * Conflict recovery is a workspace concern: a `BlueprintCommitRejectedError`
 * escaping an invocation makes the workspace adopt one fresh AUTHORIZED
 * snapshot through the host (when the host provides one — chat does, MCP's
 * per-call lifecycle does not) before the error propagates to the surface
 * wrapper, so the next invocation builds on current server state, never the
 * stale document.
 */

import { BlueprintCommitRejectedError } from "@/lib/db/commitGuard";
import {
	describeCommitFindings,
	evaluatePreparedMutationCandidate,
	type MutationCommitVerdict,
	mutationWireCanonicalityRejection,
	type PreparedMutationCandidate,
	preparedCandidateHasAdmissionIssue,
	prepareMutationCandidate,
} from "@/lib/doc/commitVerdicts";
import type { IdentityMoveReport } from "@/lib/doc/identityMoves";
import { withIdentityMoves } from "@/lib/doc/identityMoves";
import {
	extractLookupReferenceTargets,
	LOOKUP_CONTEXT_UNAVAILABLE,
	type LookupValidationContext,
	unionLookupReferenceTargetSets,
} from "@/lib/doc/lookupReferences";
import {
	type AdmittedMutationBatch,
	type AdmittedMutationStages,
	admitMutationBatch,
	admitMutationStages,
	MutationWireCanonicalityError,
} from "@/lib/doc/mutationAdmission";
import type { BlueprintDoc } from "@/lib/domain";
import type { RecordMutationsResult } from "../toolExecutionContext";
import type { CanonicalMutationHost } from "./canonicalHost";
import {
	identityMoveReports,
	plannedStageSlices,
	settledStageSlices,
	withIdentityMovesInResult,
} from "./identityMoveResults";
import type {
	MutationApplicationPolicy,
	ToolInvocationContext,
	ToolWorkspace,
	WorkspaceMutationOutcome,
	WorkspaceRevision,
	WorkspaceSnapshot,
} from "./types";

/**
 * The Project definitions a candidate's verdict needs.
 *
 * The commit gate is absolute, not a delta: a lookup occurrence it cannot
 * check is a soundness finding, and a soundness finding rejects. So handing it
 * an unavailable context whenever the doc holds ANY lookup carrier would refuse
 * every mutating call on that app — not just the ones touching lookups. The
 * targets are unioned across the before and after docs so an addition, an edit,
 * and a clear all resolve against the same snapshot.
 */
async function lookupContextForCandidate(
	host: CanonicalMutationHost,
	prevDoc: BlueprintDoc,
	nextDoc: BlueprintDoc,
): Promise<LookupValidationContext> {
	const targets = unionLookupReferenceTargetSets(
		extractLookupReferenceTargets(prevDoc),
		extractLookupReferenceTargets(nextDoc),
	);
	if (targets.tableIds.length === 0) return LOOKUP_CONTEXT_UNAVAILABLE;
	if (host.lookupDefinitions === undefined) return LOOKUP_CONTEXT_UNAVAILABLE;
	const snapshot = await host.lookupDefinitions(targets.tableIds);
	return {
		kind: "available",
		projectId: snapshot.projectId,
		projectRevision: snapshot.projectRevision,
		definitions: snapshot.definitions,
	};
}

/**
 * The outcome for a batch whose wire form is not canonical: the same
 * `MUTATION_WIRE_CANONICALITY_INVALID` finding the doc-level verdict renders,
 * so a tool body sees one rejection shape whichever write path it took.
 */
function wireCanonicalityOutcome(
	prevDoc: BlueprintDoc,
	error: MutationWireCanonicalityError,
): WorkspaceMutationOutcome {
	const rejected = mutationWireCanonicalityRejection(prevDoc, error);
	if (rejected.ok) throw new Error("Canonicality rejection was accepted");
	return { ok: false, error: describeCommitFindings(rejected.findings) };
}

export interface CanonicalMutationWorkspaceOptions {
	readonly host: CanonicalMutationHost;
	/** The authorized starting document — the canonical genesis receipt on a
	 * build, the app's current state on an edit or an MCP call. */
	readonly initialDoc: BlueprintDoc;
	/** The canonical `mutation_seq` the initial document was loaded at, when
	 * the surface knows it (MCP's per-call load does). `null` = not observed. */
	readonly baseSeq?: number | null;
}

export class CanonicalMutationWorkspace implements ToolWorkspace {
	readonly mode = "canonical" as const;

	private readonly host: CanonicalMutationHost;
	private doc: BlueprintDoc;
	private revision: WorkspaceRevision = 0;
	private canonicalSeq: number | null;

	/** Next ordinal to hand out — allocated synchronously in `invoke`. */
	private nextOrdinal = 0;
	/** Ordinal of the invocation whose body most recently STARTED — the
	 * explicit ordering proof (see `invoke`). */
	private lastStartedOrdinal = -1;
	/** Serialization chain. Both `then` handlers swallow so a failing tool
	 * doesn't poison the chain; the caller's promise still rejects. */
	private chain: Promise<void> = Promise.resolve();

	constructor(options: CanonicalMutationWorkspaceOptions) {
		this.host = options.host;
		this.doc = options.initialDoc;
		this.canonicalSeq = options.baseSeq ?? null;
	}

	currentSnapshot(): WorkspaceSnapshot {
		return {
			mode: this.mode,
			doc: this.doc,
			revision: this.revision,
			canonicalSeq: this.canonicalSeq,
			projectId: this.host.projectId,
		};
	}

	invoke<T>(args: {
		readonly toolName: string;
		readonly requestId?: string;
		execute(ctx: ToolInvocationContext): Promise<T>;
	}): Promise<T> {
		/* Ordinal allocation is SYNCHRONOUS, before any await — the order tools
		 * were dispatched is captured at entry, so nothing a provider hook or a
		 * future SDK change awaits later can reorder what was already decided. */
		const invocationOrdinal = this.nextOrdinal++;
		const requestId = args.requestId ?? crypto.randomUUID();

		const run = async (): Promise<T> => {
			/* The chain drains in append order and appends happen in allocation
			 * order (both synchronous in this method), so this assertion cannot
			 * fire today. It exists so a refactor that breaks either property —
			 * an await between allocation and append, a non-FIFO queue — fails
			 * loudly here instead of silently corrupting the working document.
			 * It deliberately proves nothing about what happened UPSTREAM of
			 * `invoke`: dispatch-order-vs-model-emit-order is the caller's
			 * boundary. */
			if (invocationOrdinal !== this.lastStartedOrdinal + 1) {
				throw new Error(
					`[workspace] invocation ${invocationOrdinal} (${args.toolName}) started out of order after ${this.lastStartedOrdinal}.`,
				);
			}
			this.lastStartedOrdinal = invocationOrdinal;
			const moved: InvocationMoves = { reports: [] };
			const ctx = this.buildInvocationContext(
				{
					requestId,
					invocationOrdinal,
					toolName: args.toolName,
				},
				moved,
			);
			try {
				return withIdentityMovesInResult(
					await args.execute(ctx),
					moved.reports,
				);
			} catch (err) {
				/* A RETRYABLE authoritative conflict — a peer deleted/changed what
				 * this tool targeted between our snapshot and the commit. Adopt one
				 * fresh AUTHORIZED snapshot (when the host provides the reload)
				 * before the error reaches the surface wrapper, so the next
				 * invocation builds on current server state. Terminal scope errors
				 * thrown BY the reload propagate in its place. */
				if (
					err instanceof BlueprintCommitRejectedError &&
					this.host.reloadAuthorizedSnapshot !== undefined
				) {
					const reloaded = await this.host.reloadAuthorizedSnapshot();
					this.adopt(reloaded.doc, reloaded.canonicalSeq);
				}
				throw err;
			}
		};

		const next = this.chain.then(run);
		this.chain = next.then(
			() => {},
			() => {},
		);
		return next;
	}

	/** Adopt a new current document and advance the revision. `canonicalSeq`
	 *  is the sequence the adopted document is KNOWN to be at, or `null` when
	 *  the adopter cannot name one — never a stale sequence carried over from
	 *  an older document. */
	private adopt(doc: BlueprintDoc, canonicalSeq: number | null): void {
		this.doc = doc;
		this.canonicalSeq = canonicalSeq;
		this.revision += 1;
	}

	private buildInvocationContext(
		invocation: {
			requestId: string;
			invocationOrdinal: number;
			toolName: string;
		},
		moved: InvocationMoves,
	): ToolInvocationContext {
		const snapshot = this.currentSnapshot();
		/* One workspace mutation operation per invocation. The counter lives on
		 * the invocation context, so a tool that stashes its context cannot
		 * carry the budget across calls (the stale-revision check catches the
		 * stashed context anyway). */
		let writesUsed = 0;
		const consumeWriteBudget = (operation: string): void => {
			if (writesUsed > 0) {
				throw new Error(
					`[workspace] ${invocation.toolName} attempted a second workspace mutation (${operation}); one invocation may perform at most one.`,
				);
			}
			writesUsed += 1;
			if (snapshot.revision !== this.revision) {
				throw new Error(
					`[workspace] ${invocation.toolName} presented a stale workspace revision (read ${snapshot.revision}, current ${this.revision}).`,
				);
			}
		};

		const host = this.host;
		return {
			appId: host.appId,
			projectId: host.projectId,
			userId: host.userId,
			runId: host.runId,
			...(host.chatRunHolder !== undefined && {
				chatRunHolder: host.chatRunHolder,
			}),
			snapshot,
			invocation,
			...(host.lookupDefinitions !== undefined && {
				lookupDefinitions: host.lookupDefinitions,
			}),
			...(host.lookupCatalog !== undefined && {
				lookupCatalog: host.lookupCatalog,
			}),
			sourceDocuments: host.sourceDocuments,
			conversionImpact: (impactArgs) => host.conversionImpact(impactArgs),

			applyBatch: async ({ mutations, stage, policy }) => {
				consumeWriteBudget("applyBatch");
				return recordMoves(
					moved,
					await this.applyBatchAgainst(snapshot.doc, mutations, stage, policy),
				);
			},

			applyStages: async ({ stages }) => {
				consumeWriteBudget("applyStages");
				return recordMoves(
					moved,
					await this.applyStagesAgainst(snapshot.doc, stages),
				);
			},

			adoptAuthoritativeSnapshot: ({ doc, canonicalSeq }) => {
				consumeWriteBudget("adoptAuthoritativeSnapshot");
				this.adopt(doc, canonicalSeq ?? null);
			},
		};
	}

	/**
	 * The one optimistic gate both write paths run: prepare the admitted batch
	 * ONCE (or take the candidate the identity-move planner already
	 * prepared), then evaluate the candidate against the lookup context unioned
	 * over the snapshot AND the candidate. The candidate half is what lets a
	 * batch INTRODUCE a lookup reference — a select's first table binding, or
	 * a second table on an app already bound to one; a context resolved from
	 * the snapshot alone has no definition for the new table and refuses the
	 * reference as uncheckable. Callers never hold `nextDoc` before this runs,
	 * so they cannot hand the context the wrong document.
	 *
	 * The verdict (`prepareMutationCandidate` + `evaluatePreparedMutationCandidate`
	 * over `evaluateCommit`, the composition `lib/doc/commitVerdicts.ts::mutationCommitVerdict`
	 * also runs) accepts a batch iff it introduces no validator finding of a
	 * gating class — shape, soundness, or completeness.
	 */
	private async gateAdmittedBatch(
		prevDoc: BlueprintDoc,
		admitted: AdmittedMutationBatch,
		planned: PreparedMutationCandidate | undefined,
	): Promise<MutationCommitVerdict> {
		const prepared = planned ?? prepareMutationCandidate(prevDoc, admitted);
		if (preparedCandidateHasAdmissionIssue(prepared)) {
			/* The verdict is the admission finding alone, and it reads no lookup
			 * context — so the Project definition read is skipped rather than
			 * risked ahead of the finding the caller needs. */
			return evaluatePreparedMutationCandidate(
				prepared,
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
		}
		return evaluatePreparedMutationCandidate(
			prepared,
			await lookupContextForCandidate(this.host, prevDoc, prepared.nextDoc),
		);
	}

	/**
	 * Gate an admitted batch, then persist it through the caller's host method
	 * and adopt what the host committed. A rejected batch persists NOTHING:
	 * the gate runs before the write, so an invalid intermediate state never
	 * reaches Postgres or the mutation stream, on the chat surface and MCP
	 * alike. An empty batch validates the unchanged candidate and returns it
	 * without touching the host.
	 *
	 * The canonical commit re-applies onto the FRESH stored doc, so its
	 * `committedDoc` may carry a peer's concurrent edit merged in — the
	 * workspace continues against THAT, not the local candidate. A pre-commit
	 * finding returns here (no reload); an authoritative commit conflict
	 * throws `BlueprintCommitRejectedError`, which is NOT caught here — it
	 * propagates to `invoke`'s conflict recovery.
	 */
	private async gateThenPersist(
		prevDoc: BlueprintDoc,
		plan: PlannedBatch,
		persist: (
			prepared: PreparedMutationCandidate,
		) => Promise<RecordMutationsResult>,
	): Promise<WorkspaceMutationOutcome> {
		const verdict = await this.gateAdmittedBatch(
			prevDoc,
			plan.batch,
			plan.prepared,
		);
		if (!verdict.ok) {
			return { ok: false, error: describeCommitFindings(verdict.findings) };
		}
		const identityMoves = identityMoveReports(verdict.nextDoc, plan.moves);
		if (verdict.mutations.length === 0) {
			return {
				ok: true,
				newDoc: verdict.nextDoc,
				mutations: verdict.mutations,
				identityMoves,
			};
		}
		const result = await persist(verdict.prepared);
		this.adopt(result.committedDoc, result.seq ?? null);
		return {
			ok: true,
			newDoc: result.committedDoc,
			mutations: verdict.mutations,
			identityMoves,
		};
	}

	/**
	 * The one write path for every single-batch mutating tool: admit the
	 * batch, plan its identity moves, then {@link gateThenPersist} it through
	 * the host's single save.
	 */
	private async applyBatchAgainst(
		prevDoc: BlueprintDoc,
		mutations: unknown,
		stage: string | undefined,
		policy: MutationApplicationPolicy | undefined,
	): Promise<WorkspaceMutationOutcome> {
		let admitted: AdmittedMutationBatch;
		try {
			admitted = admitMutationBatch(mutations);
		} catch (error) {
			if (!(error instanceof MutationWireCanonicalityError)) throw error;
			return wireCanonicalityOutcome(prevDoc, error);
		}
		return this.gateThenPersist(
			prevDoc,
			planIdentityMoves(prevDoc, admitted),
			(prepared) => this.host.recordMutations(prepared, stage, policy),
		);
	}

	/**
	 * The multi-stage twin of {@link applyBatchAgainst}: gate the WHOLE staged
	 * sequence as one candidate, then persist it as ONE save that keeps the
	 * per-stage event-log tags.
	 *
	 * The verdict runs over the concatenated batches against the snapshot doc,
	 * so a rejection — wherever in the sequence the finding would arise —
	 * commits NOTHING. The persistence side holds the same property: the whole
	 * sequence goes through the host as one save, so a surface whose write can
	 * itself reject (the MCP transactional commit re-verdicts against the
	 * FRESH stored doc) evaluates the concatenated batch once and commits
	 * all-or-nothing. There is no committed prefix to report or re-issue
	 * around, and no per-stage re-verdict that could be stricter than the
	 * whole-sequence gate — which is what lets every surface state "a rejected
	 * call saved nothing" without a multi-stage asterisk. Identity moves are
	 * planned over the concatenated sequence, and the hold change they need
	 * joins the last stage.
	 */
	private async applyStagesAgainst(
		prevDoc: BlueprintDoc,
		stages: unknown,
	): Promise<WorkspaceMutationOutcome> {
		let admitted: AdmittedMutationStages;
		try {
			admitted = admitMutationStages(stages);
		} catch (error) {
			if (!(error instanceof MutationWireCanonicalityError)) throw error;
			return wireCanonicalityOutcome(prevDoc, error);
		}
		const plan = planIdentityMoves(prevDoc, admitted.batch);
		return this.gateThenPersist(prevDoc, plan, (prepared) =>
			this.host.recordMutationStages(
				prepared,
				restagePlannedBatch(admitted, plan.batch, prepared.mutations),
			),
		);
	}
}

/** The moves one invocation's write made, for its tool result. */
interface InvocationMoves {
	reports: readonly IdentityMoveReport[];
}

function recordMoves(
	moved: InvocationMoves,
	outcome: WorkspaceMutationOutcome,
): WorkspaceMutationOutcome {
	if (outcome.ok) moved.reports = outcome.identityMoves;
	return outcome;
}

/** A batch with its identity moves planned, and the candidate the planner
 *  prepared for the verdict to reuse. */
interface PlannedBatch {
	readonly batch: AdmittedMutationBatch;
	readonly moves: Parameters<typeof identityMoveReports>[1];
	readonly prepared: PreparedMutationCandidate | undefined;
}

function planIdentityMoves(
	prevDoc: BlueprintDoc,
	admitted: AdmittedMutationBatch,
): PlannedBatch {
	const plan = withIdentityMoves(prevDoc, admitted);
	return {
		batch: admitMutationBatch(plan.batch),
		moves: plan.moves,
		prepared: plan.prepared,
	};
}

/** The original stages, with hold changes and opening-day patches in the last. */
function restagePlannedBatch(
	admitted: AdmittedMutationStages,
	planned: AdmittedMutationBatch,
	settled: AdmittedMutationBatch,
): AdmittedMutationStages {
	if (settled === admitted.batch) return admitted;
	const slices = settledStageSlices(
		plannedStageSlices(admitted.batch, admitted.slices, planned),
		settled,
	);
	// Cloned before admission: admitted values carry internal markers a
	// fresh admission refuses.
	return admitMutationStages(
		structuredClone(
			slices.map((slice) => ({
				stage: slice.stage,
				mutations: settled.slice(slice.start, slice.end),
			})),
		),
	);
}
