import { produce } from "immer";
import { z } from "zod";
import { evaluateCommit } from "@/lib/commcare/validator/gate";
import {
	hydratePersistedBlueprint,
	toPersistableDoc,
} from "@/lib/doc/fieldParent";
import type { LookupValidationContext } from "@/lib/doc/lookupReferences";
import { MutationWireCanonicalityError } from "@/lib/doc/mutationAdmission";
import { applyMutations } from "@/lib/doc/mutations";
import { blueprintDocSchema } from "@/lib/domain/blueprint";
import {
	nextPersistedSequence,
	safePersistedSequence,
} from "@/lib/utils/persistedSequence";
import {
	type AdmittedDurableAppChange,
	PersistedJsonRejectedError,
	parsePersistedAppChangeEnvelope,
	parsePersistedJsonText,
} from "./persistedJson";

export interface CanonicalAppChangeSuffixRow {
	readonly seq: string | number;
	readonly batch_id: string;
	readonly run_id: string | null;
	readonly actor_id: string;
	readonly kind: string;
	readonly mutationsText: string;
	readonly from_project_id: string | null;
	readonly to_project_id: string | null;
}

export interface CanonicalAppChangeFoldInput {
	readonly baselineSnapshotText: string;
	readonly baselineSeq: string | number;
	readonly baselineProjectId: string;
	readonly expectedHeadSeq: string | number;
	readonly expectedFinalProjectId: string;
	readonly suffix: readonly CanonicalAppChangeSuffixRow[];
	/** Current definitions for the final Project, read in the fold transaction. */
	readonly finalLookupContext: LookupValidationContext;
}

export interface CanonicalAppChangeFoldResult {
	readonly snapshot: ReturnType<typeof toPersistableDoc>;
	readonly projectId: string;
	readonly headSeq: string;
	readonly batches: number;
	readonly mutations: number;
}

/**
 * Input for the gate-free bounded fold: identical suffix admission and
 * replay, bounded at ANY target sequence rather than the app head, with no
 * final lookup-context gate — the change-set base loader's contract
 * (`lib/agent/change-set/baseLoader.ts`). A historical Blueprint replays as
 * exact mutation reduction; checking it against today's mutable lookup
 * definitions would be dishonest (see the module header), and the bounded
 * caller proves identity through its recorded base digest instead.
 */
export interface BoundedCanonicalAppChangeFoldInput {
	readonly baselineSnapshotText: string;
	readonly baselineSeq: string | number;
	readonly baselineProjectId: string;
	/** The exact sequence the fold must reach — the recorded base sequence. */
	readonly targetSeq: string | number;
	readonly suffix: readonly CanonicalAppChangeSuffixRow[];
}

function requireNonblankProjectId(value: string, context: string): string {
	if (value.trim().length === 0) {
		throw new Error(`${context} must be nonblank.`);
	}
	return value;
}

/**
 * One fold baseline's `snapshot`, read from its exact `::text` carrier through
 * the persisted-JSON parser and the strict document schema, then hydrated.
 */
export function parseFoldBaselineSnapshot(
	snapshotText: string,
	projectSnapshot?: (snapshot: unknown) => unknown,
): ReturnType<typeof hydratePersistedBlueprint> {
	const snapshot = parsePersistedJsonText(
		snapshotText,
		"app_change_fold_baselines.snapshot",
	);
	return hydratePersistedBlueprint(
		blueprintDocSchema.parse(
			projectSnapshot ? projectSnapshot(snapshot) : snapshot,
		),
	);
}

interface FoldSuffixCoreResult {
	readonly folded: ReturnType<typeof hydratePersistedBlueprint>;
	readonly foldedProjectId: string;
	readonly endSeq: number;
	readonly mutationCount: number;
}

type ObserveFoldState = (
	doc: FoldSuffixCoreResult["folded"],
	projectId: string,
	revision: number,
) => void;

interface FoldOptions {
	readonly observe?: ObserveFoldState;
	readonly projectBaseline?: (snapshot: unknown) => unknown;
}

