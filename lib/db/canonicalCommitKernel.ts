/**
 * The canonical commit kernel — the ONE transactional service behind every
 * guarded Blueprint write.
 *
 * `commitCanonicalBatch` is the read-evaluate-write every interactive mutation
 * path (chat, MCP, auto-save) shares, promoted out of `apps.ts` so that
 * server-owned callers can compose transaction hooks without going through the
 * public wrapper. The public entry points remain `apps.ts::commitGuardedBatch`
 * (ordinary callers) and `applyBlueprintChange` (case-schema-coupled batches);
 * both delegate here. Nothing outside `lib/db` and the server-owned commit
 * hosts may import this module directly.
 *
 * The kernel owns, in one app-locked transaction: the app-row lock, the
 * `(app_id, batch_id)` dedup latch, the expected-Project check, fresh Project
 * membership reauthorization, the exact chat-holder compare, strict fresh
 * app/entity assembly, the organization-revision fence, stale-target
 * rejection, one candidate preparation on the fresh doc, the held-placement
 * rule over the fresh and candidate docs (`placementAuthority.ts`, reading the
 * recordings it needs under the app lock), lookup target union
 * locks + fresh lookup verdict, the absolute whole-document gate, exact media
 * reference admission, organization cross-store commit integrity, the
 * `beforeWrite` hook seam (case-store Phase A and future server-owned
 * sidecars), entity diff + app scalar/sequence update + exact reference
 * edges, one admitted `app_changes` row, and the transactional NOTIFY.
 *
 * The hook seam (`CanonicalCommitTransactionHooks`) is deliberately narrow and
 * server-owned: hooks run inside the same retryable transaction and must be
 * deterministic, idempotent, and free of network/object-store effects. They
 * cannot alter the candidate Blueprint or bypass the gate. (Typed sidecar
 * variants such as the design change-set receipt extend this seam.)
 *
 * This module also owns the shared transaction plumbing every locked app
 * protocol composes: the strict persisted-app admission (`loadAppInTransaction`
 * / `loadStrictAppSnapshotFromRowInTransaction`), the app-row lock, the exact
 * media-reference projection, the authoritative lookup context, and the
 * membership/Project assertions. `apps.ts` imports these rather than the
 * reverse, so the dependency arrow points one way: apps → kernel.
 */

import { type Selectable, sql, type Transaction } from "kysely";
import { greatestFoldBaselineSeq } from "@/lib/agent/change-set/baseLoader";
import { type AppCapability, roleAllowsApp } from "@/lib/auth/projectRoles";
import {
	buildCaseTypeMap,
	CasePropertyHasSavedValuesError,
	type MigrationReport,
	removalRetiresCaseProperty,
	withSchemaContext,
} from "@/lib/case-store";
import { unusedCasePropertyError } from "@/lib/doc/unusedCaseProperty";
import { isBuiltinIconRef } from "@/lib/domain/builtinIcons";
import { readLookupDefinitionsInTransaction } from "@/lib/lookup/definitionSnapshot";
import { applyOrganizationCommitIntegrity } from "@/lib/organization/commitIntegrity";
import { parseOrganizationRevision } from "@/lib/organization/schema";
import type { OrganizationRevision } from "@/lib/organization/types";
import {
	nextPersistedSequence,
	safePersistedSequence,
} from "@/lib/utils/persistedSequence";
import type { CasePropertyRenamePlan } from "../doc/casePropertyRenames";
import {
	describeCommitFindings,
	evaluatePreparedMutationCandidate,
	mutationCommitVerdict,
	prepareMutationCandidate,
} from "../doc/commitVerdicts";
import {
	hydratePersistedBlueprint,
	toPersistableDoc,
} from "../doc/fieldParent";
import {
	extractLookupReferenceTargets,
	type LookupReferenceTargetSet,
	type LookupValidationContext,
	unionLookupReferenceTargetSets,
} from "../doc/lookupReferences";
import {
	type AdmittedMutationBatch,
	encodeAdmittedMutationEnvelope,
} from "../doc/mutationAdmission";
import { appliedBatch } from "../doc/mutations";
import { NO_RECORDED_HOLDS } from "../doc/placementHolds";
import type { Mutation } from "../doc/types";
import type {
	BlueprintDoc,
	BlueprintDocShape,
	CaseProperty,
	PersistableDoc,
	PersistedBlueprint,
} from "../domain/blueprint";
import { walkAuthoredAssetRefs } from "../domain/mediaRefs";
import { asMediaAssetId } from "../domain/multimedia";
import { declaredPlatforms } from "../domain/platforms";
import { settledEditOf } from "../domain/settled";
import {
	describeUnplayableReferences,
	unplayableReferences,
} from "../media/platformPlayback";
import { diffBlueprints, entityRowStatements } from "./blueprintRows";
import {
	type CanonicalCommitSidecar,
	executeCanonicalCommitSidecars,
} from "./canonicalCommitSidecars";
import {
	AppHeadMovedError,
	AppProjectChangedError,
	appChangeFingerprintMatches,
	BlueprintCommitRejectedError,
	CommitReauthError,
	MutationBatchIdCollisionError,
	RunHolderLostError,
} from "./commitGuard";
import { leaseView, rowReservation, rowRunLock } from "./leaseView";
import {
	LookupReferenceWriteError,
	lockLookupTablesForReferenceWrite,
	replaceLookupReferenceEdges,
} from "./lookupReferenceEdges";
import {
	deleteMediaReferenceEdges,
	insertMediaReferenceEdges,
	lockAndValidateMediaReferences,
	MediaReferenceProjectionError,
	type MediaReferenceRequirement,
} from "./mediaAssets";
import type { MigrationOutcome } from "./migrationOutcome";
import { openingMarksRecorded } from "./openingDayRecords";
import {
	assemblePersistedBlueprintJsonText,
	type PersistedEntityRowText,
	parsePersistedMutationBatchText,
} from "./persistedJson";
import {
	type AppDatabase,
	type AppsTable,
	notifyAppStream,
	withAppTx,
} from "./pg";
import {
	placementChangeRefusal,
	placementChangesToJustify,
} from "./placementAuthority";
import { readRecordedPlacementHolds } from "./placementRecords";
import { projectRoleForInTransaction } from "./projectMembership";
import {
	type ExactRunHolderIdentity,
	exactRunHolderMatches,
	expectedRunHolderPredicate,
	updatedExactlyOne,
} from "./runHolderWrites";
import { editLeaseDeadlineMs, runLeaseState } from "./runLiveness";
import {
	type AppDoc,
	type BlueprintMutationAppChangeKind,
	type EditorAppChangeKind,
	parsePersistedAppLifecycleStatus,
} from "./types";
import { hasUnfinishedMaterializedDesignInTransaction } from "./unfinishedMaterializedDesign";

