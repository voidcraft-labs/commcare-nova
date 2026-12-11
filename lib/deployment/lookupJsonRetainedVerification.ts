import "server-only";

import type { Transaction } from "kysely";
import { sql } from "kysely";
import type { CommCareCredentials } from "@/lib/commcare/hq/http";
import { lookupJsonFixtureWitness } from "@/lib/commcare/hq/lookupCoverage";
import type { HqLookupJsonDefinition } from "@/lib/commcare/hq/lookupJson";
import {
	assignedLookupRevisionBinding,
	type LookupRestoreCursor,
	lookupDeviceWitness,
	readLookupOwnershipRevision,
	stageFullWorkerLookupRows,
} from "@/lib/commcare/hq/lookupRestore";
import type { HqLookupTable } from "@/lib/commcare/hq/lookupTables";
import type { LookupOwnerKind } from "@/lib/commcare/hq/lookupWorkbook";
import { readTargetWorkerGroup } from "@/lib/commcare/hq/workerGroups";
import { type AppDatabase, withAppTx } from "@/lib/db/pg";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import {
	mappedLookupWorkers,
	workbookWorkerRestoreBudget,
} from "./assignedSourceTransfer";
import type { LookupJsonStop } from "./lookupJsonExecutor";
import {
	type LookupJsonDestinationKey,
	type LookupJsonRetainedPolicy,
	readLookupJsonDestination,
} from "./lookupJsonLedger";
import type { LookupJsonLocalRow } from "./lookupJsonPlan";
import {
	retainedLookupOwnerDigest,
	verifyRetainedOwnerEdges,
} from "./lookupJsonSourceAdoption";
import { readSettledLookupAssignmentAudience } from "./settledLookupAssignmentAudience";
import {
	groupLookupMembersMatch,
	targetGroupFacts,
} from "./workerGroupBinding";

const notVerified = { kind: "not-verified" } as const;

function indexMatches(
	policy: LookupJsonRetainedPolicy,
	sequence: readonly string[],
) {
	return (
		policy.indexedFieldSequence.length === sequence.length &&
		policy.indexedFieldSequence.every((name, i) => sequence[i] === name)
	);
}

/** Check actual full restores under the pinned distribution, using the exact
 * Nova row IDs to select the expected contents in newly saved order. */