/**
 * The shared fold core: strictly admit the contiguous suffix after one
 * immutable fold baseline, then replay it as exact mutation reduction,
 * tracking Project moves. Every envelope and mutation body is admitted
 * before reduction begins — a malformed later envelope must not be hidden
 * behind an earlier reducer failure.
 */
function foldSuffixCore(
	input: {
		readonly baselineSnapshotText: string;
		readonly baselineSeq: string | number;
		readonly baselineProjectId: string;
		readonly targetSeq: string | number;
		readonly targetSeqContext: string;
		readonly suffix: readonly CanonicalAppChangeSuffixRow[];
	},
	{ observe, projectBaseline }: FoldOptions = {},
): FoldSuffixCoreResult {
	let folded = parseFoldBaselineSnapshot(
		input.baselineSnapshotText,
		projectBaseline,
	);
	let foldedProjectId = requireNonblankProjectId(
		input.baselineProjectId,
		"app_change_fold_baselines.project_id",
	);
	let expectedSeq = safePersistedSequence(
		input.baselineSeq,
		"app_change_fold_baselines.seq",
	);
	let mutationCount = 0;
	const admitted: AdmittedDurableAppChange[] = [];

	for (const row of input.suffix) {
		expectedSeq = nextPersistedSequence(
			expectedSeq,
			"app_changes canonical suffix sequence",
		);
		const change = parsePersistedAppChangeEnvelope(
			{
				seq: row.seq,
				batchId: row.batch_id,
				runId: row.run_id,
				actorId: row.actor_id,
				kind: row.kind,
				mutationsText: row.mutationsText,
				fromProjectId: row.from_project_id,
				toProjectId: row.to_project_id,
			},
			`app_changes row at sequence ${row.seq}`,
		);
		if (change.seq !== expectedSeq) {
			throw new Error("canonical app-change suffix is not contiguous.");
		}
		if (change.kind === "fold-baseline") {
			throw new Error(
				"canonical app-change suffix starts after the greatest fold baseline.",
			);
		}
		mutationCount += change.mutations.length;
		admitted.push(change);
	}

	if (
		expectedSeq !==
		safePersistedSequence(input.targetSeq, input.targetSeqContext)
	) {
		throw new Error("canonical app-change suffix does not reach its target.");
	}

	observe?.(folded, foldedProjectId, safePersistedSequence(input.baselineSeq));
	for (const change of admitted) {
		({ folded, foldedProjectId } = reduceAdmittedChange(
			{ folded, foldedProjectId },
			change,
			observe,
		));
	}

	return { folded, foldedProjectId, endSeq: expectedSeq, mutationCount };
}

/** One admitted change replayed as exact mutation reduction, following its
 * Project move. Both folds below step through history with it. */
function reduceAdmittedChange(
	state: {
		readonly folded: FoldSuffixCoreResult["folded"];
		readonly foldedProjectId: string;
	},
	change: AdmittedDurableAppChange,
	observe?: ObserveFoldState,
): {
	readonly folded: FoldSuffixCoreResult["folded"];
	readonly foldedProjectId: string;
} {
	let { folded, foldedProjectId } = state;
	if (change.kind === "project-move") {
		if (foldedProjectId !== change.fromProjectId) {
			throw new Error(
				`project move at sequence ${change.seq} does not start in the folded Project.`,
			);
		}
		foldedProjectId = change.toProjectId;
	}
	if (change.mutations.length > 0) {
		folded = produce(folded, (draft) => {
			applyMutations(draft, change.mutations);
		});
	}
	if (change.kind === "project-move" || change.mutations.length > 0)
		observe?.(folded, foldedProjectId, change.seq);
	return { folded, foldedProjectId };
}

/** A baseline projection's answer that this release cannot read the shape a
 * stored fold baseline document was saved in. A history reader treats the
 * document as unreadable; any other error a projection throws still stops. */
export class UnreadableBaselineShapeError extends Error {
	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "UnreadableBaselineShapeError";
	}
}

/** The first point in a stored history segment this release cannot read. */
export interface UnreadableHistoryPoint {
	/** The first sequence whose document this release cannot build. */
	readonly seq: number;
	/** `snapshot`: the fold baseline's own document; `change`: a stored edit. */
	readonly part: "snapshot" | "change";
	/** The refused mutation's position in its stored batch, where admission named one. */
	readonly mutationIndex: number | null;
	/** The refused mutation's own `kind`, when it is a plain vocabulary word. */
	readonly mutationKind?: string;
}