// ── Holder capability ──────────────────────────────────────────────

/**
 * Exact holder authority carried only by a chat Solutions Architect run.
 *
 * `runId` on a committed batch is attribution: MCP also stamps one, but an MCP
 * call does not own the app's chat build/edit lease. This separate capability
 * is what authorizes a chat run to keep mutating after its claim. The literal
 * source tag prevents a plain attribution object from being passed by accident.
 */
export interface ChatRunHolderCapability extends ExactRunHolderIdentity {
	readonly source: "chat";
}

// ── Row projections ────────────────────────────────────────────────

type AppRow = Selectable<AppsTable>;

export type PersistedBlueprintAppRow = Omit<
	AppRow,
	"case_types" | "localization" | "app_settings"
> & {
	readonly case_types_text: string | null;
	readonly localization_text: string | null;
	readonly app_settings_text: string | null;
};

/**
 * Complete app-row projection for Blueprint readers. Blueprint JSONB roots
 * are deliberately absent: selecting one even beside its `::text` projection
 * would let pg eagerly parse and numerically alias the discarded value.
 */
export const PERSISTED_BLUEPRINT_APP_COLUMNS = [
	"id",
	"owner",
	"project_id",
	"app_name",
	"app_name_lower",
	"connect_roles",
	"logo",
	"module_count",
	"form_count",
	"mutation_seq",
	"status",
	"awaiting_input",
	"error_type",
	"deleted_at",
	"recoverable_until",
	"run_id",
	"res_period",
	"res_reserved",
	"res_settled",
	"res_user_id",
	"res_run_id",
	"lock_run_id",
	"lock_actor_user_id",
	"lock_expire_at",
	"run_holder_nonce",
	"created_at",
	"updated_at",
] as const satisfies readonly (keyof AppsTable)[];

/** Project one already-admitted persisted blueprint into the full app record. */
export function rowToAppDoc(
	row: PersistedBlueprintAppRow,
	blueprint: PersistableDoc,
): AppDoc {
	return {
		owner: row.owner,
		project_id: row.project_id,
		app_name: row.app_name,
		blueprint,
		mutation_seq: safePersistedSequence(
			row.mutation_seq,
			`apps.mutation_seq for app ${row.id}`,
		),
		connect_roles: blueprint.connectRoles,
		module_count: row.module_count,
		form_count: row.form_count,
		status: parsePersistedAppLifecycleStatus(row.status),
		...(row.awaiting_input && { awaiting_input: true }),
		error_type: row.error_type,
		deleted_at: row.deleted_at?.toISOString() ?? null,
		recoverable_until: row.recoverable_until?.toISOString() ?? null,
		run_id: row.run_id,
		run_holder_nonce: row.run_holder_nonce,
		...(rowReservation(row) && { reservation: rowReservation(row) }),
		...(rowRunLock(row) && { run_lock: rowRunLock(row) }),
		created_at: row.created_at,
		updated_at: row.updated_at,
	};
}

/** Lock an app row for the duration of the transaction — the per-app
 *  serialization point every run-lifecycle/commit transaction takes first. */
export async function lockAppRow(
	tx: Transaction<AppDatabase>,
	appId: string,
): Promise<PersistedBlueprintAppRow | undefined> {
	return (await tx
		.selectFrom("apps")
		.select(PERSISTED_BLUEPRINT_APP_COLUMNS)
		.select(
			sql<string | null>`${sql.ref("apps.case_types")}::text`.as(
				"case_types_text",
			),
		)
		.select(
			sql<string | null>`${sql.ref("apps.localization")}::text`.as(
				"localization_text",
			),
		)
		.select(
			sql<string | null>`${sql.ref("apps.app_settings")}::text`.as(
				"app_settings_text",
			),
		)
		.where("id", "=", appId)
		.forUpdate()
		.executeTakeFirst()) as PersistedBlueprintAppRow | undefined;
}

async function loadEntities(
	tx: Transaction<AppDatabase>,
	appId: string,
): Promise<PersistedEntityRowText[]> {
	const rows = await tx
		.selectFrom("blueprint_entities")
		.select(["uuid", "kind", "parent_uuid", "ordinal"])
		.select(
			sql<string>`${sql.ref("blueprint_entities.data")}::text`.as("data_text"),
		)
		.where("app_id", "=", appId)
		.execute();
	return rows as PersistedEntityRowText[];
}

type StrictAppLoadAfterRootReadHook = (appId: string) => void | Promise<void>;
let strictAppLoadAfterRootReadHook: StrictAppLoadAfterRootReadHook | null =
	null;

/**
 * Deterministic concurrency seam for the torn-read regression. Production
 * never installs this hook; it runs while the app row's share/update lock is
 * held and before entity rows are read.
 */
export function __setStrictAppLoadAfterRootReadHookForTests(
	hook: StrictAppLoadAfterRootReadHook | null,
): void {
	strictAppLoadAfterRootReadHook = hook;
}

export interface StrictAppSnapshot {
	readonly app: AppDoc;
	readonly doc: BlueprintDoc;
	readonly lookupContext: LookupValidationContext;
}

export interface SchemaAdmittedAppSnapshot {
	readonly app: AppDoc;
	readonly doc: BlueprintDoc;
}

/**
 * Parse and hydrate the exact persisted Blueprint without applying today's
 * absolute commit gate.
 *
 * This is the deliberately narrow source-side seam for a named system repair:
 * a newly strengthened gate can expose historical state that ordinary readers
 * correctly refuse, but the repair still needs a strictly schema-admitted
 * document from which to derive deterministic mutations. The repair writer
 * evaluates the requested post-state through the full current gate before it
 * can commit. Never use this as a serving/read projection.
 */
export async function loadSchemaAdmittedAppSnapshotFromRowInTransaction(
	tx: Transaction<AppDatabase>,
	row: PersistedBlueprintAppRow,
): Promise<SchemaAdmittedAppSnapshot> {
	await strictAppLoadAfterRootReadHook?.(row.id);
	const entities = await loadEntities(tx, row.id);
	const persisted = assemblePersistedBlueprintJsonText(
		row.id,
		{
			app_name: row.app_name,
			connect_roles: row.connect_roles,
			case_types_text: row.case_types_text,
			localization_text: row.localization_text,
			app_settings_text: row.app_settings_text,
			logo: row.logo,
		},
		entities,
	);
	const doc = hydratePersistedBlueprint(persisted);
	return {
		app: rowToAppDoc(row, toPersistableDoc(doc)),
		doc,
	};
}