export async function verifyRetainedLookupPublish(input: {
	creds: CommCareCredentials;
	key: LookupJsonDestinationKey;
	table: HqLookupTable;
	revision: string;
	policy: LookupJsonRetainedPolicy;
	definition: HqLookupJsonDefinition;
	rows: readonly LookupJsonLocalRow[];
	fixtureWitness?: { count: number; digest: string };
	authorize(tx: Transaction<AppDatabase>): Promise<void>;
	assignmentReceipt?: {
		operationId: string;
		ownerDigest: string;
		owners: ReadonlyMap<
			string,
			Readonly<Record<LookupOwnerKind, readonly string[]>>
		>;
		checkNames(): Promise<boolean>;
		finish(
			tx: Transaction<AppDatabase>,
			cursor: LookupRestoreCursor,
		): Promise<boolean>;
	};
	/** After JSON row edits, check the new contents against the settled
	 * assignments before the workbook changes who receives them. */
	settledBeforeAssignment?(cursor: LookupRestoreCursor): void;
	cancel?: AbortSignal;
}): Promise<LookupJsonStop | null> {
	const {
		creds,
		key,
		table,
		revision,
		policy,
		definition,
		rows,
		assignmentReceipt,
		settledBeforeAssignment,
		cancel,
	} = input;
	const restore = {
		binding: assignedLookupRevisionBinding(table),
		work: workbookWorkerRestoreBudget,
		cancel,
		authorizeSend: () => withAppTx(input.authorize),
	};
	const global = policy.global ? lookupDeviceWitness() : undefined;
	const before = await readLookupOwnershipRevision(creds, key.domain, table, {
		...restore,
		observeGlobalRow: global?.observe,
	});
	if ("success" in before) return { kind: "read-failed", error: before };
	if (!indexMatches(policy, before.indexedFieldSequence)) return notVerified;

	const readLocalAudience = () =>
		withAppTx(
			async (tx) => {
				const principalByKey = new Map<
					string,
					{ kind: string; id: string; app: string | null }
				>();
				const owners = new Map<string, string[]>();
				const digest = await retainedLookupOwnerDigest(
					tx,
					key.projectId,
					key.tableId,
					key,
					(edge) => {
						const principal = {
							kind: edge.kind,
							id: edge.principal_id,
							app: edge.app_id || null,
						};
						const grant = JSON.stringify([
							principal.kind,
							principal.app,
							principal.id,
						]);
						principalByKey.set(grant, principal);
						const list = owners.get(edge.row_id) ?? [];
						list.push(grant);
						owners.set(edge.row_id, list);
					},
				);
				if (
					!(await verifyRetainedOwnerEdges(
						tx,
						key.projectId,
						key.tableId,
						key,
						policy,
						digest,
					))
				)
					return null;
				const principals = [...principalByKey.values()];
				const workers = await mappedLookupWorkers(tx, key, principals);
				if (!workers) return null;

				const groups = [];
				for (const { kind, id } of principals) {
					if (kind !== "group") continue;
					const {
						rows: [target],
					} = await sql<{ remote_id: string }>`SELECT remote_id
				FROM worker_group_targets WHERE project_id=${key.projectId} AND server=${key.server}
				AND domain=${key.domain} AND group_id=${id}::uuid`.execute(tx);
					if (!target) return null;
					groups.push({
						remote: target.remote_id,
						facts: await targetGroupFacts(
							tx,
							key.projectId,
							id,
							key.server,
							key.domain,
						),
					});
				}
				return {
					owners,
					workers,
					groups,
					digest: canonicalJsonDigest([digest, workers, groups]),
				};
			},
			{ isolationLevel: "repeatable read" },
		);
	const readAudience = async () => {
		if (!settledBeforeAssignment && !assignmentReceipt)
			return readLocalAudience();
		const native = await readSettledLookupAssignmentAudience({
			creds,
			key,
			replacements: assignmentReceipt?.owners,
			cancel,
			authorizeSend: restore.authorizeSend,
		});
		return native?.kind === "read" ? { ...native, groups: [] } : native;
	};

	if (global) {
		let desired = input.fixtureWitness;
		if (!desired) {
			const expected = lookupJsonFixtureWitness(definition);
			for (const row of rows)
				expected.observe(
					"content" in row ? row.content : await row.readContent(),
				);
			desired = expected.finish();
		}
		const actual = global.finish();
		if (actual.count !== desired.count || actual.digest !== desired.digest)
			return notVerified;
	} else {
		const local = await readAudience();
		if (!local) return notVerified;
		if ("kind" in local && local.kind === "read-failed") return local;
		const byGrant = new Map<
			string,
			Set<ReturnType<typeof lookupJsonFixtureWitness>>
		>();
		const workers = local.workers.map((worker) => {
			const expected = lookupJsonFixtureWitness(definition);
			for (const grant of worker.grants) {
				const serialized = JSON.stringify(JSON.parse(grant));
				const witnesses = byGrant.get(serialized) ?? new Set();
				witnesses.add(expected);
				byGrant.set(serialized, witnesses);
			}
			return { ...worker, expected };
		});
		for (const row of rows) {
			const witnesses = new Set<ReturnType<typeof lookupJsonFixtureWitness>>();
			for (const grant of local.owners.get(row.novaRowId) ?? [])
				for (const witness of byGrant.get(grant) ?? []) witnesses.add(witness);
			if (!witnesses.size) continue;
			const content = "content" in row ? row.content : await row.readContent();
			for (const witness of witnesses) witness.observe(content);
		}
		for (const worker of workers) {
			if (!worker.name || !worker.remote) return notVerified;
			const witness = lookupDeviceWitness();
			const observed = await stageFullWorkerLookupRows(
				creds,
				key.domain,
				table,
				{ username: worker.name, userId: worker.remote },
				restore,
				witness.observe,
			);
			if ("success" in observed)
				return { kind: "read-failed", error: observed };
			const actual = witness.finish();
			const expected = worker.expected.finish();
			if (
				observed.read !== "full" ||
				observed.principal !== "commcare" ||
				observed.workerId !== worker.remote ||
				!indexMatches(
					policy,
					observed.indexedFieldSequence ?? observed.indexedFields,
				) ||
				actual.count !== expected.count ||
				actual.digest !== expected.digest
			)
				return notVerified;
		}
		for (const group of local.groups) {
			const actual = await readTargetWorkerGroup(
				creds,
				key.domain,
				group.remote,
				{ cancel, authorizeSend: restore.authorizeSend },
			);
			if (!actual || !groupLookupMembersMatch(group.facts, actual))
				return notVerified;
		}
		const current = await readAudience();
		if (current && "kind" in current && current.kind === "read-failed")
			return current;
		if (current?.digest !== local.digest) return notVerified;
	}
	if (assignmentReceipt && !(await assignmentReceipt.checkNames()))
		return notVerified;
	const after = await readLookupOwnershipRevision(creds, key.domain, table, {
		...restore,
		since: before.cursor,
	});
	if ("success" in after) return { kind: "read-failed", error: after };
	if (after.changed) return notVerified;

	return withAppTx(async (tx) => {
		await input.authorize(tx);
		const held = await readLookupJsonDestination(tx, key, {
			lock: true,
			includeRows: false,
		});
		if (
			held.revision !== revision ||
			(assignmentReceipt
				? held.open?.id !== assignmentReceipt.operationId
				: held.open !== null) ||
			held.ledger?.remoteTableId !== table.id ||
			canonicalJsonDigest(held.retainedPolicy ?? null) !==
				canonicalJsonDigest(policy)
		)
			return { kind: "checkpoint" };
		if (assignmentReceipt)
			return (await retainedLookupOwnerDigest(
				tx,
				key.projectId,
				key.tableId,
				key,
			)) === assignmentReceipt.ownerDigest &&
				(await assignmentReceipt.finish(tx, after.cursor))
				? null
				: { kind: "checkpoint" };
		if (settledBeforeAssignment) {
			settledBeforeAssignment(after.cursor);
			return null;
		}
		const { needsRestoreVerification: _, ...retained } = policy;
		await tx
			.updateTable("lookup_json_destinations")
			.set({
				retained_policy: JSON.stringify({
					...retained,
					ownershipCursor: after.cursor,
				}),
			})
			.where((eb) =>
				eb.and({
					project_id: key.projectId,
					server: key.server,
					domain: key.domain,
					table_id: key.tableId,
				}),
			)
			.executeTakeFirstOrThrow();
		return null;
	});
}
