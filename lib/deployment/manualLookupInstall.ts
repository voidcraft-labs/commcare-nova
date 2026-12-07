import "server-only";

import { createHash } from "node:crypto";
import { sql, type Transaction } from "kysely";
import { ApiError } from "@/lib/apiError";
import type { ProjectDataGrant } from "@/lib/auth/dataGrant";
import { checkHqLookupJsonWrite } from "@/lib/commcare/hq/lookupJson";
import {
	assignedLookupRevisionBinding,
	readLookupOwnershipRevision,
} from "@/lib/commcare/hq/lookupRestore";
import { listHqLookupTables } from "@/lib/commcare/hq/lookupTables";
import {
	MAX_LOOKUP_FIXTURE_BYTES,
	MAX_LOOKUP_FIXTURE_ROWS,
} from "@/lib/commcare/lookup/fixtures";
import {
	lookupJsonDefinition,
	lookupJsonRowContent,
} from "@/lib/commcare/lookup/jsonRows";
import {
	resolveAppAccess,
	resolveAppScopeInTransaction,
} from "@/lib/db/appAccess";
import { type AppDatabase, getAppDb, withAppTx } from "@/lib/db/pg";
import { getHqCredentials } from "@/lib/db/settings";
import { hydratePersistedBlueprint } from "@/lib/doc/fieldParent";
import type { PersistableDoc } from "@/lib/domain";
import {
	type PreparedExportBoundary,
	prepareExportBoundary,
} from "@/lib/export/boundaryValidation";
import { authorizeAssignmentExport } from "@/lib/export/privateAssignments";
import type { ManualLookupManifest } from "@/lib/publish/manualLookupManifest";
import {
	canonicalJsonDigest,
	canonicalJsonText,
} from "@/lib/utils/canonicalJson";
import { reviewedAssignedLookupCursor } from "./assignedLookupPublishReview";
import { workbookWorkerRestoreBudget } from "./assignedSourceTransfer";
import { checkLookupJsonDefinitionForWrite } from "./lookupJsonExecutor";
import { readLookupJsonDestination } from "./lookupJsonLedger";
import {
	lookupJsonLocalRowDigest,
	lookupJsonRowDigest,
} from "./lookupJsonPlan";
import {
	retainedLookupOwnerDigest,
	retainedWorkbookAssignmentDigest,
	verifyRetainedOwnerEdges,
} from "./lookupJsonSourceAdoption";
import type { LookupJsonPushPlan } from "./preflight";
import {
	lookupJsonWritePermissionFailure,
	pushLookupTablesJson,
} from "./service";
import {
	type DeploymentScope,
	type DeploymentTargetKey,
	readDeployment,
} from "./store";
import type { WorkbookTableIntent } from "./workbookAuthority";

function tablesToInstall(
	prepared: PreparedExportBoundary,
): LookupJsonPushPlan["tables"] {
	return (prepared.jsonLookupTables ?? []).map((naming) => {
		const paged = prepared.pagedJsonRows?.get(naming.tableId);
		const inline = prepared.lookupSnapshot.rowsByTable.get(naming.tableId);
		if (!paged && !inline)
			throw new Error("The manual lookup plan lost a table.");
		return {
			tableId: naming.tableId,
			tag: naming.tag,
			name:
				prepared.lookupSnapshot.definitions.find(
					({ id }) => id === naming.tableId,
				)?.name ?? naming.tag,
			definition: lookupJsonDefinition(naming),
			rows:
				paged?.rows ??
				(inline ?? []).map((row) => ({
					novaRowId: row.id,
					content: lookupJsonRowContent(naming, row),
				})),
			...(paged && {
				pagedBytes: paged.bytes,
				fixtureWitness: paged.fixtureWitness,
			}),
		};
	});
}

export function manualLookupManifest(
	appId: string,
	prepared: PreparedExportBoundary,
): ManualLookupManifest {
	const tables = tablesToInstall(prepared);
	return {
		version: 2,
		appId,
		documentRevision: prepared.compiledAtSeq,
		dataRevision: prepared.lookupSnapshot.projectRevision,
		digest: installationPlanDigest(tables),
	};
}

function installationPlanDigest(tables: LookupJsonPushPlan["tables"]) {
	return canonicalJsonDigest(
		tables.map(({ rows, fixtureWitness: _witness, ...table }) => ({
			...table,
			rows: rows.map((row) => ({
				novaRowId: row.novaRowId,
				contentDigest: lookupJsonLocalRowDigest(row),
			})),
		})),
	);
}