/**
 * The one current persisted-app admission owner.
 *
 * The caller has already read the app row under either its share lock or one
 * repeatable-read snapshot on `tx`. From there this
 * function reads every Blueprint JSONB carrier as exact `::text`, performs
 * strict schema assembly and hydration, reads the referenced Project lookup
 * definitions on the same transaction, and applies the absolute whole-document
 * gate before returning any current state.
 */
export async function loadStrictAppSnapshotFromRowInTransaction(
	tx: Transaction<AppDatabase>,
	row: PersistedBlueprintAppRow,
): Promise<StrictAppSnapshot> {
	const source = await loadSchemaAdmittedAppSnapshotFromRowInTransaction(
		tx,
		row,
	);
	const doc = source.doc;
	const targets = extractLookupReferenceTargets(doc);
	const definitionSnapshot = await readLookupDefinitionsInTransaction(
		tx,
		row.project_id,
		targets.tableIds,
	);
	const lookupContext: LookupValidationContext = {
		kind: "available",
		...definitionSnapshot,
	};
	const verdict = mutationCommitVerdict(doc, [], lookupContext);
	if (!verdict.ok) {
		const codes = [...new Set(verdict.findings.map((finding) => finding.code))]
			.sort()
			.join(",");
		throw new Error(
			`Persisted app ${row.id} fails the absolute commit gate (${codes}).`,
		);
	}
	return {
		app: rowToAppDoc(row, toPersistableDoc(verdict.nextDoc)),
		doc: verdict.nextDoc,
		lookupContext,
	};
}

/**
 * Load one complete app snapshot on an existing app-state transaction.
 *
 * The `FOR SHARE` app-row lock is the snapshot boundary: every authoritative
 * blueprint writer locks this row before changing either its scalar columns or
 * `blueprint_entities`, so the row (including `mutation_seq`) and the assembled
 * blueprint cannot come from different commits. The lock is intentionally held
 * until the caller's surrounding transaction ends. This function performs no
 * authorization; user-facing readers pair it with the transaction-scoped
 * resolver in `appAccess.ts`.
 */
export async function loadAppInTransaction(
	tx: Transaction<AppDatabase>,
	appId: string,
): Promise<AppDoc | null> {
	return readStableApp(tx, appId, "shared-lock");
}

/** The caller owns a REPEATABLE READ snapshot. PostgreSQL already holds the
 * root row and entities at one revision for the duration of that snapshot. */
export function loadAppInRepeatableReadSnapshot(
	tx: Transaction<AppDatabase>,
	appId: string,
): Promise<AppDoc | null> {
	return readStableApp(tx, appId, "repeatable-read");
}

async function readStableApp(
	tx: Transaction<AppDatabase>,
	appId: string,
	consistency: "shared-lock" | "repeatable-read",
): Promise<AppDoc | null> {
	const source =
		consistency === "shared-lock"
			? tx.selectFrom("apps").forShare("apps")
			: tx.selectFrom("apps");
	const row = (await source
		.select(PERSISTED_BLUEPRINT_APP_COLUMNS)
		.select(
			sql<string | null>`${sql.ref("apps.case_types")}::text`.as(
				"case_types_text",
			),
		)
		.select(
			sql<string | null>`${sql.ref("apps.localization")}::text`.as(
				"localization_text",
			),
		)
		.select(
			sql<string | null>`${sql.ref("apps.app_settings")}::text`.as(
				"app_settings_text",
			),
		)
		.where("id", "=", appId)
		.executeTakeFirst()) as PersistedBlueprintAppRow | undefined;
	if (!row) return null;
	return (await loadStrictAppSnapshotFromRowInTransaction(tx, row)).app;
}

/** Extract denormalized list-display fields from a persistable doc. An app name
 *  is non-blank by construction, so `app_name_lower` is a plain lowering of the
 *  same name the list shows. */
export function denormalize(doc: PersistableDoc) {
	const formCount = doc.moduleOrder.reduce(
		(sum, modUuid) => sum + (doc.formOrder[modUuid]?.length ?? 0),
		0,
	);
	return {
		app_name: doc.appName,
		app_name_lower: doc.appName.toLowerCase(),
		connect_roles: doc.connectRoles,
		case_types: doc.caseTypes === null ? null : JSON.stringify(doc.caseTypes),
		localization:
			doc.localization === undefined ? null : JSON.stringify(doc.localization),
		app_settings: JSON.stringify(doc.appSettings),
		logo: doc.logo ?? null,
		module_count: doc.moduleOrder.length,
		form_count: formCount,
	};
}

// ── Media + lookup + membership admission ──────────────────────────

/**
 * Every authored reference of a document as a requirement of its row: the
 * slot's kind, and the platforms the app runs on, which the row's variant
 * must play on every one of (`lockAndValidateMediaReferences`).
 */
export function blueprintMediaRequirements(
	doc: BlueprintDoc | PersistableDoc,
): MediaReferenceRequirement[] {
	const platforms = declaredPlatforms(doc);
	return [...walkAuthoredAssetRefs(doc)]
		.filter((ref) => !isBuiltinIconRef(ref.assetId))
		.map((ref) => ({
			assetId: asMediaAssetId(ref.assetId),
			expectedKind: ref.slotKind,
			platforms,
		}));
}

/**
 * Rederive and replace one app's complete AUTHORED media projection —
 * Blueprint carriers only. Conversation attachments live in the separate
 * `thread_media_refs` projection, replaced by the thread writers under the
 * same target lock discipline; the two halves never overwrite each other.
 * The caller already owns the app `FOR UPDATE`; that is what keeps every
 * Blueprint carrier stable while this function reads the other rows.
 */
export async function replaceExactMediaReferencesForApp(
	tx: Transaction<AppDatabase>,
	args: {
		readonly appId: string;
		readonly projectId: string;
		readonly candidateDoc?: BlueprintDoc | PersistableDoc;
	},
): Promise<void> {
	let doc = args.candidateDoc;
	if (doc === undefined) {
		const stored = await loadAppInTransaction(tx, args.appId);
		if (stored === null || stored.project_id !== args.projectId) {
			throw new MediaReferenceProjectionError(
				"The app media projection could not be derived from its locked Project.",
			);
		}
		doc = hydratePersistedBlueprint(stored.blueprint);
	}
	const requirements = blueprintMediaRequirements(doc);
	const assetIds = await lockAndValidateMediaReferences(
		tx,
		args.projectId,
		requirements,
	);
	await deleteMediaReferenceEdges(tx, args.appId);
	await insertMediaReferenceEdges(tx, {
		appId: args.appId,
		projectId: args.projectId,
		assetIds,
	});
}

