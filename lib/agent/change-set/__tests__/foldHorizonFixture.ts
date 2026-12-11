import { type Kysely, sql, type Transaction } from "kysely";
import { decomposeBlueprint } from "@/lib/db/blueprintRows";
import {
	denormalize,
	loadAppInTransaction,
} from "@/lib/db/canonicalCommitKernel";
import type { AppDatabase } from "@/lib/db/pg";
import type { PersistableDoc } from "@/lib/domain";

/**
 * Establish the HQ round-trip emission fold horizon over one app the way the
 * cutover's fleet transaction does: the app's head moves one sequence with a
 * renamed document, every entity row is rewritten in the same transaction,
 * and the marker and the baseline are inserted with the snapshot the database
 * computes. Returns the horizon's sequence.
 */
export async function writeHqRoundTripHorizon(
	db: Kysely<AppDatabase>,
	appId: string,
	appName: string,
): Promise<number> {
	return db.transaction().execute(async (tx) => {
		const app = await tx
			.selectFrom("apps")
			.select("mutation_seq")
			.where("id", "=", appId)
			.forUpdate()
			.executeTakeFirstOrThrow();
		const seq = Number(app.mutation_seq) + 1;
		await tx
			.updateTable("apps")
			.set({
				mutation_seq: seq,
				app_name: appName,
				app_name_lower: appName.toLowerCase(),
			})
			.where("id", "=", appId)
			.execute();
		await sql`UPDATE blueprint_entities SET data = data WHERE app_id = ${appId}`.execute(
			tx,
		);
		await insertHorizon(tx, appId, seq, "hq-round-trip-emission");
		return seq;
	});
}

/**
 * Establish the HQ round-trip expressions fold horizon over one app the way
 * that cutover's fleet transaction writes it: under the app row's lock, the
 * root columns from the target document (here the saved document renamed)
 * with `mutation_seq` one past the base and `updated_at` untouched, every
 * entity row deleted and inserted again from the target's decomposition, then
 * the marker and the baseline with the snapshot the database computes.
 * Returns the horizon's sequence.
 */
export async function writeHqRoundTripExpressionsHorizon(
	db: Kysely<AppDatabase>,
	appId: string,
	appName: string,
): Promise<number> {
	return writeTransformedHorizon(
		db,
		appId,
		appName,
		"hq-round-trip-expressions",
	);
}

/**
 * Establish the HQ round-trip case-writes fold horizon over one app the way
 * that cutover's fleet transaction writes it: the expressions horizon's write,
 * under the case-writes operator identity. Returns the horizon's sequence.
 */
export async function writeHqRoundTripCaseWritesHorizon(
	db: Kysely<AppDatabase>,
	appId: string,
	appName: string,
): Promise<number> {
	return writeTransformedHorizon(
		db,
		appId,
		appName,
		"hq-round-trip-case-writes",
	);
}

type OperatorCutover =
	| "hq-round-trip-emission"
	| "hq-round-trip-expressions"
	| "hq-round-trip-case-writes";

/** A transforming cutover's write: the root from the target document, every
 *  entity row inserted again, then the cutover's marker and baseline. */
async function writeTransformedHorizon(
	db: Kysely<AppDatabase>,
	appId: string,
	appName: string,
	cutover: OperatorCutover,
): Promise<number> {
	return db.transaction().execute(async (tx) => {
		const app = await tx
			.selectFrom("apps")
			.select("mutation_seq")
			.where("id", "=", appId)
			.forUpdate()
			.executeTakeFirstOrThrow();
		const saved = await loadAppInTransaction(tx, appId);
		if (saved === null) {
			throw new Error(`The app ${appId} has no saved document to move.`);
		}
		const target = { ...saved.blueprint, appName };
		const seq = Number(app.mutation_seq) + 1;
		await writeHorizonInTransaction(tx, appId, target, seq, cutover);
		return seq;
	});
}

