import type { Transaction } from "kysely";
import { readCanonicalFoldInputs } from "@/lib/agent/change-set/baseLoader";
import {
	foldReadableAppChangeHistory,
	UnreadableBaselineShapeError,
	type UnreadableHistoryPoint,
} from "@/lib/db/canonicalMutationFold";
import type { AppDatabase } from "@/lib/db/pg";
import { convert as convertReleasedConnect } from "@/lib/db/releasedConnectShape.mjs";
import { hydratePersistedBlueprint } from "@/lib/doc/fieldParent";
import { safePersistedSequence } from "@/lib/utils/persistedSequence";

/** Keep the released snapshot's case change coordinates. Project the old
 * Connect representation through the same exact conversion the cutover used
 * before admitting the document and replaying its original mutation suffix. */
export function projectKeyedCaseHistory(appId: string) {
	return (snapshot: unknown): unknown => {
		if (
			snapshot === null ||
			typeof snapshot !== "object" ||
			!("appId" in snapshot) ||
			snapshot.appId !== appId
		)
			throw new Error(
				"The historical case-key snapshot belongs to a different app.",
			);
		if (!Object.hasOwn(snapshot, "connectType")) return snapshot;
		try {
			return convertReleasedConnect(snapshot, null, { appId });
		} catch (error) {
			// The released Connect conversion knows one shape. A document
			// saved in any other is unreadable here, not a reason to stop.
			throw new UnreadableBaselineShapeError(
				"The historical case-key snapshot is in a shape this release cannot read.",
				{ cause: error },
			);
		}
	};
}

/** A Project move carries this app, its cases and its HQ deployments together.
 * Only the immutable sequence of moves can authorize evidence from an older
 * tenant. Return the Project of any revision at or before this app's head. */
export async function caseKeyProjectTimeline(
	tx: Transaction<AppDatabase>,
	app: {
		readonly appId: string;
		readonly projectId: string;
		readonly headSeq: number;
	},
) {
	const moves = await tx
		.selectFrom("app_changes")
		.select(["seq", "from_project_id", "to_project_id"])
		.where("app_id", "=", app.appId)
		.where("kind", "=", "project-move")
		.where("seq", "<=", app.headSeq)
		.orderBy("seq", "desc")
		.execute();
	let projectId = app.projectId;
	const boundaries = moves.map((move) => {
		if (move.from_project_id === null || move.to_project_id !== projectId)
			throw new Error("The case-key history has an inconsistent Project move.");
		projectId = move.from_project_id;
		return { revision: safePersistedSequence(move.seq), projectId };
	});
	return (revision: number) => {
		if (revision > app.headSeq)
			throw new Error("The case-key history is ahead of its app.");
		let at = app.projectId;
		for (const move of boundaries) {
			if (move.revision <= revision) break;
			at = move.projectId;
		}
		return at;
	};
}

export type CaseKeyProjectAt = Awaited<
	ReturnType<typeof caseKeyProjectTimeline>
>;

/** The last actual HQ publication can predate a comparison revision that
 * also holds unpublished Nova edits. Use the exact target's earlier revision. */
export async function lastPublishedCaseKeyReference(
	tx: Transaction<AppDatabase>,
	appId: string,
	publishedRevision: string | number | null,
	before: number,
	projectAt: CaseKeyProjectAt,
) {
	if (publishedRevision === null) return;
	const revision = safePersistedSequence(publishedRevision);
	if (revision >= before) return;
	const reference = await readKeyedCaseHistoryAt(tx, appId, revision);
	if (
		reference.snapshot.appId !== appId ||
		reference.projectId !== projectAt(revision)
	)
		throw new Error(
			"The HQ publication's case keys belong to a different app or Project.",
		);
	return hydratePersistedBlueprint(reference.snapshot);
}

/** Sequences whose documents this release cannot build: from the first
 * stored edit or fold baseline document it refuses, through the last
 * sequence of that segment the reader needed. */
export interface UnreadableCaseKeyRange {
	readonly from: number;
	readonly through: number;
	readonly firstRefused: UnreadableHistoryPoint;
}

/** What the scan reports for an app it cannot plan, instead of a plan entry.
 * Every field is an identifier, a count or a sequence: safe to share. */
export interface KeyedCaseEvidenceNeed {
	readonly need:
		| "unreadable-history"
		| "identity-archive"
		| "original-source"
		| "checkpoint";
	readonly detail: string;
	readonly receiptId?: string;
	readonly unreadable?: readonly UnreadableCaseKeyRange[];
	readonly unattributedCasePrefixes?: number;
}

/** An app whose case-key claim needs evidence the scan does not hold. The
 * repair reports it and leaves the app as it is; the scan goes on. */
export class KeyedCaseEvidenceNeeded extends Error {
	constructor(readonly need: KeyedCaseEvidenceNeed) {
		super(need.detail);
		this.name = "KeyedCaseEvidenceNeeded";
	}
}

export function describeUnreadable(
	ranges: readonly UnreadableCaseKeyRange[],
): string {
	return ranges
		.map(({ from, through }) =>
			from === through ? `sequence ${from}` : `sequences ${from} to ${through}`,
		)
		.join(", ");
}

/** The app's document at one sequence, from the greatest fold baseline at or
 * below it. A stored edit or baseline document this release cannot read
 * makes the document unknown: the claim that needs it is reported. */
export async function readKeyedCaseHistoryAt(
	tx: Transaction<AppDatabase>,
	appId: string,
	seq: number,
) {
	const outcome = foldReadableAppChangeHistory(
		await readCanonicalFoldInputs(tx, { appId, seq }),
		{ projectBaseline: projectKeyedCaseHistory(appId) },
	);
	if (outcome.kind === "read") return outcome.result;
	const unreadable = [
		{ from: outcome.at.seq, through: seq, firstRefused: outcome.at },
	];
	throw new KeyedCaseEvidenceNeeded({
		need: "unreadable-history",
		detail: `App ${appId}'s case-key claim needs the app as it was at sequence ${seq}, and this version of Nova cannot read the edits saved in ${describeUnreadable(unreadable)}. The repair leaves this app as it is.`,
		unreadable,
	});
}