export async function admitExactMediaReferences(
	tx: Transaction<AppDatabase>,
	args: {
		readonly appId: string;
		readonly projectId: string;
		readonly candidateDoc: BlueprintDoc | PersistableDoc;
	},
): Promise<void> {
	try {
		await replaceExactMediaReferencesForApp(tx, args);
	} catch (error) {
		if (
			error instanceof MediaReferenceProjectionError &&
			error.reason === "platform-unplayable" &&
			error.formats !== undefined
		) {
			// Every carrier named, each with its format and the platform that
			// can't play it, on chat, MCP and the builder alike.
			throw new BlueprintCommitRejectedError(
				describeUnplayableReferences(
					unplayableReferences(
						args.candidateDoc,
						error.formats,
						declaredPlatforms(args.candidateDoc),
					),
				),
			);
		}
		if (error instanceof MediaReferenceProjectionError) {
			throw new BlueprintCommitRejectedError(
				"A media file used by this app is unavailable, outside this Project, not ready, or the wrong kind for its authored slot. Choose it again and retry.",
			);
		}
		throw error;
	}
}

/**
 * The document the batch's mutation at `index` is applied to: `fresh` with
 * the mutations before it. A property's removal changes no declaration of
 * another property, so where only removals come before it, that is `fresh`
 * itself. Only its case types are read.
 */
function documentBeforeRemoval(
	fresh: BlueprintDoc,
	mutations: readonly Mutation[],
	index: number,
): BlueprintDocShape {
	const before = mutations.slice(0, index);
	if (before.every((mutation) => mutation.kind === "removeCaseProperty"))
		return fresh;
	return appliedBatch(fresh, before).doc;
}

/**
 * `result`, the document the batch leaves, with each property the batch
 * removed declared again as it was declared when its removal found it.
 *
 * Whether a removed property is still used is asked of this document. It
 * holds every reader and writer the batch leaves, so a reader the same batch
 * drops, before or after the removal, does not count. And it counts a reader
 * the removal itself unmakes, as a tile grouping reads only a declared
 * property. A case type the batch leaves without is given nothing back.
 *
 * Each declaration is read before `result` is edited, so the document each
 * removal found is produced at the outermost level, never inside the edit.
 */
function resultWithRemovedPropertiesDeclared(
	fresh: BlueprintDoc,
	result: BlueprintDoc,
	mutations: readonly Mutation[],
): BlueprintDoc {
	const restored: {
		readonly caseType: string;
		readonly declared: CaseProperty;
	}[] = [];
	for (const [index, mutation] of mutations.entries()) {
		if (mutation.kind !== "removeCaseProperty") continue;
		const left = result.caseTypes?.find(
			(caseType) => caseType.name === mutation.caseType,
		);
		if (
			left === undefined ||
			left.properties.some((property) => property.name === mutation.property) ||
			restored.some(
				({ caseType, declared }) =>
					caseType === mutation.caseType && declared.name === mutation.property,
			)
		)
			continue;
		const declared = documentBeforeRemoval(fresh, mutations, index)
			.caseTypes?.find((caseType) => caseType.name === mutation.caseType)
			?.properties.find((property) => property.name === mutation.property);
		if (declared !== undefined)
			restored.push({ caseType: mutation.caseType, declared });
	}
	if (restored.length === 0) return result;
	return settledEditOf(result, (draft) => {
		for (const { caseType, declared } of restored)
			draft.caseTypes
				?.find((left) => left.name === caseType)
				?.properties.push(declared);
	});
}

export function hasLookupReferenceTargets(
	targets: LookupReferenceTargetSet,
): boolean {
	return targets.tableIds.length > 0 || targets.columnTargets.length > 0;
}

/**
 * Freeze the exact tables one candidate pair can reference, then read the
 * rows-free definitions against that same transaction snapshot.
 */
export async function lookupContextForAuthoritativeWrite(
	tx: Transaction<AppDatabase>,
	projectId: string,
	targets: LookupReferenceTargetSet,
): Promise<LookupValidationContext> {
	try {
		await lockLookupTablesForReferenceWrite(tx, projectId, targets.tableIds);
	} catch (error) {
		if (
			error instanceof LookupReferenceWriteError &&
			error.code === "unavailable"
		) {
			throw new BlueprintCommitRejectedError(
				"One or more lookup tables used by this app are no longer available in its Project. Remove or replace those references, then try again.",
			);
		}
		throw error;
	}
	const snapshot = await readLookupDefinitionsInTransaction(
		tx,
		projectId,
		targets.tableIds,
	);
	return { kind: "available", ...snapshot };
}

/** Lock and authorize one existing Better Auth membership on this app tx. */
export async function assertProjectCapabilityInTransaction(
	tx: Transaction<AppDatabase>,
	actorUserId: string,
	projectId: string,
	capability: AppCapability,
	message: string,
): Promise<void> {
	const role = await projectRoleForInTransaction(tx, actorUserId, projectId);
	if (role === null || !roleAllowsApp(role, capability)) {
		throw new CommitReauthError(message);
	}
}

/**
 * Authorize an actor against the Project carried by the freshly locked app
 * row, locking the actor's exact membership row before the caller makes any
 * write-side decision.
 */
export async function assertAppCapabilityInTransaction(
	tx: Transaction<AppDatabase>,
	app: Pick<Selectable<AppsTable>, "owner" | "project_id">,
	actorUserId: string,
	capability: AppCapability,
	message: string,
): Promise<void> {
	await assertProjectCapabilityInTransaction(
		tx,
		actorUserId,
		app.project_id,
		capability,
		message,
	);
}

/** Reject a writer whose admitted Project snapshot no longer matches the app. */
export function assertExpectedAppProject(
	app: Pick<Selectable<AppsTable>, "project_id">,
	expectedProjectId: string,
): void {
	if (app.project_id !== expectedProjectId) {
		throw new AppProjectChangedError();
	}
}

// ── Committed-batch write tail ─────────────────────────────────────

export async function writeBlueprintEntityDiff(
	tx: Transaction<AppDatabase>,
	args: {
		readonly appId: string;
		readonly prevDoc: PersistableDoc;
		readonly committedDoc: PersistedBlueprint;
	},
): Promise<void> {
	const { upserts, deletedUuids } = diffBlueprints(
		args.prevDoc,
		args.committedDoc,
	);
	for (const statement of entityRowStatements(deletedUuids)) {
		await tx
			.deleteFrom("blueprint_entities")
			.where("app_id", "=", args.appId)
			.where("uuid", "in", statement)
			.execute();
	}
	for (const statement of entityRowStatements(upserts)) {
		await tx
			.insertInto("blueprint_entities")
			.values(
				statement.map((r) => ({
					app_id: args.appId,
					uuid: r.uuid,
					kind: r.kind,
					parent_uuid: r.parent_uuid,
					ordinal: r.ordinal,
					data: JSON.stringify(r.data),
				})),
			)
			.onConflict((oc) =>
				oc.columns(["app_id", "uuid"]).doUpdateSet({
					kind: (eb) => eb.ref("excluded.kind"),
					parent_uuid: (eb) => eb.ref("excluded.parent_uuid"),
					ordinal: (eb) => eb.ref("excluded.ordinal"),
					data: (eb) => eb.ref("excluded.data"),
				}),
			)
			.execute();
	}
}

