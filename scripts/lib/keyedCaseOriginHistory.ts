import type { Transaction } from "kysely";
import type { AppDatabase } from "@/lib/db/pg";
import { convert as convertReleasedConnect } from "@/lib/db/releasedConnectShape.mjs";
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
		return Object.hasOwn(snapshot, "connectType")
			? convertReleasedConnect(snapshot, null, { appId })
			: snapshot;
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