export type ReadableHistoryFold =
	| { readonly kind: "read"; readonly result: CanonicalAppChangeFoldResult }
	| { readonly kind: "unreadable"; readonly at: UnreadableHistoryPoint };

const MUTATION_KIND_WORD = /^[A-Za-z][A-Za-z0-9]{0,63}$/;

function refusedMutationKind(
	mutationsText: string,
	mutationIndex: number | null,
): string | undefined {
	if (mutationIndex === null) return undefined;
	try {
		const batch: unknown = JSON.parse(mutationsText);
		const mutation = Array.isArray(batch) ? batch[mutationIndex] : undefined;
		const kind =
			mutation !== null && typeof mutation === "object"
				? (mutation as { kind?: unknown }).kind
				: undefined;
		return typeof kind === "string" && MUTATION_KIND_WORD.test(kind)
			? kind
			: undefined;
	} catch {
		return undefined;
	}
}

/**
 * The bounded fold for a reader of history BEHIND an app's greatest fold
 * baseline, where stored edits can be in an earlier release's dialect. It
 * admits and replays one stored change at a time and observes every state it
 * can build. At the first baseline document or stored change this release's
 * strict parsers refuse, it stops and answers where, so the caller can treat
 * the rest of the segment as evidence it lacks. It never reads an old stored
 * shape another way. Integrity failures (a gap in the sequence, a Project
 * move that does not start in the folded Project, a fold that does not reach
 * its target) still throw: they are not a matter of dialect.
 */
export function foldReadableAppChangeHistory(
	input: BoundedCanonicalAppChangeFoldInput,
	{ observe, projectBaseline }: FoldOptions = {},
): ReadableHistoryFold {
	const baselineSeq = safePersistedSequence(
		input.baselineSeq,
		"app_change_fold_baselines.seq",
	);
	let folded: FoldSuffixCoreResult["folded"];
	try {
		folded = parseFoldBaselineSnapshot(
			input.baselineSnapshotText,
			projectBaseline,
		);
	} catch (error) {
		if (
			error instanceof z.ZodError ||
			error instanceof PersistedJsonRejectedError ||
			error instanceof UnreadableBaselineShapeError
		)
			return {
				kind: "unreadable",
				at: { seq: baselineSeq, part: "snapshot", mutationIndex: null },
			};
		throw error;
	}
	let foldedProjectId = requireNonblankProjectId(
		input.baselineProjectId,
		"app_change_fold_baselines.project_id",
	);
	let expectedSeq = baselineSeq;
	let mutationCount = 0;
	observe?.(folded, foldedProjectId, baselineSeq);
	for (const row of input.suffix) {
		expectedSeq = nextPersistedSequence(
			expectedSeq,
			"app_changes history sequence",
		);
		if (
			safePersistedSequence(row.seq, "app_changes history sequence") !==
			expectedSeq
		)
			throw new Error("canonical app-change suffix is not contiguous.");
		let change: AdmittedDurableAppChange;
		try {
			change = parsePersistedAppChangeEnvelope(
				{
					seq: row.seq,
					batchId: row.batch_id,
					runId: row.run_id,
					actorId: row.actor_id,
					kind: row.kind,
					mutationsText: row.mutationsText,
					fromProjectId: row.from_project_id,
					toProjectId: row.to_project_id,
				},
				`app_changes row at sequence ${row.seq}`,
			);
		} catch (error) {
			const mutationIndex =
				error instanceof MutationWireCanonicalityError
					? error.details.mutationIndex
					: null;
			const mutationKind = refusedMutationKind(
				row.mutationsText,
				mutationIndex,
			);
			return {
				kind: "unreadable",
				at: {
					seq: expectedSeq,
					part: "change",
					mutationIndex,
					...(mutationKind !== undefined && { mutationKind }),
				},
			};
		}
		if (change.kind === "fold-baseline") {
			throw new Error(
				"canonical app-change suffix starts after the greatest fold baseline.",
			);
		}
		mutationCount += change.mutations.length;
		({ folded, foldedProjectId } = reduceAdmittedChange(
			{ folded, foldedProjectId },
			change,
			observe,
		));
	}
	if (
		expectedSeq !==
		safePersistedSequence(input.targetSeq, "app_changes history target")
	) {
		throw new Error("canonical app-change suffix does not reach its target.");
	}
	const snapshot = toPersistableDoc(folded);
	blueprintDocSchema.parse(snapshot);
	return {
		kind: "read",
		result: {
			snapshot,
			projectId: foldedProjectId,
			headSeq: String(expectedSeq),
			batches: input.suffix.length,
			mutations: mutationCount,
		},
	};
}