/**
 * The one committed-batch write — the shared tail of every guarded commit.
 * On the caller's transaction (which holds the app row lock): write the
 * entity-row DIFF (only what changed), stamp the scalars + denormalized
 * summary + `mutation_seq` at the caller's LITERAL `seq`, append the
 * PERMANENT `app_changes` entry (whose `UNIQUE (app_id, batch_id)` is
 * the idempotency latch), and poke the stream channel — the NOTIFY delivers
 * on commit, after the rows are visible.
 */
export async function writeCommittedBatch(
	tx: Transaction<AppDatabase>,
	args: {
		appId: string;
		seq: number;
		batchId: string;
		runId?: string;
		prevDoc: PersistableDoc;
		committedDoc: PersistedBlueprint;
		mutations: AdmittedMutationBatch;
		actorUserId: string;
		kind: BlueprintMutationAppChangeKind;
		/** Exact chat holder authority. The conditional app-row write is the final
		 * SQL compare-and-set after every entity/reference preparation step. */
		expectedHolder?: ExactRunHolderIdentity;
		extraAppFields?: Partial<{ lock_expire_at: Date }>;
	},
): Promise<void> {
	await writeBlueprintEntityDiff(tx, args);
	await tx
		.insertInto("app_changes")
		.values({
			app_id: args.appId,
			seq: args.seq,
			batch_id: args.batchId,
			run_id: args.runId ?? null,
			actor_id: args.actorUserId,
			kind: args.kind,
			mutations: encodeAdmittedMutationEnvelope(args.mutations).json,
			from_project_id: null,
			to_project_id: null,
		})
		.execute();
	let appUpdate = tx
		.updateTable("apps")
		.set({
			...denormalize(args.committedDoc),
			mutation_seq: args.seq,
			updated_at: new Date(),
			...(args.runId !== undefined && { run_id: args.runId }),
			...args.extraAppFields,
		})
		.where("id", "=", args.appId);
	if (args.expectedHolder !== undefined) {
		appUpdate = appUpdate.where(
			expectedRunHolderPredicate(args.expectedHolder),
		);
	}
	const appUpdateResult = await appUpdate.executeTakeFirst();
	if (!updatedExactlyOne(appUpdateResult)) {
		if (args.expectedHolder !== undefined) {
			throw new RunHolderLostError("superseded");
		}
		throw new Error(
			`[writeCommittedBatch] app row missing for appId=${args.appId}`,
		);
	}
	await notifyAppStream(tx, args.appId, args.seq);
}

// ── The kernel entry ───────────────────────────────────────────────

/** Every field of a {@link CanonicalCommitRequest} but its kind. */
interface CanonicalCommitBase {
	readonly appId: string;
	/** Client-minted idempotency key; a re-commit of the same id is a no-op. */
	readonly batchId: string;
	/** The SA run that produced the batch (chat/mcp); absent for an autosave. */
	readonly runId?: string;
	/**
	 * Exact chat lease authority, distinct from the attribution `runId` above.
	 * GenerationContext supplies it; MCP deliberately never does.
	 */
	readonly chatRunHolder?: ChatRunHolderCapability;
	readonly mutations: AdmittedMutationBatch;
	/** The acting user — reauth + attribution key, never the tenant. */
	readonly actorUserId: string;
	/**
	 * Project captured with the caller's admitted blueprint/scope snapshot. A
	 * move before this commit rejects so stale work reloads instead of silently
	 * crossing tenant scope. This is only a scope expectation: fresh
	 * authorization below always runs transactionally.
	 */
	readonly expectedProjectId: string;
	/**
	 * Optional read-set fence for a tool result derived from organization rows.
	 * Checked after the app lock and before a fresh write; dedup replays return
	 * their prior success regardless of later organization changes.
	 */
	readonly expectedOrganizationRevision?: OrganizationRevision;
}

/**
 * Arguments for {@link commitCanonicalBatch}: an editor's own batch; the
 * placements a publish records, which commit only while the app's head is
 * still the `expectedHeadSeq` the publish emitted from; or the changes made
 * in CommCare HQ a member chose to bring in, which commit only at the head
 * their plan was computed at.
 */
export type CanonicalCommitRequest =
	| (CanonicalCommitBase & {
			readonly kind: EditorAppChangeKind;
			readonly expectedHeadSeq?: never;
	  })
	| (CanonicalCommitBase & {
			readonly kind: "publish-placement";
			readonly expectedHeadSeq: number;
	  })
	| (CanonicalCommitBase & {
			readonly kind: "hq-changes";
			/** The head the plan was computed at. */
			readonly expectedHeadSeq: number;
	  });

/** Outcome of {@link commitCanonicalBatch}. */
export interface CanonicalCommitReceipt {
	readonly migration?: MigrationOutcome;
	readonly seq: number;
	/** The committed doc, hydrated (`fieldParent` rebuilt). */
	readonly committedDoc: BlueprintDoc;
	/** True when the `batchId` was already committed (nothing written). */
	readonly deduped: boolean;
}

export interface GuardedBatchBeforeWriteContext {
	readonly tx: Transaction<AppDatabase>;
	readonly freshDoc: BlueprintDoc;
	readonly nextDoc: BlueprintDoc;
	readonly seq: number;
	readonly casePropertyRenamePlan?: CasePropertyRenamePlan;
	/** Schema Phase A already performed by mandatory removal admission. */
	readonly materializedSchemaReports?: ReadonlyMap<string, MigrationReport>;
}

