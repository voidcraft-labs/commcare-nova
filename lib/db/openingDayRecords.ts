/**
 * An opening date read from HQ can keep an otherwise unsupported answer.
 * An edit or Undo can bring back that capability only at a write that
 * actually had it. The command's assignment digest checks a different
 * fact: whether the calculation changed since the author made the edit.
 *
 * Read only for a newly present mark, once under the app lock. A baseline
 * records the app at birth or cutover. Later HQ changes and blueprint
 * migrations can replace that decision. An editor's own history never
 * grants an exception to a new opening date.
 */
import { sql, type Transaction } from "kysely";
import { caseWriteKeyId } from "@/lib/doc/caseWriteKeys";
import { openingWritesOf } from "@/lib/doc/openingDayAssignment";
import type { BlueprintDoc, Mutation, Uuid } from "@/lib/doc/types";
import type { CaseOperation } from "@/lib/domain/forms";
import { CASE_OPENED_DAY_PROPERTY } from "@/lib/domain/standardCaseProperties";
import { parseFoldBaselineSnapshot } from "./canonicalMutationFold";
import { parsePersistedMutationBatchText } from "./persistedJson";
import type { AppDatabase } from "./pg";

type PendingOperations = Map<Uuid, Set<string>>;

/** A whole operation or form settles every outstanding key it owns.
 * An omitted write counts as a clear, just like an explicit removal. */
function checkOperation(keys: Set<string>, operation: CaseOperation) {
	for (const write of operation.writes ?? [])
		if (write.reservedName) keys.delete(caseWriteKeyId(write));
	return keys.size === 0;
}

function checkForm(
	pending: PendingOperations,
	operations: readonly CaseOperation[] | undefined,
) {
	for (const operation of operations ?? []) {
		const keys = pending.get(operation.uuid);
		if (!keys) continue;
		if (!checkOperation(keys, operation)) return false;
		pending.delete(operation.uuid);
	}
	return pending.size === 0;
}

/** Visit commands newest first. A mark retires just its key. A clear
 * for any still outstanding key makes the entire request ineligible. */
function checkChange(
	pending: Map<Uuid, PendingOperations>,
	mutation: Mutation,
) {
	if (mutation.kind === "removeForm") return !pending.has(mutation.uuid);
	if (mutation.kind === "addForm") {
		const form = mutation.form;
		const operations = pending.get(form.uuid);
		if (operations && !checkForm(operations, form.caseOperations)) return false;
		pending.delete(form.uuid);
		return true;
	}
	if (mutation.kind !== "updateForm") return true;
	const operations = pending.get(mutation.uuid);
	if (!operations) return true;
	const change = mutation.caseOperationChange;
	const patch = mutation.caseOperationPatch;
	if (change?.operation === "remove") return !operations.has(change.uuid);
	if (change?.operation === "add") {
		const keys = operations.get(change.value.uuid);
		if (keys && !checkOperation(keys, change.value)) return false;
		operations.delete(change.value.uuid);
	} else if (
		patch?.operation === "add-write" ||
		patch?.operation === "remove-write" ||
		(patch?.operation === "update-write" &&
			patch.patch.reservedName !== undefined)
	) {
		const keys = operations.get(patch.uuid);
		const key = caseWriteKeyId(
			patch.operation === "add-write" ? patch.value : patch.key,
		);
		if (!keys?.delete(key)) return true;
		if (
			patch.operation === "remove-write" ||
			!(patch.operation === "add-write" ? patch.value : patch.patch)
				.reservedName
		)
			return false;
		if (!keys.size) operations.delete(patch.uuid);
	}
	if (!operations.size) pending.delete(mutation.uuid);
	return true;
}

const PAGE_SIZE = 8;

export async function openingMarksRecorded(
	tx: Transaction<AppDatabase>,
	appId: string,
	before: BlueprintDoc,
	after: BlueprintDoc,
): Promise<boolean> {
	if (before.forms === after.forms) return true;
	const pending = new Map<Uuid, PendingOperations>();
	for (const form of Object.values(after.forms)) {
		const prior = before.forms[form.uuid];
		if (prior?.caseOperations === form.caseOperations) continue;
		const writes = openingWritesOf(form);
		if (!writes?.size) continue;
		const earlier = openingWritesOf(prior);
		const operations: PendingOperations = new Map();
		for (const [id, { operation, write }] of writes) {
			if (!write.reservedName || earlier?.get(id)?.write.reservedName) continue;
			const keys = operations.get(operation.uuid) ?? new Set<string>();
			keys.add(caseWriteKeyId(write));
			operations.set(operation.uuid, keys);
		}
		if (operations.size) pending.set(form.uuid, operations);
	}
	if (!pending.size) return true;

	const db = tx.withSchema("public");
	const baseline = await db
		.selectFrom("app_change_fold_baselines")
		.select("seq")
		.where("app_id", "=", appId)
		.orderBy("seq", "desc")
		.limit(1)
		.executeTakeFirst();
	let rows = db
		.selectFrom("app_changes")
		.select("seq")
		.select(
			sql<string>`${sql.ref("app_changes.mutations")}::text`.as(
				"mutations_text",
			),
		)
		.where("app_id", "=", appId)
		.where("kind", "in", ["hq-changes", "blueprint-migration"])
		.orderBy("seq", "desc")
		.limit(PAGE_SIZE);
	if (baseline) rows = rows.where("seq", ">", baseline.seq);

	// Filter candidate batches in Postgres. Only a complete, admitted
	// batch can decide a mark, including the exact linked-case path.
	let next = rows;
	while (pending.size) {
		const page = await next
			.where(sql<boolean>`EXISTS (
				SELECT 1 FROM jsonb_array_elements(${sql.ref("app_changes.mutations")}) AS changes(cmd)
				WHERE CASE cmd->>'kind'
					WHEN 'addForm' THEN cmd#>>'{form,uuid}'
					WHEN 'removeForm' THEN cmd->>'uuid'
					WHEN 'updateForm' THEN CASE WHEN
						cmd ? 'caseOperationChange'
						OR cmd#>>'{caseOperationPatch,key,property}' = ${CASE_OPENED_DAY_PROPERTY}
						OR cmd#>>'{caseOperationPatch,value,property}' = ${CASE_OPENED_DAY_PROPERTY}
					THEN cmd->>'uuid' END
				END = ANY(${[...pending.keys()]}::text[])
			)`)
			.execute();
		for (const row of page) {
			const batch = parsePersistedMutationBatchText(
				row.mutations_text,
				`app_changes.mutations for app ${appId}, sequence ${row.seq}`,
			);
			for (let i = batch.length - 1; i >= 0; i--) {
				if (!checkChange(pending, batch[i])) return false;
				if (!pending.size) return true;
			}
		}
		if (page.length < PAGE_SIZE) break;
		next = rows.where("seq", "<", page[page.length - 1].seq);
	}

	if (!baseline) return false;
	const snapshot = await db
		.selectFrom("app_change_fold_baselines")
		.select(
			sql<string>`${sql.ref("app_change_fold_baselines.snapshot")}::text`.as(
				"snapshot_text",
			),
		)
		.where("app_id", "=", appId)
		.where("seq", "=", baseline.seq)
		.executeTakeFirstOrThrow();
	const { forms } = parseFoldBaselineSnapshot(snapshot.snapshot_text);
	for (const [form, operations] of pending) {
		if (!checkForm(operations, forms[form]?.caseOperations)) return false;
	}
	return true;
}