/**
 * Strictly replay the contiguous suffix after the greatest immutable
 * app-change fold baseline.
 *
 * Every envelope and mutation body is admitted before reduction begins. The
 * fold starts in the baseline's captured Project, applies exact Project moves
 * in sequence, and checks only the final reconstructed Blueprint against the
 * current definitions of its final Project. Historical intermediate
 * Blueprints cannot honestly be checked against mutable lookup definitions
 * from today.
 */
export function replayCanonicalAppChangeSuffix(
	input: CanonicalAppChangeFoldInput,
): CanonicalAppChangeFoldResult {
	const expectedFinalProjectId = requireNonblankProjectId(
		input.expectedFinalProjectId,
		"apps.project_id at canonical app-change head",
	);
	if (
		input.finalLookupContext.kind !== "available" ||
		input.finalLookupContext.projectId !== expectedFinalProjectId
	) {
		throw new Error(
			"canonical app-change fold requires definitions from the app's final Project.",
		);
	}
	const core = foldSuffixCore({
		baselineSnapshotText: input.baselineSnapshotText,
		baselineSeq: input.baselineSeq,
		baselineProjectId: input.baselineProjectId,
		targetSeq: input.expectedHeadSeq,
		targetSeqContext: "apps.mutation_seq at canonical app-change head",
		suffix: input.suffix,
	});

	if (core.foldedProjectId !== expectedFinalProjectId) {
		throw new Error(
			"canonical app-change fold does not reach the app's final Project.",
		);
	}

	const snapshot = toPersistableDoc(core.folded);
	blueprintDocSchema.parse(snapshot);
	const finalVerdict = evaluateCommit({
		nextDoc: core.folded,
		lookupContext: input.finalLookupContext,
	});
	if (!finalVerdict.ok) {
		const codes = [
			...new Set(finalVerdict.findings.map((finding) => finding.code)),
		]
			.sort()
			.join(",");
		throw new Error(
			`canonical app-change fold fails the final absolute commit gate (${codes}).`,
		);
	}

	return {
		snapshot,
		projectId: core.foldedProjectId,
		headSeq: String(core.endSeq),
		batches: input.suffix.length,
		mutations: core.mutationCount,
	};
}

/**
 * The gate-free bounded fold: identical strict suffix admission and exact
 * replay, ending at ANY recorded target sequence. Returns the schema-parsed
 * snapshot and the Project the fold arrived in; the caller proves identity
 * against its recorded base digest. Deliberately NO lookup-context gate —
 * a historical Blueprint passed the absolute gate when it committed, and
 * today's mutable definitions cannot honestly re-judge it.
 */
export function foldCanonicalAppChangeSuffixBounded(
	input: BoundedCanonicalAppChangeFoldInput,
	options?: FoldOptions,
): CanonicalAppChangeFoldResult {
	const core = foldSuffixCore(
		{
			baselineSnapshotText: input.baselineSnapshotText,
			baselineSeq: input.baselineSeq,
			baselineProjectId: input.baselineProjectId,
			targetSeq: input.targetSeq,
			targetSeqContext: "design_change_sets.base_seq",
			suffix: input.suffix,
		},
		options,
	);
	const snapshot = toPersistableDoc(core.folded);
	blueprintDocSchema.parse(snapshot);
	return {
		snapshot,
		projectId: core.foldedProjectId,
		headSeq: String(core.endSeq),
		batches: input.suffix.length,
		mutations: core.mutationCount,
	};
}