export interface CanonicalCommitTransactionHooks {
	/**
	 * Infrastructure composition seam after fresh locked admission and before
	 * Blueprint/event persistence. Explicit case-property rename uses it to put
	 * row/schema Phase A in the same app-locked transaction. Hooks run inside
	 * the retryable transaction: they must be deterministic, idempotent, and
	 * free of network/object-store effects, and they cannot alter the candidate
	 * Blueprint or bypass the gate. Server-owned callers only.
	 */
	readonly beforeWrite?: (
		context: GuardedBatchBeforeWriteContext,
	) => Promise<void> | Promise<MigrationOutcome | undefined>;
	/**
	 * Project data an `hq-changes` batch newly reads (the lookup tables a
	 * bring-in of changes made in CommCare HQ creates, refreshes or adopts),
	 * written in the commit's own transaction: after the app row, the head
	 * test, the Project and membership checks and the dedup return, and
	 * immediately before the lookup context the gate reads, so the gate and
	 * the edges read what it wrote, and the writes commit with the batch or
	 * not at all. The twin of genesis's `afterAppInsert`. Refused for every
	 * other kind; skipped on a dedup hit, since the first commit ran it. It
	 * must be deterministic and free of network effects: a retried
	 * transaction runs it again.
	 */
	readonly projectDataWrite?: (context: {
		readonly tx: Transaction<AppDatabase>;
		readonly projectId: string;
	}) => Promise<void>;
	/**
	 * Closed, typed SQL-only sidecars (`canonicalCommitSidecars.ts`) executed
	 * AFTER the committed-batch write tail, in the same transaction, with the
	 * kernel's authoritative sequence/batch id/candidate after the write tail,
	 * once a lost holder CAS has already aborted. The change-set commit's
	 * `open → committed` flip and receipt ride here. Skipped entirely on a
	 * dedup hit — the original commit ran them.
	 */
	readonly sidecars?: readonly CanonicalCommitSidecar[];
}

export interface CanonicalCommitKernelOptions
	extends CanonicalCommitTransactionHooks {
	/** Absolute executor deadline. The transaction wrapper installs the
	 * matching PostgreSQL transaction timeout so a canonical write cannot
	 * commit after the slice's wall-clock authority expires. */
	readonly deadlineAt?: number;
	/**
	 * Existing transaction used only by infrastructure probes that must exercise
	 * the exact guarded writer and then roll the surrounding transaction back.
	 * Ordinary callers always omit this and retain the retrying transaction plus
	 * same-transaction exact media projection below.
	 */
	readonly transaction?: Transaction<AppDatabase>;
}

/** Postgres unique-violation SQLSTATE — the dedup latch's concurrent-retry arm. */
export function isUniqueViolation(err: unknown): boolean {
	return (err as { code?: unknown })?.code === "23505";
}

/**
 * The unified guarded blueprint commit — the read-evaluate-write every
 * interactive mutation path (chat, MCP, auto-save) shares, and the one a
 * publish records its placements through. Synthetic repairs and the atomic
 * cross-Project move use the parallel locked protocols in `apps.ts`.
 *
 * One transaction: lock the app row (the per-app serialization point); lock +
 * reauthorize the actor's exact Project membership against the fresh row (a
 * concurrent MOVE rejects retryably), before anything is said about the app;
 * a `publish-placement` or `hq-changes` batch not yet committed whose expected
 * head is not the locked row's throws {@link AppHeadMovedError}, writing
 * nothing; a dedup hit on `(app_id, batch_id)` returns the recorded seq + the
 * current committed doc, writing nothing;
 * while an initial build owns the app, reject every caller that does not carry
 * that exact build-holder authority; when chat supplied holder authority,
 * compare its exact mode/run identity before evaluation and again on the final
 * app-row SQL update (MCP's attribution-only run id supplies no authority);
 * re-check media expectations against rows read `FOR SHARE` (a racing delete
 * blocks behind this commit); assemble + hydrate the fresh doc; reject a
 * batch targeting a concurrently-removed entity or one the re-run verdict
 * rejects; lock the union of prior/candidate lookup tables, evaluate against
 * their same-snapshot definitions, replace exact reference edges; advance
 * `mutation_seq` to a LITERAL `fresh + 1`; and {@link writeCommittedBatch}. A
 * concurrent retry of the same batch that
 * races past the dedup read is caught by the UNIQUE latch at insert and
 * converges on the deduped result.
 */