/** A downloaded version 1 manifest hashed the complete rows. Reproduce its
 * exact canonical bytes in order without retaining the rows of a whole table. */
async function originalInstallationPlanDigest(
	tables: LookupJsonPushPlan["tables"],
	pagedRows: PreparedExportBoundary["pagedJsonRows"],
) {
	const paged = tables.filter((table) => table.pagedBytes !== undefined);
	if (
		paged.reduce((count, table) => count + table.rows.length, 0) >
			MAX_LOOKUP_FIXTURE_ROWS ||
		paged.reduce((bytes, table) => bytes + (table.pagedBytes ?? 0), 0) >
			MAX_LOOKUP_FIXTURE_BYTES
	)
		return changed();
	const hash = createHash("sha256");
	hash.update("[");
	for (const [
		index,
		{ rows, fixtureWitness: _witness, ...table },
	] of tables.entries()) {
		if (index > 0) hash.update(",");
		hash.update("{");
		const entries = Object.entries({ ...table, rows }).sort(([a], [b]) =>
			a < b ? -1 : a > b ? 1 : 0,
		);
		for (const [field, [name, value]] of entries.entries()) {
			if (field > 0) hash.update(",");
			hash.update(canonicalJsonText(name)).update(":");
			if (name !== "rows") {
				hash.update(canonicalJsonText(value));
				continue;
			}
			hash.update("[");
			const paged = pagedRows?.get(table.tableId);
			if (paged) {
				let position = 0;
				for await (const row of paged.readOrderedContent()) {
					const expected = rows[position];
					if (
						expected?.novaRowId !== row.novaRowId ||
						lookupJsonLocalRowDigest(expected) !==
							lookupJsonRowDigest(row.content)
					)
						return changed();
					if (position++ > 0) hash.update(",");
					hash.update(canonicalJsonText(row));
				}
				if (position !== rows.length) return changed();
			} else {
				for (const [position, row] of rows.entries()) {
					if (!("content" in row)) return changed();
					if (position > 0) hash.update(",");
					hash.update(canonicalJsonText(row));
				}
			}
			hash.update("]");
		}
		hash.update("}");
	}
	return hash.update("]").digest("hex");
}

function changed(): never {
	throw new ApiError(
		"This install plan changed. You can download a new import file in Publish.",
		409,
	);
}