export async function writeHorizonInTransaction(
	tx: Transaction<AppDatabase>,
	appId: string,
	target: PersistableDoc,
	seq: number,
	cutover: OperatorCutover,
): Promise<void> {
	await tx
		.updateTable("apps")
		.set({ ...denormalize(target), mutation_seq: seq })
		.where("id", "=", appId)
		.execute();
	await tx
		.deleteFrom("blueprint_entities")
		.where("app_id", "=", appId)
		.execute();
	const rows = decomposeBlueprint(target);
	if (rows.length > 0) {
		await tx
			.insertInto("blueprint_entities")
			.values(
				rows.map((row) => ({
					app_id: appId,
					uuid: row.uuid,
					kind: row.kind,
					parent_uuid: row.parent_uuid,
					ordinal: row.ordinal,
					data: JSON.stringify(row.data),
				})),
			)
			.execute();
	}
	await insertHorizon(tx, appId, seq, cutover);
}

/** The marker row and its baseline, for one cutover's operator identity. */
async function insertHorizon(
	tx: Transaction<AppDatabase>,
	appId: string,
	seq: number,
	cutover: OperatorCutover,
): Promise<void> {
	await tx
		.insertInto("app_changes")
		.values({
			app_id: appId,
			seq,
			batch_id: `fold-baseline:${cutover}`,
			run_id: null,
			actor_id: `system:${cutover}`,
			kind: "fold-baseline",
			mutations: "[]",
			from_project_id: null,
			to_project_id: null,
		})
		.execute();
	await sql`
		INSERT INTO app_change_fold_baselines
			(app_id, seq, project_id, snapshot, snapshot_digest)
		SELECT app.id, ${seq}, app.project_id, current.snapshot,
			nova_app_change_fold_snapshot_digest(current.snapshot)
		FROM apps AS app,
			LATERAL (
				SELECT nova_current_app_change_fold_snapshot(app.id) AS snapshot
			) AS current
		WHERE app.id = ${appId}
	`.execute(tx);
}

/**
 * One stored batch an earlier release admitted and this release's admission
 * refuses, written at the app's next sequence the way that release left it:
 * the admission trigger is off for this one insert (outside a transaction, as
 * the insert's deferred checks must run before the trigger is enabled again),
 * and the head moves with it. Returns the batch's sequence.
 */
export async function writeEarlierReleaseBatch(
	db: Kysely<AppDatabase>,
	appId: string,
	mutations: readonly unknown[],
	actorId: string,
): Promise<number> {
	const app = await db
		.selectFrom("apps")
		.select("mutation_seq")
		.where("id", "=", appId)
		.executeTakeFirstOrThrow();
	const seq = Number(app.mutation_seq) + 1;
	await sql`ALTER TABLE app_changes DISABLE TRIGGER app_changes_admit_insert`.execute(
		db,
	);
	try {
		await db
			.insertInto("app_changes")
			.values({
				app_id: appId,
				seq,
				batch_id: `earlier-release-${appId}-${seq}`,
				run_id: null,
				actor_id: actorId,
				kind: "autosave",
				mutations: JSON.stringify(mutations),
				from_project_id: null,
				to_project_id: null,
			})
			.execute();
	} finally {
		await sql`ALTER TABLE app_changes ENABLE TRIGGER app_changes_admit_insert`.execute(
			db,
		);
	}
	await db
		.updateTable("apps")
		.set({ mutation_seq: seq })
		.where("id", "=", appId)
		.execute();
	return seq;
}

/**
 * A fold horizon at the app's next sequence over its saved document, as a
 * cutover's fleet transaction writes one. Returns the horizon's sequence.
 */
export async function writeHorizonOverSavedApp(
	db: Kysely<AppDatabase>,
	appId: string,
): Promise<number> {
	return db.transaction().execute(async (tx) => {
		const app = await tx
			.selectFrom("apps")
			.select("mutation_seq")
			.where("id", "=", appId)
			.forUpdate()
			.executeTakeFirstOrThrow();
		const saved = await loadAppInTransaction(tx, appId);
		if (saved === null)
			throw new Error(`The app ${appId} has no saved document.`);
		const seq = Number(app.mutation_seq) + 1;
		await writeHorizonInTransaction(
			tx,
			appId,
			saved.blueprint,
			seq,
			"hq-round-trip-expressions",
		);
		return seq;
	});
}