export async function commitCanonicalBatch(
	args: CanonicalCommitRequest,
	internalOptions: CanonicalCommitKernelOptions = {},
): Promise<CanonicalCommitReceipt> {
	const { appId, batchId, runId, mutations, actorUserId, kind } = args;
	if (
		(kind === "chat" &&
			(args.chatRunHolder?.source !== "chat" ||
				runId === undefined ||
				runId !== args.chatRunHolder?.runId)) ||
		(kind !== "chat" && args.chatRunHolder !== undefined)
	) {
		throw new Error(
			"[commitGuardedBatch] chat writes require matching chat holder authority; non-chat writes cannot supply it",
		);
	}
	if (internalOptions.projectDataWrite !== undefined && kind !== "hq-changes") {
		throw new Error(
			`[commitCanonicalBatch] only a bring-in of changes made in CommCare HQ writes Project data in its commit; this call asked for that under the kind ${kind}`,
		);
	}
	// A person chose the bring-in; no run made it, and the log refuses one.
	if (kind === "hq-changes" && runId !== undefined) {
		throw new Error(
			"[commitCanonicalBatch] an hq-changes batch is a member's choice and carries no run",
		);
	}

	const commitInTransaction = async (
		tx: Transaction<AppDatabase>,
	): Promise<CanonicalCommitReceipt> => {
		const fresh = await lockAppRow(tx, appId);
		if (!fresh) {
			throw new Error(
				`[commitGuardedBatch] app row missing for appId=${appId}`,
			);
		}
		// Reject a caller admitted against an older Project placement, or one
		// who no longer holds edit there, before anything is said about the
		// app: the batch latch and the head test below answer only a caller
		// this transaction has authorized under the app row. Explicit rename
		// Phase A shares this transaction, so no case/schema write can escape
		// before this fresh scope check.
		assertExpectedAppProject(fresh, args.expectedProjectId);
		await assertProjectCapabilityInTransaction(
			tx,
			actorUserId,
			fresh.project_id,
			"edit",
			"You no longer have edit access to this app's Project.",
		);
		// Idempotent replay of an already-committed batch — the latch read
		// happens under the app row lock, so it observes every prior commit.
		const latch = await tx
			.selectFrom("app_changes")
			.select(["seq", "actor_id", "kind", "run_id"])
			.select(
				sql<string>`${sql.ref("app_changes.mutations")}::text`.as(
					"mutations_text",
				),
			)
			.where("app_id", "=", appId)
			.where("batch_id", "=", batchId)
			.executeTakeFirst();
		if (latch !== undefined) {
			const latchSeq = safePersistedSequence(
				latch.seq,
				`app_changes.seq for app ${appId}`,
			);
			const horizon = await greatestFoldBaselineSeq(tx, appId);
			/* A batch committed behind a fold horizon is opaque history in an
			 * earlier dialect that no current parser reads, so its id still
			 * latches and a retry is compared by its attribution alone. */
			const matches =
				horizon !== null && latchSeq < horizon
					? latch.actor_id === actorUserId &&
						latch.kind === kind &&
						latch.run_id === (runId ?? null)
					: appChangeFingerprintMatches(
							{
								mutations: parsePersistedMutationBatchText(
									latch.mutations_text,
									`app_changes.mutations for app ${appId}, sequence ${latch.seq}`,
								),
								actorUserId: latch.actor_id,
								kind: latch.kind,
								runId: latch.run_id,
							},
							{ mutations, actorUserId, kind, runId },
						);
			if (!matches) throw new MutationBatchIdCollisionError();
		}
		// A publish records the placements it emitted from one head, and a
		// bring-in commits the plan computed at one head; at any other head
		// neither is what was derived or reviewed. A latch hit is that same
		// batch already committed at the head it expected, and answers it.
		if (
			(args.kind === "publish-placement" || args.kind === "hq-changes") &&
			latch === undefined
		) {
			const headSeq = safePersistedSequence(
				fresh.mutation_seq,
				`apps.mutation_seq for app ${appId}`,
			);
			if (headSeq !== args.expectedHeadSeq) {
				throw new AppHeadMovedError(args.expectedHeadSeq, headSeq);
			}
		}
		const lease = runLeaseState(leaseView(fresh));
		if (
			args.chatRunHolder !== undefined &&
			!exactRunHolderMatches(lease.holderIdentity, args.chatRunHolder)
		) {
			throw new RunHolderLostError(lease.present ? "superseded" : "released");
		}
		/* The accepted initial contract and plan stay frozen until authoritative
		 * completion, not merely until the live lease disappears. A failed partial
		 * build is still unfinished after `failApp` changes status to `error`.
		 * Chat construction commits carry the exact live holder; MCP/autosave do
		 * not. */
		if (
			args.chatRunHolder === undefined &&
			(lease.mode === "build" ||
				(await hasUnfinishedMaterializedDesignInTransaction(tx, appId)))
		) {
			throw new BlueprintCommitRejectedError(
				"This app's reviewed initial build has not finished. Wait for it to complete before editing the app.",
			);
		}
		if (mutations.length === 0) {
			throw new BlueprintCommitRejectedError(
				"This change did not contain any edits.",
			);
		}
		const freshSnapshot = await loadStrictAppSnapshotFromRowInTransaction(
			tx,
			fresh,
		);
		const freshPersistable = freshSnapshot.app.blueprint;
		if (latch) {
			return {
				seq: safePersistedSequence(
					latch.seq,
					`app_changes.seq for app ${appId}`,
				),
				committedDoc: freshSnapshot.doc,
				deduped: true,
			};
		}
		for (const sidecar of internalOptions.sidecars ?? []) {
			if (
				sidecar.kind === "commit-authoring-workspace" &&
				sidecar.baseSeq !== undefined &&
				sidecar.baseSeq !== null &&
				safePersistedSequence(fresh.mutation_seq, "app mutation sequence") !==
					sidecar.baseSeq
			)
				throw new BlueprintCommitRejectedError(
					"The saved app changed after this private work began. Discard and restart from the current app.",
				);
		}
		if (args.expectedOrganizationRevision !== undefined) {
			const organizationState = await tx
				.selectFrom("app_organization_state")
				.select("revision")
				.where("app_id", "=", appId)
				.executeTakeFirst();
			const currentOrganizationRevision =
				organizationState === undefined
					? "0"
					: parseOrganizationRevision(organizationState.revision);
			const expectedOrganizationRevision = parseOrganizationRevision(
				args.expectedOrganizationRevision,
			);
			if (currentOrganizationRevision !== expectedOrganizationRevision) {
				throw new BlueprintCommitRejectedError(
					"This app's places changed while the automation was being saved. Retry the automation change so its CommCare HQ setup guide uses the current organization.",
				);
			}
		}
		// Rebuild the fresh doc, reject a concurrent-delete target, re-verdict.
		const freshDoc = freshSnapshot.doc;
		const prepared = prepareMutationCandidate(freshDoc, mutations);
		if (
			prepared.identityAdmissionIssue !== undefined ||
			prepared.sequenceAdmissionIssue !== undefined ||
			prepared.targetAdmissionIssue === true
		) {
			throw new BlueprintCommitRejectedError(
				"This app changed while you were editing. Something your change " +
					"targeted was removed by someone else. Reload to get the latest " +
					"version, then redo that change.",
			);
		}
		// Only `recordPublishPlacements` writes the kind, and it holds nothing
		// but placement holds: anything else is a broken caller, not a refusal.
		if (
			kind === "publish-placement" &&
			mutations.some((mutation) => mutation.kind !== "holdPlacements")
		) {
			throw new Error(
				"[commitCanonicalBatch] a publish-placement batch holds only holdPlacements",
			);
		}
		// Who may change a held placement is decided over the two documents
		// and the recordings, read under the app lock so no recording lands
		// between the read and the write. An edit that changes no hold, and
		// every move, reads nothing.
		const toJustify = placementChangesToJustify(
			freshDoc,
			prepared.nextDoc,
			kind,
		);
		const recordedHolds =
			toJustify.length === 0
				? NO_RECORDED_HOLDS
				: await readRecordedPlacementHolds(tx, appId, toJustify);
		const placementRefusal = placementChangeRefusal(
			freshDoc,
			prepared.nextDoc,
			kind,
			recordedHolds,
		);
		if (placementRefusal !== null) {
			throw new BlueprintCommitRejectedError(placementRefusal, {
				placementRule: true,
			});
		}
		if (
			kind !== "hq-changes" &&
			kind !== "publish-placement" &&
			!(await openingMarksRecorded(tx, appId, freshDoc, prepared.nextDoc))
		) {
			throw new BlueprintCommitRejectedError(
				"This case change needs a date for Date opened. You can choose a Date question or a Date column.",
			);
		}
		// The Project data the batch newly reads, in this transaction and before
		// the lookup context below, so the gate reads what it wrote.
		await internalOptions.projectDataWrite?.({
			tx,
			projectId: fresh.project_id,
		});
		const previousTargets = extractLookupReferenceTargets(freshDoc);
		const candidateTargets = extractLookupReferenceTargets(prepared.nextDoc);
		const lookupTargets = unionLookupReferenceTargetSets(
			previousTargets,
			candidateTargets,
		);
		const lookupContext = await lookupContextForAuthoritativeWrite(
			tx,
			fresh.project_id,
			lookupTargets,
		);
		const verdict = evaluatePreparedMutationCandidate(prepared, lookupContext);
		if (!verdict.ok) {
			throw new BlueprintCommitRejectedError(
				describeCommitFindings(verdict.findings),
				{
					findingCodes: verdict.findings.map((finding) => finding.code),
					findings: verdict.findings,
				},
			);
		}
		// The editor records an opening-day mark change in the commands it
		// sends. If only the fresh base or locked table types require one,
		// neither rewrite the batch's retry identity nor store a document
		// peers cannot reach by replaying it.
		if (verdict.prepared.caseWritePatches !== undefined) {
			throw new BlueprintCommitRejectedError(
				internalOptions.sidecars?.some(
					(entry) => entry.kind === "commit-authoring-workspace",
				)
					? "These saved edits need a new check of the case opening day. You can restart the edits from the current app and choose a Date column."
					: "We need to check the case opening day against the latest data tables. You can reload the app and try the edit again.",
			);
		}
		const seq = nextPersistedSequence(
			fresh.mutation_seq,
			`apps.mutation_seq for app ${appId}`,
		);
		const persistable = toPersistableDoc(verdict.nextDoc);
		await admitExactMediaReferences(tx, {
			appId,
			projectId: fresh.project_id,
			candidateDoc: verdict.nextDoc,
		});
		await applyOrganizationCommitIntegrity(tx, {
			appId,
			previousDoc: freshDoc,
			candidateDoc: verdict.nextDoc,
		});
		const removedProperties = new Map<string, Set<string>>();
		const removalSchemas = mutations.some(
			(mutation) => mutation.kind === "removeCaseProperty",
		)
			? buildCaseTypeMap(verdict.nextDoc)
			: undefined;
		const resultDeclaringRemoved =
			removalSchemas === undefined
				? undefined
				: resultWithRemovedPropertiesDeclared(
						freshDoc,
						verdict.nextDoc,
						mutations,
					);
		for (const mutation of mutations) {
			if (mutation.kind !== "removeCaseProperty") continue;
			const effectiveType = removalSchemas?.get(mutation.caseType);
			// Removing a catalog annotation can leave a writer-derived or
			// built-in property effective. Its storage contract survives; whole-type
			// retirement also has its own retained schema.
			if (!removalRetiresCaseProperty(effectiveType, mutation.property))
				continue;
			// Whether anything still reads or writes the property is asked of
			// the document this batch leaves, read fresh under the app lock so a
			// concurrent writer or read cannot be erased using a stale tool
			// snapshot, with the removed properties declared again so a reader
			// the removal itself unmakes still counts.
			const error = unusedCasePropertyError(
				resultDeclaringRemoved ?? verdict.nextDoc,
				mutation.caseType,
				mutation.property,
			);
			if (error) throw new BlueprintCommitRejectedError(error);
			const properties =
				removedProperties.get(mutation.caseType) ?? new Set<string>();
			properties.add(mutation.property);
			removedProperties.set(mutation.caseType, properties);
		}
		const materializedSchemaReports = new Map<string, MigrationReport>();
		if (removedProperties.size > 0) {
			const store = await withSchemaContext();
			const schemas = removalSchemas ?? buildCaseTypeMap(verdict.nextDoc);
			for (const [caseType, properties] of [...removedProperties].sort(
				([a], [b]) => a.localeCompare(b),
			)) {
				try {
					const report = await store.applySchemaChangeInTransaction(
						tx as unknown as Parameters<
							typeof store.applySchemaChangeInTransaction
						>[0],
						{
							appId,
							caseType,
							caseTypeSchemas: schemas,
							syncedSeq: seq,
							removedProperties: [...properties],
						},
					);
					materializedSchemaReports.set(caseType, report);
				} catch (error) {
					if (error instanceof CasePropertyHasSavedValuesError)
						throw new BlueprintCommitRejectedError(error.message);
					throw error;
				}
			}
		}
		const migration = await internalOptions.beforeWrite?.({
			tx,
			materializedSchemaReports,
			freshDoc,
			nextDoc: verdict.nextDoc,
			seq,
			...(verdict.prepared.casePropertyRenamePlan !== undefined && {
				casePropertyRenamePlan: verdict.prepared.casePropertyRenamePlan,
			}),
		});
		/* Per-commit EDIT lease refresh — the run-lock analogue of the build's
		 * per-commit `updated_at` stamp. Fires only when THIS commit's run OWNS
		 * the edit lock (through the one liveness reader). */
		const commitLease =
			args.chatRunHolder !== undefined
				? runLeaseState(leaseView(fresh))
				: undefined;
		const ownsEditLock =
			args.chatRunHolder?.mode === "edit" &&
			exactRunHolderMatches(
				commitLease?.holderIdentity ?? null,
				args.chatRunHolder,
			);
		await replaceLookupReferenceEdges(tx, {
			appId,
			projectId: fresh.project_id,
			targets: candidateTargets,
		});
		await writeCommittedBatch(tx, {
			appId,
			seq,
			batchId,
			runId,
			prevDoc: freshPersistable,
			committedDoc: persistable,
			mutations,
			actorUserId,
			kind,
			...(args.chatRunHolder !== undefined && {
				expectedHolder: args.chatRunHolder,
			}),
			...(ownsEditLock && {
				extraAppFields: { lock_expire_at: new Date(editLeaseDeadlineMs()) },
			}),
		});
		/* Typed sidecars run AFTER the committed-batch write, in the same
		 * transaction, after a lost holder CAS has already aborted. */
		if (
			internalOptions.sidecars !== undefined &&
			internalOptions.sidecars.length > 0
		) {
			await executeCanonicalCommitSidecars(tx, {
				appId,
				seq,
				batchId,
				committedSnapshot: persistable,
				...(migration === undefined ? {} : { migration }),
				sidecars: internalOptions.sidecars,
			});
		}
		return {
			seq,
			committedDoc: verdict.nextDoc,
			deduped: false,
			...(migration === undefined ? {} : { migration }),
		};
	};
	const commitOnce = (): Promise<CanonicalCommitReceipt> =>
		internalOptions.transaction === undefined
			? withAppTx(commitInTransaction, {
					...(internalOptions.deadlineAt !== undefined && {
						deadlineAt: internalOptions.deadlineAt,
					}),
				})
			: commitInTransaction(internalOptions.transaction);

	let result: CanonicalCommitReceipt;
	try {
		result = await commitOnce();
	} catch (err) {
		// A concurrent commit of the SAME batchId slipped between our latch read
		// and insert — the UNIQUE constraint caught it; converge on the dedup.
		// An externally-owned transaction is already aborted by the violation,
		// so its rollback-only probe must fail instead of attempting a retry.
		if (internalOptions.transaction !== undefined || !isUniqueViolation(err)) {
			throw err;
		}
		result = await commitOnce();
	}

	return result;
}