export async function installManualLookupData(input: {
	actorUserId: string;
	grant: ProjectDataGrant;
	target: DeploymentTargetKey;
	manifest: ManualLookupManifest;
	confirm?: string;
	lookupContinuation?: string;
}) {
	const { actorUserId, grant, target, manifest } = input;
	const access = await resolveAppAccess(manifest.appId, actorUserId, "edit");
	const scope: DeploymentScope = {
		appId: manifest.appId,
		projectId: access.projectId,
		actorUserId,
		role: access.role,
	};
	if (access.app.mutation_seq !== manifest.documentRevision) return changed();
	const connection = await getHqCredentials(actorUserId, target.domain);
	if (!connection.ok || connection.creds.server !== target.server)
		throw new ApiError(
			"Connect to this CommCare HQ project space before installing lookup data.",
			403,
		);
	const grantBinding = await withAppTx((tx) =>
		authorizeAssignmentExport(
			tx,
			scope,
			grant,
			target,
			"publish",
			connection.connectionDigest,
		),
	);
	const authorization = await checkHqLookupJsonWrite(
		connection.creds,
		target.domain,
	);
	if (authorization !== "confirmed")
		throw new ApiError(
			lookupJsonWritePermissionFailure(authorization, target.domain).message,
			authorization === "denied" ? 403 : 409,
		);

	const checkRevision = async (tx: Transaction<AppDatabase>) => {
		const current = await resolveAppScopeInTransaction(
			tx,
			scope.appId,
			actorUserId,
			"edit",
		);
		const stored = await sql<{
			revision: string;
		}>`SELECT revision::text FROM lookup_project_state WHERE project_id=${scope.projectId} FOR SHARE`.execute(
			tx,
		);
		if (
			current.projectId !== scope.projectId ||
			current.baseSeq !== manifest.documentRevision ||
			(stored.rows[0]?.revision ?? "0") !== manifest.dataRevision
		)
			return changed();
	};
	const requireOperation = (tx?: Transaction<AppDatabase>) =>
		tx ? checkRevision(tx) : withAppTx(checkRevision);
	await requireOperation();
	const prepared = await prepareExportBoundary({
		mode: "hq-json",
		manualLookupInstaller: true,
		access: scope,
		doc: hydratePersistedBlueprint(access.app.blueprint as PersistableDoc),
		compiledAtSeq: manifest.documentRevision,
		attachmentTarget: null,
		streamMedia: true,
		archiveActor: () => ({
			appId: scope.appId,
			grant,
			recheck: requireOperation,
		}),
	});
	if (!prepared.ok) return changed();
	if (
		prepared.prepared.lookupSnapshot.projectRevision !== manifest.dataRevision
	)
		return changed();
	const downloadTables = tablesToInstall(prepared.prepared);
	const digest =
		manifest.version === 1
			? await originalInstallationPlanDigest(
					downloadTables,
					prepared.prepared.pagedJsonRows,
				)
			: installationPlanDigest(downloadTables);
	if (digest !== manifest.digest) return changed();
	if (!downloadTables.length) return changed();
	const current = await readDeployment(scope, target);
	const expectedEndings = current?.deployment.endings ?? 0;

	// Review all target definitions before the first write. Row-level drift
	// and unresolved writes are handled by the same journal as direct publish.
	const remote = await listHqLookupTables(connection.creds, target.domain);
	if ("success" in remote)
		throw new ApiError(
			"CommCare HQ did not confirm the destination lookup tables.",
			409,
		);
	const db = await getAppDb();
	const tables: LookupJsonPushPlan["tables"][number][] = [];
	const authorizeSend = () =>
		withAppTx(async (tx) => {
			await checkRevision(tx);
			if (
				(await authorizeAssignmentExport(
					tx,
					scope,
					grant,
					target,
					"publish",
					connection.connectionDigest,
				)) !== grantBinding
			)
				return changed();
		});
	for (const table of downloadTables) {
		const destination = await readLookupJsonDestination(db, {
			projectId: scope.projectId,
			...target,
			tableId: table.tableId,
		});
		const { ledger, open, retainedPolicy } = destination;
		const held = remote.find((item) => item.tag === table.tag);
		const sameTag = ledger?.tag === table.tag;
		const standing =
			sameTag && held
				? await checkLookupJsonDefinitionForWrite(
						connection.creds,
						target.domain,
						held,
						destination,
						table.definition,
					)
				: undefined;
		if (standing === "unavailable")
			throw new ApiError(
				`Nova needs a connection that can read the current worker fixture for “${table.name}”.`,
				409,
			);
		if (
			(sameTag && standing !== "ready") ||
			(!sameTag &&
				held &&
				!(open?.kind === "create-table" && open.tag === table.tag))
		)
			throw new ApiError(
				`CommCare HQ already holds “${table.name}” differently. You can review the table in that project space.`,
				409,
			);
		const retainedOwnerDigest =
			retainedPolicy &&
			(await withAppTx(
				async (tx) => {
					const digest = await retainedLookupOwnerDigest(
						tx,
						scope.projectId,
						table.tableId,
						target,
					);
					return (await verifyRetainedOwnerEdges(
						tx,
						scope.projectId,
						table.tableId,
						target,
						retainedPolicy,
						digest,
						retainedPolicy.global,
					))
						? digest
						: undefined;
				},
				{ isolationLevel: "repeatable read" },
			));
		if (retainedPolicy) {
			if (
				!ledger ||
				!held ||
				held.id !== ledger.remoteTableId ||
				retainedPolicy.indexedDeclarations.length > 0 ||
				(!retainedPolicy.global && !retainedPolicy.assignmentEvidence) ||
				!retainedOwnerDigest
			)
				return changed();
			const restore = {
				binding: assignedLookupRevisionBinding(held),
				authorizeSend,
				work: workbookWorkerRestoreBudget,
			};
			const full = await readLookupOwnershipRevision(
				connection.creds,
				target.domain,
				held,
				restore,
			);
			if ("success" in full || full.indexedFieldSequence.length > 0)
				return changed();
			if (!retainedPolicy.global && !retainedPolicy.needsRestoreVerification) {
				let standing =
					retainedPolicy.ownershipCursor &&
					(await readLookupOwnershipRevision(
						connection.creds,
						target.domain,
						held,
						{
							...restore,
							since: retainedPolicy.ownershipCursor,
						},
					));
				if (!standing || "success" in standing || standing.changed) {
					const definition = prepared.prepared.lookupSnapshot.definitions.find(
						({ id }) => id === table.tableId,
					);
					const ownerDigest = await withAppTx((tx) =>
						retainedWorkbookAssignmentDigest(
							tx,
							scope.projectId,
							table.tableId,
							target,
							ledger.rows,
							retainedPolicy,
						),
					);
					const reviewed =
						ownerDigest &&
						definition?.rowsRevision !== undefined &&
						(await reviewedAssignedLookupCursor(
							{
								projectId: scope.projectId,
								actorId: actorUserId,
								role: scope.role,
							},
							table.tableId,
							{ ...target, remoteId: held.id, tag: held.tag },
							connection.connectionDigest,
							{
								definitionRevision: definition.definitionRevision,
								rowsRevision: definition.rowsRevision,
							},
							ownerDigest,
						));
					if (reviewed)
						standing = await readLookupOwnershipRevision(
							connection.creds,
							target.domain,
							held,
							{ ...restore, since: reviewed },
						);
				}
				if (!standing || "success" in standing || standing.changed)
					throw new ApiError(
						"You can review the current row assignments in Project data before installing this table.",
						409,
					);
			}
		}
		const origin = prepared.prepared.lookupSnapshot.definitions.find(
			({ id }) => id === table.tableId,
		)?.hq;
		const adoption =
			origin?.server === target.server &&
			origin.domain === target.domain &&
			origin.remoteId === ledger?.remoteTableId &&
			origin.takenOverBy &&
			origin.takenOverAt
				? {
						remoteId: origin.remoteId,
						by: origin.takenOverBy,
						at: origin.takenOverAt,
					}
				: undefined;
		tables.push(
			retainedPolicy
				? {
						...table,
						adoption,
						retainedPolicy,
						retainedOwnerDigest,
						desiredGlobal: true,
					}
				: table,
		);
	}

	const confirmation = canonicalJsonDigest([
		manifest,
		target,
		expectedEndings,
		grantBinding,
		connection.connectionDigest,
		tables.map(({ retainedOwnerDigest }) => retainedOwnerDigest ?? null),
	]);
	if (input.confirm === undefined)
		return {
			status: "review" as const,
			confirmation,
			target,
			tables: tables.map(({ name, tag, rows }) => ({
				name,
				tag,
				rows: rows.length,
			})),
		};
	if (input.confirm !== confirmation) return changed();
	const intents = new Map<string, WorkbookTableIntent>();
	for (const table of prepared.prepared.lookupSnapshot.definitions) {
		if (!tables.some(({ tableId }) => table.id === tableId)) continue;
		if (table.rowsRevision === undefined) return changed();
		intents.set(table.id, {
			tag: table.tag,
			definitionRevision: table.definitionRevision,
			rowsRevision: table.rowsRevision,
			isGlobal: true,
			retainedOwnerDigest: tables.find(({ tableId }) => tableId === table.id)
				?.retainedOwnerDigest,
		});
	}
	if (intents.size !== tables.length) return changed();
	const lookupContinuation = input.lookupContinuation ?? crypto.randomUUID();
	const result = await pushLookupTablesJson(
		{ ...scope, requireOperation },
		target,
		connection.creds,
		target.domain,
		{
			authority: {
				grant,
				grantBinding,
				connectionDigest: connection.connectionDigest,
				tables: intents,
			},
			tables,
		},
		false,
		{ expectedEndings },
		undefined,
		[],
		{ manualInstall: true, continuation: lookupContinuation },
	);
	if (result.failure) {
		if (
			result.failure.code === "hq_lookup_publish_checkpoint" ||
			result.failure.code === "hq_lookup_coordination_needed"
		)
			return {
				status: "checkpoint" as const,
				message: result.failure.message,
				lookupContinuation,
			};
		return { status: "stopped" as const, message: result.failure.message };
	}
	await withAppTx(async (tx) => {
		await checkRevision(tx);
		if (
			(await authorizeAssignmentExport(
				tx,
				scope,
				grant,
				target,
				"publish",
				connection.connectionDigest,
			)) !== grantBinding
		)
			return changed();
	});
	return { status: "complete" as const, tables: result.mapped.length };
}
