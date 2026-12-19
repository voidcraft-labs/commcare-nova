import { createHash } from "node:crypto";
import { HQ_LOOKUP_JSON_WRITE_DEADLINE_MS } from "@/lib/commcare/hq/lookupJson";
import { canonicalJsonText } from "@/lib/utils/canonicalJson";
import "server-only";

import {
	type Kysely,
	type Selectable,
	type SqlBool,
	sql,
	type Transaction,
} from "kysely";
import { greatestFoldBaselineSeq } from "@/lib/agent/change-set/baseLoader";
import type { ProjectDataGrant } from "@/lib/auth/dataGrant";
import { type AppCapability, roleAllowsApp } from "@/lib/auth/projectRoles";
import type { HqAppsSeen } from "@/lib/commcare/hq/apps";
import type { CommCareServer } from "@/lib/commcare/servers";
import {
	type TargetFacts,
	targetFactsFromSource,
} from "@/lib/commcare/targetFacts";
import type { ColumnFieldWordRow } from "@/lib/commcare/wireIdentity";
import { entityRowStatements } from "@/lib/db/blueprintRows";
import {
	loadAppInRepeatableReadSnapshot,
	loadAppInTransaction,
} from "@/lib/db/canonicalCommitKernel";
import {
	admitRemoteWritesInTransaction,
	deploymentManagesInstallations,
	endDeploymentInTransaction,
	HqAppAlreadyClaimedError,
	type HqRemoteWriteKind,
	isHqAppClaimIndexViolation,
	lockHqApp,
	lockReleasedClaimsInTransaction,
	type SettledClaims,
	settleReleasedClaimsInTransaction,
} from "@/lib/db/hqAppClaims";
import { openRemoteWrite } from "@/lib/db/openRemoteWrite";
import {
	type AppDatabase,
	type AppDeploymentResourcesTable,
	type AppDeploymentsTable,
	getAppDb,
	notifyAppDeployments,
	withAppTx,
} from "@/lib/db/pg";
import { projectRoleForInTransaction } from "@/lib/db/projectMembership";
import { deepEqual } from "@/lib/doc/deepEqual";
import { hydratePersistedBlueprint } from "@/lib/doc/fieldParent";
import type { LookupTableId } from "@/lib/domain/lookupIds";
import { ownRecordValue } from "@/lib/domain/records";
import { asUuid } from "@/lib/domain/uuid";
import { log } from "@/lib/logger";
import { lockLookupTablesForPublishInTransaction } from "@/lib/lookup/managed";
import {
	ANSWERED_FIRST_PUBLISH_CHANGES,
	FIRST_PUBLISH_CHANGE_IDS,
	type FirstPublishChangeId,
	type FirstPublishToStore,
	hasRegisteredPublishInputs,
	needsStoredPublishReview,
	type StoredFirstPublish,
	storedFirstPublishSchema,
} from "@/lib/publish/firstPublishChangeIds";
import { safePersistedSequence } from "@/lib/utils/persistedSequence";
import type { HqCaseKeyObservation } from "./adoption";
import { heldMediaPathRows } from "./adoption";
import type { PublishedEntryPointManifest } from "./entryPointTypes";
import {
	APP_DELETED_READ,
	APP_DELETED_WRITE,
	DeploymentAppDeletedError,
	DeploymentCredentialInactiveError,
	DeploymentEndedError,
	DeploymentError,
	deploymentNotFound,
} from "./errors";
import {
	type HqMediaObservation,
	type HqMediaRecord,
	hqMediaRecordMoves,
	hqMediaRecordSchema,
	mergeHqMediaObservation,
	movedRecordedPaths,
} from "./hqMedia";
import { diffHqAppSource } from "./hqSourceBaseline";
import type { InstallationProfileCheckpoint } from "./installationProfileReview";
import { lookupRewriteReaders } from "./lookupJsonCoordination";
import {
	completeLookupJsonPublish,
	dispatchLookupJsonOperation,
	journalLookupJsonOperation,
	type LookupJsonDestinationKey,
	type LookupJsonDispatch,
	type LookupJsonJournalEntry,
	type LookupJsonRewriteRequest,
	type LookupJsonSettlement,
	readLookupJsonDestinations,
	requestLookupJsonRewriteWindow,
	reviseLookupJsonBaselineForDiscard,
	settleLookupJsonOperationInTransaction,
} from "./lookupJsonLedger";
import { readPreviewDeploymentRecordsIn } from "./previewRecords";
import type { ProjectSearchDestinationEdit } from "./projectSearchDestinationInput";
import { type FirstPublishState, publishedRemoteApp } from "./resources";
import {
	applyAttemptOutcome,
	applyObservation,
	applyPhaseOutcome,
	clearObservationOutcomes,
	deploymentDisplaysAsReached,
} from "./stateMachine";
import {
	canonicalTargetIdentity,
	EMPTY_TARGET_IDENTITY,
	projectSearchDestinationRows,
	sameTargetIdentity,
	type TargetIdentity,
	targetIdentityReceiptDigest,
} from "./targetIdentity";
import {
	type AppBaseline,
	type AppBaselineWrite,
	type AppOwnership,
	type CanonicalLookupTable,
	type CanonicalPlace,
	confirmationSubject,
	DEPLOYMENT_CONFIRMATION_KINDS,
	DEPLOYMENT_END_REASONS,
	DEPLOYMENT_PHASES,
	type DeploymentConfirmation,
	type DeploymentConfirmationKey,
	type DeploymentConfirmationKind,
	type DeploymentEndReason,
	type DeploymentIdentityOverride,
	type DeploymentPhase,
	type DeploymentPhaseOutcome,
	type DeploymentPhaseOutcomes,
	type DeploymentRecord,
	type DeploymentResource,
	type DeploymentResourceKind,
	type DeploymentResourceOwnership,
	type DeploymentWithResources,
	type DrivenDeploymentPhase,
	deploymentPhaseOutcomesSchema,
	deploymentPhaseSchema,
	deploymentResourceKindSchema,
	deploymentResourceOwnershipSchema,
	deploymentStateSchema,
	isDeploymentServer,
	NO_DEPLOYMENT_PHASE_OUTCOMES,
	type ResourceBaseline,
	type ResourceBaselineRef,
	type ResourceBaselineWrite,
} from "./types";
import {
	appOwnershipFromRow,
	verifiedBaselineSource,
} from "./verifiedBaselineSource";
import { baselineWebApps } from "./webApps";
import {
	type WorkbookAuthority,
	workbookAuthorityMatches,
} from "./workbookAuthority";

/**
 * An authorized handle on one app's deployments.
 *
 * Built server-side from a freshly authorized app row, never from a
 * client-asserted app or Project id. The Project is the tenant; the role
 * is the authority; `actorUserId` is attribution and never a filter,
 * because every member of an app's Project shares its deployments the
 * same way they share its case rows.
 */
export type HqManagementGrant = (
	tx?: Transaction<AppDatabase>,
	afterInstallationImport?: boolean,
) => void | Promise<void>;
export interface DeploymentScope {
	/** Credential for reads of paged Project data during an HQ change. */
	readonly dataGrant?: ProjectDataGrant;
	/** Recheck the calling credential in the transaction admitting its change.
	 * A write already sent to HQ must still be accounted for when HQ answers. */
	readonly requireOperation?: HqManagementGrant;
	/** The bearer’s additional grants for a management decision. Browser sessions
	 * use the authenticated Project editor gate instead. Pure reads never call it. */
	readonly requireInstallationManagement?: HqManagementGrant;
	readonly appId: string;
	readonly projectId: string;
	readonly role: string;
	readonly actorUserId: string;
}

/** Which CommCare HQ project space a deployment addresses. */
export interface DeploymentTargetKey {
	readonly server: CommCareServer;
	readonly domain: string;
}

/**
 * The one authorization every deployment read and write makes of the app row
 * it read, so the two answer a deleted app alike and cannot disagree on who
 * is told. A missing app, an app in another Project than the scope's, and a
 * caller who is no member there or lacks `capability` are the plain
 * not-found, in that order and before the deletion is looked at; only then is
 * an app in recently deleted `DeploymentAppDeletedError`, in `act`'s words, so
 * nobody but a member allowed the act learns the app was deleted.
 *
 * `roleIn` reads the caller's role in the app's Project in the caller's
 * transaction: a write locks the membership it reads, a read-only snapshot
 * cannot. Answers the role, as `auth_member` stores it (possibly several
 * roles, comma-joined), for a caller that asks more of it than `capability`.
 */
async function authorizeDeploymentApp(
	app:
		| {
				readonly project_id: string | null;
				readonly deleted_at: Date | null;
		  }
		| undefined,
	scope: DeploymentScope,
	capability: AppCapability,
	act: "read" | "write",
	roleIn: (projectId: string) => Promise<string | null>,
): Promise<string> {
	if (
		app === undefined ||
		app.project_id === null ||
		app.project_id !== scope.projectId
	)
		throw deploymentNotFound();
	const role = await roleIn(app.project_id);
	if (role === null || !roleAllowsApp(role, capability))
		throw deploymentNotFound();
	if (app.deleted_at !== null)
		throw new DeploymentAppDeletedError(
			act === "read" ? APP_DELETED_READ : APP_DELETED_WRITE,
		);
	return role;
}

/**
 * Take the app row, then re-prove the caller against the Project the lock
 * just froze (`authorizeDeploymentApp`, as a write).
 *
 * This is `lib/db`'s existing app-first lock prefix, not a new one: a
 * deployment write and a blueprint commit serialize on the same app row
 * rather than racing. An authorization decided before the lock is
 * worthless if the app changed tenant in between, so the Project is
 * compared again here and the role is re-read rather than trusted from
 * the scope.
 */
async function lockAppForDeploymentWrite(
	tx: Transaction<AppDatabase>,
	scope: DeploymentScope,
	capability: AppCapability,
): Promise<string> {
	const app = await tx
		.selectFrom("apps")
		.select(["project_id", "deleted_at"])
		.where("id", "=", scope.appId)
		.forShare()
		.executeTakeFirst();
	return authorizeDeploymentApp(app, scope, capability, "write", (projectId) =>
		projectRoleForInTransaction(tx, scope.actorUserId, projectId),
	);
}

declare const DEPLOYMENT_READ_SNAPSHOT: unique symbol;

/**
 * One moment of an app's deployments, read by a caller authorized at that
 * moment. Made only by `withDeploymentReadSnapshot`, which proves, as its
 * first statement inside the snapshot, that the app is the scope's Project's,
 * not deleted, and that the caller holds the capability there, so every read
 * that takes one answers from that one generation for a caller allowed to see
 * it. A ledger, a name or a baseline loaded by a deployment's id (which
 * outlives a Project move) is read only through one of these or through a
 * write transaction that holds the app and deployment rows
 * (`withDeploymentRow`).
 */
export interface DeploymentReadSnapshot {
	readonly scope: DeploymentScope;
	readonly db: Transaction<AppDatabase>;
	/** The caller's role as the snapshot read it. */
	readonly role: string;
	readonly [DEPLOYMENT_READ_SNAPSHOT]: true;
}

/** Where a deployment read reads: its own snapshot opened for `scope`, or the caller's. */
export type DeploymentReadFrom = DeploymentScope | DeploymentReadSnapshot;

/**
 * Run `body` in one read-only repeatable-read snapshot of the app's
 * deployments, authorized inside it at `capability`. A missing app, one in
 * another Project, and a caller who is no member there or lacks the
 * capability are the existing not-found; an app in recently deleted, for a
 * caller who passes all of that, is `DeploymentAppDeletedError`, so a surface
 * can tell its member the app was deleted. It takes no row lock, so it
 * neither waits behind a commit nor holds one up, and it pins one pooled
 * connection for a few short statements: no request to CommCare HQ is ever
 * made inside it.
 */
export async function withDeploymentReadSnapshot<T>(
	scope: DeploymentScope,
	capability: AppCapability,
	body: (snapshot: DeploymentReadSnapshot) => Promise<T>,
): Promise<T> {
	if (!roleAllowsApp(scope.role, capability)) throw deploymentNotFound();
	return withAppTx(
		async (tx) => {
			await sql`SET TRANSACTION READ ONLY`.execute(tx);
			const app = await tx
				.selectFrom("apps")
				.select(["project_id", "deleted_at"])
				.where("id", "=", scope.appId)
				.executeTakeFirst();
			const role = await authorizeDeploymentApp(
				app,
				scope,
				capability,
				"read",
				async (projectId) => {
					const member = await sql<{ role: string }>`
						SELECT role FROM auth_member
						WHERE "userId" = ${scope.actorUserId}
							AND "organizationId" = ${projectId}
					`.execute(tx);
					return member.rows[0]?.role ?? null;
				},
			);
			return body({ scope, db: tx, role } as DeploymentReadSnapshot);
		},
		{ isolationLevel: "repeatable read" },
	);
}

/**
 * Why a not-found met by a long act (a publish, whose reads outside this
 * store answer a deleted app as missing) is one: the app's deletion, told as
 * `authorizeDeploymentApp` tells it, where the caller is a member allowed
 * `capability`, and null for every other cause, which stays the plain
 * not-found.
 */
export async function deploymentAppDeletion(
	scope: DeploymentScope,
	capability: AppCapability,
): Promise<DeploymentAppDeletedError | null> {
	try {
		await withDeploymentReadSnapshot(scope, capability, async () => undefined);
		return null;
	} catch (error) {
		if (error instanceof DeploymentAppDeletedError) return error;
		if (error instanceof DeploymentError && error.code === "not_found")
			return null;
		throw error;
	}
}

/** `body` over `from`: in the caller's snapshot where it hands one, else in one of its own. */
async function readingIn<T>(
	from: DeploymentReadFrom,
	capability: AppCapability,
	body: (snapshot: DeploymentReadSnapshot) => Promise<T>,
): Promise<T> {
	if (!("db" in from))
		return withDeploymentReadSnapshot(from, capability, body);
	if (!roleAllowsApp(from.role, capability)) throw deploymentNotFound();
	return body(from);
}

/** A write transaction holding the app and deployment rows, as a ledger reader takes it. */
declare const LOCKED_LEDGER: unique symbol;
type LockedLedger = Transaction<AppDatabase> & {
	readonly [LOCKED_LEDGER]: true;
};

/** What may load a ledger by deployment id: an authorized snapshot or a locked write. */
type LedgerReader = DeploymentReadSnapshot | LockedLedger;

function ledgerDb(reader: LedgerReader): Transaction<AppDatabase> {
	return "scope" in reader ? reader.db : reader;
}

function isoOrNull(value: Date | null): string | null {
	return value === null ? null : value.toISOString();
}

function numberOrNull(value: string | number | null): number | null {
	if (value === null) return null;
	const parsed = typeof value === "number" ? value : Number(value);
	return Number.isSafeInteger(parsed) ? parsed : null;
}

/**
 * Turn a stored row into a record, reasserting every closed vocabulary.
 *
 * The `state`, `resume_phase`, `server`, `kind`, and `ownership` columns
 * are `text` with CHECK constraints in Postgres, so the database already
 * refuses a value outside the set. Parsing them again here is what keeps
 * TypeScript's narrower types honest without a cast, and what makes a
 * future vocabulary change fail loudly at the read instead of flowing
 * into a switch that silently has no arm for it.
 */
/** A saved phase is visible to every viewer of the Project. The detailed
 * installation review belongs only to the publisher's request and checkpoint. */
function sharedDeploymentPhases(
	phases: DeploymentPhaseOutcomes,
): DeploymentPhaseOutcomes {
	const shared = { ...phases };
	for (const phase of DEPLOYMENT_PHASES) {
		const outcome = phases[phase];
		if (
			outcome?.status === "failed" &&
			outcome.failure.code === "hq_installation_profile_review"
		)
			shared[phase] = {
				...outcome,
				failure: {
					code: "hq_installation_profile_review",
					message:
						"An editor can publish again to review the installation profiles for this project space.",
					details: [],
				},
			};
	}
	return shared;
}
function toDeploymentRecord(
	row: Selectable<AppDeploymentsTable>,
): DeploymentRecord {
	if (!isDeploymentServer(row.server)) {
		throw new Error(
			`Deployment ${row.id} names CommCare server "${row.server}", which Nova does not know.`,
		);
	}
	const phases = deploymentPhaseOutcomesSchema.safeParse({
		...NO_DEPLOYMENT_PHASE_OUTCOMES,
		...(row.phases as Record<string, unknown>),
	});
	if (!phases.success) {
		throw new Error(
			`Deployment ${row.id} stored phase outcomes Nova could not read back: ${phases.error.issues[0]?.message ?? "unknown shape"}`,
		);
	}
	const state = deploymentStateSchema.safeParse(row.state);
	if (!state.success) {
		throw new Error(
			`Deployment ${row.id} is stored in state "${row.state}", which Nova does not know.`,
		);
	}
	const resumePhase =
		row.resume_phase === null
			? null
			: deploymentPhaseSchema.safeParse(row.resume_phase);
	if (resumePhase !== null && !resumePhase.success) {
		throw new Error(
			`Deployment ${row.id} resumes at phase "${row.resume_phase}", which Nova does not know.`,
		);
	}
	return {
		id: row.id,
		appId: row.app_id,
		projectId: row.project_id,
		server: row.server,
		domain: row.domain,
		state: state.data,
		resumePhase: resumePhase === null ? null : resumePhase.data,
		phases: sharedDeploymentPhases(phases.data),
		createdBy: row.created_by,
		createdAt: row.created_at.toISOString(),
		updatedAt: row.updated_at.toISOString(),
		lastObservedAt: isoOrNull(row.last_observed_at),
		offeredLogoContentHash: row.offered_logo_content_hash,
		targetEmptyCaseListText: row.target_empty_case_list_text,
		endings: row.endings,
	};
}

function isEndReason(value: string): value is DeploymentEndReason {
	return (DEPLOYMENT_END_REASONS as readonly string[]).includes(value);
}

/**
 * Turn a stored mapping into a resource. `names` holds `auth_user.name` for
 * each person the ledger names (`adopted_by`, `ended_by`) who still exists;
 * one who does not reads as a former member.
 */
function toDeploymentResource(
	row: Selectable<AppDeploymentResourcesTable> & {
		readonly held_by_another_app: SqlBool;
	},
	names: ReadonlyMap<string, string>,
): DeploymentResource {
	const kind = deploymentResourceKindSchema.safeParse(row.kind);
	if (!kind.success) {
		throw new Error(
			`A deployment names a "${row.kind}" resource, which Nova does not know.`,
		);
	}
	const ownership = deploymentResourceOwnershipSchema.safeParse(row.ownership);
	if (!ownership.success) {
		throw new Error(
			`A deployment records "${row.ownership}" ownership, which Nova does not know.`,
		);
	}
	const endedReason = row.ended_reason;
	if (endedReason !== null && !isEndReason(endedReason)) {
		throw new Error(
			`A deployment records that it ended for the reason "${endedReason}", which Nova does not know.`,
		);
	}
	const nameOf = (userId: string | null): string | null =>
		userId === null ? null : (names.get(userId) ?? FORMER_MEMBER_NAME);
	return {
		deploymentId: row.deployment_id,
		kind: kind.data,
		novaResourceId: row.nova_resource_id,
		remoteId: row.remote_id,
		ownership: ownership.data,
		pushedIdentity: row.pushed_identity,
		adoptedAt: isoOrNull(row.adopted_at),
		adoptedBy: row.adopted_by,
		pushedRevision: numberOrNull(row.pushed_revision),
		pushedAt: isoOrNull(row.pushed_at),
		pushToken: row.push_token,
		...(row.review_generation && { reviewGeneration: row.review_generation }),
		remoteRevision: numberOrNull(row.remote_revision),
		remoteObservedAt: isoOrNull(row.remote_observed_at),
		supersededAt: isoOrNull(row.superseded_at),
		remoteMissingAt: isoOrNull(row.remote_missing_at),
		adoptedByName: nameOf(row.adopted_by),
		releasedAt: isoOrNull(row.released_at),
		endedReason,
		endedByName: endedReason === null ? null : nameOf(row.ended_by),
		heldByAnotherApp: row.held_by_another_app === true,
	};
}

/** The name a confirmation shows for a person whose user no longer exists. */
const FORMER_MEMBER_NAME = "A former member";

interface ConfirmationRow {
	readonly deployment_id: string;
	readonly kind: string;
	readonly subject: string;
	readonly confirmed_by: string;
	readonly confirmed_at: Date;
}

function isConfirmationKind(
	value: string,
): value is DeploymentConfirmationKind {
	return (DEPLOYMENT_CONFIRMATION_KINDS as readonly string[]).includes(value);
}

function toDeploymentConfirmation(
	row: ConfirmationRow,
	names: ReadonlyMap<string, string>,
): DeploymentConfirmation {
	if (!isConfirmationKind(row.kind)) {
		throw new Error(
			`Deployment ${row.deployment_id} records a "${row.kind}" confirmation, which Nova does not know.`,
		);
	}
	return {
		kind: row.kind,
		subject: row.subject,
		confirmedByName: names.get(row.confirmed_by) ?? FORMER_MEMBER_NAME,
		confirmedAt: row.confirmed_at.toISOString(),
	};
}

type DeploymentLedger = Pick<
	DeploymentWithResources,
	"active" | "superseded" | "confirmations"
>;

const NO_DEPLOYMENT_LEDGER: DeploymentLedger = {
	active: [],
	superseded: [],
	confirmations: [],
};

/**
 * The resource mappings and the live confirmations of each deployment. A
 * confirmation, an adoption and an ending name their person by
 * `auth_user.name`, read only for the people the rows name, and a user who
 * no longer exists reads as a former member.
 */
async function loadResources(
	reader: LedgerReader,
	deploymentIds: readonly string[],
): Promise<Map<string, DeploymentLedger>> {
	if (deploymentIds.length === 0) return new Map();
	const db = ledgerDb(reader);
	const ids = [...deploymentIds];
	/* A superseded `app` mapping whose HQ app another deployment now holds by
	 * the claim's own predicate (live, unreleased) belongs to that Nova app,
	 * so the left-behind report must never name it here. */
	const resourceRows = await db
		.selectFrom("app_deployment_resources as r")
		.selectAll("r")
		.select((eb) =>
			eb
				.and([
					eb("r.kind", "=", "app"),
					eb("r.superseded_at", "is not", null),
					eb.exists(
						eb
							.selectFrom("app_deployment_resources as holder")
							.select(sql<number>`1`.as("one"))
							.whereRef("holder.server", "=", "r.server")
							.whereRef("holder.domain", "=", "r.domain")
							.whereRef("holder.remote_id", "=", "r.remote_id")
							.whereRef("holder.deployment_id", "<>", "r.deployment_id")
							.where("holder.kind", "=", "app")
							.where("holder.superseded_at", "is", null)
							.where("holder.released_at", "is", null),
					),
				])
				.as("held_by_another_app"),
		)
		.where(sql<SqlBool>`r.deployment_id = ANY(${sql.val(ids)}::uuid[])`)
		.orderBy("r.created_at", "asc")
		.execute();
	const confirmationRows = await db
		.selectFrom("app_deployment_confirmations")
		.select([
			"deployment_id",
			"kind",
			"subject",
			"confirmed_by",
			"confirmed_at",
		])
		.where(sql<SqlBool>`deployment_id = ANY(${sql.val(ids)}::uuid[])`)
		.where("withdrawn_at", "is", null)
		.orderBy("confirmed_at", "asc")
		.orderBy("id", "asc")
		.execute();
	const names = await confirmerNames(reader, [
		...confirmationRows.map((row) => row.confirmed_by),
		...resourceRows.flatMap((row) =>
			[row.adopted_by, row.ended_by].filter(
				(userId): userId is string => userId !== null,
			),
		),
	]);
	const building = new Map(
		ids.map((id) => [
			id,
			{
				active: [] as DeploymentResource[],
				superseded: [] as DeploymentResource[],
				confirmations: [] as DeploymentConfirmation[],
			},
		]),
	);
	for (const row of resourceRows) {
		const resource = toDeploymentResource(row, names);
		const ledger = building.get(row.deployment_id);
		if (resource.supersededAt === null) ledger?.active.push(resource);
		else ledger?.superseded.push(resource);
	}
	for (const row of confirmationRows) {
		building
			.get(row.deployment_id)
			?.confirmations.push(toDeploymentConfirmation(row, names));
	}
	return building;
}

/** `auth_user.name` for each user the ledger names who still exists. */
async function confirmerNames(
	reader: LedgerReader,
	userIds: readonly string[],
): Promise<ReadonlyMap<string, string>> {
	const distinct = [...new Set(userIds)];
	if (distinct.length === 0) return new Map();
	const rows = await sql<{ id: string; name: string }>`
		SELECT id, name FROM auth_user WHERE id = ANY(${distinct}::text[])
	`.execute(ledgerDb(reader));
	return new Map(rows.rows.map((row) => [row.id, row.name]));
}

/**
 * The name of each member a deployment's surface names by user id, as
 * `adoptedByName` resolves one: `auth_user.name` where the user still
 * exists, and no entry where not. A review of changes made in CommCare HQ
 * names who changed the app since the publish, and who moved its head,
 * each read in the caller's authorized snapshot.
 */
export async function readMemberNames(
	snapshot: DeploymentReadSnapshot,
	userIds: readonly string[],
): Promise<ReadonlyMap<string, string>> {
	return confirmerNames(snapshot, userIds);
}

/**
 * The name of the Project a scope stands in, which a review of changes made
 * in CommCare HQ names where a table it newly reads asks its choice. A
 * scope is resolved from a membership of that Project, and no Project is
 * deleted, so the row is there.
 */
export async function readProjectName(scope: DeploymentScope): Promise<string> {
	const rows = await sql<{ name: string }>`
		SELECT name FROM auth_organization WHERE id = ${scope.projectId}
	`.execute(await getAppDb());
	const name = rows.rows[0]?.name;
	if (name === undefined)
		throw new Error(
			`Nova looked for the name of Project ${scope.projectId} to word a review of changes made in CommCare HQ, and found no such Project. A deployment scope comes from a membership of its Project, so check how this scope was built.`,
		);
	return name;
}

/**
 * Every deployment of one app, newest activity first, each with its ledger,
 * all from one authorized snapshot (`withDeploymentReadSnapshot`): a move or
 * a stop that commits while it reads is wholly before it or wholly after it,
 * never a record from one Project with a ledger written in another. It takes
 * no lock, so rendering a list never serializes against a commit.
 */
export async function readDeploymentsForApp(
	from: DeploymentReadFrom,
): Promise<readonly DeploymentWithResources[]> {
	return readingIn(from, "view", async (snapshot) => {
		const { scope } = snapshot;
		const rows = await snapshot.db
			.selectFrom("app_deployments")
			.selectAll()
			.where("app_id", "=", scope.appId)
			.where("project_id", "=", scope.projectId)
			.orderBy("updated_at", "desc")
			.execute();
		const resources = await loadResources(
			snapshot,
			rows.map((row) => row.id),
		);
		return rows.map((row) => ({
			deployment: toDeploymentRecord(row),
			...(resources.get(row.id) ?? NO_DEPLOYMENT_LEDGER),
		}));
	});
}

/**
 * Just the columns the target rules read, without the ownership ledger or
 * the phase history.
 *
 * Two rules share this read and ask slightly different questions. Preview
 * asks "which project space, and how far along", and needs the domain
 * alone. Attachment URLs need the origin as well, and an origin comes from
 * the server — CommCare's US, India, and EU installations are separate
 * systems that can each hold a project space of the same name, so `server`
 * belongs here even though Preview ignores it.
 */
export async function readDeploymentPreviewRecords(
	from: DeploymentReadFrom,
): Promise<
	readonly Pick<
		DeploymentRecord,
		"state" | "resumePhase" | "server" | "domain"
	>[]
> {
	return readingIn(from, "view", (snapshot) =>
		readPreviewDeploymentRecordsIn(snapshot.db, snapshot.scope),
	);
}

/** One deployment by target with its ledger, from one authorized snapshot, or `null` when the
 *  app has never had one. */
export async function readDeployment(
	from: DeploymentReadFrom,
	target: DeploymentTargetKey,
): Promise<DeploymentWithResources | null> {
	return readingIn(from, "view", async (snapshot) => {
		const { scope } = snapshot;
		const row = await snapshot.db
			.selectFrom("app_deployments")
			.selectAll()
			.where("app_id", "=", scope.appId)
			.where("project_id", "=", scope.projectId)
			.where("server", "=", target.server)
			.where("domain", "=", target.domain)
			.executeTakeFirst();
		if (row === undefined) return null;
		const resources = await loadResources(snapshot, [row.id]);
		return {
			deployment: toDeploymentRecord(row),
			...(resources.get(row.id) ?? NO_DEPLOYMENT_LEDGER),
		};
	});
}

/**
 * The revision of this app that CommCare HQ's copy was last known to match,
 * for each of the app's deployments, by deployment id: the `nova_revision`
 * of a baseline Nova read of the HQ app the live app mapping names. A
 * deployment whose baseline is unread, describes no revision or is of
 * another HQ app has no entry. After changes made in CommCare HQ are
 * brought in, it is the revision that holds them, which `pushed_revision`
 * is not, so a surface that compares the app's head with it does not read a
 * brought-in change as one waiting to be published.
 *
 * Kept out of `DeploymentWithResources` on purpose, as the identities are:
 * the deployment surfaces that project it read it beside the record, and
 * no fold or publish needs it. It reads no source.
 */
export async function readDeploymentNovaRevisions(
	from: DeploymentReadFrom,
): Promise<ReadonlyMap<string, number>> {
	return readingIn(from, "view", (snapshot) => novaRevisionsIn(snapshot));
}

async function novaRevisionsIn(
	snapshot: DeploymentReadSnapshot,
): Promise<ReadonlyMap<string, number>> {
	const { scope } = snapshot;
	const rows = await snapshot.db
		.selectFrom("app_deployment_baselines as b")
		.innerJoin("app_deployments as d", "d.id", "b.deployment_id")
		.innerJoin("app_deployment_resources as r", (join) =>
			join
				.onRef("r.deployment_id", "=", "b.deployment_id")
				.onRef("r.remote_id", "=", "b.remote_app_id"),
		)
		.select(["b.deployment_id", "b.nova_revision"])
		.where("d.app_id", "=", scope.appId)
		.where("d.project_id", "=", scope.projectId)
		.where("r.kind", "=", "app")
		.where("r.superseded_at", "is", null)
		.where((eb) =>
			eb.or([
				eb("b.origin", "in", ["read", "changes"]),
				eb.and([
					eb("b.origin", "=", "push"),
					eb("b.nova_revision", "=", eb.ref("r.pushed_revision")),
				]),
			]),
		)
		.where("b.nova_revision", "is not", null)
		.execute();
	const revisions = new Map<string, number>();
	for (const row of rows) {
		const revision = numberOrNull(row.nova_revision);
		if (revision !== null) revisions.set(row.deployment_id, revision);
	}
	return revisions;
}

/**
 * What a deployment on `target` holds of where CommCare HQ keeps things
 * (`targetIdentity.ts::TargetIdentity`): the ids of its menus and forms that
 * are not the derivation, the prefix each keyed create's cases stand under,
 * and the path each media file is kept at, each media row read through
 * `adoption.ts::heldMediaPathRows` (a row the rule refuses is logged and its
 * file takes its derived path). The empty record for a target this app has no
 * deployment on. THE ONE READER: a publish, a `.ccz`, the HQ import file,
 * preflight and a review of changes made in CommCare HQ read it, and
 * `targetIdentity.ts::exportIdentityOf` is what each prints under.
 *
 * Kept out of `DeploymentWithResources` on purpose: no status read carries it.
 */
export async function readTargetIdentity(
	from: DeploymentReadFrom,
	target: DeploymentTargetKey,
): Promise<TargetIdentity> {
	return readingIn(from, "view", async (snapshot) => {
		const { scope } = snapshot;
		const deployment = await snapshot.db
			.selectFrom("app_deployments")
			.select("id")
			.where("app_id", "=", scope.appId)
			.where("project_id", "=", scope.projectId)
			.where("server", "=", target.server)
			.where("domain", "=", target.domain)
			.executeTakeFirst();
		if (deployment === undefined) return EMPTY_TARGET_IDENTITY;
		return readTargetIdentityRows(snapshot.db, deployment.id, {
			appId: scope.appId,
			server: target.server,
		});
	});
}

/** Editors can learn that this target still needs reconciliation. Only the
 * reviewer who saw a checkpoint may read its contents. */
export async function hasPendingInstallationReviews(
	scope: DeploymentScope,
	target: DeploymentTargetKey,
): Promise<boolean> {
	return withDeploymentReadSnapshot(scope, "edit", async ({ db }) => {
		const pending = await db
			.selectFrom("app_deployment_installation_reviews as r")
			.innerJoin("app_deployments as d", "d.id", "r.deployment_id")
			.select("d.id")
			.where("d.app_id", "=", scope.appId)
			.where("d.project_id", "=", scope.projectId)
			.where("d.server", "=", target.server)
			.where("d.domain", "=", target.domain)
			.executeTakeFirst();
		return pending !== undefined;
	});
}

/** A review is private to the person who saw the target, including when another
 * editor works on the same installation profiles at the same time. */
export async function readInstallationReview(
	scope: DeploymentScope,
	target: DeploymentTargetKey,
) {
	return withDeploymentReadSnapshot(scope, "edit", async ({ db }) => {
		const row = await db
			.selectFrom("app_deployment_installation_reviews as r")
			.innerJoin("app_deployments as d", "d.id", "r.deployment_id")
			.select("r.checkpoint")
			.where("d.app_id", "=", scope.appId)
			.where("d.project_id", "=", scope.projectId)
			.where("d.server", "=", target.server)
			.where("d.domain", "=", target.domain)
			.where("r.actor_id", "=", scope.actorUserId)
			.executeTakeFirst();
		return row?.checkpoint;
	});
}

/** Check both revisions under the app/deployment locks before recording a review or
 * promoting its verified bindings. A replay cannot supersede another tab's newer review. */
async function installationReviewMatches(
	tx: Kysely<AppDatabase>,
	deploymentId: string,
	scope: DeploymentScope,
	sequence: number,
	previous: InstallationProfileCheckpoint | undefined,
): Promise<boolean> {
	const app = await tx
		.selectFrom("apps")
		.select("mutation_seq")
		.where("id", "=", scope.appId)
		.executeTakeFirst();
	if (!app || safePersistedSequence(app.mutation_seq) !== sequence)
		return false;
	const held = await tx
		.selectFrom("app_deployment_installation_reviews")
		.select("checkpoint")
		.where("deployment_id", "=", deploymentId)
		.where("actor_id", "=", scope.actorUserId)
		.executeTakeFirst();
	return (
		canonicalJsonText(held?.checkpoint ?? null) ===
		canonicalJsonText(previous ?? null)
	);
}

/** The runtime owns INSERT and DELETE on private checkpoints. The caller
 * holds the deployment row and has compared the exact previous receipt. */
async function replaceInstallationReview(
	tx: Transaction<AppDatabase>,
	deploymentId: string,
	actorId: string,
	next?: InstallationProfileCheckpoint,
) {
	await tx
		.deleteFrom("app_deployment_installation_reviews")
		.where("deployment_id", "=", deploymentId)
		.where("actor_id", "=", actorId)
		.execute();
	if (next)
		await tx
			.insertInto("app_deployment_installation_reviews")
			.values({
				deployment_id: deploymentId,
				actor_id: actorId,
				checkpoint: JSON.stringify(next),
			})
			.execute();
}

export async function writeInstallationReview(
	scope: DeploymentScope,
	target: DeploymentTargetKey,
	input: {
		readonly sequence: number;
		readonly claim: InstallationProfileCheckpoint["claim"];
		readonly remoteAppId: string;
		readonly previous: InstallationProfileCheckpoint | undefined;
		readonly next?: InstallationProfileCheckpoint;
		readonly bindings?: NonNullable<TargetIdentity["installationProfiles"]>;
		readonly identity: TargetIdentity;
		readonly requireHqImport: HqManagementGrant | null;
	},
): Promise<boolean> {
	return withDeploymentRow(
		scope,
		target,
		{ ensure: false },
		async (tx, row) => {
			await input.requireHqImport?.(tx);
			if (row.endings !== input.claim.endings) return false;
			const mapping = await tx
				.selectFrom("app_deployment_resources")
				.select("id")
				.where("deployment_id", "=", row.id)
				.where("kind", "=", "app")
				.where("nova_resource_id", "=", scope.appId)
				.where("push_token", "=", input.claim.mapping)
				.where("remote_id", "=", input.remoteAppId)
				.where("superseded_at", "is", null)
				.where("released_at", "is", null)
				.executeTakeFirst();
			if (!mapping) return false;
			if (
				!(await installationReviewMatches(
					tx,
					row.id,
					scope,
					input.sequence,
					input.previous,
				))
			)
				return false;
			await replaceInstallationReview(
				tx,
				row.id,
				scope.actorUserId,
				input.next,
			);
			if (input.bindings)
				await writeTargetIdentityInTransaction(
					tx,
					row.id,
					{ appId: scope.appId, server: target.server },
					{
						read: input.identity,
						next: { ...input.identity, installationProfiles: input.bindings },
					},
				);
			return true;
		},
	);
}

/** The released schema has no profile/search bindings. Read any installed
 * tables during the rehearsal and writer so both hash the same target facts
 * as their migrations add initially empty tables. */
export async function readCutoverTargetIdentityRows(
	tx: Transaction<AppDatabase>,
	deploymentId: string,
	context: { readonly appId: string; readonly server: string },
): Promise<TargetIdentity> {
	const {
		rows: [shape],
	} = await sql<{
		installationProfiles: boolean;
		projectSearches: boolean;
		caseNamespaces: boolean;
		caseKeyHistory: boolean;
	}>`
		SELECT to_regclass('public.app_deployment_installation_profiles') IS NOT NULL AS "installationProfiles",
			to_regclass('public.app_deployment_search_bindings') IS NOT NULL AS "projectSearches",
			EXISTS (
				SELECT FROM information_schema.columns
				WHERE table_schema = 'public' AND table_name = 'app_deployment_keyed_case_ids'
					AND column_name = 'local_case_id_prefix'
			) AS "caseNamespaces",
			to_regclass('public.app_hq_case_key_aliases') IS NOT NULL AS "caseKeyHistory"
	`.execute(tx);
	if (!shape)
		throw new Error("The deployment identity table inventory is unavailable.");
	return readTargetIdentityRows(tx, deploymentId, context, shape);
}

/** The record's rows of one deployment, through `db` or a caller's transaction. */
export async function readTargetIdentityRows(
	db: Kysely<AppDatabase> | Transaction<AppDatabase>,
	deploymentId: string,
	context: { readonly appId: string; readonly server: string },
	shape = {
		installationProfiles: true,
		projectSearches: true,
		caseNamespaces: true,
		caseKeyHistory: true,
	},
): Promise<TargetIdentity> {
	const [
		profileRows,
		entityRows,
		keyedRows,
		pathRows,
		wordRows,
		searchRows,
		caseKeyHistory,
	] = await Promise.all([
		shape.installationProfiles
			? db
					.selectFrom("app_deployment_installation_profiles")
					.select([
						"nova_profile_uuid",
						"profile_key",
						"practice_worker_id",
						"practice_witness",
					])
					.where("deployment_id", "=", deploymentId)
					.execute()
			: Promise.resolve([]),
		db
			.selectFrom("app_deployment_identities")
			.select(["entity_kind", "nova_entity_uuid", "unique_id", "xmlns"])
			.where("deployment_id", "=", deploymentId)
			.execute(),
		db
			.selectFrom("app_deployment_keyed_case_ids")
			.select([
				"nova_operation_uuid",
				"case_type",
				"case_id_prefix",
				shape.caseNamespaces
					? sql<string | null>`local_case_id_prefix`.as("local_case_id_prefix")
					: sql<null>`NULL`.as("local_case_id_prefix"),
			])
			.where("deployment_id", "=", deploymentId)
			.execute(),
		db
			.selectFrom("app_deployment_media_paths")
			.select(["media_asset_id", "wire_path"])
			.where("deployment_id", "=", deploymentId)
			.execute(),
		db
			.selectFrom("app_deployment_column_field_words")
			.select(["nova_column_uuid", "screen", "field_word"])
			.where("deployment_id", "=", deploymentId)
			.execute(),
		shape.projectSearches
			? db
					.selectFrom("app_deployment_search_bindings")
					.select(["search_uuid", "endpoint_id"])
					.where("deployment_id", "=", deploymentId)
					.execute()
			: Promise.resolve([]),
		shape.caseKeyHistory
			? db
					.selectFrom("app_hq_case_key_aliases as receipt")
					.innerJoin("app_deployment_resources as resource", (join) =>
						join
							.onRef("resource.deployment_id", "=", "receipt.deployment_id")
							.onRef("resource.remote_id", "=", "receipt.remote_app_id"),
					)
					.select(["receipt.wire_prefix", "receipt.local_prefix"])
					.where("receipt.deployment_id", "=", deploymentId)
					.where("resource.kind", "=", "app")
					.where("resource.nova_resource_id", "=", context.appId)
					.where("resource.superseded_at", "is", null)
					.where("resource.released_at", "is", null)
					.where("resource.remote_missing_at", "is", null)
					.execute()
			: Promise.resolve([]),
	]);
	const entities = entityRows.map((row): DeploymentIdentityOverride => {
		if (row.entity_kind !== "module" && row.entity_kind !== "form") {
			throw new Error(
				`A deployment records an id for a "${row.entity_kind}", which Nova does not know.`,
			);
		}
		return {
			entityKind: row.entity_kind,
			novaEntityUuid: row.nova_entity_uuid,
			uniqueId: row.unique_id,
			xmlns: row.xmlns,
		};
	});
	const { held, notHoldable } = heldMediaPathRows(
		pathRows.map((row) => ({
			assetId: row.media_asset_id,
			wirePath: row.wire_path,
		})),
	);
	if (notHoldable.length > 0)
		/* The assets alone: a path is the app's own words. */
		log.error(
			"[deployment] a held media path is no path a file can keep",
			undefined,
			{
				appId: context.appId,
				server: context.server,
				assetIds: notHoldable,
			},
		);
	return canonicalTargetIdentity({
		entities,
		caseKeyWires: caseKeyHistory.map(({ wire_prefix, local_prefix }) => ({
			wirePrefix: wire_prefix,
			localPrefix: local_prefix,
		})),
		keyedCaseIds: keyedRows.map((row) => ({
			operationUuid: asUuid(row.nova_operation_uuid),
			caseType: row.case_type,
			prefix: row.case_id_prefix,
			...(row.local_case_id_prefix !== null && {
				localPrefix: row.local_case_id_prefix,
			}),
		})),
		mediaPaths: [...held].map(([assetId, wirePath]) => ({
			assetId,
			wirePath,
		})),
		projectSearches: searchRows.map((row) => ({
			searchUuid: asUuid(row.search_uuid),
			endpointId: row.endpoint_id,
		})),
		installationProfiles: profileRows.map((row) => ({
			uuid: asUuid(row.nova_profile_uuid),
			key: row.profile_key,
			...(row.practice_worker_id && {
				practiceWorkerId: row.practice_worker_id,
				...(row.practice_witness && { practiceWitness: row.practice_witness }),
			}),
		})),
		columnWords: wordRows.map((row): ColumnFieldWordRow => {
			if (row.screen !== "short" && row.screen !== "long")
				throw new Error(
					`A deployment records a case list column's word on a "${row.screen}" screen, which CommCare HQ does not have.`,
				);
			return {
				columnUuid: row.nova_column_uuid,
				screen: row.screen,
				word: row.field_word,
			};
		}),
	});
}

/** A changed review crosses an admitted write that HQ may still apply. */
export class HqReviewWriteInFlightError extends Error {
	constructor() {
		super(
			"A publish to this project space is still finishing. You can bring these changes in when it finishes.",
		);
		this.name = "HqReviewWriteInFlightError";
	}
}

/**
 * The record a reading resolved (`targetIdentity.ts::resolveTargetIdentity`)
 * did not resolve over what the deployment holds now: another write moved it
 * between the read that resolved and this one. Nothing was written.
 */
class TargetIdentityMovedError extends Error {
	constructor(deploymentId: string) {
		super(
			`Deployment ${deploymentId} holds other ids, keyed case prefixes, media paths or case list column words than the reading that is being recorded resolved over, so nothing was recorded. Another write landed in between; the caller works the record out again over what is stored now.`,
		);
		this.name = "TargetIdentityMovedError";
	}
}

class SearchConnectionInUseError extends TargetIdentityMovedError {}

/**
 * THE ONE WRITER of a deployment's target-identity record, inside a caller's
 * transaction that holds the deployment row (a birth's new row, or the row
 * `FOR UPDATE`): where the rows stored are still `read`, the record the caller
 * resolved over, it writes the difference to `next`, deleting each row
 * `next` does not hold and inserting each it adds, so a row the record keeps
 * keeps its date. Otherwise it throws `TargetIdentityMovedError` and writes
 * nothing. The runtime role inserts and deletes these rows and updates none.
 * An ending and a Project move are the only other writers of these tables.
 */
export async function writeTargetIdentityInTransaction(
	tx: Transaction<AppDatabase>,
	deploymentId: string,
	context: { readonly appId: string; readonly server: string },
	write: { readonly read: TargetIdentity; readonly next: TargetIdentity },
): Promise<void> {
	const stored = await readTargetIdentityRows(tx, deploymentId, context);
	if (!sameTargetIdentity(stored, write.read))
		throw new TargetIdentityMovedError(deploymentId);
	const next = canonicalTargetIdentity(write.next);
	const entityKey = (row: DeploymentIdentityOverride) =>
		JSON.stringify([
			row.entityKind,
			row.novaEntityUuid,
			row.uniqueId,
			row.xmlns,
		]);
	const keyedKey = (row: TargetIdentity["keyedCaseIds"][number]) =>
		JSON.stringify([
			row.operationUuid,
			row.caseType,
			row.prefix,
			row.localPrefix,
		]);
	const pathKey = (row: TargetIdentity["mediaPaths"][number]) =>
		JSON.stringify([row.assetId, row.wirePath]);
	const wordKey = (row: TargetIdentity["columnWords"][number]) =>
		JSON.stringify([row.columnUuid, row.screen, row.word]);
	const without = <T>(
		rows: readonly T[],
		others: readonly T[],
		key: (row: T) => string,
	) => {
		const kept = new Set(others.map(key));
		return rows.filter((row) => !kept.has(key(row)));
	};

	const searchKey = (row: { searchUuid: string; endpointId: number }) =>
		JSON.stringify([row.searchUuid, row.endpointId]);
	const oldSearches = stored.projectSearches ?? [];
	const nextSearches = next.projectSearches ?? [];
	const goneSearches = without(oldSearches, nextSearches, searchKey);
	const newSearches = without(nextSearches, oldSearches, searchKey);
	const changesSearch = goneSearches.length > 0 || newSearches.length > 0;
	if (!sameTargetIdentity(stored, next)) {
		let sending = tx
			.selectFrom("hq_remote_writes")
			.select("id")
			.where("deployment_id", "=", deploymentId)
			.where(openRemoteWrite);
		if (!changesSearch)
			sending = sending.where("write_kind", "in", ["import", "media"]);
		if (await sending.executeTakeFirst()) {
			// Search bindings also gate creation and dependencies. A passive
			// refresh returns superseded before mutating any identity rows.
			if (changesSearch) throw new SearchConnectionInUseError(deploymentId);
			throw new HqReviewWriteInFlightError();
		}
		await tx
			.updateTable("app_deployments")
			.set({
				content_generation: crypto.randomUUID(),
				entry_point_manifest: null,
				entry_point_observation: null,
			})
			.where("id", "=", deploymentId)
			.where("content_generation", "is not", null)
			.execute();
	}

	/* Every stored row, read whole: a media row the read rule refused is no
	 * row of `stored`, and it goes too. */
	const storedPathRows = await tx
		.selectFrom("app_deployment_media_paths")
		.select(["media_asset_id", "wire_path"])
		.where("deployment_id", "=", deploymentId)
		.execute();
	const goneEntities = without(stored.entities, next.entities, entityKey);
	for (const row of goneEntities)
		await tx
			.deleteFrom("app_deployment_identities")
			.where("deployment_id", "=", deploymentId)
			.where("entity_kind", "=", row.entityKind)
			.where("nova_entity_uuid", "=", row.novaEntityUuid)
			.execute();
	const goneKeyed = without(stored.keyedCaseIds, next.keyedCaseIds, keyedKey);
	if (goneKeyed.length > 0)
		await tx
			.deleteFrom("app_deployment_keyed_case_ids")
			.where("deployment_id", "=", deploymentId)
			.where(
				sql<boolean>`nova_operation_uuid = ANY(${goneKeyed.map((row) => row.operationUuid)}::uuid[])`,
			)
			.execute();
	const keptPaths = new Set(next.mediaPaths.map(pathKey));
	const gonePaths = storedPathRows.filter(
		(row) =>
			!keptPaths.has(
				pathKey({ assetId: row.media_asset_id, wirePath: row.wire_path }),
			),
	);
	if (gonePaths.length > 0)
		await tx
			.deleteFrom("app_deployment_media_paths")
			.where("deployment_id", "=", deploymentId)
			.where(
				sql<boolean>`media_asset_id = ANY(${gonePaths.map((row) => row.media_asset_id)}::uuid[])`,
			)
			.execute();

	if (goneSearches.length)
		await tx
			.deleteFrom("app_deployment_search_bindings")
			.where("deployment_id", "=", deploymentId)
			.where(
				sql<boolean>`search_uuid = ANY(${goneSearches.map((row) => row.searchUuid)}::uuid[])`,
			)
			.execute();
	for (const rows of entityRowStatements(newSearches))
		await tx
			.insertInto("app_deployment_search_bindings")
			.values(
				rows.map((row) => ({
					deployment_id: deploymentId,
					search_uuid: row.searchUuid,
					endpoint_id: row.endpointId,
				})),
			)
			.execute();
	const profileKey = (
		row: NonNullable<TargetIdentity["installationProfiles"]>[number],
	) =>
		canonicalJsonText([
			row.uuid,
			row.key,
			row.practiceWorkerId ?? null,
			row.practiceWitness ?? null,
		]);
	const goneProfiles = without(
		stored.installationProfiles ?? [],
		next.installationProfiles ?? [],
		profileKey,
	);
	for (let offset = 0; offset < goneProfiles.length; offset += 1000)
		await tx
			.deleteFrom("app_deployment_installation_profiles")
			.where("deployment_id", "=", deploymentId)
			.where(
				"nova_profile_uuid",
				"in",
				goneProfiles.slice(offset, offset + 1000).map((row) => row.uuid),
			)
			.execute();
	const newProfiles = without(
		next.installationProfiles ?? [],
		stored.installationProfiles ?? [],
		profileKey,
	);
	// The deployment lock covers every batch, including all removals before insert.
	for (let offset = 0; offset < newProfiles.length; offset += 1000)
		await tx
			.insertInto("app_deployment_installation_profiles")
			.values(
				newProfiles.slice(offset, offset + 1000).map((row) => ({
					deployment_id: deploymentId,
					nova_profile_uuid: row.uuid,
					profile_key: row.key,
					practice_worker_id: row.practiceWorkerId ?? null,
					practice_witness: row.practiceWitness
						? JSON.stringify(row.practiceWitness)
						: null,
				})),
			)
			.execute();
	const goneWords = without(stored.columnWords, next.columnWords, wordKey);
	for (const row of goneWords)
		await tx
			.deleteFrom("app_deployment_column_field_words")
			.where("deployment_id", "=", deploymentId)
			.where("nova_column_uuid", "=", row.columnUuid)
			.where("screen", "=", row.screen)
			.execute();

	const newEntities = without(next.entities, stored.entities, entityKey);
	for (const rows of entityRowStatements(newEntities))
		await tx
			.insertInto("app_deployment_identities")
			.values(
				rows.map((row) => ({
					deployment_id: deploymentId,
					entity_kind: row.entityKind,
					nova_entity_uuid: row.novaEntityUuid,
					unique_id: row.uniqueId,
					xmlns: row.xmlns,
				})),
			)
			.execute();
	const newKeyed = without(next.keyedCaseIds, stored.keyedCaseIds, keyedKey);
	for (const rows of entityRowStatements(newKeyed))
		await tx
			.insertInto("app_deployment_keyed_case_ids")
			.values(
				rows.map((row) => ({
					deployment_id: deploymentId,
					nova_operation_uuid: row.operationUuid,
					case_type: row.caseType,
					case_id_prefix: row.prefix,
					local_case_id_prefix: row.localPrefix ?? null,
				})),
			)
			.execute();
	const storedPaths = new Set(
		storedPathRows.map((row) =>
			pathKey({ assetId: row.media_asset_id, wirePath: row.wire_path }),
		),
	);
	const newPaths = next.mediaPaths.filter(
		(row) => !storedPaths.has(pathKey(row)),
	);
	for (const rows of entityRowStatements(newPaths))
		await tx
			.insertInto("app_deployment_media_paths")
			.values(
				rows.map((row) => ({
					deployment_id: deploymentId,
					media_asset_id: row.assetId,
					wire_path: row.wirePath,
				})),
			)
			.execute();
	const newWords = without(next.columnWords, stored.columnWords, wordKey);
	for (const rows of entityRowStatements(newWords))
		await tx
			.insertInto("app_deployment_column_field_words")
			.values(
				rows.map((row) => ({
					deployment_id: deploymentId,
					nova_column_uuid: row.columnUuid,
					screen: row.screen,
					field_word: row.word,
				})),
			)
			.execute();
}

/**
 * The tags under which the Project's lookup tables are on a project space
 * through a workbook, by table id: each live mapping any of the Project's
 * apps holds there with its pushed name, and each table taken over from
 * there under the tag CommCare HQ held it by. A direct upload keeps such a
 * table under such a tag in its workbook
 * (`lib/export/boundaryFindings.ts::travelsAsJson`); a table that also has
 * a JSON destination there goes on through the JSON resources. `view`.
 */
export async function readWorkbookLookupTags(
	scope: DeploymentScope,
	target: DeploymentTargetKey,
): Promise<ReadonlyMap<string, ReadonlySet<string>>> {
	if (!roleAllowsApp(scope.role, "view")) throw deploymentNotFound();
	const db = await getAppDb();
	const [mapped, takenOver] = await Promise.all([
		db
			.selectFrom("app_deployment_resources as r")
			.innerJoin("app_deployments as d", "d.id", "r.deployment_id")
			.select(["r.nova_resource_id", "r.pushed_identity"])
			.where("d.project_id", "=", scope.projectId)
			.where("d.server", "=", target.server)
			.where("d.domain", "=", target.domain)
			.where("r.kind", "=", "lookup-table")
			.where("r.superseded_at", "is", null)
			.where("r.pushed_identity", "is not", null)
			.execute(),
		db
			.selectFrom("lookup_tables")
			.select(["id", "hq_canonical"])
			.where("project_id", "=", scope.projectId)
			.where("hq_server", "=", target.server)
			.where("hq_domain", "=", target.domain)
			.where("hq_taken_over_at", "is not", null)
			.execute(),
	]);
	const tags = new Map<string, Set<string>>();
	const add = (tableId: string, tag: string | null | undefined) => {
		if (typeof tag !== "string") return;
		const held = tags.get(tableId) ?? new Set<string>();
		held.add(tag);
		tags.set(tableId, held);
	};
	for (const row of mapped) add(row.nova_resource_id, row.pushed_identity);
	for (const row of takenOver)
		add(row.id, (row.hq_canonical as { tag?: unknown } | null)?.tag as string);
	return tags;
}

/** One live lookup-table mapping another app of the Project holds on a project space. */
export interface SiblingLookupMapping {
	readonly tableId: string;
	readonly appId: string;
	readonly remoteId: string;
	readonly pushedIdentity: string;
	readonly ownership: DeploymentResourceOwnership;
	readonly adoptedAt: string | null;
	readonly adoptedBy: string | null;
	/**
	 * Present where the mapping is the table's JSON destination on that
	 * project space (`lookup_json_destinations`, the same CommCare HQ table):
	 * a direct publish put it there through CommCare HQ's JSON resources, not
	 * a workbook, and keeps carrying it that way
	 * (`lib/export/boundaryFindings.ts::travelsAsJson`).
	 */
	readonly jsonDestination?: true;
}

/**
 * Live lookup-table mappings of the Project's other apps on one project
 * space, for the tables named: every app of the Project but `scope.appId`,
 * an app in recently deleted and a deployment that was ended included, since
 * what either put in CommCare HQ is still there. A mapping with no pushed
 * name says nothing about which table CommCare HQ holds under a tag, so it is
 * left out. Ordered by table, then the earliest adoption, then the oldest
 * mapping. `view`.
 *
 * A bring-in's read passes the app's derived id, which names no deployment
 * yet, so every app of the Project is a sibling; the birth passes its
 * transaction, so the answer is read under the locks it holds.
 */
export async function readSiblingLookupMappings(
	scope: DeploymentScope,
	target: DeploymentTargetKey,
	tableIds: readonly string[],
	tx?: Transaction<AppDatabase>,
): Promise<readonly SiblingLookupMapping[]> {
	if (!roleAllowsApp(scope.role, "view")) throw deploymentNotFound();
	if (tableIds.length === 0) return [];
	const db = tx ?? (await getAppDb());
	const rows = await db
		.selectFrom("app_deployment_resources as r")
		.innerJoin("app_deployments as d", "d.id", "r.deployment_id")
		.leftJoin("lookup_json_destinations as j", (join) =>
			join
				.onRef("j.project_id", "=", "d.project_id")
				.onRef("j.server", "=", "d.server")
				.onRef("j.domain", "=", "d.domain")
				.onRef("j.remote_table_id", "=", "r.remote_id")
				.on(sql<SqlBool>`j.table_id::text = r.nova_resource_id`),
		)
		.select([
			"r.nova_resource_id",
			"d.app_id",
			"r.remote_id",
			"r.pushed_identity",
			"r.ownership",
			"r.adopted_at",
			"r.adopted_by",
			"j.table_id as json_table_id",
		])
		.where("d.project_id", "=", scope.projectId)
		.where("d.server", "=", target.server)
		.where("d.domain", "=", target.domain)
		.where("d.app_id", "<>", scope.appId)
		.where("r.kind", "=", "lookup-table")
		.where("r.superseded_at", "is", null)
		.where("r.pushed_identity", "is not", null)
		.where(sql<SqlBool>`r.nova_resource_id = ANY(${sql.val(tableIds)}::text[])`)
		.orderBy("r.nova_resource_id")
		.orderBy("r.adopted_at", (order) => order.asc().nullsLast())
		.orderBy("r.created_at")
		.orderBy("r.id")
		.execute();
	return rows.map((row) => {
		const ownership = deploymentResourceOwnershipSchema.safeParse(
			row.ownership,
		);
		if (!ownership.success) {
			throw new Error(
				`A deployment records "${row.ownership}" ownership, which Nova does not know.`,
			);
		}
		if (row.pushed_identity === null) {
			throw new Error(
				"A lookup table mapping read for its pushed name holds none.",
			);
		}
		return {
			tableId: row.nova_resource_id,
			appId: row.app_id,
			remoteId: row.remote_id,
			pushedIdentity: row.pushed_identity,
			ownership: ownership.data,
			adoptedAt: isoOrNull(row.adopted_at),
			adoptedBy: row.adopted_by,
			...(row.json_table_id !== null && { jsonDestination: true as const }),
		};
	});
}

/** A project space this app's content is on, with the HQ app that holds it. */
export interface ReachedDeploymentTargetRow {
	readonly server: CommCareServer;
	readonly domain: string;
	readonly hqAppId: string;
	/**
	 * The target's empty case list text flag (`lib/commcare` names it) as the last publish read it;
	 * false where no publish has read it.
	 */
	readonly emptyCaseListText: boolean;
	/** How many HQ apps the deployment held before this one: its superseded `app` mappings. */
	readonly earlierHqApps: number;
	/** The live app mapping is one Nova brought in (`ownership` `adopted`). */
	readonly adopted: boolean;
}

/**
 * Every project space this app's content is on: each deployment that
 * displays as uploaded and whose live app mapping is not reported gone and
 * holds content. A mapping to the empty shell of a first publish is never
 * among them, whatever the record displays.
 */
export async function readReachedDeploymentTargets(
	from: DeploymentReadFrom,
): Promise<readonly ReachedDeploymentTargetRow[]> {
	const deployments = await readDeploymentsForApp(from);
	return deployments.flatMap((view) => {
		const remote = publishedRemoteApp(view);
		if (
			remote === null ||
			!deploymentDisplaysAsReached(view.deployment, "uploaded")
		) {
			return [];
		}
		return [
			{
				server: view.deployment.server,
				domain: view.deployment.domain,
				hqAppId: remote.remoteId,
				emptyCaseListText: view.deployment.targetEmptyCaseListText === true,
				earlierHqApps: view.superseded.filter(
					(resource) => resource.kind === "app",
				).length,
				adopted: remote.ownership === "adopted",
			},
		];
	});
}

/** Who holds an HQ app that is already in Nova, as the viewer may know it. */
export type HqAppClaimView =
	/** The viewer is a member of the holding Project. */
	| {
			readonly remoteAppId: string;
			readonly kind: "open";
			readonly appId: string;
			readonly appName: string;
	  }
	| {
			readonly remoteAppId: string;
			readonly kind: "elsewhere";
			/** When the holder's mapping began: `adopted_at`, or the mapping's `created_at`. */
			readonly at: string;
			/** Who to ask: the person who brought the app in or first published it there, while they
			 *  are a member of that Project, else its owners. */
			readonly contact: {
				readonly role: "person" | "owners";
				readonly names: readonly string[];
			};
	  };

interface HqAppClaimRow {
	readonly remote_id: string;
	readonly app_id: string;
	readonly app_name: string;
	readonly began_at: Date;
	readonly viewer_is_member: boolean;
	readonly person_is_member: boolean;
	readonly person_name: string | null;
	readonly owner_names: readonly (string | null)[];
}

/**
 * Which of these CommCare HQ apps a live Nova app already publishes to, as
 * the viewer may know each holder. An HQ app no live Nova app holds is
 * absent: it is free. A holder in recently deleted holds nothing.
 *
 * Advice for the picker and the reading, never authority: the claim itself
 * is decided by `lib/db/hqAppClaims.ts::claimHqAppInTransaction` in the
 * birth's transaction. It answers only about apps CommCare HQ itself said,
 * in this request, the key reaches (`seen`, which only HQ's list and HQ's
 * answer with an app's document make), so a key HQ no longer answers learns
 * nothing of who holds an app; this reads nothing of CommCare HQ. For a
 * Project the viewer is not part of, neither the Project's name nor the
 * app's is returned.
 */
export async function readHqAppClaims(input: {
	readonly viewerUserId: string;
	readonly seen: HqAppsSeen;
}): Promise<readonly HqAppClaimView[]> {
	const { server, domain } = input.seen;
	const remoteAppIds = [...input.seen.remoteAppIds];
	if (remoteAppIds.length === 0) return [];
	const db = await getAppDb();
	/* The person is whoever began the mapping: the adopter of an adopted one,
	 * the deployment's creator for one Nova created. */
	const { rows } = await sql<HqAppClaimRow>`
		SELECT mapping.remote_id, app.id AS app_id, app.app_name,
			COALESCE(mapping.adopted_at, mapping.created_at) AS began_at,
			EXISTS (
				SELECT 1 FROM auth_member AS viewer
				WHERE viewer."organizationId" = app.project_id
					AND viewer."userId" = ${input.viewerUserId}
			) AS viewer_is_member,
			EXISTS (
				SELECT 1 FROM auth_member AS person_member
				WHERE person_member."organizationId" = app.project_id
					AND person_member."userId" = holder.person_id
			) AS person_is_member,
			person.name AS person_name,
			ARRAY(
				SELECT owner_user.name
				FROM auth_member AS owner_member
				LEFT JOIN auth_user AS owner_user ON owner_user.id = owner_member."userId"
				WHERE owner_member."organizationId" = app.project_id
					AND 'owner' = ANY(string_to_array(owner_member.role, ','))
				ORDER BY owner_user.name COLLATE "C", owner_member."userId" COLLATE "C"
			) AS owner_names
		FROM app_deployment_resources AS mapping
		JOIN app_deployments AS deployment ON deployment.id = mapping.deployment_id
		JOIN apps AS app ON app.id = deployment.app_id AND app.deleted_at IS NULL
		CROSS JOIN LATERAL (
			SELECT CASE WHEN mapping.ownership = 'adopted'
				THEN mapping.adopted_by ELSE deployment.created_by END AS person_id
		) AS holder
		LEFT JOIN auth_user AS person ON person.id = holder.person_id
		WHERE mapping.server = ${server} AND mapping.domain = ${domain}
			AND mapping.remote_id = ANY(${remoteAppIds}::text[])
			AND mapping.kind = 'app' AND mapping.superseded_at IS NULL
			AND mapping.released_at IS NULL
		ORDER BY mapping.remote_id COLLATE "C"
	`.execute(db);
	return rows.map((row): HqAppClaimView => {
		if (row.viewer_is_member) {
			return {
				remoteAppId: row.remote_id,
				kind: "open",
				appId: row.app_id,
				appName: row.app_name,
			};
		}
		return {
			remoteAppId: row.remote_id,
			kind: "elsewhere",
			at: row.began_at.toISOString(),
			contact: row.person_is_member
				? {
						role: "person",
						names: [row.person_name ?? FORMER_MEMBER_NAME],
					}
				: {
						role: "owners",
						names: row.owner_names.map((name) => name ?? FORMER_MEMBER_NAME),
					},
		};
	});
}

async function loadWithinTransaction(
	tx: Transaction<AppDatabase>,
	deploymentId: string,
): Promise<DeploymentWithResources> {
	const row = await tx
		.selectFrom("app_deployments")
		.selectAll()
		.where("id", "=", deploymentId)
		.executeTakeFirst();
	if (row === undefined) throw deploymentNotFound();
	/* Every caller holds the app row and the deployment row in `tx`. */
	const resources = await loadResources(tx as LockedLedger, [deploymentId]);
	return {
		deployment: toDeploymentRecord(row),
		...(resources.get(deploymentId) ?? NO_DEPLOYMENT_LEDGER),
	};
}

/** The deployment row of the scope's app on the target, `FOR UPDATE`. */
async function lockDeploymentRow(
	tx: Transaction<AppDatabase>,
	scope: DeploymentScope,
	target: DeploymentTargetKey,
): Promise<Selectable<AppDeploymentsTable>> {
	const row = await tx
		.selectFrom("app_deployments")
		.selectAll()
		.where("app_id", "=", scope.appId)
		.where("project_id", "=", scope.projectId)
		.where("server", "=", target.server)
		.where("domain", "=", target.domain)
		.forUpdate()
		.executeTakeFirst();
	if (row === undefined) throw deploymentNotFound();
	return row;
}

/**
 * Every write below is one transaction over the FRESH row.
 *
 * There is deliberately no cross-transaction lock around a publish or a
 * refresh, because both spend seconds to minutes talking to CommCare HQ
 * and a lock that spans that time has to hold a database session across
 * it: a pooled connection pinned idle while HQ thinks. Instead, each
 * write locks the app row, takes the deployment row `FOR UPDATE`, applies
 * the pure state-machine fold to what the row says NOW, and commits. A
 * fold computed against a snapshot another writer has since replaced can
 * therefore never land: the fold happens after the lock, not before it.
 *
 * What keeps interleaved network work honest is that every fold states
 * its precondition against the fresh row instead of assuming one:
 * `applyAttemptOutcome` changes nothing once the target displays as
 * reached, and an observation is applied only while the mapping it
 * observed is still the active one (`applyDeploymentObservation`).
 *
 * A publish's writes carry `expectedEndings`, the count of endings the
 * publish read first: where the locked row holds another count, the
 * deployment was ended since, and the write throws `DeploymentEndedError`
 * having written nothing, so a publish never records a mapping to the HQ
 * app a person stopped publishing to.
 */
async function withDeploymentRow<T>(
	scope: DeploymentScope,
	target: DeploymentTargetKey,
	options: { readonly ensure: boolean } & Partial<DeploymentFence>,
	body: (
		tx: Transaction<AppDatabase>,
		row: Selectable<AppDeploymentsTable>,
		role: string,
	) => Promise<T>,
): Promise<T> {
	return withAppTx(async (tx) => {
		const role = await lockAppForDeploymentWrite(tx, scope, "edit");
		if (options.ensure) {
			/* Creation is the honest starting state, not a placeholder:
			 * `preflight` means "prerequisites are being checked and nothing
			 * has been sent", which is exactly true of a record that has just
			 * come into existence. */
			await tx
				.insertInto("app_deployments")
				.values({
					app_id: scope.appId,
					project_id: scope.projectId,
					server: target.server,
					domain: target.domain,
					state: "preflight",
					resume_phase: null,
					phases: JSON.stringify(NO_DEPLOYMENT_PHASE_OUTCOMES),
					created_by: scope.actorUserId,
				})
				.onConflict((conflict) =>
					conflict
						.columns(["app_id", "project_id", "server", "domain"])
						.doNothing(),
				)
				.execute();
		}
		const row = await lockDeploymentRow(tx, scope, target);
		if (
			options.expectedEndings !== undefined &&
			options.expectedEndings !== row.endings
		) {
			throw new DeploymentEndedError(
				row.id,
				options.expectedEndings,
				row.endings,
			);
		}
		await holdSearchConnections(tx, row.id, options.searchConnections);
		return body(tx, row, role);
	});
}

/** The app row lock and deployment row lock that protect an accepted edit are
 * held by the caller. An initial preflight row with no remote app has the same
 * search state as a destination that has never been configured. */
async function projectSearchDestinationIn(
	tx: Transaction<AppDatabase>,
	scope: DeploymentScope,
	target: DeploymentTargetKey,
	row:
		| Pick<
				Selectable<AppDeploymentsTable>,
				"id" | "endings" | "content_generation"
		  >
		| undefined,
	reader: typeof loadAppInTransaction = loadAppInTransaction,
) {
	const app = await reader(tx, scope.appId);
	if (!app || app.project_id !== scope.projectId || app.deleted_at !== null)
		throw deploymentNotFound();
	const doc = hydratePersistedBlueprint(app.blueprint);
	const stored = row
		? await readTargetIdentityRows(tx, row.id, {
				appId: scope.appId,
				server: target.server,
			})
		: EMPTY_TARGET_IDENTITY;
	const remote =
		row &&
		(await tx
			.selectFrom("app_deployment_resources")
			.select(["id", "remote_id", "push_token"])
			.where("deployment_id", "=", row.id)
			.where("kind", "=", "app")
			.where("superseded_at", "is", null)
			.where("released_at", "is", null)
			.executeTakeFirst());
	const version = createHash("sha256")
		.update(
			JSON.stringify([
				scope.actorUserId,
				scope.role,
				scope.appId,
				scope.projectId,
				target.server,
				target.domain,
				app.mutation_seq,
				row?.endings ?? 0,
				row?.content_generation ?? null,
				remote ? [remote.id, remote.remote_id, remote.push_token] : null,
				canonicalTargetIdentity(stored).projectSearches ?? [],
			]),
		)
		.digest("hex");
	const searches = projectSearchDestinationRows(doc, stored.projectSearches);
	return { doc, stored, review: { version, searches } };
}

export async function inspectProjectSearchDestination(
	scope: DeploymentScope,
	target: DeploymentTargetKey,
	capability: "view" | "edit" = "view",
) {
	return withDeploymentReadSnapshot(scope, capability, async (snapshot) => {
		const row = await snapshot.db
			.selectFrom("app_deployments")
			.select(["id", "endings", "content_generation"])
			.where("app_id", "=", scope.appId)
			.where("project_id", "=", scope.projectId)
			.where("server", "=", target.server)
			.where("domain", "=", target.domain)
			.executeTakeFirst();
		const { doc, review } = await projectSearchDestinationIn(
			snapshot.db,
			{ ...scope, role: snapshot.role },
			target,
			row,
			loadAppInRepeatableReadSnapshot,
		);
		return { doc, review };
	});
}

export async function saveProjectSearchDestination(
	scope: DeploymentScope,
	target: DeploymentTargetKey,
	edit: ProjectSearchDestinationEdit,
	requireManagement?: HqManagementGrant,
) {
	return withDeploymentRow(
		scope,
		target,
		{ ensure: true },
		async (tx, row, role) => {
			await (requireManagement ?? scope.requireOperation)?.(tx);
			const currentScope = { ...scope, role };
			const { review, stored } = await projectSearchDestinationIn(
				tx,
				currentScope,
				target,
				row,
			);
			if (review.version !== edit.version)
				throw new DeploymentError(
					"invalid",
					"This app or destination changed. Review its searches again before connecting them.",
				);
			const current = new Set(
				review.searches.map((search) => search.searchUuid),
			);
			const submitted = new Set(
				edit.bindings.map((binding) => binding.searchUuid),
			);
			if (
				current.size !== edit.bindings.length ||
				submitted.size !== current.size ||
				edit.bindings.some((binding) => !current.has(binding.searchUuid))
			)
				throw new DeploymentError(
					"invalid",
					"Choose a destination for each search in the current app.",
				);
			const inactive = new Map(
				review.searches
					.filter((search) => !search.menus.length)
					.map((search) => [search.searchUuid, search.endpointId]),
			);
			if (
				edit.bindings.some(
					({ searchUuid, endpointId }) =>
						endpointId !== null &&
						inactive.has(searchUuid) &&
						inactive.get(searchUuid) !== endpointId,
				)
			) {
				throw new DeploymentError(
					"invalid",
					"Choose this search in a menu before connecting it to a new ID.",
				);
			}
			const bindings = edit.bindings.flatMap(({ searchUuid, endpointId }) =>
				endpointId === null ? [] : [{ searchUuid, endpointId }],
			);
			if (
				new Set(bindings.map((binding) => binding.endpointId)).size !==
				bindings.length
			)
				throw new DeploymentError(
					"invalid",
					"Two searches use the same ID in this project space. Choose a different ID, or use one shared search in the app.",
				);
			const next = { ...stored, projectSearches: bindings };
			if (!sameTargetIdentity(stored, next)) {
				try {
					await writeTargetIdentityInTransaction(
						tx,
						row.id,
						{ appId: scope.appId, server: target.server },
						{ read: stored, next },
					);
				} catch (error) {
					if (!(error instanceof SearchConnectionInUseError)) throw error;
					throw new DeploymentError(
						"invalid",
						"A publish is sending this app. Review its searches again after the publish finishes.",
					);
				}
				await notifyAppDeployments(tx, scope.appId);
			}
			return (await projectSearchDestinationIn(tx, currentScope, target, row))
				.review;
		},
	);
}

/** The count of endings a publish read first, which each of its store writes carries. */
export interface DeploymentFence {
	readonly manageInstallations?: HqManagementGrant | null;
	readonly expectedEndings: number;
	/** Only the services this publish will dispatch to. */
	readonly searchConnections?: TargetIdentity["projectSearches"];
}

async function holdSearchConnections(
	tx: Transaction<AppDatabase>,
	deploymentId: string,
	expected: TargetIdentity["projectSearches"],
) {
	if (!expected?.length) return;
	const rows = await tx
		.selectFrom("app_deployment_search_bindings")
		.select(["search_uuid", "endpoint_id"])
		.where("deployment_id", "=", deploymentId)
		.where(
			sql<boolean>`search_uuid = ANY(${expected.map((row) => row.searchUuid)}::uuid[])`,
		)
		.execute();
	const current = new Map(
		rows.map((row) => [row.search_uuid, row.endpoint_id]),
	);
	if (expected.some((row) => current.get(row.searchUuid) !== row.endpointId))
		throw new DeploymentError(
			"stale",
			"The search connections changed during this publish. Review the destination and publish again to use its current searches.",
		);
}

/** A fresh local publish decision needs the current credential for either the
 * requested management or the protected physical deployment under this lock. */
async function authorizePublishDecision(
	tx: Transaction<AppDatabase>,
	scope: DeploymentScope,
	deploymentId: string,
	grant?: HqManagementGrant | null,
) {
	if (grant) await grant(tx);
	else if (
		scope.requireInstallationManagement &&
		(await deploymentManagesInstallations(tx, deploymentId))
	)
		await scope.requireInstallationManagement(tx);
}

/** A placement or Project-data refresh starts outside the deployment row.
 * Lock the app first (also serializing a first target's creation), then the
 * exact target. Only requested or currently held management consumes the
 * additional grant. A prior portable/identity read cannot attest to a
 * pending review written by a different publisher.
 */
export function publishManagementGrant(
	scope: DeploymentScope,
	target: DeploymentTargetKey,
	requested: boolean,
	grant: HqManagementGrant | null | undefined,
): HqManagementGrant | null {
	if (!grant) return null;
	const check = async (tx: Transaction<AppDatabase>) => {
		const app = await tx
			.selectFrom("apps")
			.select(["project_id", "deleted_at"])
			.where("id", "=", scope.appId)
			.forUpdate()
			.executeTakeFirst();
		await authorizeDeploymentApp(app, scope, "edit", "write", (projectId) =>
			projectRoleForInTransaction(tx, scope.actorUserId, projectId),
		);
		const row = await tx
			.selectFrom("app_deployments")
			.select("id")
			.where("app_id", "=", scope.appId)
			.where("project_id", "=", scope.projectId)
			.where("server", "=", target.server)
			.where("domain", "=", target.domain)
			.forUpdate()
			.executeTakeFirst();
		if (
			requested ||
			(row && (await deploymentManagesInstallations(tx, row.id)))
		)
			await grant(tx);
	};
	return (tx) => (tx ? check(tx) : withAppTx(check));
}

/** An operation's session or credential grant, for a transaction that also
 * reads the existing app: the app row is locked shared before the grant, as
 * every existing-app transaction locks its app first (lib/db/CLAUDE.md). The
 * grant takes the membership gate (`lib/auth/dataGrant.ts::lockCurrentProjectGrant`),
 * and a transaction holding the gate while it waits for an app row would
 * queue a blueprint commit, which holds that row and wants the gate, behind
 * a membership change waiting for the gate. `grant` must not lock the app
 * row for update; an installation grant does, and runs first on its own
 * (`publishManagementGrant`). Called with no transaction, the grant runs in
 * its own, which reads no app. */
export function appFirstGrant(
	appId: string,
	grant: HqManagementGrant | null | undefined,
): HqManagementGrant | null {
	if (!grant) return null;
	return async (tx, afterInstallationImport) => {
		if (tx)
			await tx
				.selectFrom("apps")
				.select("id")
				.where("id", "=", appId)
				.forShare()
				.execute();
		await grant(tx, afterInstallationImport);
	};
}

/** The concrete remote request whose answer supplies this failure. */
export type PublishWriteResponse = {
	readonly kind: "create" | "import" | "workbook" | "places";
	readonly writeIds: readonly string[];
};

/** Refuse a publish's write where the deployment was ended since the publish read it. */
function holdFence(
	row: Selectable<AppDeploymentsTable>,
	expectedEndings: number,
): void {
	if (row.endings !== expectedEndings)
		throw new DeploymentEndedError(row.id, expectedEndings, row.endings);
}

/** How CommCare HQ ended some of the writes a record states the outcome of. */
export interface WritesEnded {
	readonly writeIds: readonly string[];
	readonly how: RemoteWriteSettlement;
}

/**
 * The admitted writes a record states the outcome of, which authorize it:
 * what a write Nova let out to CommCare HQ made is recorded on the authority
 * of that write's admission (`lockAppForAdmittedRecord`), whether or not the
 * app is still live and its caller may still edit it. `settle` says how
 * CommCare HQ ended the writes this record is the last word on, and they are
 * settled in the record's own transaction, so each stays open, holding off
 * every transition its admission holds off, until what it made is recorded.
 */
export interface AdmittedRecord {
	readonly writeIds: readonly string[];
	readonly settle: readonly WritesEnded[];
}

/**
 * What the caller of a record may do with the deployment now, read in the
 * record's own transaction by the one authorization every deployment read and
 * write makes (`authorizeDeploymentApp`): `read` where the app is live in the
 * scope's Project and the caller is a member allowed to view it, `edit` where
 * they may also edit it. A record with no admission behind it is authorized
 * at `edit`, so its caller holds both.
 */
interface RecordAccess {
	readonly read: boolean;
	readonly edit: boolean;
}

/** One thing a caller's admitted writes put on CommCare HQ, as their record names it. */
export interface LandedResource {
	readonly kind: DeploymentResourceKind;
	/** The Nova app, table, place or persona it stands for. */
	readonly novaResourceId: string;
	/** Its id on CommCare HQ. */
	readonly remoteId: string;
	/** Its name there, for the kinds that have one: a table's tag, a place's site code, a worker's username. */
	readonly pushedIdentity: string | null;
}

/**
 * What a record of a caller's writes answers that caller. `landed` is what
 * the writes it records put on CommCare HQ, which is the caller's own work
 * and always theirs to know. `deployment` is the record as it now stands,
 * only where the caller may read the deployment now (`RecordAccess`): a
 * record rests on the admissions of the writes it states, not on the caller
 * still belonging to the app's Project, so a publisher removed from it, or
 * whose app was deleted, between the admission and the record still has what
 * they made recorded, and is answered `null`, never the record's other
 * members' names, confirmations or history.
 */
export interface RecordAnswer {
	readonly landed: readonly LandedResource[];
	readonly deployment: DeploymentWithResources | null;
}

/**
 * What the record of an import answers: `RecordAnswer`, and the tables and
 * places the imported content stands on as the record holds them once it
 * lands, which the publish's entry-point manifest names whether or not its
 * caller may read the deployment. Never answered to a person: it is the
 * publish's own evidence for a later deep-link check.
 */
export interface RecordedImport extends RecordAnswer {
	/** This import's mapping token, or null when a later import already stood there. */
	readonly pushToken: string | null;
	readonly dependencies: PublishedEntryPointManifest["dependencies"];
	/** HQ acknowledged content from a retired fold after its admission expired. */
	readonly obsoleteFold?: true;
	/** The app import answered after another claim took over this HQ app. */
	readonly obsoleteClaim?: true;
	/** A reviewed save on this claim is at least as recent, or this acknowledgement cannot order itself against it. */
	readonly retainedTake?: true;
	/** A later read of this HQ app stood before the accepted import recorded. */
	readonly laterObservation?: {
		readonly digest: string | null;
		readonly compatible: boolean;
	};
}

/** The live table and place mappings of a deployment, as an entry-point manifest names them. */
async function contentDependencies(
	tx: Transaction<AppDatabase>,
	deploymentId: string,
): Promise<PublishedEntryPointManifest["dependencies"]> {
	const rows = await tx
		.selectFrom("app_deployment_resources")
		.select(["kind", "nova_resource_id", "remote_id", "pushed_identity"])
		.where("deployment_id", "=", deploymentId)
		.where("kind", "in", ["lookup-table", "location"])
		.where("superseded_at", "is", null)
		.orderBy("created_at", "asc")
		.execute();
	return rows.flatMap((row) =>
		row.kind === "lookup-table" || row.kind === "location"
			? [
					{
						kind: row.kind,
						novaResourceId: row.nova_resource_id,
						remoteId: row.remote_id,
						pushedIdentity: row.pushed_identity,
					},
				]
			: [],
	);
}

/** The answer to a record of `landed`, in its own transaction, for a caller with `access`. */
async function answerRecord(
	tx: Transaction<AppDatabase>,
	deploymentId: string,
	access: RecordAccess,
	landed: readonly LandedResource[],
): Promise<RecordAnswer> {
	return {
		landed,
		deployment: access.read
			? await loadWithinTransaction(tx, deploymentId)
			: null,
	};
}

/** What one recorded mapping put on CommCare HQ, without who adopted it. */
function landedResource(input: RecordRemoteResourceInput): LandedResource {
	return {
		kind: input.kind,
		novaResourceId: input.novaResourceId,
		remoteId: input.remoteId,
		pushedIdentity: input.pushedIdentity ?? null,
	};
}

/**
 * `body` over the deployment row, as the record of what admitted writes made.
 * Where `record.admitted` names writes, the record rests on their admissions
 * (`lockAppForAdmittedRecord`); otherwise it is authorized as every deployment
 * write is (`lockAppForDeploymentWrite`, `edit` on a live app), so a record
 * with no admission behind it is refused for a deleted app or a caller who
 * may no longer edit. It holds no fence: `body` reads `row.endings`, since an
 * ending keeps some records and refuses others. `body` is told what the
 * caller may do with the deployment now (`RecordAccess`): whether they may
 * edit the live app, which a reconcile against the document needs, and
 * whether they may read it, which decides what the record answers them
 * (`answerRecord`). The writes `admitted.settle` names are settled in the
 * same transaction, and also where `body` throws `DeploymentEndedError`, once
 * it has rolled back, since no record of them comes after that.
 */
async function withRecordRow<T>(
	scope: DeploymentScope,
	target: DeploymentTargetKey,
	record: {
		readonly admitted: AdmittedRecord | undefined;
		/** The kinds of admitted write this record states the outcome of. */
		readonly writeKinds: readonly HqRemoteWriteKind[];
		readonly liveDecision?: Pick<DeploymentFence, "manageInstallations">;
		/** At least one admitted transport for every resource kind being recorded. */
		readonly requiredWriteGroups?: readonly (readonly HqRemoteWriteKind[])[];
	},
	body: (
		tx: Transaction<AppDatabase>,
		row: Selectable<AppDeploymentsTable>,
		access: RecordAccess,
	) => Promise<T>,
): Promise<T> {
	const writeIds = record.admitted?.writeIds ?? [];
	const settle = record.admitted?.settle ?? [];
	const knownIds = new Set(writeIds);
	if (settle.some((ended) => ended.writeIds.some((id) => !knownIds.has(id)))) {
		throw new Error(
			"A record settles only the writes it rests on, and was asked to settle one it does not name in its writeIds.",
		);
	}
	try {
		return await withAppTx(async (tx) => {
			let access: RecordAccess = { read: true, edit: true };
			if (writeIds.length === 0)
				await lockAppForDeploymentWrite(tx, scope, "edit");
			else
				access = await lockAppForAdmittedRecord(
					tx,
					scope,
					target,
					writeIds,
					record.writeKinds,
					record.requiredWriteGroups,
				);
			const row = await lockDeploymentRow(tx, scope, target);
			if (!writeIds.length && record.liveDecision)
				await authorizePublishDecision(
					tx,
					scope,
					row.id,
					record.liveDecision.manageInstallations,
				);
			const result = await body(tx, row, access);
			for (const ended of settle)
				await settleRemoteWritesIn(tx, ended.writeIds, ended.how);
			return result;
		});
	} catch (error) {
		if (error instanceof DeploymentEndedError) {
			for (const ended of settle) {
				try {
					await settleRemoteWrites(ended.writeIds, ended.how);
				} catch (settleError) {
					log.error(
						"[deployment] could not settle a write whose record an ending refused",
						settleError,
						{ writes: ended.writeIds.length, how: ended.how.kind },
					);
				}
			}
		}
		throw error;
	}
}

function progressUpdate(
	next: Pick<DeploymentRecord, "state" | "resumePhase">,
	phases: DeploymentPhaseOutcomes,
	now: Date,
) {
	return {
		state: next.state,
		resume_phase: next.resumePhase,
		phases: JSON.stringify(sharedDeploymentPhases(phases)),
		updated_at: now,
	};
}

/**
 * Fold one publish-attempt outcome into the target's record.
 *
 * The fold is `applyAttemptOutcome`, applied to the row as it stands
 * inside the transaction: a refused attempt against a target that already
 * holds the app changes nothing (the refusal is the ATTEMPT's to report),
 * and in that case nothing is written. `ensure` creates the record first,
 * for the one caller allowed to bring it into existence: a publish whose
 * preflight just proved the target reachable.
 *
 * `confirmations` are what a person confirmed about the project space for
 * this publish, stored only with a succeeded preflight: a refused attempt
 * stores none, so the caller sends them again until an attempt passes. Each
 * is attributed to the scope's actor, and one already in force is kept as
 * it is, so its first confirmer stays on record.
 *
 * `expectedEndings` is the count of endings the publish read first, 0 where
 * the target had no record yet.
 */
export async function foldDeploymentAttempt(
	scope: DeploymentScope,
	target: DeploymentTargetKey,
	phase: DrivenDeploymentPhase,
	outcome: DeploymentPhaseOutcome,
	options: DeploymentFence & {
		readonly ensure?: boolean;
		readonly responseTo?: PublishWriteResponse;
		readonly confirmations?: readonly DeploymentConfirmationKey[];
		/**
		 * The confirmations CommCare HQ's own answer contradicted, withdrawn in
		 * this fold: a first publish's `hq_plan_lacks_web_apps` stop withdraws
		 * the `web-apps` plan feature. Only with a failed `resources` outcome.
		 */
		readonly withdraw?: readonly DeploymentConfirmationKey[];
	},
): Promise<DeploymentWithResources> {
	const confirmations = options.confirmations ?? [];
	const withdraw = options.withdraw ?? [];
	if (
		confirmations.length > 0 &&
		(phase !== "preflight" || outcome.status !== "succeeded")
	) {
		throw new Error(
			"A confirmation is stored only with a preflight that passed, and this fold was not one.",
		);
	}
	if (
		withdraw.length > 0 &&
		(phase !== "resources" || outcome.status !== "failed")
	) {
		throw new Error(
			"A confirmation is withdrawn by a publish only where CommCare HQ's own answer contradicted it, at resources, and this fold was not one.",
		);
	}
	return withDeploymentRow(
		scope,
		target,
		{
			ensure: options.ensure === true,
			expectedEndings: options.expectedEndings,
		},
		async (tx, row) => {
			if (phase === "preflight") await scope.requireOperation?.(tx);
			const record = toDeploymentRecord(row);
			const next = applyAttemptOutcome(record, phase, outcome);
			if (
				options.ensure ||
				next !== record ||
				confirmations.length ||
				withdraw.length
			) {
				const reply = options.responseTo;
				if (reply) {
					const appOperation =
						reply.kind === "create" || reply.kind === "import";
					if (
						outcome.status !== "failed" ||
						outcome.failure.code !==
							(appOperation
								? "hq_rejected_upload"
								: "hq_rejected_resource_push") ||
						options.ensure ||
						withdraw.length ||
						confirmations.length ||
						!reply.writeIds.length ||
						phase !== (reply.kind === "import" ? "upload" : "resources")
					) {
						throw new Error(
							"A remote reply can account only for its own failed publish operation.",
						);
					}
					await verifyAdmittedWrites(tx, scope, target, reply.writeIds, [
						reply.kind,
					]);
				} else
					await authorizePublishDecision(
						tx,
						scope,
						row.id,
						options.manageInstallations,
					);
			}
			if (next !== record) {
				await tx
					.updateTable("app_deployments")
					.set(progressUpdate(next, next.phases, new Date()))
					.where("id", "=", row.id)
					.execute();
			}
			await insertDeploymentConfirmationsInTransaction(
				tx,
				row.id,
				scope.actorUserId,
				confirmations,
			);
			let withdrew = false;
			for (const key of withdraw) {
				const withdrawn = await tx
					.updateTable("app_deployment_confirmations")
					.set({ withdrawn_by: scope.actorUserId, withdrawn_at: sql`now()` })
					.where("deployment_id", "=", row.id)
					.where("kind", "=", key.kind)
					.where("subject", "=", confirmationSubject(key))
					.where("withdrawn_at", "is", null)
					.executeTakeFirst();
				if (Number(withdrawn.numUpdatedRows) > 0) withdrew = true;
			}
			if (next !== record || confirmations.length > 0 || withdrew) {
				/* Delivered on commit, so connected tabs re-resolve what
				 * Preview may name only once the fold is visible. */
				await notifyAppDeployments(tx, scope.appId);
			}
			return loadWithinTransaction(tx, row.id);
		},
	);
}

/**
 * Record what a person confirmed about a deployment's project space, inside a
 * caller's transaction. Each key is attributed to `actorUserId`; one already
 * in force is kept as it is, so its first confirmer stays on record. Which
 * writes may confirm is the caller's rule: a passed preflight's fold, and the
 * birth of an app brought in from CommCare HQ.
 */
async function insertDeploymentConfirmationsInTransaction(
	tx: Transaction<AppDatabase>,
	deploymentId: string,
	actorUserId: string,
	keys: readonly DeploymentConfirmationKey[],
): Promise<void> {
	if (keys.length === 0) return;
	await tx
		.insertInto("app_deployment_confirmations")
		.values(
			keys.map((key) => ({
				deployment_id: deploymentId,
				kind: key.kind,
				subject: confirmationSubject(key),
				confirmed_by: actorUserId,
			})),
		)
		.onConflict((conflict) =>
			conflict
				.columns(["deployment_id", "kind", "subject"])
				.where("withdrawn_at", "is", null)
				.doNothing(),
		)
		.execute();
}

/**
 * Withdraw what a person confirmed about the project space, so the next
 * publish asks again. The row is kept with who withdrew it and when; a
 * subject with no confirmation in force changes nothing.
 */
export async function withdrawDeploymentConfirmation(
	scope: DeploymentScope,
	target: DeploymentTargetKey,
	key: DeploymentConfirmationKey,
): Promise<DeploymentWithResources> {
	return withDeploymentRow(
		scope,
		target,
		{ ensure: false },
		async (tx, row) => {
			await scope.requireOperation?.(tx);
			const withdrawn = await tx
				.updateTable("app_deployment_confirmations")
				.set({ withdrawn_by: scope.actorUserId, withdrawn_at: sql`now()` })
				.where("deployment_id", "=", row.id)
				.where("kind", "=", key.kind)
				.where("subject", "=", confirmationSubject(key))
				.where("withdrawn_at", "is", null)
				.executeTakeFirst();
			if (Number(withdrawn.numUpdatedRows) > 0) {
				await notifyAppDeployments(tx, scope.appId);
			}
			return loadWithinTransaction(tx, row.id);
		},
	);
}

/** Everything an app brought in from CommCare HQ records about where it came from. */
export interface AdoptedDeploymentWrite {
	readonly appId: string;
	readonly projectId: string;
	readonly actorUserId: string;
	readonly target: DeploymentTargetKey;
	readonly remoteAppId: string;
	/** HQ's save counter the create's own bracketed read held. */
	readonly remoteRevision: number;
	/** The birth's sequence. */
	readonly pushedRevision: number;
	readonly baseline: AppBaselineWrite & { readonly origin: "read" };
	/**
	 * Where the source project space keeps the app's menus and forms, keyed
	 * creates and media files: the reading resolved over nothing
	 * (`targetIdentity.ts::resolveTargetIdentity`), the value the review's
	 * digest bound.
	 */
	readonly targetIdentity: TargetIdentity;
	readonly confirmations: readonly DeploymentConfirmationKey[];
	readonly at: Date;
}

/**
 * Records an adopted deployment inside the transaction that births its app.
 *
 * It runs after the genesis tail inserted the app row and after the claim
 * took the HQ app's lock, so the app, its claim and where it came from
 * commit together or not at all. It takes no row lock: every row it writes
 * is new, and the claim has already serialized births of this HQ app. The
 * genesis tail asserted the person's membership in this transaction, so the
 * role is not read again. A unique violation on the claim index is the
 * floor under the claim, and answers `HqAppAlreadyClaimedError` with no
 * holder.
 */
export async function recordAdoptedDeploymentInTransaction(
	tx: Transaction<AppDatabase>,
	write: AdoptedDeploymentWrite,
): Promise<DeploymentWithResources> {
	const app = await tx
		.selectFrom("apps")
		.select(["project_id", "deleted_at"])
		.where("id", "=", write.appId)
		.executeTakeFirst();
	if (
		app === undefined ||
		app.project_id !== write.projectId ||
		app.deleted_at !== null
	) {
		throw new Error(
			`Nova tried to record where app ${write.appId} came from and found no such app in Project ${write.projectId}. The app's birth and its deployment are written together, so this is Nova's fault to fix: check the order of the creation transaction.`,
		);
	}
	const deployment = await tx
		.insertInto("app_deployments")
		.values({
			app_id: write.appId,
			project_id: write.projectId,
			server: write.target.server,
			domain: write.target.domain,
			state: "uploaded",
			resume_phase: null,
			phases: JSON.stringify(NO_DEPLOYMENT_PHASE_OUTCOMES),
			created_by: write.actorUserId,
		})
		.returning("id")
		.executeTakeFirstOrThrow();
	const deploymentId = deployment.id;
	try {
		await writeResourceMapping(
			tx,
			deploymentId,
			{
				kind: "app",
				novaResourceId: write.appId,
				remoteId: write.remoteAppId,
				ownership: "adopted",
				adoptedBy: write.actorUserId,
				pushedRevision: write.pushedRevision,
				remoteRevision: write.remoteRevision,
			},
			write.at,
		);
	} catch (error) {
		if (isHqAppClaimIndexViolation(error)) {
			throw new HqAppAlreadyClaimedError(
				{
					server: write.target.server,
					domain: write.target.domain,
					remoteAppId: write.remoteAppId,
				},
				null,
			);
		}
		throw error;
	}
	await writeAppBaseline(tx, deploymentId, write.actorUserId, write.baseline);
	await writeTargetIdentityInTransaction(
		tx,
		deploymentId,
		{ appId: write.appId, server: write.target.server },
		{ read: EMPTY_TARGET_IDENTITY, next: write.targetIdentity },
	);
	await retainHqCaseKeyAliases(
		tx,
		deploymentId,
		write.remoteAppId,
		write.targetIdentity.keyedCaseIds.flatMap((row) =>
			row.localPrefix === undefined
				? []
				: [{ wirePrefix: row.prefix, localPrefix: row.localPrefix }],
		),
	);
	await insertDeploymentConfirmationsInTransaction(
		tx,
		deploymentId,
		write.actorUserId,
		write.confirmations,
	);
	await notifyAppDeployments(tx, write.appId);
	return loadWithinTransaction(tx, deploymentId);
}

/**
 * Settle the selected target’s released claim, or all released claims if the caller
 * requests app-wide restoration. Take back each HQ app
 * nobody holds, take it back from a holder in recently deleted, or end the
 * deployment where a live Nova app publishes there now.
 *
 * One transaction in the claim protocol's order: the HQ apps' locks, then
 * the app rows (`lockReleasedClaimsInTransaction`), then the Project and the
 * `edit` role proved on the locked app row as every deployment write proves
 * them, then the settle, with the scope's actor as the one who ended what it
 * ends. Where the claims changed between the read and the locks, the
 * transaction ends having written nothing and another starts, three in all;
 * after the third, nothing was written and the answer is `settled: false`. A
 * claim whose HQ app another app's write has not settled on stays released
 * (`waiting`).
 */
export async function settleReleasedClaims(
	scope: DeploymentScope,
	target?: DeploymentTargetKey,
): Promise<
	| {
			readonly settled: true;
			/** The project spaces the settle ended, because a live Nova app publishes there now. */
			readonly stoppedPublishing: SettledClaims["stopped"];
			/**
			 * The project spaces whose claim stays released, because a write
			 * another app let out to that HQ app has not settled yet.
			 */
			readonly waiting: SettledClaims["waiting"];
	  }
	/** Three tries each found the claims changed under their locks. Nothing was written. */
	| { readonly settled: false }
> {
	for (let attempt = 0; attempt < SETTLE_CLAIM_TRIES; attempt++) {
		const settled = await withAppTx(async (tx) => {
			const locks = await lockReleasedClaimsInTransaction(
				tx,
				scope.appId,
				target,
			);
			if (locks === null) return null;
			await authorizeDeploymentApp(
				locks.app,
				scope,
				"edit",
				"write",
				(projectId) =>
					projectRoleForInTransaction(tx, scope.actorUserId, projectId),
			);
			await scope.requireOperation?.(tx);
			return settleReleasedClaimsInTransaction(tx, {
				appId: scope.appId,
				actorUserId: scope.actorUserId,
				at: new Date(),
				locks,
				grant: scope.requireInstallationManagement,
			});
		});
		if (settled !== null) {
			return {
				settled: true,
				stoppedPublishing: settled.stopped,
				waiting: settled.waiting,
			};
		}
	}
	return { settled: false };
}

/** How many transactions a settle of released claims starts before it answers that they kept changing. */
const SETTLE_CLAIM_TRIES = 3;

/**
 * Stop publishing this app to one project space: "Stop publishing here".
 *
 * An admin or owner of the app's Project may, the members who may delete its
 * apps; an editor sees the deployment and may publish to it, so the answer to
 * an editor names who can (`not_permitted`) rather than hiding it. A viewer
 * or a stranger finds nothing to stop. CommCare HQ is not asked anything: the
 * HQ app stays exactly as it is.
 *
 * The stop names the HQ app the person looked at, and ends that mapping or
 * nothing, decided under the deployment row's lock:
 *
 *   - a live mapping of that HQ app is ended;
 *   - a mapping of it an ending already superseded answers the deployment as
 *     it stands, writing nothing: the stop landed before, and a repeat of it
 *     is the same stop, whatever a publish since made there;
 *   - a deployment that publishes to another HQ app now, or that superseded
 *     that one without an ending, refuses `stale`, writing nothing;
 *   - a deployment with no app mapping at all has nothing to stop.
 *
 * Another Nova app is granted the HQ app only once every write this app let
 * out to it has settled (`lib/db/hqAppClaims.ts::claimHqAppInTransaction`).
 */
export async function endDeployment(
	scope: DeploymentScope,
	target: DeploymentTargetKey,
	hqAppId: string,
): Promise<DeploymentWithResources> {
	return withAppTx(async (tx) => {
		const role = await lockAppForDeploymentWrite(tx, scope, "edit");
		if (!roleAllowsApp(role, "delete")) {
			throw new DeploymentError(
				"not_permitted",
				"Only an admin or owner of this Project can stop publishing here. You can ask one of them to.",
			);
		}
		const row = await lockDeploymentRow(tx, scope, target);
		await scope.requireOperation?.(tx);
		const { ended } = await endDeploymentInTransaction(tx, {
			deploymentId: row.id,
			appId: scope.appId,
			remoteAppId: hqAppId,
			byUserId: scope.actorUserId,
			reason: "stopped",
			grant: scope.requireInstallationManagement,
			at: new Date(),
		});
		if (ended) return loadWithinTransaction(tx, row.id);
		const mappings = await tx
			.selectFrom("app_deployment_resources")
			.select(["remote_id", "superseded_at", "ended_reason"])
			.where("deployment_id", "=", row.id)
			.where("kind", "=", "app")
			.execute();
		if (mappings.length === 0) {
			throw new DeploymentError(
				"invalid",
				`Nova isn't publishing this app to “${target.domain}”, so there's nothing to stop.`,
			);
		}
		/* An ending superseded that HQ app's mapping: the stop landed, and
		 * where a publish since made a new app there, that publish is a later
		 * decision this stop does not undo. */
		if (
			mappings.some(
				(mapping) =>
					mapping.remote_id === hqAppId && mapping.ended_reason !== null,
			)
		)
			return loadWithinTransaction(tx, row.id);
		throw new DeploymentError(
			"stale",
			`This app publishes to a different app in “${target.domain}” than the one you were looking at, so Nova didn't stop anything. Have another look, and stop it from there if you still want to.`,
		);
	});
}

export interface RecordRemoteResourceInput {
	readonly kind: DeploymentResourceKind;
	readonly novaResourceId: string;
	readonly remoteId: string;
	readonly ownership: DeploymentResourceOwnership;
	/**
	 * The external name this resource carries on CommCare HQ, for the kinds
	 * that have one. Null for `app`, whose remote id is its name there.
	 */
	readonly pushedIdentity?: string | null;
	/**
	 * Who took over a resource Nova did not create. Required exactly when
	 * `ownership` is `adopted`, and refused otherwise — the ledger's own
	 * CHECK says the same thing, and disagreeing with it here would turn a
	 * reviewable decision into a constraint violation at 3am.
	 */
	readonly adoptedBy?: string | null;
	/**
	 * When the resource was handed to Nova, where that moment is not this
	 * write's: a lookup table a sibling app adopted, or one a person took over
	 * with Manage in Nova, keeps their moment beside their name. Absent or
	 * null on an adoption, the write's own moment. Only with `adoptedBy`.
	 */
	readonly adoptedAt?: string | null;
	/** The Nova mutation sequence this remote resource was built from. */
	readonly pushedRevision: number | null;
	/**
	 * CommCare HQ's own version of the resource as the write that landed it
	 * reported — an in-place app update answers with the bumped version;
	 * a create answers with none, so this stays null and the next
	 * observation fills it.
	 */
	readonly remoteRevision: number | null;
}

/**
 * The app mapping, which additionally carries the moment the upload
 * landed, because recording it is what advances the record to `uploaded`.
 * The other kinds do not: their rung is folded once for the whole push
 * rather than once per resource.
 */
export interface RecordRemoteAppInput
	extends RecordRemoteResourceInput,
		DeploymentFence {
	readonly uploadedAt: string;
	readonly expectedInstallationMapping?: string;
	/** All three installation sets were empty on this admitted import and its
	 * exact native save-to-source read-back. */
	readonly emptyInstallations?: EmptyInstallationClaim & {
		readonly requireGrant: HqManagementGrant | null;
	};
	readonly practicePublication?: {
		readonly expected: InstallationProfileCheckpoint;
		/** Install the final manifest with the exact prepared-content promotion. */
		readonly promotedEntry?: Pick<
			PublishedEntryPointManifest,
			"generation" | "entries"
		>;
		readonly next?: InstallationProfileCheckpoint;
		readonly requireHqImport: HqManagementGrant | null;
		readonly failure?: NonNullable<
			Extract<DeploymentPhaseOutcome, { status: "failed" }>["failure"]
		>;
	};

	/**
	 * The target's empty case list text flag (`lib/commcare` names it) as this publish read it, written
	 * with the upload's fold. Left out where the read failed, so the column
	 * keeps what an earlier publish read.
	 */
	readonly targetEmptyCaseListText?: boolean;
	/**
	 * The content hash of the logo this publish offered for upload in
	 * CommCare HQ. Written only when present; `null` clears it.
	 */
	readonly offeredLogoContentHash?: string | null;
	/**
	 * HQ's read of the app right after this upload, or the fact that Nova
	 * could not read it, written with the mapping so the two never disagree.
	 */
	readonly caseKeyAliases?: readonly HqCaseKeyObservation[];
	readonly baseline: AppBaselineWrite;
}

/** An admission belongs to one uninterrupted claim of a particular HQ app.
 * Other imports on that claim are ordered by HQ's own save counter. The
 * mapping's id represents the initial claim without updating existing rows. */
async function admittedAppState(
	tx: Transaction<AppDatabase>,
	deployment: Pick<Selectable<AppDeploymentsTable>, "id" | "app_id" | "server">,
	remoteAppId: string,
	mapping:
		| {
				id: string;
				remote_id: string;
				released_at: Date | null;
				claim_generation: string | null;
				review_generation: string | null;
		  }
		| undefined,
	admitted: AdmittedRecord | undefined,
): Promise<"current" | "review-changed" | "claim-changed"> {
	const ids = admitted?.writeIds ?? [];
	if (ids.length === 0) {
		// A direct record has no prior admission to identify a later claim.
		return !mapping ||
			(mapping.released_at === null && mapping.claim_generation === null)
			? "current"
			: "claim-changed";
	}
	if (
		!mapping ||
		mapping.released_at !== null ||
		mapping.remote_id !== remoteAppId
	)
		return "claim-changed";
	const writes = await tx
		.selectFrom("hq_remote_writes")
		.select([
			"write_kind",
			"resource_id",
			"claim_generation",
			"identity_digest",
			"review_generation",
		])
		.where("id", "in", ids)
		.where("deployment_id", "=", deployment.id)
		.where("write_kind", "in", ["import", "media"])
		.execute();
	const identity = await readTargetIdentityRows(tx, deployment.id, {
		appId: deployment.app_id,
		server: deployment.server,
	});
	const digest = targetIdentityReceiptDigest(identity);
	const held =
		writes.filter((write) => write.write_kind === "import").length === 1 &&
		writes.every(
			(write) =>
				write.identity_digest === digest &&
				write.resource_id === remoteAppId &&
				write.claim_generation === (mapping.claim_generation ?? mapping.id),
		);
	if (!held) return "claim-changed";
	return writes.every(
		(write) => write.review_generation === mapping.review_generation,
	)
		? "current"
		: "review-changed";
}

/**
 * Point a deployment at the app CommCare HQ now holds, and fold the
 * successful upload into the record: one transaction, so a publish that
 * recorded the remote app but not the `uploaded` state cannot exist.
 * `writeResourceMapping` owns the update-versus-supersede rule.
 *
 * Two publishes of one HQ app record in CommCare HQ's save order, not in the
 * order their transactions commit: where the live mapping of that HQ app
 * holds a push HQ acknowledged at a higher save counter than this one, this
 * publish's import was overwritten by that one's, so its mapping, baseline
 * and state are left as they are and the record answers as it stands. An
 * acknowledgement that carried no counter cannot be ordered and records.
 *
 * The record's observation history is cleared in the same write, because
 * those answers described what the target held before this publish, not
 * what it holds now.
 *
 * `admitted` is the import's admission, which authorizes the record and is
 * settled with it: an app deleted, or a publisher who lost edit or left the
 * Project, since the import was admitted still has it recorded, and is
 * answered the record only where they may still read it (`RecordAnswer`).
 * Under the fence all the same: an ending since throws `DeploymentEndedError`
 * and records nothing, since the ending took this deployment off that HQ app.
 */
export async function recordRemoteResource(
	scope: DeploymentScope,
	target: DeploymentTargetKey,
	input: RecordRemoteAppInput,
	admitted?: AdmittedRecord,
): Promise<RecordedImport> {
	const landed = [landedResource(input)];
	return withRecordRow(
		scope,
		target,
		{ admitted, writeKinds: ["import"], liveDecision: input },
		async (tx, row, access) => {
			holdFence(row, input.expectedEndings);
			const answer = async (
				pushToken: string | null,
			): Promise<RecordedImport> => ({
				pushToken,
				...(await answerRecord(tx, row.id, access, landed)),
				dependencies: await contentDependencies(tx, row.id),
			});
			const live = await tx
				.selectFrom("app_deployment_resources")
				.select([
					"id",
					"remote_id",
					"push_token",
					"pushed_revision",
					"pushed_remote_revision",
					"reviewed_remote_revision",
					"released_at",
					"claim_generation",
					"review_generation",
				])
				.where("deployment_id", "=", row.id)
				.where("kind", "=", input.kind)
				.where("nova_resource_id", "=", input.novaResourceId)
				.where("superseded_at", "is", null)
				.executeTakeFirst();
			// A second publish on this same claim may already have recorded.
			// Its HQ counter below orders the two. A release and reclaim retires
			// the admission even if the remote id, source and counter all match.
			const practice = input.practicePublication;
			// A prepared installation is promoted locally under its exact
			// checkpoint, with no outstanding remote write to acknowledge.
			const authority =
				practice?.promotedEntry && !admitted?.writeIds.length
					? "current"
					: await admittedAppState(tx, row, input.remoteId, live, admitted);
			if (authority === "claim-changed")
				return { ...(await answer(null)), obsoleteClaim: true };
			if (authority === "review-changed")
				return { ...(await answer(null)), retainedTake: true };
			if (
				input.expectedInstallationMapping &&
				(live?.push_token !== input.expectedInstallationMapping ||
					live.remote_id !== input.remoteId ||
					live.released_at !== null)
			)
				throw new DeploymentError(
					"invalid",
					"The installation’s app mapping changed during the upload. Publish again to review this project space.",
				);
			if (practice) {
				await practice.requireHqImport?.(
					tx,
					Boolean(admitted?.writeIds.length),
				);
				await lockAppForDeploymentWrite(tx, scope, "edit");
				if (practice.promotedEntry)
					await holdSearchConnections(tx, row.id, input.searchConnections);
				const saved = await tx
					.selectFrom("app_deployment_baselines")
					.select("source_digest")
					.where("deployment_id", "=", row.id)
					.executeTakeFirst();
				const competingWrite =
					practice.promotedEntry &&
					(await tx
						.selectFrom("hq_remote_writes")
						.select("id")
						.where("deployment_id", "=", row.id)
						.where("write_kind", "!=", "worker")
						.where(openRemoteWrite)
						.executeTakeFirst());
				if (
					competingWrite ||
					(practice.promotedEntry &&
						(input.pushedRevision === null ||
							input.pushedRevision !== practice.expected.sequence ||
							input.remoteRevision !== practice.expected.workingVersion)) ||
					(practice.promotedEntry &&
						(saved?.source_digest !==
							practice.expected.preparedContent?.baselineDigest ||
							live?.pushed_revision !== null)) ||
					!practice.expected.claim ||
					row.endings !== practice.expected.claim.endings ||
					live?.push_token !== practice.expected.claim.mapping ||
					live?.remote_id !== input.remoteId ||
					live.released_at !== null ||
					!(await installationReviewMatches(
						tx,
						row.id,
						scope,
						practice.expected.sequence,
						practice.expected,
					))
				)
					throw new DeploymentError(
						"invalid",
						admitted?.writeIds.length
							? "CommCare HQ received the app. Its installation review changed during the upload. Publish again to review the current project space."
							: "The app or its installation review changed. Publish again to review the current project space.",
					);
			}
			const recorded =
				live === undefined ? null : numberOrNull(live.pushed_remote_revision);
			if (
				live?.remote_id === input.remoteId &&
				recorded !== null &&
				input.remoteRevision !== null &&
				input.remoteRevision < recorded
			) {
				if (practice)
					throw new DeploymentError(
						"invalid",
						"Another publish reached CommCare HQ first. Publish again to review the current installation.",
					);
				log.info("[deployment] a later publish recorded first", {
					appId: scope.appId,
					domain: target.domain,
					hqAppId: input.remoteId,
					remoteRevision: input.remoteRevision,
					recordedRemoteRevision: recorded,
				});
				return answer(null);
			}
			// An outstanding import normally prevents a fold. An acknowledgement
			// from a suspended process can arrive after its durable hold ended.
			if (
				admitted &&
				input.pushedRevision !== null &&
				((await greatestFoldBaselineSeq(tx, scope.appId)) ?? -1) >
					input.pushedRevision
			)
				return { ...(await answer(null)), obsoleteFold: true };
			// A verified take can only be superseded by a later HQ save. An
			// admitted import on its still-current review generation can also
			// land an exact observation from that later counter: HQ prunes
			// unused media in an extra save. This ends the list and retains the
			// source for settings, without attributing either save's content.
			const reviewed =
				live?.remote_id === input.remoteId
					? numberOrNull(live.reviewed_remote_revision)
					: null;
			if (reviewed !== null) {
				const orderedObservation =
					(admitted?.writeIds?.length ?? 0) > 0 &&
					input.baseline.origin === "unread";
				if (
					input.remoteRevision === null ||
					input.remoteRevision <= reviewed ||
					(input.baseline.origin !== "push" && !orderedObservation) ||
					!verifiedBaselineSource({
						deployment_id: row.id,
						source_digest: input.baseline.sourceDigest,
						source_gzip: input.baseline.sourceGzip,
						source_bytes: input.baseline.sourceBytes,
						ownership: input.baseline.ownership,
					})
				)
					return { ...(await answer(null)), retainedTake: true };
			}
			const empty = input.emptyInstallations;
			if (empty) {
				await lockAppForDeploymentWrite(tx, scope, "edit");
				await empty.requireGrant?.(tx, true);
				if (
					admitted?.writeIds.length !== 1 ||
					live?.push_token !== empty.mapping ||
					input.remoteRevision === null ||
					input.baseline.sourceDigest === null ||
					!(await emptyInstallationHead(tx, scope, row.id, empty.sequence))
				)
					throw staleEmptyInstallationReview();
				const acknowledged = await tx
					.selectFrom("hq_remote_writes")
					.select("id")
					.where("id", "=", admitted.writeIds[0])
					.where("resource_id", "=", input.remoteId)
					.where("import_acknowledged_at", "is not", null)
					.where(
						"import_acknowledged_version",
						"=",
						String(input.remoteRevision),
					)
					.executeTakeFirst();
				// A review of an HQ save after this acknowledgement remains current.
				const newer = await tx
					.selectFrom("app_deployment_installation_reviews")
					.select("deployment_id")
					.where("deployment_id", "=", row.id)
					.where(sql<SqlBool>`checkpoint->'claim'->>'mapping' = ${empty.mapping}
						AND checkpoint->'workingVersion' > to_jsonb(${input.remoteRevision}::bigint)`)
					.executeTakeFirst();
				if (!acknowledged || newer) throw staleEmptyInstallationReview();
				// The deployment lock and mapping CAS serialize new reviews for the
				// successor. Existing rows for this destination belong to retiring claims.
				await tx
					.deleteFrom("app_deployment_installation_reviews")
					.where("deployment_id", "=", row.id)
					.execute();
			}
			const now = new Date();
			const pushToken = await writeResourceMapping(tx, row.id, input, now);
			const wrote = await writeAppBaseline(
				tx,
				row.id,
				scope.actorUserId,
				input.baseline,
				{
					supersedesReviewedVersion: reviewed,
					readbackPushToken:
						input.baseline.origin === "push" ? pushToken : null,
				},
			);
			const laterObservation =
				!wrote &&
				(input.baseline.origin === "push" || input.baseline.origin === "unread")
					? await reconcileAcceptedImport(
							tx,
							row.id,
							scope.actorUserId,
							input,
							pushToken,
						)
					: undefined;
			if ((empty || practice) && !wrote)
				throw new DeploymentError(
					"invalid",
					"CommCare HQ received the app. Its source changed while Nova recorded it. Publish again to review the current project space.",
				);
			if (wrote && input.baseline.origin === "push")
				await retainHqCaseKeyAliases(
					tx,
					row.id,
					input.remoteId,
					input.caseKeyAliases,
				);

			if (practice)
				await replaceInstallationReview(
					tx,
					row.id,
					scope.actorUserId,
					practice.next
						? {
								...practice.next,
								claim: { mapping: pushToken, endings: row.endings },
							}
						: undefined,
				);

			const entryManifest: PublishedEntryPointManifest | undefined =
				practice?.promotedEntry && input.pushedRevision !== null
					? {
							...practice.promotedEntry,
							remoteAppId: input.remoteId,
							sourceSequence: input.pushedRevision,
							dependencies: await contentDependencies(tx, row.id),
						}
					: undefined;

			const record = toDeploymentRecord(row);
			const progress = applyPhaseOutcome(
				record,
				"upload",
				practice?.failure
					? {
							status: "failed",
							at: input.uploadedAt,
							failure: practice.failure,
						}
					: {
							status: "succeeded",
							at: input.uploadedAt,
						},
			);
			await tx
				.updateTable("app_deployments")
				.set({
					...progressUpdate(
						progress,
						clearObservationOutcomes(progress.phases),
						now,
					),
					...(entryManifest && {
						content_generation: entryManifest.generation,
						entry_point_manifest: JSON.stringify(entryManifest),
					}),
					...(input.targetEmptyCaseListText !== undefined && {
						target_empty_case_list_text: input.targetEmptyCaseListText,
					}),
					...(input.offeredLogoContentHash !== undefined && {
						offered_logo_content_hash: input.offeredLogoContentHash,
					}),
				})
				.where("id", "=", row.id)
				.execute();
			await notifyAppDeployments(tx, scope.appId);

			return {
				...(await answer(
					laterObservation?.compatible === false ? null : pushToken,
				)),
				...(laterObservation && { laterObservation }),
			};
		},
	);
}

/**
 * Record the empty app a first publish just created on CommCare HQ, before
 * any of the app's Project data or content is sent.
 *
 * The mapping carries no pushed revision, which is what marks it a shell
 * Nova has not filled (`resources.ts::remoteAppHoldsContent`), and folds no
 * rung: the deployment is not `uploaded` until the update fills the app,
 * and saying so earlier would make it observable and a download target.
 * A mapping CommCare HQ reported gone is superseded by this one.
 *
 * `admitted` is the create's admission, which authorizes the record and is
 * settled with it, naming the app: until then no other Nova app takes any HQ
 * app on the project space (`hqAppClaims.ts::openWriteSettlesAt`). On an app
 * deleted since the admission the mapping is recorded live and unreleased, as
 * if it had landed before the deletion, so the app holds the new HQ app as an
 * app in recently deleted holds every HQ app it published to. The caller is
 * answered the record only where they may still read it (`RecordAnswer`).
 * Under the fence: an ending since throws `DeploymentEndedError`, and the
 * publish names the app with `recordOrphanedRemoteApp`.
 */
export async function recordCreatedRemoteApp(
	scope: DeploymentScope,
	target: DeploymentTargetKey,
	input: DeploymentFence & {
		readonly remoteId: string;
		/** The read after the create as the `create` baseline, or `unread` when it failed. */
		readonly baseline: AppBaselineWrite;
	},
	admitted?: AdmittedRecord,
): Promise<RecordAnswer> {
	const mapping: RecordRemoteResourceInput = {
		kind: "app",
		novaResourceId: scope.appId,
		remoteId: input.remoteId,
		ownership: "nova-created",
		pushedRevision: null,
		remoteRevision: null,
	};
	return withRecordRow(
		scope,
		target,
		{ admitted, writeKinds: ["create"], liveDecision: input },
		async (tx, row, access) => {
			holdFence(row, input.expectedEndings);
			await writeResourceMapping(tx, row.id, mapping, new Date());
			await writeAppBaseline(tx, row.id, scope.actorUserId, input.baseline);
			await notifyAppDeployments(tx, scope.appId);
			return answerRecord(tx, row.id, access, [landedResource(mapping)]);
		},
	);
}

/**
 * Record the empty app a first publish created on CommCare HQ after the
 * deployment was ended while CommCare HQ made it, so that no app Nova made
 * stands there unnamed: a superseded mapping of it, dated the moment the
 * publish began, which is before the ending that fenced it. The ending stays
 * the deployment's latest, and the left-behind report names this app beside
 * it. It writes nothing where the deployment already names that HQ app.
 * `admitted` is the create's admission, which authorizes the record and is
 * settled with it, so a deleted app holds the record too and its restore
 * reports the app.
 */
export async function recordOrphanedRemoteApp(
	scope: DeploymentScope,
	target: DeploymentTargetKey,
	input: {
		readonly remoteId: string;
		readonly publishStartedAt: Date;
		readonly manageInstallations?: HqManagementGrant | null;
	},
	admitted?: AdmittedRecord,
): Promise<void> {
	await withRecordRow(
		scope,
		target,
		{ admitted, writeKinds: ["create"], liveDecision: input },
		async (tx, row) => {
			const named = await tx
				.selectFrom("app_deployment_resources")
				.select("id")
				.where("deployment_id", "=", row.id)
				.where("kind", "=", "app")
				.where("remote_id", "=", input.remoteId)
				.executeTakeFirst();
			if (named !== undefined) return;
			await tx
				.insertInto("app_deployment_resources")
				.values({
					deployment_id: row.id,
					kind: "app",
					nova_resource_id: scope.appId,
					remote_id: input.remoteId,
					ownership: "nova-created",
					pushed_revision: null,
					pushed_at: null,
					remote_revision: null,
					remote_observed_at: null,
					superseded_at: input.publishStartedAt,
				})
				.execute();
			await notifyAppDeployments(tx, scope.appId);
		},
	);
}

/**
 * How long a write stays open, in seconds, when the process that sent it
 * never says how it ended: the request's own deadline, then the time CommCare
 * HQ may still be applying a request whose answer never reached Nova.
 */
const REMOTE_WRITE_HOLD_SECONDS = {
	/** The import's 60-second deadline, then five minutes. */
	import: 60 + 5 * 60,
	/** The create is an import of the empty app: the same. */
	create: 60 + 5 * 60,
	/** The upload's minute and the status reads' 45 seconds, then the hour HQ keeps a job's status. */
	media: 60 + 45 + 60 * 60,
	/** The workbook upload's deadline, then five minutes. */
	workbook: 60 + 5 * 60,
	/** One permission check and JSON write share a deadline, then five minutes. */
	"lookup-json": HQ_LOOKUP_JSON_WRITE_DEADLINE_MS / 1_000 + 5 * 60,
	/** One batch of places: its 30-second deadline, then five minutes. */
	places: 30 + 5 * 60,
	/** A worker's create and its places' update, 30 seconds each, then five minutes. */
	worker: 2 * 30 + 5 * 60,
} as const;

/** How long a write stays open once CommCare HQ's answer was lost: the import's grace. */
const UNANSWERED_WRITE_GRACE_SECONDS = 5 * 60;
/** How long a media job HQ accepted stays open: the hour HQ keeps its status (`hqmedia/cache.py`). */
const MEDIA_JOB_HOLD_SECONDS = 60 * 60;

function staleEmptyInstallationReview(): DeploymentError {
	return new DeploymentError(
		"stale",
		"CommCare HQ received the app. The installation review changed while Nova was checking it. Publish again to review the current project space.",
	);
}

interface EmptyInstallationClaim {
	readonly mapping: string;
	readonly sequence: number;
}

/** Both queries run while the app and its current deployment are locked. */
async function emptyInstallationHead(
	tx: Transaction<AppDatabase>,
	scope: DeploymentScope,
	deploymentId: string,
	sequence: number,
): Promise<boolean> {
	const current = await tx
		.selectFrom("apps")
		.select("id")
		.where("id", "=", scope.appId)
		.where("project_id", "=", scope.projectId)
		.where("mutation_seq", "=", sequence)
		.where((eb) =>
			eb.not(
				eb.exists(
					eb
						.selectFrom("app_deployment_installation_profiles")
						.select("deployment_id")
						.where("deployment_id", "=", deploymentId),
				),
			),
		)
		.executeTakeFirst();
	return current !== undefined;
}

/** What an admission of a write to the deployment's HQ app answered. */
type AdmittedAppWrite = {
	readonly kind: "admitted";
	readonly writeId: string;
	readonly emptyInstallations?: EmptyInstallationClaim;
	/** The released entry temporarily hidden by this attempt's first import admission. */
	readonly previousEntry?: {
		readonly generation: string;
		readonly manifest: PublishedEntryPointManifest;
		readonly admittedGeneration: string;
	};
};
export interface LookupJsonPublishReceipt {
	readonly authority: WorkbookAuthority;
	readonly completed: readonly {
		readonly key: LookupJsonDestinationKey;
		readonly binding: string;
	}[];
}

async function consumeLookupJsonResources(
	tx: Transaction<AppDatabase>,
	scope: DeploymentScope,
	target: DeploymentTargetKey,
	receipt: LookupJsonPublishReceipt,
): Promise<boolean> {
	const tableIds = receipt.completed.map(({ key }) => key.tableId);
	const tables = await lockLookupTablesForPublishInTransaction(
		tx,
		{ projectId: scope.projectId, actorId: scope.actorUserId },
		tableIds,
	);
	return (
		(await workbookAuthorityMatches(
			tx,
			scope,
			target,
			receipt.authority,
			tableIds,
			tables,
		)) && (await completeLookupJsonPublish(tx, receipt.completed))
	);
}

export async function finishManualLookupJsonPublish(
	scope: DeploymentScope,
	target: DeploymentTargetKey,
	fence: DeploymentFence,
	receipt: LookupJsonPublishReceipt,
): Promise<boolean> {
	return withDeploymentRow(
		scope,
		target,
		{ ensure: false, expectedEndings: fence.expectedEndings },
		async (tx, row) => {
			await authorizePublishDecision(
				tx,
				scope,
				row.id,
				fence.manageInstallations,
			);
			await scope.requireOperation?.(tx);
			return consumeLookupJsonResources(tx, scope, target, receipt);
		},
	);
}

export type AppWriteAdmission =
	| AdmittedAppWrite
	/**
	 * The deployment's live app mapping no longer names that HQ app, or another
	 * Nova app took it: this publish no longer publishes there. Nothing was
	 * recorded, and nothing may be sent.
	 */
	| { readonly kind: "mapping-moved" }
	| { readonly kind: "fold-moved" }
	| { readonly kind: "lookup-moved" };

/**
 * Admit one write to the HQ app the deployment publishes to, immediately
 * before it is sent: an import or a media bundle. One transaction, in the
 * claim protocol's order: the HQ app's advisory lock, the app row with the
 * Project and the role proved, then the deployment row `FOR UPDATE`. Under
 * them it holds the fence (an ending since throws `DeploymentEndedError`) and
 * the deployment's live, unreleased app mapping naming that HQ app, and only
 * then records the write, open for its hold.
 *
 * An ending takes the deployment row, so it commits wholly before or after
 * this; a birth's claim takes the advisory lock, so it either sees this write
 * open or finds the mapping it would release already ended. Either way no
 * other Nova app is granted the HQ app while a write this one let out to it
 * may still change it.
 */
export async function admitAppWrite(
	scope: DeploymentScope,
	target: DeploymentTargetKey,
	input: DeploymentFence & {
		readonly remoteAppId: string;
		readonly lookupJsonReceipt?: LookupJsonPublishReceipt;
		readonly installationReview?: InstallationProfileCheckpoint;
		readonly emptyInstallations?: EmptyInstallationClaim & {
			readonly previouslyPending: boolean;
		};
		readonly expectedInstallationMapping?: string;
		readonly requireHqImport?: HqManagementGrant | null;
		readonly observedPushToken: string;
		readonly compiledIdentity: TargetIdentity;
		readonly reviewedRole?: string;
		readonly firstContentGeneration?: string;
		readonly comparedReview?: string | null;
		readonly comparedSource?: string | null;
		readonly comparedFiles?: {
			readonly files: HqMediaRecord | null;
			readonly paths: readonly string[];
		};
	} & (
			| { readonly writeKind: "import"; readonly compiledAtSeq: number }
			| { readonly writeKind: "media"; readonly compiledAtSeq?: number }
		),
): Promise<AppWriteAdmission> {
	return withAppTx(async (tx) => {
		await lockHqApp(tx, {
			server: target.server,
			domain: target.domain,
			remoteAppId: input.remoteAppId,
		});
		const role = await lockAppForDeploymentWrite(tx, scope, "edit");
		if (input.reviewedRole !== undefined && role !== input.reviewedRole)
			return { kind: "mapping-moved" };
		const row = await lockDeploymentRow(tx, scope, target);
		await authorizePublishDecision(
			tx,
			scope,
			row.id,
			input.requireHqImport ?? input.manageInstallations,
		);
		if (row.endings !== input.expectedEndings) {
			throw new DeploymentEndedError(
				row.id,
				input.expectedEndings,
				row.endings,
			);
		}
		await holdSearchConnections(tx, row.id, input.searchConnections);
		if (
			input.installationReview &&
			!(await installationReviewMatches(
				tx,
				row.id,
				scope,
				input.installationReview.sequence,
				input.installationReview,
			))
		)
			return { kind: "mapping-moved" };
		const live = await tx
			.selectFrom("app_deployment_resources")
			.select([
				"id",
				"claim_generation",
				"review_generation",
				"reviewed_nova_revision",
				"remote_id",
				"released_at",
				"push_token",
			])
			.where("deployment_id", "=", row.id)
			.where("kind", "=", "app")
			.where("superseded_at", "is", null)
			.executeTakeFirst();
		if (
			live === undefined ||
			live.remote_id !== input.remoteAppId ||
			(input.expectedInstallationMapping !== undefined &&
				live.push_token !== input.expectedInstallationMapping) ||
			(input.installationReview &&
				(input.installationReview.claim?.mapping !== live.push_token ||
					input.installationReview.claim.endings !== row.endings)) ||
			live.released_at !== null ||
			live.push_token !== input.observedPushToken ||
			live.review_generation !== (input.comparedReview ?? null) ||
			(input.writeKind === "import" &&
				live.reviewed_nova_revision !== null &&
				safePersistedSequence(live.reviewed_nova_revision) >
					input.compiledAtSeq)
		) {
			return { kind: "mapping-moved" };
		}
		if (
			input.writeKind === "import" &&
			((await greatestFoldBaselineSeq(tx, scope.appId)) ?? -1) >
				input.compiledAtSeq
		)
			return { kind: "fold-moved" };
		if (
			input.comparedSource !== undefined ||
			input.comparedFiles?.paths.length
		) {
			const baseline = await tx
				.selectFrom("app_deployment_baselines")
				.select(["source_digest", "media_files"])
				.where("deployment_id", "=", row.id)
				.where("remote_app_id", "=", input.remoteAppId)
				.executeTakeFirst();
			if (
				input.comparedSource !== undefined &&
				(baseline?.source_digest ?? null) !== input.comparedSource
			)
				return { kind: "mapping-moved" };
			const compared = input.comparedFiles;
			if (compared?.paths.length) {
				const current = storedMediaFiles(row.id, baseline?.media_files ?? null);
				if (
					compared.paths.some(
						(path) =>
							ownRecordValue(compared.files ?? undefined, path) !==
							ownRecordValue(current ?? undefined, path),
					)
				)
					return { kind: "mapping-moved" };
			}
		}
		const identity = await readTargetIdentityRows(tx, row.id, {
			appId: scope.appId,
			server: target.server,
		});
		// A verified import can add case-key history before its media
		// batches. Their names depend on the target rows and the source
		// checked above. History still participates in app import admission.
		const identityAgrees =
			input.writeKind === "media"
				? targetIdentityReceiptDigest(input.compiledIdentity) ===
					targetIdentityReceiptDigest(identity)
				: sameTargetIdentity(input.compiledIdentity, identity);
		if (!identityAgrees) return { kind: "mapping-moved" };
		await scope.requireOperation?.(tx);
		// A profile review can appear or be cleared during preflight. An attempt
		// that saw protection retains its original grant and claim.
		const candidate = input.emptyInstallations;
		let emptyInstallations: EmptyInstallationClaim | undefined;
		if (
			input.writeKind === "import" &&
			candidate &&
			(candidate.previouslyPending ||
				(await deploymentManagesInstallations(tx, row.id)))
		) {
			if (
				live.push_token !== candidate.mapping ||
				!(await emptyInstallationHead(tx, scope, row.id, candidate.sequence))
			)
				return { kind: "mapping-moved" };
			emptyInstallations = {
				mapping: live.push_token,
				sequence: candidate.sequence,
			};
		}
		if (
			input.lookupJsonReceipt &&
			!(await consumeLookupJsonResources(
				tx,
				scope,
				target,
				input.lookupJsonReceipt,
			))
		)
			return { kind: "lookup-moved" };
		const [writeId] = await admitRemoteWritesInTransaction(
			tx,
			[
				{
					deploymentId: row.id,
					server: target.server,
					domain: target.domain,
					appId: scope.appId,
					projectId: scope.projectId,
					actorUserId: scope.actorUserId,
					resourceKind: "app",
					claimGeneration: live.claim_generation ?? live.id,
					identityDigest: targetIdentityReceiptDigest(identity),
					reviewGeneration: live.review_generation,
					resourceId: input.remoteAppId,
					writeKind: input.writeKind,
					holdSeconds: REMOTE_WRITE_HOLD_SECONDS[input.writeKind],
				},
			],
			input.firstContentGeneration,
		);
		if (writeId === undefined) {
			throw new Error("An admitted write to CommCare HQ returned no id.");
		}
		return {
			kind: "admitted",
			writeId,
			...(emptyInstallations && { emptyInstallations }),
			...(input.writeKind === "import" &&
				input.firstContentGeneration &&
				row.content_generation &&
				row.entry_point_manifest && {
					previousEntry: {
						generation: row.content_generation,
						manifest: row.entry_point_manifest,
						admittedGeneration: input.firstContentGeneration,
					},
				}),
		};
	});
}

/** The last read stopped an admitted import before a byte was sent. Settle
 * its hold even if the actor lost access. Restore a suspended release only
 * for its original uninterrupted claim with no other overlapping write. */
export async function cancelUnsentImport(
	admission: AdmittedAppWrite,
): Promise<void> {
	await withAppTx(async (tx) => {
		const write = await tx
			.selectFrom("hq_remote_writes")
			.select(["deployment_id", "claim_generation", "resource_id"])
			.where("id", "=", admission.writeId)
			.where("write_kind", "=", "import")
			.executeTakeFirstOrThrow();
		const prior = admission.previousEntry;
		if (prior) {
			const row = await tx
				.selectFrom("app_deployments")
				.select(["content_generation", "entry_point_manifest"])
				.where("id", "=", write.deployment_id)
				.forUpdate()
				.executeTakeFirstOrThrow();
			if (
				row.content_generation === prior.admittedGeneration &&
				row.entry_point_manifest === null &&
				write.resource_id &&
				write.claim_generation
			) {
				const mapping = await tx
					.selectFrom("app_deployment_resources")
					.select(["id", "claim_generation"])
					.where("deployment_id", "=", write.deployment_id)
					.where("kind", "=", "app")
					.where("remote_id", "=", write.resource_id)
					.where("superseded_at", "is", null)
					.where("released_at", "is", null)
					.executeTakeFirst();
				const overlap = await tx
					.selectFrom("hq_remote_writes")
					.select("id")
					.where("deployment_id", "=", write.deployment_id)
					.where("id", "!=", admission.writeId)
					.where("write_kind", "!=", "worker")
					.where((eb) =>
						eb.or([
							eb(
								"settled_at",
								">=",
								eb
									.selectFrom("hq_remote_writes as own")
									.select("own.opened_at")
									.where("own.id", "=", admission.writeId),
							),
							eb.and([
								eb("settled_at", "is", null),
								eb(
									"held_until",
									">=",
									eb
										.selectFrom("hq_remote_writes as own")
										.select("own.opened_at")
										.where("own.id", "=", admission.writeId),
								),
							]),
						]),
					)
					.executeTakeFirst();
				if (
					mapping &&
					(mapping.claim_generation ?? mapping.id) === write.claim_generation &&
					!overlap
				)
					await tx
						.updateTable("app_deployments")
						.set({
							content_generation: prior.generation,
							entry_point_manifest: JSON.stringify(prior.manifest),
						})
						.where("id", "=", write.deployment_id)
						.execute();
			}
		}
		await settleRemoteWritesIn(tx, [admission.writeId], { kind: "settled" });
	});
}

/**
 * Admit the create of a new app on CommCare HQ, immediately before it is
 * sent. It crosses no claim, since no Nova app names an app HQ has not made,
 * so it holds only the fence under the deployment row; its record keeps a
 * Project move waiting while the create may still land. Answers the write's
 * id, whose HQ app is named once HQ answers (`settleRemoteWrites`).
 */
export async function admitAppCreate(
	scope: DeploymentScope,
	target: DeploymentTargetKey,
	fence: DeploymentFence & { readonly firstContentGeneration?: string },
	requireHqImport?: HqManagementGrant | null,
): Promise<string> {
	return withDeploymentRow(
		scope,
		target,
		{
			ensure: false,
			expectedEndings: fence.expectedEndings,
			searchConnections: fence.searchConnections,
		},
		async (tx, row) => {
			await scope.requireOperation?.(tx);
			await authorizePublishDecision(
				tx,
				scope,
				row.id,
				requireHqImport ?? fence.manageInstallations,
			);
			const [writeId] = await admitRemoteWritesInTransaction(
				tx,
				[
					{
						deploymentId: row.id,
						server: target.server,
						domain: target.domain,
						appId: scope.appId,
						projectId: scope.projectId,
						actorUserId: scope.actorUserId,
						resourceKind: "app",
						resourceId: null,
						writeKind: "create",
						holdSeconds: REMOTE_WRITE_HOLD_SECONDS.create,
					},
				],
				fence.firstContentGeneration,
			);
			if (writeId === undefined) {
				throw new Error("An admitted create on CommCare HQ returned no id.");
			}
			return writeId;
		},
	);
}

/** What an admission of a lookup table workbook answered. */
export type WorkbookAdmission =
	| { readonly kind: "changed" }
	| { readonly kind: "admitted"; readonly writeIds: readonly string[] }
	/** Tables handed back to CommCare HQ from this project space, by tag in tag order. Nothing was recorded. */
	| { readonly kind: "handed-back"; readonly tags: readonly string[] };

/**
 * Admit a lookup table workbook, immediately before it is sent. One
 * transaction: the app row and the deployment row (the fence), then the
 * Project's lookup state and every table of the workbook `FOR UPDATE`, in the
 * lookup writers' order. A table handed back to CommCare HQ from this project
 * space refuses the workbook, and otherwise each table's write is recorded,
 * open for its hold. A hand-back takes the same table row and waits while a
 * workbook carrying the table is open
 * (`lib/lookup/managed.ts::refreshManagedLookupTableInTransaction`), so a
 * table is never handed back while Nova's copy of it may still be written
 * over CommCare HQ's.
 */
export async function admitWorkbookWrite(
	scope: DeploymentScope,
	target: DeploymentTargetKey,
	input: DeploymentFence & {
		readonly firstContentGeneration?: string;
		readonly tableIds: readonly LookupTableId[];
		readonly authority: WorkbookAuthority;
		readonly observedOnly?: boolean;
	},
): Promise<WorkbookAdmission> {
	return withDeploymentRow(
		scope,
		target,
		{
			ensure: false,
			expectedEndings: input.expectedEndings,
			searchConnections: input.searchConnections,
		},
		async (tx, row) => {
			await authorizePublishDecision(
				tx,
				scope,
				row.id,
				input.manageInstallations,
			);
			const tables = await lockLookupTablesForPublishInTransaction(
				tx,
				{ projectId: scope.projectId, actorId: scope.actorUserId },
				input.tableIds,
			);
			const handedBack = tables
				.filter(
					(table) =>
						table.hqServer === target.server &&
						table.hqDomain === target.domain &&
						!table.takenOver,
				)
				.map((table) => table.tag)
				.sort();
			const matches = await workbookAuthorityMatches(
				tx,
				scope,
				target,
				input.authority,
				input.tableIds,
				tables,
			);
			if (handedBack.length > 0)
				return { kind: "handed-back", tags: handedBack };
			if (!matches) return { kind: "changed" };
			/* Another app can have published through JSON since preflight
			 * without changing either local table revision. Check again under
			 * the table locks, before admitting a workbook for these tags.
			 * The JSON publisher also uses the observation-only check. */
			const remoteIds = input.authority.workbookRemoteIds;
			if (!input.observedOnly || remoteIds) {
				const tags = tables.map((table) => table.tag);
				const destinations = await readLookupJsonDestinations(
					tx,
					{ projectId: scope.projectId, ...target },
					{ tags, remoteIds: tags.flatMap((tag) => remoteIds?.get(tag) ?? []) },
				);
				if (
					tables.some(({ id, tag }) =>
						destinations.workbookConflict(id, tag, remoteIds?.get(tag)),
					)
				)
					return { kind: "changed" };
			}
			if (input.observedOnly) return { kind: "admitted", writeIds: [] };
			await scope.requireOperation?.(tx);
			const writeIds = await admitRemoteWritesInTransaction(
				tx,
				tables.map((table) => ({
					deploymentId: row.id,
					server: target.server,
					domain: target.domain,
					appId: scope.appId,
					projectId: scope.projectId,
					actorUserId: scope.actorUserId,
					resourceKind: "lookup-table" as const,
					resourceId: table.id,
					writeKind: "workbook" as const,
					holdSeconds: REMOTE_WRITE_HOLD_SECONDS.workbook,
				})),
				input.firstContentGeneration,
			);
			return { kind: "admitted", writeIds };
		},
	);
}

/**
 * Admit one request of a table's JSON publish, immediately before it is
 * sent (`lookupJsonExecutor.ts`): under the fence, for a live app whose
 * caller may edit it, with the Project's lookup fence taken, the table not
 * handed back to CommCare HQ on this project space, and the publisher's
 * grant and the table's revisions still what preflight planned
 * (`workbookAuthorityMatches`), it journals the operation over the
 * destination at `expectedRevision` and records the write open for its hold.
 * CommCare HQ checks no lookup permission on these resources, so this is
 * the check every request passes.
 */
export async function admitLookupJsonWrite(
	scope: DeploymentScope,
	target: DeploymentTargetKey,
	input: DeploymentFence & {
		readonly firstContentGeneration?: string;
		readonly manualInstall?: boolean;
		readonly tableId: LookupTableId;
		readonly authority: WorkbookAuthority;
		readonly entry: LookupJsonJournalEntry;
		readonly writeBatchBinding?: string;
		readonly rewriteBinding?: string;
		readonly expectedRevision: string | null;
	},
): Promise<
	| {
			readonly kind: "admitted";
			readonly operationId: string;
			readonly writeIds: readonly string[];
	  }
	| { readonly kind: "stale" }
	| { readonly kind: "busy" }
	| {
			readonly kind: "refused";
			readonly reason: "handed-back" | "changed" | "rewrite-window";
	  }
> {
	return withDeploymentRow(
		scope,
		target,
		{
			ensure: input.manualInstall === true,
			expectedEndings: input.expectedEndings,
			searchConnections: input.searchConnections,
		},
		async (tx, row) => {
			await authorizePublishDecision(
				tx,
				scope,
				row.id,
				input.manageInstallations,
			);
			const tables = await lockLookupTablesForPublishInTransaction(
				tx,
				{ projectId: scope.projectId, actorId: scope.actorUserId },
				[input.tableId],
			);
			if (
				tables.some(
					(table) =>
						table.hqServer === target.server &&
						table.hqDomain === target.domain &&
						!table.takenOver,
				)
			)
				return { kind: "refused", reason: "handed-back" };
			if (
				!(await workbookAuthorityMatches(
					tx,
					scope,
					target,
					input.authority,
					[input.tableId],
					tables,
				))
			)
				return { kind: "refused", reason: "changed" };
			await scope.requireOperation?.(tx);
			const readers =
				input.rewriteBinding !== undefined
					? await lookupRewriteReaders(tx, scope.projectId, input.tableId)
					: undefined;
			const journaled = await journalLookupJsonOperation(
				tx,
				{
					projectId: scope.projectId,
					server: target.server,
					domain: target.domain,
					tableId: input.tableId,
				},
				{
					expectedRevision: input.expectedRevision,
					appId: scope.appId,
					actorUserId: scope.actorUserId,
					entry: input.entry,
					writeBatchBinding: input.writeBatchBinding,
					rewriteBinding: input.rewriteBinding,
					readerDigest: readers?.readerDigest,
				},
			);
			if (journaled.kind === "window")
				return { kind: "refused", reason: "rewrite-window" };
			if (journaled.kind !== "journaled") return journaled;
			const writeIds = await admitRemoteWritesInTransaction(
				tx,
				[
					{
						deploymentId: row.id,
						server: target.server,
						domain: target.domain,
						appId: scope.appId,
						projectId: scope.projectId,
						actorUserId: scope.actorUserId,
						resourceKind: "lookup-table",
						resourceId: input.tableId,
						writeKind: "lookup-json",
						holdSeconds: REMOTE_WRITE_HOLD_SECONDS["lookup-json"],
					},
				],
				input.firstContentGeneration,
			);
			return {
				kind: "admitted",
				operationId: journaled.operationId,
				writeIds,
			};
		},
	);
}

/** Reconcile a digest-confirmed observation under the same authorization
 * and table revision as a writer, before planning any remote write. */
export async function acceptAdoptedLookupJsonDiscard(
	scope: DeploymentScope,
	target: DeploymentTargetKey,
	input: DeploymentFence & {
		readonly tableId: LookupTableId;
		readonly authority: WorkbookAuthority;
		readonly observed: Parameters<typeof reviseLookupJsonBaselineForDiscard>[2];
	},
) {
	return withDeploymentRow(
		scope,
		target,
		{
			ensure: false,
			expectedEndings: input.expectedEndings,
			searchConnections: input.searchConnections,
		},
		async (tx, row) => {
			await authorizePublishDecision(
				tx,
				scope,
				row.id,
				input.manageInstallations,
			);
			const tables = await lockLookupTablesForPublishInTransaction(
				tx,
				{ projectId: scope.projectId, actorId: scope.actorUserId },
				[input.tableId],
			);
			if (
				!tables.some(
					(table) =>
						table.takenOver &&
						table.hqServer === target.server &&
						table.hqDomain === target.domain,
				)
			)
				return false;
			if (
				!(await workbookAuthorityMatches(
					tx,
					scope,
					target,
					input.authority,
					[input.tableId],
					tables,
				))
			)
				return false;
			await scope.requireOperation?.(tx);
			return reviseLookupJsonBaselineForDiscard(
				tx,
				{
					projectId: scope.projectId,
					server: target.server,
					domain: target.domain,
					tableId: input.tableId,
				},
				input.observed,
			);
		},
	);
}

export async function requestLookupRewrite(
	scope: DeploymentScope,
	target: DeploymentTargetKey,
	input: DeploymentFence & {
		readonly manualInstall: boolean;
		readonly tableId: LookupTableId;
		readonly authority: WorkbookAuthority;
		readonly binding: string;
		readonly revision: string;
		readonly remoteTableId: string;
		readonly changesExistingColumns: boolean;
	},
): Promise<LookupJsonRewriteRequest> {
	return withDeploymentRow(
		scope,
		target,
		{
			ensure: input.manualInstall,
			expectedEndings: input.expectedEndings,
			searchConnections: input.searchConnections,
		},
		async (tx, row) => {
			await authorizePublishDecision(
				tx,
				scope,
				row.id,
				input.manageInstallations,
			);
			const tables = await lockLookupTablesForPublishInTransaction(
				tx,
				{ projectId: scope.projectId, actorId: scope.actorUserId },
				[input.tableId],
			);
			if (
				!(await workbookAuthorityMatches(
					tx,
					scope,
					target,
					input.authority,
					[input.tableId],
					tables,
				))
			)
				return "stale";
			await scope.requireOperation?.(tx);
			const [table] = tables;
			if (!table) return "stale";
			const readers = await lookupRewriteReaders(
				tx,
				scope.projectId,
				input.tableId,
			);
			return requestLookupJsonRewriteWindow(
				tx,
				{
					projectId: scope.projectId,
					server: target.server,
					domain: target.domain,
					tableId: input.tableId,
				},
				{
					actorId: scope.actorUserId,
					connectionDigest: input.authority.connectionDigest,
					definitionRevision: table.definitionRevision,
					rowsRevision: table.rowsRevision,
					...readers,
					binding: input.binding,
					revision: input.revision,
					remoteTableId: input.remoteTableId,
					changesExistingColumns: input.changesExistingColumns,
				},
			);
		},
	);
}

/** How long after its admission a JSON request can no longer land. */
export const LOOKUP_JSON_HOLD_MS =
	REMOTE_WRITE_HOLD_SECONDS["lookup-json"] * 1000;

/**
 * Mark a table's admitted JSON request as leaving now: its journal hold and
 * its remote write's hold both start again from this moment, in one
 * transaction, so neither a later publisher nor a birth, hand-back or move
 * reads it as unable to land while it is still on its way. Sends nothing
 * where another publisher settled it, or where its hold already ended: then
 * the request and its remote write are settled as not sent, here.
 */
export function dispatchLookupJsonWrite(
	key: LookupJsonDestinationKey,
	operationId: string,
	writeIds: readonly string[],
): Promise<LookupJsonDispatch> {
	return withAppTx(async (tx) => {
		const dispatch = await dispatchLookupJsonOperation(
			tx,
			key,
			operationId,
			LOOKUP_JSON_HOLD_MS,
		);
		if (dispatch === "sending" && writeIds.length)
			await tx
				.updateTable("hq_remote_writes")
				.set({
					held_until: sql<Date>`greatest(held_until, now() + make_interval(secs => ${REMOTE_WRITE_HOLD_SECONDS["lookup-json"]}))`,
				})
				.where(sql<SqlBool>`id = ANY(${sql.val(writeIds)}::uuid[])`)
				.where("settled_at", "is", null)
				.execute();
		if (dispatch === "expired")
			await settleRemoteWritesIn(tx, writeIds, { kind: "settled" });
		return dispatch;
	});
}

/**
 * Settle a table's JSON request and its remote write in one transaction:
 * the journal and the destination ledger move together with the write's
 * settlement, so a crash between them leaves the operation open for the
 * next publish to read, never a ledger ahead of the journal.
 */
export function settleLookupJsonWrite(
	key: LookupJsonDestinationKey,
	operationId: string,
	settlement: LookupJsonSettlement,
	writes: { readonly writeIds: readonly string[]; readonly answered: boolean },
): Promise<string> {
	return withAppTx((tx) =>
		settleLookupJsonWriteInTransaction(
			tx,
			key,
			operationId,
			settlement,
			writes,
		),
	);
}

export async function settleLookupJsonWriteInTransaction(
	tx: Transaction<AppDatabase>,
	key: LookupJsonDestinationKey,
	operationId: string,
	settlement: LookupJsonSettlement,
	writes: { readonly writeIds: readonly string[]; readonly answered: boolean },
): Promise<string> {
	const revision = await settleLookupJsonOperationInTransaction(
		tx,
		key,
		operationId,
		settlement,
	);
	await settleRemoteWritesIn(tx, writes.writeIds, {
		kind: writes.answered ? "settled" : "unanswered",
	});
	return revision;
}

/**
 * Admit one batch of places, immediately before it is sent: under the fence
 * (an ending since throws `DeploymentEndedError` and sends nothing), and only
 * for a live app whose caller may edit it, it records one write per place,
 * open for its hold, which keeps a Project move of the app waiting until the
 * places the batch makes are recorded (`recordPushedResources`).
 */
export async function admitPlacesWrite(
	scope: DeploymentScope,
	target: DeploymentTargetKey,
	input: DeploymentFence & {
		readonly firstContentGeneration?: string;
		readonly locationUuids: readonly string[];
		readonly organizationRevision?: string;
	},
): Promise<readonly string[]> {
	return withDeploymentRow(
		scope,
		target,
		{
			ensure: false,
			expectedEndings: input.expectedEndings,
			searchConnections: input.searchConnections,
		},
		async (tx, row) => {
			await authorizePublishDecision(
				tx,
				scope,
				row.id,
				input.manageInstallations,
			);
			if (input.organizationRevision !== undefined) {
				const state = await tx
					.selectFrom("app_organization_state")
					.select("revision")
					.where("app_id", "=", scope.appId)
					.forShare()
					.executeTakeFirst();
				if (String(state?.revision ?? 0) !== input.organizationRevision)
					throw new DeploymentError(
						"stale",
						"The organization changed while these places were being published. Publish again to continue with the current places.",
					);
			}
			await scope.requireOperation?.(tx);
			return admitRemoteWritesInTransaction(
				tx,
				input.locationUuids.map((locationUuid) => ({
					deploymentId: row.id,
					server: target.server,
					domain: target.domain,
					appId: scope.appId,
					projectId: scope.projectId,
					actorUserId: scope.actorUserId,
					resourceKind: "location" as const,
					resourceId: locationUuid,
					writeKind: "places" as const,
					holdSeconds: REMOTE_WRITE_HOLD_SECONDS.places,
				})),
				input.firstContentGeneration,
			);
		},
	);
}

/** When the private decision fails or returns early, settle only the held
 * write whose successful reply was independently recorded. Other operations
 * on the same destination keep their own admissions and results. */
export async function finishAcknowledgedInstallationImport(
	scope: DeploymentScope,
	target: DeploymentTargetKey,
	writeId: string,
	remoteAppId: string,
): Promise<void> {
	await (await getAppDb())
		.updateTable("hq_remote_writes")
		.set({
			settled_at: sql<Date>`now()`,
			settled_generation: sql<string | null>`COALESCE(settled_generation, (
				SELECT content_generation FROM app_deployments WHERE id = hq_remote_writes.deployment_id
			))`,
		})
		.where("id", "=", writeId)
		.where("write_kind", "=", "import")
		.where("resource_id", "=", remoteAppId)
		.where("app_id", "=", scope.appId)
		.where("project_id", "=", scope.projectId)
		.where("actor_user_id", "=", scope.actorUserId)
		.where("server", "=", target.server)
		.where("domain", "=", target.domain)
		.where("import_acknowledged_at", "is not", null)
		.where("settled_at", "is", null)
		.execute();
}

/** How a write CommCare HQ was sent ended, as `settleRemoteWrites` records it. */
export type RemoteWriteSettlement =
	| { readonly kind: "settled"; readonly resourceId?: string }
	| { readonly kind: "unanswered"; readonly resourceId?: string }
	| { readonly kind: "media-job"; readonly jobId: string };

/** Record the physical import's reply against its exact admission. The hold
 * stays open until read-back finishes, including after private authority ends.
 * A valid counter orders later reviews independently of installation management. */
export async function recordImportAcknowledgement(
	scope: DeploymentScope,
	target: DeploymentTargetKey,
	writeId: string,
	appId: string,
	reply: {
		readonly version: number | null;
		readonly acceptedVersion: number | null;
		readonly managesInstallations: boolean;
	},
): Promise<void> {
	const { version, acceptedVersion, managesInstallations } = reply;
	if (acceptedVersion === null && !managesInstallations) return;
	await (await getAppDb())
		.updateTable("hq_remote_writes")
		.set({
			...(managesInstallations && {
				import_acknowledged_at: sql<Date>`COALESCE(import_acknowledged_at, now())`,
				import_acknowledged_version: version,
			}),
			...(acceptedVersion !== null && {
				accepted_remote_revision: acceptedVersion,
				settled_generation: sql<string | null>`COALESCE(settled_generation, (
					SELECT content_generation FROM app_deployments WHERE id = hq_remote_writes.deployment_id
				))`,
			}),
		})
		.where("id", "=", writeId)
		.where("write_kind", "=", "import")
		.where("resource_kind", "=", "app")
		.where("resource_id", "=", appId)
		.where("app_id", "=", scope.appId)
		.where("project_id", "=", scope.projectId)
		.where("actor_user_id", "=", scope.actorUserId)
		.where("server", "=", target.server)
		.where("domain", "=", target.domain)
		.$if(managesInstallations, (query) =>
			query.where(
				sql<SqlBool>`(import_acknowledged_at IS NULL OR import_acknowledged_version IS NOT DISTINCT FROM ${version}::bigint)`,
			),
		)
		.$if(acceptedVersion !== null, (query) =>
			query.where(
				sql<SqlBool>`(accepted_remote_revision IS NULL OR accepted_remote_revision = ${acceptedVersion}::bigint)`,
			),
		)
		.returning("id")
		.executeTakeFirstOrThrow();
}

/**
 * Say how a write ended, once its process knows: `settled` where CommCare HQ
 * answered and is done with it, `unanswered` where the answer never reached
 * Nova and HQ may still apply it, `media-job` where HQ accepted a media
 * bundle whose job Nova stopped watching. `settled` sets `settled_at`, which
 * closes the write for every reader whatever its transaction's clock; the
 * other two set the hold's end, and leave a write already settled closed.
 * `resourceId` names the HQ app a create made. Outside any lock: the row is
 * never locked, and only the process that admitted the write moves it.
 */
export async function settleRemoteWrites(
	writeIds: readonly string[],
	how: RemoteWriteSettlement,
): Promise<void> {
	if (writeIds.length === 0) return;
	await settleRemoteWritesIn(await getAppDb(), writeIds, how);
}

/** `settleRemoteWrites` through `db`, or a caller's transaction that records what the writes made. */
async function settleRemoteWritesIn(
	db: Kysely<AppDatabase> | Transaction<AppDatabase>,
	writeIds: readonly string[],
	how: RemoteWriteSettlement,
): Promise<void> {
	if (writeIds.length === 0) return;
	const holdSeconds =
		how.kind === "unanswered"
			? UNANSWERED_WRITE_GRACE_SECONDS
			: MEDIA_JOB_HOLD_SECONDS;
	await db
		.updateTable("hq_remote_writes")
		.set({
			...(how.kind === "settled"
				? {
						settled_at: sql<Date>`COALESCE(settled_at, now())`,
						// The peer has already finished this write. A later generation
						// is ordered after it, including after transfer to a new claim.
						settled_generation: sql<
							string | null
						>`CASE WHEN settled_at IS NULL THEN COALESCE(settled_generation, (
						SELECT content_generation FROM app_deployments WHERE id = hq_remote_writes.deployment_id
					)) ELSE settled_generation END`,
					}
				: {
						held_until: sql<Date>`greatest(opened_at, now() + make_interval(secs => ${holdSeconds}))`,
					}),
			...(how.kind !== "media-job" &&
				how.resourceId !== undefined && { resource_id: how.resourceId }),
			...(how.kind === "media-job" && { hq_job_id: how.jobId }),
		})
		.where(sql<SqlBool>`id = ANY(${sql.val(writeIds)}::uuid[])`)
		.execute();
}

/** A media job CommCare HQ accepted for an HQ app whose write is still open, to poll by its id. */
export interface OpenMediaJob {
	readonly writeId: string;
	readonly jobId: string;
}

/** The open media jobs of one HQ app, whichever Nova app sent them, oldest first. */
export async function readOpenMediaJobs(key: {
	readonly server: string;
	readonly domain: string;
	readonly remoteAppId: string;
}): Promise<readonly OpenMediaJob[]> {
	const db = await getAppDb();
	const rows = await db
		.selectFrom("hq_remote_writes")
		.select(["id", "hq_job_id"])
		.where("resource_kind", "=", "app")
		.where("server", "=", key.server)
		.where("domain", "=", key.domain)
		.where("resource_id", "=", key.remoteAppId)
		.where("write_kind", "=", "media")
		.where("hq_job_id", "is not", null)
		.where(openRemoteWrite)
		.orderBy("opened_at")
		.execute();
	return rows.flatMap((row) =>
		row.hq_job_id === null ? [] : [{ writeId: row.id, jobId: row.hq_job_id }],
	);
}

/**
 * Replace a deployment's app baseline with a fresh read that compared equal
 * to it, and answer whether the baseline now holds what the read saw.
 *
 * The read was compared outside any transaction, so the write states its
 * precondition against the row as it stands under the lock: the stored
 * baseline is still the one the read was compared with (same HQ app, same
 * digest, an origin that holds a read), it carries no later date than the
 * read, and the live app mapping still names that app. A publish writes its
 * read-back under the same lock, so where one landed while HQ was answering,
 * the digest or the date has moved and nothing is written (`superseded`).
 * The date test covers the one case the digest cannot: a publish whose
 * read-back equals the old baseline byte for byte. The read's `observedAt`
 * is taken before its request was sent, so it never outdates a publish that
 * imported after that moment.
 *
 * Two refreshes of the same source both answer as current when the compared
 * claim, revision and fold still stand. A kept-values read may also report a
 * later publish's verified read-back as current, with no writes: the same
 * HQ app has a new push, its read is at least as recent as the request, its
 * bytes match, and its recorded media agree with the response. When only
 * the claim changed, the old request cannot acknowledge the target.
 *
 * The stored origin, ownership and Nova revision are kept: they say how the
 * app came to be there, what Nova's upload owned in it and which revision of
 * the app it describes, which a read without a publish does not change. A
 * stored discard record is kept too, and so are the media record and the
 * first-publish list unless the input carries what the next publish changes:
 * a full changes reading then updates the first or next publish’s list by
 * `hqChangesFirstPublishList`. A passive refresh and a media-only read keep it.
 */
/** A review a person accepted for this specific working-app mapping and head. */
interface InstallationReviewReceipt {
	readonly digest: string;
	readonly headSeq: number;
	readonly mapping: string;
}
async function recordInstallationConsent(
	tx: Transaction<AppDatabase>,
	deploymentId: string,
	scope: DeploymentScope,
	remoteAppId: string,
	receipt: InstallationReviewReceipt,
) {
	await scope.requireInstallationManagement?.(tx);
	await tx
		.updateTable("app_deployment_baselines")
		.set({
			installation_review: JSON.stringify({
				...receipt,
				actor: scope.actorUserId,
				remoteAppId,
			}),
		})
		.where("deployment_id", "=", deploymentId)
		.executeTakeFirstOrThrow();
}
export async function recordRefreshedAppBaseline(
	scope: DeploymentScope,
	target: DeploymentTargetKey,
	input: DeploymentFence & {
		readonly installationReview?: InstallationReviewReceipt;
		readonly remoteAppId: string;
		/** The `sourceDigest` of the baseline the read was compared with. */
		readonly comparedDigest: string;
		readonly comparedPushToken: string;
		/** A kept-values refresh may acknowledge an independently verified
		 * later push without writing. A changes review must keep its token. */
		readonly keptMediaMap?: Parameters<typeof movedRecordedPaths>[1];
		readonly keptRemovalFiles?: {
			readonly read: HqMediaRecord | null;
			readonly paths: readonly string[];
		};
		/** Revision and certified fold the verified read used. Older callers with
		 * neither can refresh only an ordinary, uncertified baseline. */
		readonly comparedRevision?: number | null;
		readonly comparedFold?: number;
		/** The reviewed Nova head, when recording an HQ changes decision. */
		readonly comparedHead?: number;
		/** A changes review bracketed the reading with HQ’s working-app save counter. */
		readonly reviewedVersion?: number;
		/** The fresh read: gzip, bytes, digest and `observedAt`. */
		readonly read: Pick<
			AppBaselineWrite,
			"sourceGzip" | "sourceBytes" | "sourceDigest" | "observedAt"
		>;
		/**
		 * What a review that read the same app gives for the next publish's
		 * list, kept by `hqChangesFirstPublishList`. Absent: the stored one
		 * stays.
		 */
		readonly nextPublish?: HqChangesFirstPublish;
		/** The media record with an id a review learned. Absent: it stays. */
		readonly mediaFiles?: HqMediaObservation;
		/**
		 * The target-identity record a review that read the same app
		 * resolved, and the record it resolved over, written whether or not
		 * the source is (`writeTargetIdentityInTransaction`). Absent: it
		 * stays.
		 */
		readonly targetIdentity?: {
			readonly read: TargetIdentity;
			readonly next: TargetIdentity;
		};
	},
): Promise<{
	readonly outcome: "current" | "superseded";
	readonly deployment: DeploymentWithResources;
}> {
	const result = await withDeploymentRow(
		scope,
		target,
		{ ensure: false, expectedEndings: input.expectedEndings },
		async (tx, row, role) => {
			await scope.requireOperation?.(tx);
			const stored = await tx
				.selectFrom("app_deployment_baselines")
				.select([
					"remote_app_id",
					"origin",
					"source_digest",
					"ownership",
					"nova_revision",
					"reference_fold_seq",
					"readback_push_token",
					"readback_source_digest",
					"observed_at",
					"first_publish_changes",
					"media_files",
				])
				.where("deployment_id", "=", row.id)
				.executeTakeFirst();
			const liveMapping = await tx
				.selectFrom("app_deployment_resources")
				.select([
					"remote_id",
					"push_token",
					"pushed_at",
					"remote_missing_at",
					"reviewed_remote_revision",
				])
				.where("deployment_id", "=", row.id)
				.where("kind", "=", "app")
				.where("nova_resource_id", "=", scope.appId)
				.where("superseded_at", "is", null)
				.where("released_at", "is", null)
				.executeTakeFirst();
			const ownership =
				stored === undefined ? null : appOwnershipFromRow(stored.ownership);
			const origin = stored?.origin;
			const superseded = async () => ({
				outcome: "superseded" as const,
				deployment: await loadWithinTransaction(tx, row.id),
			});
			/* Every origin that holds a read Nova compares as a publish's is
			 * refreshed; a shell's and a failed read's are not. */
			if (
				(input.reviewedVersion !== undefined && role !== scope.role) ||
				stored === undefined ||
				stored.remote_app_id !== input.remoteAppId ||
				(origin !== "push" &&
					origin !== "cutover" &&
					origin !== "read" &&
					origin !== "changes") ||
				ownership === null ||
				liveMapping?.remote_id !== input.remoteAppId
			) {
				return superseded();
			}
			if (
				input.reviewedVersion !== undefined &&
				liveMapping.reviewed_remote_revision !== null &&
				input.reviewedVersion <
					safePersistedSequence(liveMapping.reviewed_remote_revision)
			)
				return superseded();
			if (input.comparedHead !== undefined) {
				const head = await tx
					.selectFrom("apps")
					.select("mutation_seq")
					.where("id", "=", scope.appId)
					.executeTakeFirstOrThrow();
				if (safePersistedSequence(head.mutation_seq) !== input.comparedHead)
					return superseded();
			}
			const currentMedia = storedMediaFiles(row.id, stored.media_files);
			// A media upload can finish during the HTTP read without changing
			// the token, source or observation time. Recheck its saved files
			// against the response before acknowledging or recording that read.
			if (
				input.keptMediaMap !== undefined &&
				movedRecordedPaths(currentMedia, input.keptMediaMap) !== 0
			)
				return superseded();
			const pruned = input.keptRemovalFiles;
			if (
				pruned?.paths.some(
					(path) =>
						ownRecordValue(pruned.read ?? undefined, path) !==
						ownRecordValue(currentMedia ?? undefined, path),
				)
			)
				return superseded();
			if (input.installationReview) {
				const app = await tx
					.selectFrom("apps")
					.select("mutation_seq")
					.where("id", "=", scope.appId)
					.executeTakeFirstOrThrow();
				if (
					safePersistedSequence(app.mutation_seq) !==
						input.installationReview.headSeq ||
					stored.source_digest !== input.comparedDigest ||
					liveMapping.push_token !== input.installationReview.mapping
				)
					return superseded();
			}
			const readAt = Date.parse(input.read.observedAt);
			const matchesPublishedRead =
				stored.readback_push_token === liveMapping.push_token &&
				stored.readback_source_digest === input.read.sourceDigest;
			if (liveMapping.push_token !== input.comparedPushToken) {
				// A release/reclaim after a publish preserves its time and bytes
				// but rotates its claim. A later publish can vouch for the read
				// only while its own mapping token still holds.
				if (
					input.keptMediaMap === undefined ||
					!matchesPublishedRead ||
					liveMapping.remote_missing_at !== null ||
					input.targetIdentity !== undefined ||
					input.mediaFiles !== undefined ||
					input.nextPublish !== undefined ||
					origin !== "push" ||
					stored.reference_fold_seq !== null ||
					stored.source_digest !== input.read.sourceDigest ||
					stored.observed_at.getTime() < readAt ||
					liveMapping.pushed_at === null ||
					liveMapping.pushed_at.getTime() < readAt
				)
					return superseded();
				return {
					outcome: "verify-publish" as const,
					deployment: await loadWithinTransaction(tx, row.id),
					baseline: await appBaselineRow(tx, scope, target),
				};
			}
			const media =
				input.mediaFiles &&
				mergeHqMediaObservation(currentMedia, input.mediaFiles);
			if (media?.conflict) return superseded();
			const storedList = storedFirstPublish(
				row.id,
				stored.first_publish_changes,
			);
			if (!fileReviewStillCurrent(storedList, input.nextPublish))
				return superseded();
			const nextList =
				input.nextPublish === undefined
					? storedList
					: hqChangesFirstPublishList(storedList, input.nextPublish);
			/* Check the read date, its revision and its fold before changing any
			 * side record. A repeated observation succeeds only when its requested
			 * target identities already stand. */
			if (
				(input.comparedRevision !== undefined &&
					input.comparedRevision !== numberOrNull(stored.nova_revision)) ||
				(input.comparedFold ?? null) !==
					numberOrNull(stored.reference_fold_seq) ||
				(stored.reference_fold_seq !== null &&
					input.comparedRevision === undefined)
			)
				return superseded();
			if (
				stored.observed_at.getTime() >= readAt ||
				stored.source_digest !== input.comparedDigest
			) {
				if (stored.source_digest !== input.read.sourceDigest)
					return superseded();
				if (
					media !== undefined &&
					hqMediaRecordMoves(currentMedia, media.files)
				)
					return superseded();
				if (!deepEqual(storedList, nextList)) return superseded();
				if (input.targetIdentity !== undefined) {
					const current = await readTargetIdentityRows(tx, row.id, {
						appId: scope.appId,
						server: target.server,
					});
					if (!sameTargetIdentity(current, input.targetIdentity.next))
						return superseded();
				}
				if (readAt > stored.observed_at.getTime()) {
					await tx
						.updateTable("app_deployment_baselines")
						.set({
							observed_at: input.read.observedAt,
							observed_by: scope.actorUserId,
						})
						.where("deployment_id", "=", row.id)
						.execute();
					await notifyAppDeployments(tx, scope.appId);
				}
				return {
					outcome: "current" as const,
					deployment: await loadWithinTransaction(tx, row.id),
				};
			}
			if (input.targetIdentity !== undefined) {
				const context = { appId: scope.appId, server: target.server };
				if (
					sameTargetIdentity(
						input.targetIdentity.read,
						input.targetIdentity.next,
					)
				) {
					if (
						!sameTargetIdentity(
							await readTargetIdentityRows(tx, row.id, context),
							input.targetIdentity.read,
						)
					)
						return superseded();
				} else {
					try {
						await writeTargetIdentityInTransaction(
							tx,
							row.id,
							context,
							input.targetIdentity,
						);
					} catch (error) {
						if (error instanceof TargetIdentityMovedError) return superseded();
						throw error;
					}
				}
			}
			if (input.installationReview)
				await recordInstallationConsent(
					tx,
					row.id,
					scope,
					input.remoteAppId,
					input.installationReview,
				);
			const changed =
				stored.source_digest !== input.read.sourceDigest ||
				(media !== undefined &&
					hqMediaRecordMoves(currentMedia, media.files)) ||
				!deepEqual(storedList, nextList) ||
				(input.targetIdentity !== undefined &&
					!sameTargetIdentity(
						input.targetIdentity.read,
						input.targetIdentity.next,
					));
			await writeAppBaseline(
				tx,
				row.id,
				scope.actorUserId,
				{
					origin,
					remoteAppId: input.remoteAppId,
					sourceGzip: input.read.sourceGzip,
					sourceBytes: input.read.sourceBytes,
					sourceDigest: input.read.sourceDigest,
					ownership,
					observedAt: input.read.observedAt,
					discard: null,
					novaRevision: numberOrNull(stored.nova_revision),
					mediaFiles:
						media === undefined ||
						!hqMediaRecordMoves(currentMedia, media.files)
							? { kind: "keep" }
							: { kind: "set", files: media.files },
					firstPublish:
						input.nextPublish === undefined
							? { kind: "keep" }
							: { kind: "set", list: nextList },
				},
				{
					reviewedVersion: input.reviewedVersion,
					rebindFold: input.comparedFold !== undefined,
					// Another identical refresh can advance the date without
					// changing which still-held publish returned these bytes.
					readbackPushToken: matchesPublishedRead
						? liveMapping.push_token
						: null,
				},
			);
			if (input.reviewedVersion !== undefined)
				await markReviewedSave(
					tx,
					row.id,
					input.remoteAppId,
					input.reviewedVersion,
					changed,
				);
			await notifyAppDeployments(tx, scope.appId);
			return {
				outcome: "current" as const,
				deployment: await loadWithinTransaction(tx, row.id),
			};
		},
	);
	if (result.outcome !== "verify-publish") return result;
	// Verify the winner read under the lock, without holding the connection
	// while unzipping it. This path never updates the date or any side record.
	const baseline = verifiedAppBaseline(scope, result.baseline);
	return {
		outcome:
			baseline?.origin === "push" &&
			baseline.sourceBytes === input.read.sourceBytes
				? "current"
				: "superseded",
		deployment: result.deployment,
	};
}

/**
 * Writes the media record a publish's upload earned: which CommCare HQ file
 * stands at each path the publish sent. `edit`.
 *
 * It writes only where the baseline row still names that HQ app and the
 * live mapping's unique push token and the digest this publish wrote, so a later publish's baseline,
 * which that publish records its own files beside, is left alone. A publish
 * whose read-back failed wrote an `unread` baseline with a null digest,
 * and passes null. On a deployment someone stopped since the publish began
 * it writes nothing and throws nothing: the app had already landed, which
 * the publish reports, as `finishDeploymentContentWrite` holds it.
 *
 * `admitted` names the import, and the media bundle where one went, which
 * authorize the record: an app deleted, or a publisher who lost edit, since
 * the import keeps the record of what it and the bundle left. It settles
 * neither: the import settled with its own record, and a bundle settles by
 * its job.
 */
export async function recordDeploymentMediaFiles(
	scope: DeploymentScope,
	target: DeploymentTargetKey,
	input: DeploymentFence & {
		readonly remoteAppId: string;
		readonly pushToken: string | null;
		/** The digest of the baseline this publish wrote; null when HQ returned no verifiable source. */
		readonly sourceDigest: string | null;
		readonly novaRevision: number | null;
		readonly files: HqMediaObservation;
		readonly admitted?: AdmittedRecord;
	},
): Promise<"recorded" | "superseded"> {
	return withRecordRow(
		scope,
		target,
		{
			admitted: input.admitted,
			writeKinds: ["import", "media"],
			liveDecision: input,
		},
		async (tx, row) => {
			if (row.endings !== input.expectedEndings || input.pushToken === null)
				return "superseded";
			const baseline = await tx
				.selectFrom("app_deployment_baselines as b")
				.innerJoin(
					"app_deployment_resources as r",
					"r.deployment_id",
					"b.deployment_id",
				)
				.select([
					"b.media_files",
					"b.nova_revision",
					"b.source_digest",
					"r.id",
					"r.remote_id",
					"r.released_at",
					"r.claim_generation",
					"r.review_generation",
				])
				.where("b.deployment_id", "=", row.id)
				.where("b.remote_app_id", "=", input.remoteAppId)
				.where("r.kind", "=", "app")
				.where("r.nova_resource_id", "=", scope.appId)
				.whereRef("r.remote_id", "=", "b.remote_app_id")
				.where("r.superseded_at", "is", null)
				.where("r.released_at", "is", null)
				.where("r.push_token", "=", input.pushToken)
				.executeTakeFirst();
			if (
				!baseline ||
				baseline.source_digest !== input.sourceDigest ||
				numberOrNull(baseline.nova_revision) !== input.novaRevision
			)
				return "superseded";
			if (
				input.admitted?.writeIds.length &&
				(await admittedAppState(
					tx,
					row,
					input.remoteAppId,
					baseline,
					input.admitted,
				)) !== "current"
			)
				return "superseded";
			const current = storedMediaFiles(row.id, baseline.media_files);
			const media = mergeHqMediaObservation(current, input.files);
			if (
				baseline.media_files === null ||
				hqMediaRecordMoves(current, media.files)
			) {
				await tx
					.updateTable("app_deployment_baselines")
					.set({ media_files: JSON.stringify(media.files) })
					.where("deployment_id", "=", row.id)
					.execute();
				await notifyAppDeployments(tx, scope.appId);
			}
			return media.conflict ? "superseded" : "recorded";
		},
	);
}

/** Which of the baseline's facts a bring-in of changes found moved under its lock. */
export type HqChangesBaselineFence =
	| "project-role"
	| "app-head"
	| "remote-version"
	| "source-digest"
	| "media-files"
	| "mapping-token"
	| "nova-revision"
	| "remote-app"
	| "app-head"
	| "observed-at"
	| "target-identity";

/**
 * Thrown by `recordHqChangesTaken` where the baseline, its revision or the
 * live app mapping is not the one the plan read, or a newer read of the app
 * is stored. Nothing was recorded, and the transaction it ran in rolls back.
 */
export class HqChangesBaselineMovedError extends Error {
	readonly fence: HqChangesBaselineFence;
	readonly expected: string;
	readonly found: string | null;

	constructor(
		fence: HqChangesBaselineFence,
		expected: string,
		found: string | null,
	) {
		const names: Record<HqChangesBaselineFence, string> = {
			"project-role": "Project role",
			"remote-version": "CommCare HQ save",
			"source-digest": "source digest",
			"app-head": "reviewed app revision",
			"nova-revision": "Nova revision",
			"remote-app": "CommCare HQ app",
			"mapping-token": "HQ app mapping token",
			"media-files": "recorded HQ files",
			"observed-at": "read no later than",
			"target-identity": "target identity",
		};
		const what = names[fence];
		super(
			`The deployment's baseline is not the one this plan read (expected ${what} ${expected}, found ${found ?? "none"}), so nothing was recorded. Another write landed in between; the caller answers the review as it now stands.`,
		);
		this.name = "HqChangesBaselineMovedError";
		this.fence = fence;
		this.expected = expected;
		this.found = found;
	}
}

/** The two Web App lines a list never stores: each is worked out again from where the app runs. */
const WEB_APPS_LINES: ReadonlySet<FirstPublishChangeId> = new Set([
	"web-apps-turned-off",
	"web-apps-turned-on",
]);

/** What the list a bring-in of changes leaves on the baseline is made from. */
export interface HqChangesFirstPublish {
	readonly removedFiles?: {
		readonly compared: readonly string[];
		readonly accepted: readonly string[];
	};
	/** The list acceptance gave this request's reading for the app's declaration, as a list stores it
	 *  (`reading/firstPublishChanges.ts::firstPublishListToStore`). */
	readonly accepted: FirstPublishToStore;
	/** The ids of what the next publish changes in CommCare HQ, from the plan. */
	readonly publishChanges: readonly FirstPublishChangeId[];
	/** The Web App setting the source CommCare HQ served holds (`HqAppSource.cloudcareEnabled`). */
	readonly webAppsOnInHq: boolean;
	/** A previously recorded hidden starting answer is still absent from the taken app. */
	readonly stillOmitsHiddenStartingAnswer?: boolean;
	/** A comparison an older reading lowered still changes on publish. */
	readonly stillLowersCoreComparison?: boolean;
}

/** A later review can accept a different set even at the same source digest. */
function fileReviewStillCurrent(
	stored: StoredFirstPublish | null,
	input: HqChangesFirstPublish | undefined,
): boolean {
	if (!input?.removedFiles) return true;
	const current = stored?.reviewed === 1 ? (stored.removedFiles ?? []) : [];
	return (
		deepEqual(current, input.removedFiles.compared) ||
		deepEqual(current, input.removedFiles.accepted)
	);
}

/** `ids` in registry order, once each, less the two Web App lines. */
function storedIds(
	ids: readonly FirstPublishChangeId[],
): readonly FirstPublishChangeId[] {
	const present = new Set(ids);
	return FIRST_PUBLISH_CHANGE_IDS.filter(
		(id) => present.has(id) && !WEB_APPS_LINES.has(id),
	);
}

/**
 * The list the baseline holds after a bring-in of changes. Where it held a
 * list of an app brought in and not yet published, the first publish still
 * makes every change of this reading's own list over the app as it now is.
 * Otherwise the next publish's changes: each change of a stored list of the
 * next publish that this reading still gives (an earlier bring-in's change
 * the next publish still makes, since only a push ends it), and the plan's
 * own; else none.
 */
function hqChangesFirstPublishList(
	stored: StoredFirstPublish | null,
	input: HqChangesFirstPublish,
): StoredFirstPublish | null {
	const given = new Set(input.accepted.ids);
	if (
		input.stillOmitsHiddenStartingAnswer &&
		stored?.ids.includes("hidden-value-defaults-dropped")
	) {
		given.add("hidden-value-defaults-dropped");
	}
	if (
		input.stillLowersCoreComparison &&
		stored?.ids.includes("instant-comparison")
	) {
		given.add("instant-comparison");
	}
	const removed =
		input.removedFiles?.accepted ??
		(stored?.reviewed === 1 ? stored.removedFiles : undefined) ??
		[];
	const judged =
		input.removedFiles !== undefined &&
		input.accepted.ids.includes("unused-media-entries-removed");
	const approval =
		removed.length || judged
			? { removedFiles: removed, reviewed: 1 as const }
			: {};
	const { lookupSessionMenus } = input.accepted;
	if (stored?.of === "first-publish") {
		return {
			...approval,
			...(lookupSessionMenus && { lookupSessionMenus }),
			...(input.removedFiles &&
				(hasRegisteredPublishInputs(input.accepted.ids) ||
					given.has("instant-comparison")) && { reviewedInputs: 1 as const }),
			ids: storedIds([...given]),
			reviewed: 1,
			webAppsOnInHq: input.webAppsOnInHq,
			of: "first-publish",
		};
	}
	const carried =
		stored?.of === "next-publish"
			? stored.ids.filter((id) => given.has(id))
			: [];
	const ids = storedIds([
		...carried,
		...input.publishChanges,
		...(removed.length ? ["unused-media-entries-removed" as const] : []),
	]);
	if (ids.length === 0) return null;
	return {
		...approval,
		...(ids.includes("lookup-session-column-added") &&
			lookupSessionMenus && { lookupSessionMenus }),
		...(input.removedFiles &&
			hasRegisteredPublishInputs(ids) && { reviewedInputs: 1 as const }),
		ids,
		webAppsOnInHq: input.webAppsOnInHq,
		of: "next-publish",
	};
}

/** What a bring-in of changes made in CommCare HQ records beside its commit. */
export interface HqChangesTaken extends DeploymentFence {
	readonly comparedPushToken: string;
	readonly reviewedVersion: number;
	readonly scope: DeploymentScope;
	readonly target: DeploymentTargetKey;
	/** The CommCare HQ app the review read: the live app mapping must still name it. */
	readonly remoteAppId: string;
	/** The stored baseline the plan read. */
	readonly read: {
		readonly sourceDigest: string;
		readonly novaRevision: number;
	};
	/** CommCare HQ's source as this request read it, normalized, compressed and digested. */
	readonly source: {
		readonly sourceGzip: Buffer;
		readonly sourceBytes: number;
		readonly sourceDigest: string;
		/** Taken before CommCare HQ was asked. */
		readonly observedAt: string;
	};
	/** The ownership the next publish's body gives over that source and the document taken. */
	readonly ownership: AppOwnership;
	/** Which CommCare HQ file stands at each path the app publishes. */
	readonly mediaFiles: HqMediaObservation;
	/**
	 * The deployment's target-identity record as the take read it (`read`)
	 * and as the reading resolves it (`next`,
	 * `targetIdentity.ts::resolveTargetIdentity`), the record the take's export
	 * and ownership were computed over.
	 */
	readonly installationReview?: InstallationReviewReceipt;
	readonly targetIdentity: {
		readonly read: TargetIdentity;
		readonly next: TargetIdentity;
	};
	readonly caseKeyAliases?: readonly HqCaseKeyObservation[];
	readonly firstPublish: HqChangesFirstPublish;
}

/**
 * Where `recordHqChangesTaken` runs: in a commit's own transaction, with the
 * sequence that commit takes, or in a short transaction of its own, for a
 * take whose batch is empty, at the head the plan read.
 */
export type HqChangesRecordAt =
	| {
			readonly kind: "commit";
			readonly tx: Transaction<AppDatabase>;
			readonly seq: number;
	  }
	| {
			readonly kind: "own";
			readonly headSeq: number;
			readonly writeProjectData?: (
				tx: Transaction<AppDatabase>,
			) => Promise<void>;
	  };

/**
 * Records a bring-in of changes made in CommCare HQ: moves the pair of the
 * deployment's baseline and the Nova revision it describes to CommCare HQ's
 * source as this request read it and the revision that holds it. `edit`.
 *
 * It takes the deployment row `FOR UPDATE` after the app's row, as every
 * deployment write does (in a commit's transaction the kernel already holds
 * the app's), carries `expectedEndings`, and then:
 *
 * 1. fences: the baseline is still the one the plan read, by its digest and
 *    its revision, no newer read of the app is stored, and the live app
 *    mapping still names the HQ app that was read, else it throws
 *    `HqChangesBaselineMovedError`;
 * 2. writes the baseline of origin `changes` at the revision, with the
 *    ownership and the media record the caller computed;
 * 3. writes the target-identity record the reading resolved
 *    (`writeTargetIdentityInTransaction`), where the stored one is still the
 *    one it resolved over, else it throws `HqChangesBaselineMovedError`;
 * 4. keeps the next publish's list by `hqChangesFirstPublishList`.
 *
 * The mapping's pushed revision, the deployment's state and its phase
 * outcomes do not change: nothing was sent to CommCare HQ.
 */
export async function recordHqChangesTaken(
	at: HqChangesRecordAt,
	input: HqChangesTaken,
): Promise<DeploymentWithResources> {
	const record = async (tx: Transaction<AppDatabase>) => {
		const role = await lockAppForDeploymentWrite(tx, input.scope, "edit");
		if (role !== input.scope.role)
			throw new HqChangesBaselineMovedError(
				"project-role",
				input.scope.role,
				role,
			);
		const seq = at.kind === "commit" ? at.seq : at.headSeq;
		if (at.kind === "own") {
			// The app lock holds this head while the table changes and the paired
			// baseline commit together. A lookup-only edit advances the Project clock.
			const head = await tx
				.selectFrom("apps")
				.select("mutation_seq")
				.where("id", "=", input.scope.appId)
				.executeTakeFirstOrThrow();
			if (safePersistedSequence(head.mutation_seq) !== seq)
				throw new HqChangesBaselineMovedError(
					"app-head",
					String(seq),
					String(head.mutation_seq),
				);
			await at.writeProjectData?.(tx);
		}
		const row = await lockDeploymentRow(tx, input.scope, input.target);
		if (row.endings !== input.expectedEndings)
			throw new DeploymentEndedError(
				row.id,
				input.expectedEndings,
				row.endings,
			);
		return recordHqChangesInTransaction(tx, row.id, seq, input);
	};
	return at.kind === "own" ? withAppTx(record) : record(at.tx);
}

/** The mapping owns the highest taken save on this continuous claim. A later
 * passive refresh changes its source row, without changing this fact. */
async function markReviewedSave(
	tx: Transaction<AppDatabase>,
	deploymentId: string,
	remoteAppId: string,
	version: number,
	changed: boolean,
	reviewedNovaRevision?: number,
) {
	if (changed) {
		// An HTTP request can still be about to send even though its admission
		// is already durable. Only HQ's positive acknowledgement orders an
		// outstanding import before this review. A media job has no such save.
		const pending = await tx
			.selectFrom("hq_remote_writes")
			.select("id")
			.where("deployment_id", "=", deploymentId)
			.where("resource_id", "=", remoteAppId)
			.where("write_kind", "in", ["import", "media"])
			.where(openRemoteWrite)
			.where((eb) =>
				eb.or([
					eb("accepted_remote_revision", "is", null),
					eb("accepted_remote_revision", ">", version),
				]),
			)
			.executeTakeFirst();
		if (pending) throw new HqReviewWriteInFlightError();
	}
	await tx
		.updateTable("app_deployment_resources")
		.set({
			reviewed_remote_revision: version,
			...(changed && { review_generation: crypto.randomUUID() }),
			...(reviewedNovaRevision !== undefined && {
				reviewed_nova_revision: reviewedNovaRevision,
			}),
		})
		.where("deployment_id", "=", deploymentId)
		.where("kind", "=", "app")
		.where("remote_id", "=", remoteAppId)
		.where("superseded_at", "is", null)
		.where("released_at", "is", null)
		.executeTakeFirstOrThrow();
}

async function recordHqChangesInTransaction(
	tx: Transaction<AppDatabase>,
	deploymentId: string,
	novaRevision: number,
	input: HqChangesTaken,
): Promise<DeploymentWithResources> {
	const { scope } = input;
	await scope.requireOperation?.(tx);
	// 1. The fences.
	const stored = await tx
		.selectFrom("app_deployment_baselines")
		.select([
			"origin",
			"source_digest",
			"nova_revision",
			"observed_at",
			"first_publish_changes",
			"media_files",
		])
		.where("deployment_id", "=", deploymentId)
		.executeTakeFirst();
	const liveMapping = await tx
		.selectFrom("app_deployment_resources")
		.select(["remote_id", "push_token", "reviewed_remote_revision"])
		.where("deployment_id", "=", deploymentId)
		.where("kind", "=", "app")
		.where("nova_resource_id", "=", scope.appId)
		.where("superseded_at", "is", null)
		.where("released_at", "is", null)
		.executeTakeFirst();
	if (input.installationReview) {
		const head = await tx
			.selectFrom("apps")
			.select("mutation_seq")
			.where("id", "=", scope.appId)
			.executeTakeFirstOrThrow();
		if (
			safePersistedSequence(head.mutation_seq) !==
				input.installationReview.headSeq ||
			liveMapping?.push_token !== input.installationReview.mapping
		)
			throw new HqChangesBaselineMovedError(
				"target-identity",
				"the reviewed head and app mapping",
				null,
			);
	}

	if (liveMapping?.remote_id !== input.remoteAppId) {
		throw new HqChangesBaselineMovedError(
			"remote-app",
			input.remoteAppId,
			liveMapping?.remote_id ?? null,
		);
	}
	if (
		liveMapping.reviewed_remote_revision !== null &&
		input.reviewedVersion <
			safePersistedSequence(liveMapping.reviewed_remote_revision)
	)
		throw new HqChangesBaselineMovedError(
			"remote-version",
			String(input.reviewedVersion),
			String(liveMapping.reviewed_remote_revision),
		);
	if (liveMapping.push_token !== input.comparedPushToken)
		throw new HqChangesBaselineMovedError(
			"mapping-token",
			input.comparedPushToken,
			liveMapping.push_token,
		);
	const holdsAPair =
		stored !== undefined &&
		(stored.origin === "push" ||
			stored.origin === "read" ||
			stored.origin === "changes");
	if (!holdsAPair || stored.source_digest !== input.read.sourceDigest) {
		throw new HqChangesBaselineMovedError(
			"source-digest",
			input.read.sourceDigest,
			holdsAPair ? stored.source_digest : null,
		);
	}
	const storedRevision = numberOrNull(stored.nova_revision);
	if (storedRevision !== input.read.novaRevision) {
		throw new HqChangesBaselineMovedError(
			"nova-revision",
			String(input.read.novaRevision),
			storedRevision === null ? null : String(storedRevision),
		);
	}
	if (stored.observed_at.getTime() > Date.parse(input.source.observedAt)) {
		throw new HqChangesBaselineMovedError(
			"observed-at",
			input.source.observedAt,
			stored.observed_at.toISOString(),
		);
	}

	const list = storedFirstPublish(deploymentId, stored.first_publish_changes);
	if (!fileReviewStillCurrent(list, input.firstPublish))
		throw new HqChangesBaselineMovedError(
			"media-files",
			"the reviewed file references",
			"a later reading",
		);
	const currentMedia = storedMediaFiles(deploymentId, stored.media_files);
	const media = mergeHqMediaObservation(currentMedia, input.mediaFiles);
	if (media.conflict)
		throw new HqChangesBaselineMovedError(
			"media-files",
			"the reviewed file ids",
			"a newer observation",
		);
	// 2. The pair, and 4. the next publish's list.
	await writeAppBaseline(
		tx,
		deploymentId,
		scope.actorUserId,
		{
			origin: "changes",
			remoteAppId: input.remoteAppId,
			sourceGzip: input.source.sourceGzip,
			sourceBytes: input.source.sourceBytes,
			sourceDigest: input.source.sourceDigest,
			ownership: input.ownership,
			observedAt: input.source.observedAt,
			discard: null,
			novaRevision,
			mediaFiles: { kind: "set", files: media.files },
			firstPublish: {
				kind: "set",
				list: hqChangesFirstPublishList(list, input.firstPublish),
			},
		},
		{ reviewedVersion: input.reviewedVersion },
	);
	await markReviewedSave(
		tx,
		deploymentId,
		input.remoteAppId,
		input.reviewedVersion,
		true,
		novaRevision,
	);

	// 3. Where CommCare HQ keeps the app's menus, forms, keyed creates and files.
	await writeTakenTargetIdentity(tx, deploymentId, input);
	await retainHqCaseKeyAliases(
		tx,
		deploymentId,
		input.remoteAppId,
		input.caseKeyAliases,
	);
	if (input.installationReview)
		await recordInstallationConsent(
			tx,
			deploymentId,
			scope,
			input.remoteAppId,
			input.installationReview,
		);

	await notifyAppDeployments(tx, scope.appId);
	return loadWithinTransaction(tx, deploymentId);
}

async function retainHqCaseKeyAliases(
	tx: Transaction<AppDatabase>,
	deploymentId: string,
	remoteAppId: string,
	aliases: readonly HqCaseKeyObservation[] | undefined,
) {
	if (aliases?.length) {
		await tx
			.insertInto("app_hq_case_key_aliases")
			.values(
				aliases.map(({ wirePrefix, localPrefix, originalScope }) => ({
					deployment_id: deploymentId,
					remote_app_id: remoteAppId,
					wire_prefix: wirePrefix,
					local_prefix: localPrefix,
					original_scope:
						originalScope === undefined ? null : JSON.stringify(originalScope),
				})),
			)
			.onConflict((conflict) => conflict.doNothing())
			.execute();
	}
}

/**
 * The record a take resolved, written where the stored one is still the one it
 * resolved over: otherwise another write moved it between the review and the
 * take, and the take is the review again (`HqChangesBaselineMovedError`).
 */
async function writeTakenTargetIdentity(
	tx: Transaction<AppDatabase>,
	deploymentId: string,
	input: Pick<HqChangesTaken, "scope" | "target" | "targetIdentity">,
): Promise<void> {
	try {
		await writeTargetIdentityInTransaction(
			tx,
			deploymentId,
			{ appId: input.scope.appId, server: input.target.server },
			input.targetIdentity,
		);
	} catch (error) {
		if (error instanceof TargetIdentityMovedError)
			throw new HqChangesBaselineMovedError(
				"target-identity",
				"the record the review resolved over",
				null,
			);
		throw error;
	}
}

/** A later observation already landed after this acknowledged import sampled HQ.
 * Keep its exact bytes, observer, date and learned files. Only a verified source
 * that agrees on the content the import owns can stand for its Nova revision. */
async function reconcileAcceptedImport(
	tx: Transaction<AppDatabase>,
	deploymentId: string,
	actor: string,
	input: RecordRemoteAppInput,
	pushToken: string,
) {
	const later = await tx
		.selectFrom("app_deployment_baselines")
		.select([
			"deployment_id",
			"ownership",
			"source_gzip",
			"source_digest",
			"source_bytes",
			"origin",
		])
		.where("deployment_id", "=", deploymentId)
		.executeTakeFirstOrThrow();
	const incoming = input.baseline;
	const verified =
		later.source_digest && later.source_gzip
			? verifiedBaselineSource(later)
			: null;
	const accepted =
		incoming.origin === "push" && incoming.sourceDigest && incoming.sourceGzip
			? verifiedBaselineSource({
					deployment_id: deploymentId,
					source_digest: incoming.sourceDigest,
					source_gzip: incoming.sourceGzip,
					source_bytes: incoming.sourceBytes,
					ownership: incoming.ownership,
				})
			: null;
	const compatible =
		!!verified &&
		!!accepted &&
		(later.source_digest === incoming.sourceDigest ||
			(baselineWebApps(verified.source) === baselineWebApps(accepted.source) &&
				diffHqAppSource({
					baseline: accepted.source,
					current: verified.source,
					ownership: accepted.ownership,
					shell: false,
					languageNames: input.ownership === "adopted" ? "target" : "nova",
				}).length === 0));
	await tx
		.updateTable("app_deployment_baselines")
		.set({
			origin: compatible ? "push" : "unread",
			nova_revision: compatible ? incoming.novaRevision : null,
			ownership: incoming.ownership
				? JSON.stringify(incoming.ownership)
				: later.ownership
					? JSON.stringify(later.ownership)
					: null,
			readback_push_token: compatible ? pushToken : null,
			readback_source_digest: compatible ? incoming.sourceDigest : null,
			reference_fold_seq: null,
			reference_source_digest: null,
			first_publish_changes: null,
			...(incoming.discard && {
				discarded_digest: incoming.discard.digest,
				discarded_at: sql<Date>`now()`,
				discarded_by: actor,
			}),
		})
		.where("deployment_id", "=", deploymentId)
		.execute();
	return { digest: later.source_digest, compatible };
}

/**
 * Upsert the one app baseline of a deployment, inside a caller's
 * transaction.
 *
 * The `WHERE` is the fold's precondition: two publishes that read back and
 * record out of order leave the newer read stored, so the baseline is
 * always HQ's latest known state and a late writer never makes the next
 * publish stop over Nova's own push. A baseline for another HQ app always
 * replaces the row, discard record included; one for the same app keeps
 * the stored discard record unless this write carries one.
 *
 * `nova_revision` is written as given. The media record and the
 * first-publish list are each written as a `set` gives them; a `keep` keeps
 * the row's value where the HQ app is the same and writes null where it is
 * another app, whose files and list the row never described.
 * `observedBy` is the person whose read this is, who also made any discard
 * it carries.
 */
async function writeAppBaseline(
	tx: Transaction<AppDatabase>,
	deploymentId: string,
	observedBy: string,
	baseline: AppBaselineWrite,
	options: {
		readonly rebindFold?: boolean;
		readonly reviewedVersion?: number;
		readonly supersedesReviewedVersion?: number | null;
		readonly readbackPushToken?: string | null;
	} = {},
): Promise<boolean> {
	const discarded = baseline.discard !== null;
	const keepMediaFiles = baseline.mediaFiles.kind === "keep";
	const mediaFiles =
		baseline.mediaFiles.kind === "set" && baseline.mediaFiles.files !== null
			? JSON.stringify(baseline.mediaFiles.files)
			: null;
	const keepFirstPublish = baseline.firstPublish.kind === "keep";
	const firstPublish =
		baseline.firstPublish.kind === "set" && baseline.firstPublish.list !== null
			? JSON.stringify(baseline.firstPublish.list)
			: null;
	const result = await sql`
		INSERT INTO app_deployment_baselines AS existing (
			deployment_id, remote_app_id, origin, source_gzip, source_bytes,
			source_digest, ownership, observed_at, observed_by,
			discarded_digest, discarded_by, discarded_at,
			nova_revision, media_files, first_publish_changes, readback_push_token, readback_source_digest, reviewed_remote_revision
		) VALUES (
			${deploymentId}, ${baseline.remoteAppId}, ${baseline.origin},
			${baseline.sourceGzip}, ${baseline.sourceBytes},
			${baseline.sourceDigest},
			${baseline.ownership === null ? null : JSON.stringify(baseline.ownership)}::jsonb,
			${baseline.observedAt}::timestamptz, ${observedBy},
			${baseline.discard?.digest ?? null},
			${discarded ? observedBy : null},
			${discarded ? sql`now()` : null},
			${baseline.novaRevision}::bigint,
			${mediaFiles}::jsonb,
			${firstPublish}::jsonb, ${options.readbackPushToken ?? null}::uuid,
			${options.readbackPushToken ? baseline.sourceDigest : null}, ${options.reviewedVersion ?? null}::bigint
		)
		ON CONFLICT (deployment_id) DO UPDATE SET
			remote_app_id = EXCLUDED.remote_app_id,
			origin = EXCLUDED.origin,
			source_gzip = EXCLUDED.source_gzip,
			source_bytes = EXCLUDED.source_bytes,
			source_digest = EXCLUDED.source_digest,
			ownership = EXCLUDED.ownership,
			observed_at = EXCLUDED.observed_at,
			observed_by = EXCLUDED.observed_by,
			discarded_digest = CASE WHEN EXCLUDED.remote_app_id = existing.remote_app_id
				THEN COALESCE(EXCLUDED.discarded_digest, existing.discarded_digest)
				ELSE EXCLUDED.discarded_digest END,
			discarded_by = CASE WHEN EXCLUDED.remote_app_id = existing.remote_app_id
				THEN COALESCE(EXCLUDED.discarded_by, existing.discarded_by)
				ELSE EXCLUDED.discarded_by END,
			discarded_at = CASE WHEN EXCLUDED.remote_app_id = existing.remote_app_id
				THEN COALESCE(EXCLUDED.discarded_at, existing.discarded_at)
				ELSE EXCLUDED.discarded_at END,
			nova_revision = EXCLUDED.nova_revision,
			readback_push_token = EXCLUDED.readback_push_token,
			readback_source_digest = EXCLUDED.readback_source_digest,
			reviewed_remote_revision = EXCLUDED.reviewed_remote_revision,
			reference_fold_seq = CASE WHEN ${options.rebindFold ?? false} THEN existing.reference_fold_seq END,
			reference_source_digest = CASE WHEN ${options.rebindFold ?? false} THEN EXCLUDED.source_digest END,
			media_files = CASE
				WHEN ${keepMediaFiles}::boolean AND EXCLUDED.remote_app_id = existing.remote_app_id
					THEN existing.media_files
				ELSE EXCLUDED.media_files END,
			first_publish_changes = CASE
				WHEN ${keepFirstPublish}::boolean AND EXCLUDED.remote_app_id = existing.remote_app_id
					THEN existing.first_publish_changes
				ELSE EXCLUDED.first_publish_changes END
		WHERE existing.remote_app_id <> EXCLUDED.remote_app_id
			OR existing.observed_at <= EXCLUDED.observed_at
			OR existing.reviewed_remote_revision = ${options.supersedesReviewedVersion ?? null}::bigint
		RETURNING deployment_id
	`.execute(tx);
	return result.rows.length === 1;
}

function compareResourceBaselines(
	left: ResourceBaselineWrite,
	right: ResourceBaselineWrite,
): number {
	if (left.kind !== right.kind) return left.kind < right.kind ? -1 : 1;
	if (left.remoteId === right.remoteId) return 0;
	return left.remoteId < right.remoteId ? -1 : 1;
}

/**
 * Upsert the baselines of the HQ tables and places one push read back,
 * inside a caller's transaction.
 *
 * A row is keyed by the HQ resource within the Project and project space,
 * so two apps of a Project that map one HQ table share it and a sibling's
 * push refreshes what this app compares with. One statement inserts the
 * rows in `(kind, remote_id)` order, so two pushes writing overlapping sets
 * cannot deadlock, and the newer read wins as in `writeAppBaseline`. Where
 * one call names a resource twice, its newer read is the one written, as
 * the guard would leave it. The conflict arm is the Project move's
 * (`lib/db/apps.ts::copyPlaceBaselinesToProject`).
 */
async function writeResourceBaselines(
	tx: Transaction<AppDatabase>,
	scope: DeploymentScope,
	target: DeploymentTargetKey,
	baselines: readonly ResourceBaselineWrite[],
): Promise<void> {
	const newest = new Map<string, ResourceBaselineWrite>();
	for (const baseline of baselines) {
		const key = `${baseline.kind}\u0000${baseline.remoteId}`;
		const held = newest.get(key);
		if (held === undefined || held.observedAt <= baseline.observedAt)
			newest.set(key, baseline);
	}
	const ordered = [...newest.values()].sort(compareResourceBaselines);
	if (ordered.length === 0) return;
	await sql`
		INSERT INTO project_space_resource_baselines AS existing (
			project_id, server, domain, kind, remote_id, origin, canonical,
			digest, observed_at, observed_by, observed_from_app_id,
			discarded_digest, discarded_by, discarded_at
		)
		SELECT ${scope.projectId}, ${target.server}, ${target.domain},
			baseline.kind, baseline.remote_id, baseline.origin,
			baseline.canonical::jsonb, baseline.digest,
			baseline.observed_at::timestamptz, ${scope.actorUserId}, ${scope.appId},
			baseline.discarded_digest,
			CASE WHEN baseline.discarded_digest IS NULL THEN NULL ELSE ${scope.actorUserId} END,
			CASE WHEN baseline.discarded_digest IS NULL THEN NULL ELSE now() END
		FROM unnest(
			${sql.val(ordered.map((baseline) => baseline.kind))}::text[],
			${sql.val(ordered.map((baseline) => baseline.remoteId))}::text[],
			${sql.val(ordered.map((baseline) => baseline.origin))}::text[],
			${sql.val(ordered.map((baseline) => (baseline.canonical === null ? null : JSON.stringify(baseline.canonical))))}::text[],
			${sql.val(ordered.map((baseline) => baseline.digest))}::text[],
			${sql.val(ordered.map((baseline) => baseline.observedAt))}::text[],
			${sql.val(ordered.map((baseline) => baseline.discard?.digest ?? null))}::text[]
		) WITH ORDINALITY AS baseline(
			kind, remote_id, origin, canonical, digest, observed_at,
			discarded_digest, position
		)
		ORDER BY baseline.position
		ON CONFLICT (project_id, server, domain, kind, remote_id) DO UPDATE SET
			origin = EXCLUDED.origin,
			canonical = EXCLUDED.canonical,
			digest = EXCLUDED.digest,
			observed_at = EXCLUDED.observed_at,
			observed_by = EXCLUDED.observed_by,
			observed_from_app_id = EXCLUDED.observed_from_app_id,
			discarded_digest = COALESCE(EXCLUDED.discarded_digest, existing.discarded_digest),
			discarded_by = COALESCE(EXCLUDED.discarded_by, existing.discarded_by),
			discarded_at = COALESCE(EXCLUDED.discarded_at, existing.discarded_at)
		WHERE existing.observed_at <= EXCLUDED.observed_at
	`.execute(tx);
}

function resourceWriteKindGroups(kinds: Iterable<DeploymentResourceKind>) {
	return [...new Set(kinds)].map((kind) => {
		if (kind === "lookup-table") return ["workbook", "lookup-json"] as const;
		if (kind === "location") return ["places"] as const;
		throw new Error("A resource push records tables and places.");
	});
}

/**
 * Record that Nova could not read back some of the tables and places a push
 * may have changed, so the next publish asks before writing over them.
 *
 * `admitted` names the push's writes, which authorize the record and are
 * settled with it, with no fence: an ending keeps every table and place
 * mapping, and these baselines are what CommCare HQ holds of them. With
 * nothing admitted it is under the fence and needs a live app and `edit`.
 */
export async function markResourceBaselinesUnread(
	scope: DeploymentScope,
	target: DeploymentTargetKey,
	refs: readonly ResourceBaselineRef[],
	fence: DeploymentFence,
	admitted?: AdmittedRecord,
): Promise<void> {
	if (refs.length === 0 && (admitted?.settle ?? []).length === 0) return;
	const observedAt = new Date().toISOString();
	const requiredWriteGroups = resourceWriteKindGroups(
		refs.map((ref) => ref.kind),
	);
	await withRecordRow(
		scope,
		target,
		{
			admitted,
			writeKinds: requiredWriteGroups.length
				? requiredWriteGroups.flat()
				: ["workbook", "lookup-json", "places"],
			requiredWriteGroups,
			liveDecision: fence,
		},
		async (tx, row) => {
			if (admitted === undefined || admitted.writeIds.length === 0)
				holdFence(row, fence.expectedEndings);
			await writeResourceBaselines(
				tx,
				scope,
				target,
				refs.map((ref) => ({
					origin: "unread",
					kind: ref.kind,
					remoteId: ref.remoteId,
					canonical: null,
					digest: null,
					observedAt,
					discard: null,
				})),
			);
		},
	);
}

/**
 * The app as CommCare HQ returned it when Nova last read it on this target,
 * or null when no baseline was ever written.
 *
 * `edit`, not `view`: the row holds HQ app source. The stored text is
 * verified against its digest outside any transaction; a row that does not
 * verify is not a read Nova can compare with, so it is logged and returned
 * as `unread`, which stops the next publish to ask, with the origin the row
 * holds as `storedOrigin`, so the copy can say what Nova could not confirm.
 */
export async function readAppBaseline(
	scope: DeploymentScope,
	target: DeploymentTargetKey,
): Promise<AppBaseline | null> {
	const row = await withDeploymentReadSnapshot(scope, "edit", ({ db }) =>
		appBaselineRow(db, scope, target),
	);
	return verifiedAppBaseline(scope, row);
}

/** A maintenance transaction preserves a dormant comparison for a released
 * claim. Only the pre-DDL scan can request the previous schema. */
export async function readFoldOperatorBaseline(
	db: Transaction<AppDatabase>,
	scope: Pick<DeploymentScope, "appId" | "projectId">,
	target: DeploymentTargetKey,
	schema: "prior" | "certificates",
): Promise<AppBaseline | null> {
	const row =
		schema === "prior"
			? await baselineSourceRow(db, scope, target)
					.select([
						sql<null>`NULL`.as("certified_mapping_token"),
						sql<null>`NULL`.as("reference_fold_seq"),
						sql<null>`NULL`.as("reference_source_digest"),
					])
					.executeTakeFirst()
			: await appBaselineRow(db, scope, target, "preserve-released");
	return verifiedAppBaseline(scope, row);
}

function baselineSourceRow(
	db: Kysely<AppDatabase>,
	scope: Pick<DeploymentScope, "appId" | "projectId">,
	target: DeploymentTargetKey,
) {
	return db
		.selectFrom("app_deployment_baselines as b")
		.innerJoin("app_deployments as d", "d.id", "b.deployment_id")
		.select([
			"b.deployment_id",
			"b.remote_app_id",
			"b.origin",
			"b.source_gzip",
			"b.source_bytes",
			"b.source_digest",
			"b.ownership",
			"b.observed_at",
			"b.observed_by",
			"b.nova_revision",
			"b.media_files",
			"b.first_publish_changes",
		])
		.where("d.app_id", "=", scope.appId)
		.where("d.project_id", "=", scope.projectId)
		.where("d.server", "=", target.server)
		.where("d.domain", "=", target.domain);
}

function appBaselineRow(
	db: Kysely<AppDatabase>,
	scope: Pick<DeploymentScope, "appId" | "projectId">,
	target: DeploymentTargetKey,
	claim: "held" | "preserve-released" = "held",
) {
	return baselineSourceRow(db, scope, target)
		.leftJoin("app_deployment_fold_references as f", (join) =>
			join
				.onRef("f.deployment_id", "=", "b.deployment_id")
				.onRef("f.app_id", "=", "d.app_id")
				.onRef("f.fold_seq", "=", "b.reference_fold_seq")
				.onRef("f.published_revision", "=", "b.nova_revision"),
		)
		.leftJoin("app_deployment_resources as r", (join) => {
			const mapping = join
				.onRef("r.id", "=", "f.mapping_id")
				.onRef("r.deployment_id", "=", "d.id")
				.onRef("r.remote_id", "=", "b.remote_app_id")
				.onRef("r.nova_resource_id", "=", "d.app_id")
				.on("r.kind", "=", "app")
				.on("r.superseded_at", "is", null);
			return claim === "held"
				? mapping.on("r.released_at", "is", null)
				: mapping;
		})
		.select([
			"r.push_token as certified_mapping_token",
			"b.reference_fold_seq",
			"b.reference_source_digest",
		])
		.executeTakeFirst();
}

function verifiedAppBaseline(
	scope: Pick<DeploymentScope, "appId" | "projectId">,
	row: Awaited<ReturnType<typeof appBaselineRow>>,
): AppBaseline | null {
	if (row === undefined) return null;
	const list = storedFirstPublish(row.deployment_id, row.first_publish_changes);
	const answeredPublishChanges = ANSWERED_FIRST_PUBLISH_CHANGES.filter((id) =>
		list?.ids.includes(id),
	);
	const observed = {
		...(list?.reviewed === 1 && list.removedFiles?.length
			? { approvedFileRemovals: list.removedFiles }
			: {}),
		...(list?.of === "next-publish" &&
			needsStoredPublishReview(list) && { unverifiedNextChanges: list.ids }),
		...(answeredPublishChanges.length > 0 && { answeredPublishChanges }),
		...(((list && needsStoredPublishReview(list)) ||
			row.first_publish_changes?.of === "first-publish" ||
			(row.first_publish_changes !== null && list === null)) && {
			firstPublishReview:
				list && !needsStoredPublishReview(list)
					? ("current" as const)
					: ("required" as const),
		}),
		remoteAppId: row.remote_app_id,
		observedAt: row.observed_at.toISOString(),
		observedBy: row.observed_by,
		novaRevision: numberOrNull(row.nova_revision),
		mediaFiles: storedMediaFiles(row.deployment_id, row.media_files),
	};
	if (row.origin === "unread") {
		return {
			origin: "unread",
			storedOrigin: "unread",
			...observed,
			novaRevision: null,
		};
	}
	const origin = knownReadOrigin(row.deployment_id, row.origin);
	const verified = verifiedBaselineSource(row);
	if (
		verified === null ||
		row.source_digest === null ||
		row.source_bytes === null
	) {
		return { origin: "unread", storedOrigin: origin, ...observed };
	}
	return {
		origin,
		...observed,
		source: verified.source,
		sourceDigest: row.source_digest,
		ownership: verified.ownership,
		sourceBytes: row.source_bytes,
		...(list?.removedFiles === undefined &&
			list?.ids.includes("unused-media-entries-removed") && {
				hasFileRemovalWarning: true as const,
			}),
		...(list?.ids.includes("instant-comparison") && {
			hasInstantComparisonWarning: true as const,
		}),
		...(row.first_publish_changes !== null && {
			hasPublishList: true as const,
		}),
		...(row.certified_mapping_token !== null &&
			row.reference_fold_seq !== null &&
			row.reference_source_digest !== null &&
			observed.novaRevision !== null && {
				foldBinding: {
					deploymentId: row.deployment_id,
					mappingToken: row.certified_mapping_token,
					appId: scope.appId,
					projectId: scope.projectId,
					remoteAppId: row.remote_app_id,
					sourceDigest: row.reference_source_digest,
					novaRevision: observed.novaRevision,
					foldSeq: safePersistedSequence(row.reference_fold_seq),
				},
			}),
	};
}

/**
 * The stored media record, or null where the row holds none. Nova wrote the
 * value, so one that fails the parse is logged at error and read as no
 * record, which a publish treats as knowing no file at any path.
 */
function storedMediaFiles(
	deploymentId: string,
	value: unknown,
): HqMediaRecord | null {
	if (value === null) return null;
	const parsed = hqMediaRecordSchema.safeParse(value);
	if (parsed.success) return parsed.data;
	log.error("[deployment] stored media record does not parse", undefined, {
		deploymentId,
		/* The issue's code alone: a path is the app's own words. */
		reason: parsed.error.issues[0]?.code ?? "unknown shape",
	});
	return null;
}

/** The origin of a stored baseline that holds a read, or a throw for one Nova does not know. */
function knownReadOrigin(
	deploymentId: string,
	origin: string,
): "create" | "push" | "cutover" | "read" | "changes" {
	if (
		origin === "create" ||
		origin === "push" ||
		origin === "cutover" ||
		origin === "read" ||
		origin === "changes"
	) {
		return origin;
	}
	throw new Error(
		`Deployment ${deploymentId} stores an app baseline of origin "${origin}", which Nova does not know.`,
	);
}

/** At most this many projections are held per instance. */
const TARGET_FACTS_CACHE_LIMIT = 64;

/**
 * Projections already made, keyed by the row, the bytes its digest names,
 * the ownership of `auto_gps_capture` and whether the app was brought in:
 * everything the projection reads but the date, which each read applies.
 * The digest names the bytes, so an entry is never stale; the limit bounds
 * the memory an instance spends. The oldest entry leaves first, and a hit
 * moves its entry to the newest place.
 */
const targetFactsCache = new Map<string, TargetFacts | null>();

function targetFactsCacheKey(
	deploymentId: string,
	sourceDigest: string,
	novaOwnsAutoGpsCapture: boolean,
	adopted: boolean,
): string {
	return [
		deploymentId,
		sourceDigest,
		novaOwnsAutoGpsCapture ? "nova-gps" : "target-gps",
		adopted ? "adopted" : "created",
	].join("\u0000");
}

function rememberTargetFacts(key: string, facts: TargetFacts | null): void {
	targetFactsCache.delete(key);
	targetFactsCache.set(key, facts);
	while (targetFactsCache.size > TARGET_FACTS_CACHE_LIMIT) {
		const oldest = targetFactsCache.keys().next();
		if (oldest.done === true) break;
		targetFactsCache.delete(oldest.value);
	}
}

/**
 * The first-publish list each of the app's deployments keeps on its
 * baseline, keyed by deployment id, with the HQ app the baseline was read
 * from. A deployment that keeps none has no entry.
 *
 * `view`, where `readAppBaseline` takes `edit`: it selects the list and the
 * HQ app's id and never the source, so the Publishing section and the
 * pre-publish check read it as a viewer does. A stored id the registry no
 * longer holds is dropped with a warning, and a value of any other shape is
 * logged at error and read as no list: an edit of the registry stops no
 * page and no publish.
 */
export async function readFirstPublishStates(
	from: DeploymentReadFrom,
): Promise<ReadonlyMap<string, FirstPublishState>> {
	return readingIn(from, "view", (snapshot) => firstPublishStatesIn(snapshot));
}

async function firstPublishStatesIn(
	snapshot: DeploymentReadSnapshot,
): Promise<ReadonlyMap<string, FirstPublishState>> {
	const { scope } = snapshot;
	const rows = await snapshot.db
		.selectFrom("app_deployment_baselines as b")
		.innerJoin("app_deployments as d", "d.id", "b.deployment_id")
		.select(["b.deployment_id", "b.remote_app_id", "b.first_publish_changes"])
		.where("d.app_id", "=", scope.appId)
		.where("d.project_id", "=", scope.projectId)
		.where("b.first_publish_changes", "is not", null)
		.execute();
	const states = new Map<string, FirstPublishState>();
	for (const row of rows) {
		const stored = storedFirstPublish(
			row.deployment_id,
			row.first_publish_changes,
		);
		if (stored !== null)
			states.set(row.deployment_id, {
				remoteAppId: row.remote_app_id,
				stored,
			});
	}
	return states;
}

const REGISTERED_FIRST_PUBLISH_IDS: ReadonlySet<string> = new Set(
	FIRST_PUBLISH_CHANGE_IDS,
);

/**
 * A stored first-publish list as the registry reads it now, or null. A null
 * column is no list. Nova wrote every other value, so one that is no list of
 * ids beside a Web App setting and a kind is logged at error; an id the
 * registry has since lost is dropped with a warning and the rest kept.
 */
function storedFirstPublish(
	deploymentId: string,
	value: unknown,
): StoredFirstPublish | null {
	if (value === null) return null;
	const unreadable = (issue: string): null => {
		log.error(
			`The deployment ${deploymentId} holds first-publish changes Nova can't read (${issue}). They are written when an app is brought in, by lib/deployment/adoption.ts::adoptedAppBaselineWrite, and when changes made in CommCare HQ are brought in or recorded, by lib/deployment/store.ts::recordHqChangesTaken and ::recordRefreshedAppBaseline. Nova is showing this deployment with no list.`,
			undefined,
			{ deploymentId },
		);
		return null;
	};
	if (typeof value !== "object" || value === null || Array.isArray(value))
		return unreadable("not an object");
	const record = value as Record<string, unknown>;
	const keys = Object.keys(record);
	if (
		keys.some(
			(key) =>
				![
					"ids",
					"of",
					"reviewed",
					"reviewedInputs",
					"removedFiles",
					"lookupSessionMenus",
					"webAppsOnInHq",
				].includes(key),
		)
	)
		return unreadable(`keys ${keys.join(", ")}`);
	if (!Array.isArray(record.ids)) return unreadable("ids is not a list");
	const ids = record.ids.filter((id) => {
		if (typeof id !== "string" || REGISTERED_FIRST_PUBLISH_IDS.has(id))
			return true;
		log.warn("[deployment] first-publish change no longer registered", {
			deploymentId,
			changeId: id,
		});
		return false;
	});
	const parsed = storedFirstPublishSchema.safeParse({ ...record, ids });
	if (!parsed.success)
		return unreadable(parsed.error.issues[0]?.code ?? "unknown shape");
	return parsed.data;
}

/**
 * What the project space holds of the values Nova leaves to CommCare HQ,
 * projected from this target's stored app baseline, or null where there is
 * no observed source, the source is an empty shell's, or it does not verify.
 *
 * `view`, where `readAppBaseline` takes `edit`: this returns the typed
 * projection and never the source, and every value of it is one a viewer's
 * own `.ccz` carries. It reads the stored bytes in its own snapshot
 * (`holdTargetFacts`) and verifies and projects them once that snapshot has
 * given its connection back (`targetFactsOf`).
 */
export async function readTargetFacts(
	scope: DeploymentScope,
	target: DeploymentTargetKey,
): Promise<TargetFacts | null> {
	return targetFactsOf(
		await withDeploymentReadSnapshot(scope, "view", (snapshot) =>
			holdTargetFacts(snapshot, target),
		),
	);
}

/**
 * A target's kept facts as one snapshot read them: the projection itself,
 * where there is none to make or this instance already made it for the
 * stored digest, or the stored row's bytes, which `targetFactsOf` verifies
 * and projects. The bytes are the row the snapshot authorized, read in it,
 * so projecting them after the snapshot is released answers from that one
 * generation all the same: nothing read later goes into the answer.
 */
export type HeldTargetFacts =
	| { readonly kind: "made"; readonly facts: TargetFacts | null }
	| {
			readonly kind: "bytes";
			readonly deploymentId: string;
			readonly sourceGzip: Buffer | null;
			readonly sourceDigest: string | null;
			readonly ownership: unknown;
			readonly observedAt: Date;
			readonly adopted: boolean;
	  };

/**
 * Whether a person's confirmation that the project space's plan has the
 * plan feature `subject` is in force on the app's deployment to `target`:
 * what a Preview bound to that project space reads as a confirmed fact.
 */
export async function planFeatureConfirmedOn(
	snapshot: DeploymentReadSnapshot,
	target: DeploymentTargetKey,
	subject: string,
): Promise<boolean> {
	if (!roleAllowsApp(snapshot.role, "view")) throw deploymentNotFound();
	const { scope, db } = snapshot;
	const row = await db
		.selectFrom("app_deployment_confirmations as c")
		.innerJoin("app_deployments as d", "d.id", "c.deployment_id")
		.select("c.id")
		.where("d.app_id", "=", scope.appId)
		.where("d.project_id", "=", scope.projectId)
		.where("d.server", "=", target.server)
		.where("d.domain", "=", target.domain)
		.where("c.kind", "=", "plan-feature")
		.where("c.subject", "=", subject)
		.where("c.withdrawn_at", "is", null)
		.executeTakeFirst();
	return row !== undefined;
}

/**
 * Read inside `snapshot` what `targetFactsOf` needs for one target's kept
 * facts. It reads in two steps so a page load does not unzip the source each
 * time: the row without its bytes first, then the bytes only for a
 * projection this instance has not made before. Both name the scope's app and
 * Project, so the bytes are the row the first step authorized, whatever a
 * move or a publish commits between them. It does no CPU work over the
 * bytes: the gunzip, the digest and the parse of up to the largest source
 * Nova reads wait until the snapshot's pooled connection is given back.
 */
export async function holdTargetFacts(
	snapshot: DeploymentReadSnapshot,
	target: DeploymentTargetKey,
): Promise<HeldTargetFacts> {
	if (!roleAllowsApp(snapshot.role, "view")) throw deploymentNotFound();
	const { scope, db } = snapshot;
	const row = await db
		.selectFrom("app_deployment_baselines as b")
		.innerJoin("app_deployments as d", "d.id", "b.deployment_id")
		.leftJoin("app_deployment_resources as r", (join) =>
			join
				.onRef("r.deployment_id", "=", "d.id")
				.on("r.kind", "=", "app")
				.on("r.superseded_at", "is", null),
		)
		.select([
			"b.deployment_id",
			"b.origin",
			"b.source_digest",
			"b.ownership",
			"b.observed_at",
			"r.ownership as app_ownership",
		])
		.where("d.app_id", "=", scope.appId)
		.where("d.project_id", "=", scope.projectId)
		.where("d.server", "=", target.server)
		.where("d.domain", "=", target.domain)
		.executeTakeFirst();
	const none = { kind: "made", facts: null } as const;
	if (row === undefined || row.source_digest === null) return none;
	if (
		row.origin !== "unread" &&
		knownReadOrigin(row.deployment_id, row.origin) === "create"
	)
		return none;
	const observedAt = row.observed_at.toISOString();
	const adopted = row.app_ownership === "adopted";
	const ownership = appOwnershipFromRow(row.ownership);
	if (ownership !== null) {
		const key = targetFactsCacheKey(
			row.deployment_id,
			row.source_digest,
			ownership.autoGpsCapture,
			adopted,
		);
		if (targetFactsCache.has(key)) {
			const facts = targetFactsCache.get(key) ?? null;
			rememberTargetFacts(key, facts);
			return {
				kind: "made",
				facts: facts === null ? null : { ...facts, observedAt },
			};
		}
	}

	/* The bytes come with their own row's origin and date: a publish or a
	 * refresh that rewrote the baseline between the two statements is
	 * answered from the read it stored, never from the first row's date. */
	const bytes = await db
		.selectFrom("app_deployment_baselines as b")
		.innerJoin("app_deployments as d", "d.id", "b.deployment_id")
		.select([
			"b.origin",
			"b.source_gzip",
			"b.source_digest",
			"b.ownership",
			"b.observed_at",
		])
		.where("b.deployment_id", "=", row.deployment_id)
		.where("d.app_id", "=", scope.appId)
		.where("d.project_id", "=", scope.projectId)
		.executeTakeFirst();
	if (bytes === undefined || bytes.source_digest === null) return none;
	if (
		bytes.origin !== "unread" &&
		knownReadOrigin(row.deployment_id, bytes.origin) === "create"
	)
		return none;
	return {
		kind: "bytes",
		deploymentId: row.deployment_id,
		sourceGzip: bytes.source_gzip,
		sourceDigest: bytes.source_digest,
		ownership: bytes.ownership,
		observedAt: bytes.observed_at,
		adopted,
	};
}

/**
 * The kept facts `holdTargetFacts` read, verified and projected outside any
 * snapshot, and remembered for the stored digest.
 */
export function targetFactsOf(held: HeldTargetFacts): TargetFacts | null {
	if (held.kind === "made") return held.facts;
	const verified = verifiedBaselineSource({
		deployment_id: held.deploymentId,
		source_gzip: held.sourceGzip,
		source_digest: held.sourceDigest,
		ownership: held.ownership,
	});
	if (verified === null || held.sourceDigest === null) return null;
	const facts = targetFactsFromSource(verified.source, {
		observedAt: held.observedAt.toISOString(),
		novaOwnsAutoGpsCapture: verified.ownership.autoGpsCapture,
		adopted: held.adopted,
	});
	rememberTargetFacts(
		targetFactsCacheKey(
			held.deploymentId,
			held.sourceDigest,
			verified.ownership.autoGpsCapture,
			held.adopted,
		),
		facts,
	);
	return facts;
}

/**
 * The stored baselines of this Project's HQ tables and places on the
 * target, for the `(kind, remoteId)` pairs `refs` names. A pair with no row
 * is absent from the result, and the caller treats it as `unread`.
 */
export async function readResourceBaselines(
	scope: DeploymentScope,
	target: DeploymentTargetKey,
	refs: readonly ResourceBaselineRef[],
): Promise<readonly ResourceBaseline[]> {
	if (!roleAllowsApp(scope.role, "edit")) throw deploymentNotFound();
	if (refs.length === 0) return [];
	const db = await getAppDb();
	const rows = await db
		.selectFrom("project_space_resource_baselines")
		.select([
			"kind",
			"remote_id",
			"origin",
			"canonical",
			"digest",
			"observed_at",
		])
		.where("project_id", "=", scope.projectId)
		.where("server", "=", target.server)
		.where("domain", "=", target.domain)
		.where(
			sql<boolean>`(kind, remote_id) IN (
				SELECT * FROM unnest(
					${sql.val(refs.map((ref) => ref.kind))}::text[],
					${sql.val(refs.map((ref) => ref.remoteId))}::text[]
				)
			)`,
		)
		.execute();
	return rows.map((row): ResourceBaseline => {
		if (row.kind !== "lookup-table" && row.kind !== "location") {
			throw new Error(
				`A resource baseline names a "${row.kind}", which Nova does not know.`,
			);
		}
		const observedAt = row.observed_at.toISOString();
		if (row.origin === "unread") {
			return {
				origin: "unread",
				kind: row.kind,
				remoteId: row.remote_id,
				observedAt,
			};
		}
		if (
			(row.origin !== "push" && row.origin !== "cutover") ||
			row.canonical === null ||
			row.digest === null
		) {
			throw new Error(
				`The baseline of ${row.kind} ${row.remote_id} is stored as "${row.origin}" without the content that origin holds.`,
			);
		}
		return {
			origin: row.origin,
			kind: row.kind,
			remoteId: row.remote_id,
			canonical: row.canonical as unknown as
				| CanonicalLookupTable
				| CanonicalPlace,
			digest: row.digest,
			observedAt,
		};
	});
}

/**
 * Point one mapping at its remote resource, inside a caller's transaction.
 *
 * Recording the SAME remote id the mapping already holds is the mainline
 * republish — the resource was updated on CommCare HQ in place — so the
 * live row is updated rather than filed as something left behind.
 * Recording a DIFFERENT one supersedes the previous mapping: the mapped
 * app was deleted on CommCare HQ and a fresh one created, or a lookup
 * table's tag changed so the push made a new table beside the old one.
 * The old row is retained with `superseded_at` set rather than deleted,
 * because "report any old remote resource left behind" is impossible if
 * the row is thrown away.
 */
async function writeResourceMapping(
	tx: Transaction<AppDatabase>,
	deploymentId: string,
	input: RecordRemoteResourceInput,
	now: Date,
): Promise<string> {
	const adopted = input.ownership === "adopted";
	const adoptedBy = input.adoptedBy ?? null;
	/* The ledger's CHECK says the same thing, and hitting it would surface
	 * as a constraint violation with no useful name attached. Refusing
	 * here says which call was wrong. */
	if (adopted !== (adoptedBy !== null && adoptedBy.trim() !== "")) {
		throw new Error(
			adopted
				? "Adopting a CommCare HQ resource needs the member who adopted it; the ledger records who took it over."
				: "Only an adopted resource records who adopted it; a resource Nova created has no such decision to attribute.",
		);
	}
	const adoptedAt = input.adoptedAt ?? null;
	if (!adopted && adoptedAt !== null) {
		throw new Error(
			"Only an adopted resource records when it was adopted; a resource Nova created has no such decision to date.",
		);
	}
	const attribution = {
		ownership: input.ownership,
		adopted_at: adopted
			? adoptedAt === null
				? now
				: new Date(adoptedAt)
			: null,
		adopted_by: adopted ? adoptedBy : null,
		pushed_identity: input.pushedIdentity ?? null,
	} as const;

	/* An adoption is attributed ONCE, to the person who made it.
	 *
	 * Every republish of an already-adopted table lands in the conflict arm
	 * carrying a fresh `now` and whoever clicked today, so writing the
	 * attribution straight through would quietly reassign a decision A made
	 * in March to B in August, and the ledger's whole purpose is that the
	 * decision is auditable rather than folklore. `COALESCE` keeps the
	 * first one and still records a genuine nova-created -> adopted
	 * transition, whose existing columns are null.
	 *
	 * The `CASE` is what keeps the reverse transition legal: the row's
	 * CHECK ties `ownership = 'adopted'` to exactly the rows that name a
	 * member and a time, so a resource that stops being adopted has to drop
	 * both in the same statement. */
	const conflictAttribution = {
		ownership: input.ownership,
		adopted_at: sql<Date | null>`CASE WHEN EXCLUDED.ownership = 'adopted' THEN COALESCE(app_deployment_resources.adopted_at, EXCLUDED.adopted_at) ELSE NULL END`,
		adopted_by: sql<
			string | null
		>`CASE WHEN EXCLUDED.ownership = 'adopted' THEN COALESCE(app_deployment_resources.adopted_by, EXCLUDED.adopted_by) ELSE NULL END`,
		pushed_identity: input.pushedIdentity ?? null,
	} as const;

	if (input.kind === "app") {
		await tx
			.updateTable("app_deployment_baselines")
			.set({ reference_fold_seq: null, reference_source_digest: null })
			.where("deployment_id", "=", deploymentId)
			.where("remote_app_id", "!=", input.remoteId)
			.where("reference_fold_seq", "is not", null)
			.execute();
	}
	await tx
		.updateTable("app_deployment_resources")
		.set({ superseded_at: now })
		.where("deployment_id", "=", deploymentId)
		.where("kind", "=", input.kind)
		.where("nova_resource_id", "=", input.novaResourceId)
		.where("superseded_at", "is", null)
		// Re-pointing at the same remote id is not a supersession: it is
		// the same resource, so the row is updated below instead of being
		// filed as something left behind.
		.where("remote_id", "!=", input.remoteId)
		.execute();

	/* The save counter the import that wrote these push fields acknowledged,
	 * which orders two publishes of one app (`recordRemoteResource`). */
	const pushedRemoteRevision =
		input.pushedRevision === null ? null : input.remoteRevision;

	/* `remote_revision`/`remote_observed_at` are written in BOTH arms:
	 * a republish always lands in the conflict arm, so an insert-only
	 * write would silently drop the version an in-place update
	 * reported. */
	const pushed = await tx
		.insertInto("app_deployment_resources")
		.values({
			deployment_id: deploymentId,
			kind: input.kind,
			nova_resource_id: input.novaResourceId,
			remote_id: input.remoteId,
			...attribution,
			pushed_revision: input.pushedRevision,
			pushed_at: input.pushedRevision === null ? null : now,
			pushed_remote_revision: pushedRemoteRevision,
			remote_revision: input.remoteRevision,
			remote_observed_at: input.remoteRevision === null ? null : now,
		})
		.onConflict((conflict) =>
			conflict
				.columns(["deployment_id", "kind", "nova_resource_id"])
				.where("superseded_at", "is", null)
				.doUpdateSet({
					remote_id: input.remoteId,
					...conflictAttribution,
					reviewed_remote_revision: null,
					pushed_revision: input.pushedRevision,
					pushed_at: input.pushedRevision === null ? null : now,
					pushed_remote_revision: pushedRemoteRevision,
					remote_revision: input.remoteRevision,
					remote_observed_at: input.remoteRevision === null ? null : now,
					/* A write that landed on this remote id is CommCare HQ
					 * answering for it, so it is not gone. */
					remote_missing_at: null,
				}),
		)
		.returning("push_token")
		.executeTakeFirstOrThrow();
	return pushed.push_token;
}

/**
 * How far one resource push got, which is what decides whether its
 * mappings are also a STATEMENT about the resources it did not name.
 *
 * Both kinds of push can stop partway, and the reason is CommCare HQ's
 * rather than Nova's. A table push is one workbook, but
 * `views.py::UploadFixtureAPIResponse.response_codes` has three verdicts
 * rather than two: `warning` means the workbook was processed and part of
 * it did not take. A place push is a batch per level
 * (`locations/resources/v0_6.py::LocationResource.patch_list` is atomic at
 * 100 places), so a tree can genuinely stop with three levels of places
 * really sitting on somebody's project space. Recording what landed is
 * not optional either way: it is there, a retry has to update it rather
 * than make a second copy, and a mapping Nova never wrote would make its
 * own resource read as a stranger's on the next publish and stop it to
 * ask.
 */
export type ResourcePushOutcome =
	| {
			/**
			 * The push finished. `mappings` is therefore the COMPLETE live
			 * set for every kind in `kinds`, and any live mapping of one of
			 * those kinds it does not name is superseded.
			 */
			readonly status: "complete";
			readonly kinds: readonly DeploymentResourceKind[];
			/** Earlier complete workbooks from this same publish, verified by their exact live mapping. */
			readonly previousLookups?: readonly {
				novaResourceId: string;
				remoteId: string;
			}[];
			readonly pushedAt: string;
	  }
	| {
			/**
			 * The push stopped partway. What landed is real and is recorded;
			 * nothing is superseded, because a resource this call did not
			 * name may simply not have been reached yet, and no rung folds,
			 * because the phase did not succeed.
			 */
			readonly status: "partial";
	  };

/**
 * Record everything one resource push put on the target, and fold the
 * `resources` rung, in a single transaction.
 *
 * The rung folds through `applyAttemptOutcome`, not `applyPhaseOutcome`.
 * That is what stops a republish of an app already `runnable` from being
 * walked backward to `resources` by its own successful push, and it is the
 * same rule preflight and upload already follow. The mappings are written
 * either way, because those are target information rather than attempt
 * information: the tables and places really are there now.
 *
 * A COMPLETE push is also the AUTHORITATIVE statement of which resources
 * of its kinds this app still uses, so any mapping it does not name is
 * superseded here (provisioning, which is no publish, says the same of its
 * one kind from the personas the app still has: `recordProvisionedWorkers`).
 * Dropping the last select that read a table, or
 * archiving a place, leaves that resource sitting on the project space
 * under Nova's own claim, and without this its row would stay live forever
 * and `leftBehindResources` — which only ever scans superseded rows —
 * would never mention it. Superseding is the whole fix: Nova still deletes
 * nothing on CommCare HQ, it just stops claiming the resource and starts
 * reporting it.
 *
 * `write.admitted` names the push's writes (the workbook's, or each batch of
 * places'), which authorize the record and are settled with it: an app
 * deleted, or a publisher who lost edit, since the push was admitted keeps the
 * mappings and baselines of what it made, and a complete push still says
 * which resources of its kinds the app it published uses; the caller is
 * answered the record only where they may still read it (`RecordAnswer`).
 * Its record is fenced only in what an ending changes: an ending keeps every table and place
 * mapping, so what the push made is recorded all the same, as a `partial`
 * push that supersedes nothing and folds no rung, since the ending is the
 * deployment's latest word. A record with nothing admitted (an app that
 * stopped carrying a kind) needs a live app and `edit`, and an ending since
 * throws `DeploymentEndedError`.
 */
export async function recordPushedResources(
	scope: DeploymentScope,
	target: DeploymentTargetKey,
	inputs: readonly RecordRemoteResourceInput[],
	outcome: ResourcePushOutcome,
	write: DeploymentFence & {
		/** HQ's reads of what the push left, written with the mappings whatever the outcome. */
		readonly baselines?: readonly ResourceBaselineWrite[];
		readonly admitted?: AdmittedRecord;
	},
): Promise<RecordAnswer> {
	const admitted =
		write.admitted !== undefined && write.admitted.writeIds.length > 0;
	const landed = inputs.map(landedResource);
	const kinds = new Set<DeploymentResourceKind>([
		...inputs.map((input) => input.kind),
		...(write.baselines ?? []).map((baseline) => baseline.kind),
		...(outcome.status === "complete" ? outcome.kinds : []),
	]);
	const requiredWriteGroups = resourceWriteKindGroups(kinds);
	return withRecordRow(
		scope,
		target,
		{
			admitted: write.admitted,
			writeKinds: requiredWriteGroups.length
				? requiredWriteGroups.flat()
				: ["workbook", "lookup-json", "places"],
			requiredWriteGroups,
			liveDecision: write,
		},
		async (tx, row, access) => {
			const ended = row.endings !== write.expectedEndings;
			if (ended && !admitted) holdFence(row, write.expectedEndings);
			const now = new Date();
			for (const input of inputs) {
				await writeResourceMapping(tx, row.id, input, now);
			}
			await writeResourceBaselines(tx, scope, target, write.baselines ?? []);
			if (outcome.status === "partial" || ended) {
				await notifyAppDeployments(tx, scope.appId);
				return answerRecord(tx, row.id, access, landed);
			}
			const supersede = async (
				kind: DeploymentResourceKind,
				stillUsed: readonly string[],
			) => {
				await tx
					.updateTable("app_deployment_resources")
					.set({ superseded_at: now })
					.where("deployment_id", "=", row.id)
					.where("kind", "=", kind)
					.where("superseded_at", "is", null)
					.$if(stillUsed.length > 0, (qb) =>
						qb.where(
							sql<SqlBool>`nova_resource_id <> ALL(${sql.val(stillUsed)}::text[])`,
						),
					)
					.execute();
			};
			const retained = outcome.previousLookups ?? [];
			if (retained.length) {
				const earlier = await tx
					.selectFrom("app_deployment_resources")
					.select(["nova_resource_id", "remote_id"])
					.where("deployment_id", "=", row.id)
					.where("kind", "=", "lookup-table")
					.where("superseded_at", "is", null)
					.where(
						"nova_resource_id",
						"in",
						retained.map((r) => r.novaResourceId),
					)
					.forShare()
					.execute();
				const current = new Map(
					earlier.map((r) => [r.nova_resource_id, r.remote_id]),
				);
				if (retained.some((r) => current.get(r.novaResourceId) !== r.remoteId))
					throw new Error(
						"A table from an earlier workbook changed during this publish.",
					);
			}
			for (const kind of outcome.kinds) {
				await supersede(kind, [
					...inputs
						.filter((input) => input.kind === kind)
						.map((input) => input.novaResourceId),
					...(kind === "lookup-table"
						? retained.map((r) => r.novaResourceId)
						: []),
				]);
			}
			const record = toDeploymentRecord(row);
			const progress = applyAttemptOutcome(record, "resources", {
				status: "succeeded",
				at: outcome.pushedAt,
			});
			if (progress !== record) {
				await tx
					.updateTable("app_deployments")
					.set(progressUpdate(progress, progress.phases, now))
					.where("id", "=", row.id)
					.execute();
			}
			await notifyAppDeployments(tx, scope.appId);
			return answerRecord(tx, row.id, access, landed);
		},
	);
}

/**
 * Record the levels a person confirmed take workers in the project space,
 * immediately before provisioning writes the first account there. Under the
 * fence: an ending since throws `DeploymentEndedError` and records nothing.
 * One already in force is kept as it is, so its first confirmer stays on
 * record.
 */
export async function recordWorkerLevelConfirmations(
	scope: DeploymentScope,
	target: DeploymentTargetKey,
	levelCodes: readonly string[],
	fence: DeploymentFence,
): Promise<void> {
	if (levelCodes.length === 0) return;
	await withDeploymentRow(
		scope,
		target,
		{ ensure: false, expectedEndings: fence.expectedEndings },
		async (tx, row) => {
			await scope.requireOperation?.(tx);
			await insertDeploymentConfirmationsInTransaction(
				tx,
				row.id,
				scope.actorUserId,
				levelCodes.map((subject) => ({ kind: "worker-level", subject })),
			);
			await notifyAppDeployments(tx, scope.appId);
		},
	);
}

/**
 * Admit one worker account's write, immediately before it is sent: under the
 * fence (an ending since throws `DeploymentEndedError` and sends nothing), it
 * records the write open for its hold, which keeps a Project move of the app
 * waiting until the account it may make is recorded
 * (`recordProvisionedWorkers`).
 */
export async function admitWorkerWrite(
	scope: DeploymentScope,
	target: DeploymentTargetKey,
	input: DeploymentFence & { readonly personaUuid: string },
): Promise<string> {
	return withDeploymentRow(
		scope,
		target,
		{ ensure: false, expectedEndings: input.expectedEndings },
		async (tx, row) => {
			await scope.requireOperation?.(tx);
			const [writeId] = await admitRemoteWritesInTransaction(tx, [
				{
					deploymentId: row.id,
					server: target.server,
					domain: target.domain,
					appId: scope.appId,
					projectId: scope.projectId,
					actorUserId: scope.actorUserId,
					resourceKind: "worker",
					resourceId: input.personaUuid,
					writeKind: "worker",
					holdSeconds: REMOTE_WRITE_HOLD_SECONDS.worker,
				},
			]);
			if (writeId === undefined) {
				throw new Error("An admitted worker write returned no id.");
			}
			return writeId;
		},
	);
}

/**
 * Record the worker accounts a provisioning call made or updated, reconcile
 * the worker mappings against the personas the app still has, and settle the
 * call's admitted writes, in one transaction.
 *
 * Under no fence: an ending keeps every worker mapping
 * (`hqAppClaims.ts::endDeploymentInTransaction`), since the accounts are still
 * on the project space, so an account made while someone stopped publishing is
 * recorded like any other rather than left as a stranger's for the next
 * call to stop over. The admissions kept a Project move waiting, so the app is
 * where the call found it.
 *
 * What the call's writes made is recorded on the authority of their
 * admissions (`lockAppForAdmittedRecord`): an app deleted since, or a caller
 * who lost edit since, still gets the accounts the call made recorded, since
 * they are on the project space either way and only the record says they are
 * Nova's. The reconciliation is the document's and is made only by a caller
 * who may edit a live app, so it waits for the next call where either changed.
 * The caller is answered the record only where they may still read it
 * (`RecordAnswer`); the accounts and their passwords are the call's own answer.
 */
export async function recordProvisionedWorkers(
	scope: DeploymentScope,
	target: DeploymentTargetKey,
	input: {
		readonly landed: readonly RecordRemoteResourceInput[];
		/** The personas the app still has. */
		readonly stillUsed: readonly string[];
		/** The call's admitted writes, settled here except for a write whose outcome is still unknown. */
		readonly writeIds: readonly string[];
		readonly unansweredWriteId?: string;
	},
): Promise<RecordAnswer> {
	for (const landed of input.landed) {
		if (landed.kind !== "worker") {
			throw new Error(
				`Provisioning records worker accounts only, and was handed a ${landed.kind} mapping.`,
			);
		}
	}
	const settle: WritesEnded[] = [
		{
			writeIds: input.writeIds.filter((id) => id !== input.unansweredWriteId),
			how: { kind: "settled" },
		},
	];
	if (input.unansweredWriteId !== undefined) {
		settle.push({
			writeIds: [input.unansweredWriteId],
			how: { kind: "unanswered" },
		});
	}
	return withRecordRow(
		scope,
		target,
		{
			admitted: { writeIds: input.writeIds, settle },
			writeKinds: ["worker"],
		},
		async (tx, row, access) => {
			let currentAccess = access;
			// Admissions still authorize recording what already went to HQ. A
			// credential that ended cannot reconcile or receive the deployment view.
			try {
				if (access.read) await scope.requireOperation?.(tx);
			} catch (error) {
				if (!(error instanceof DeploymentCredentialInactiveError)) throw error;
				if (input.writeIds.length === 0) throw error;
				currentAccess = { read: false, edit: false };
			}

			const now = new Date();
			for (const landed of input.landed) {
				await writeResourceMapping(tx, row.id, landed, now);
			}
			if (currentAccess.edit)
				await tx
					.updateTable("app_deployment_resources")
					.set({ superseded_at: now })
					.where("deployment_id", "=", row.id)
					.where("kind", "=", "worker")
					.where("superseded_at", "is", null)
					.$if(input.stillUsed.length > 0, (qb) =>
						qb.where(
							sql<SqlBool>`nova_resource_id <> ALL(${sql.val(input.stillUsed)}::text[])`,
						),
					)
					.execute();
			await notifyAppDeployments(tx, scope.appId);
			return answerRecord(
				tx,
				row.id,
				currentAccess,
				input.landed.map(landedResource),
			);
		},
	);
}

/**
 * Lock the app row for recording what admitted writes made, on the authority
 * of those admissions: each must be a write of one of `writeKinds` this caller
 * admitted for this app, Project and project space (`admitAppCreate`,
 * `admitAppWrite`, `admitWorkbookWrite`, `admitPlacesWrite`,
 * `admitWorkerWrite`), and the app must still be in that Project, which a
 * move cannot change while an admission is open. Neither the app's deletion
 * nor the caller's role since decides whether it records: the record states
 * what the writes already made. Both decide what the caller may do now, read
 * here by the authorization every deployment read and write makes
 * (`authorizeDeploymentApp`, with the membership locked as a write locks it):
 * a record that reconciles against the document needs `edit`, and a record
 * answers the deployment only to a caller who may `read` it.
 */
async function lockAppForAdmittedRecord(
	tx: Transaction<AppDatabase>,
	scope: DeploymentScope,
	target: DeploymentTargetKey,
	writeIds: readonly string[],
	writeKinds: readonly HqRemoteWriteKind[],
	requiredWriteGroups?: readonly (readonly HqRemoteWriteKind[])[],
): Promise<RecordAccess> {
	const app = await tx
		.selectFrom("apps")
		.select(["project_id", "deleted_at"])
		.where("id", "=", scope.appId)
		.forShare()
		.executeTakeFirst();
	if (app === undefined || app.project_id !== scope.projectId)
		throw deploymentNotFound();
	await verifyAdmittedWrites(
		tx,
		scope,
		target,
		writeIds,
		writeKinds,
		requiredWriteGroups,
	);
	try {
		const role = await authorizeDeploymentApp(
			app,
			scope,
			"view",
			"read",
			(projectId) =>
				projectRoleForInTransaction(tx, scope.actorUserId, projectId),
		);
		return { read: true, edit: roleAllowsApp(role, "edit") };
	} catch (error) {
		/* A deleted app (`DeploymentAppDeletedError`) is a not-found too. */
		if (error instanceof DeploymentError && error.code === "not_found")
			return { read: false, edit: false };
		throw error;
	}
}

async function verifyAdmittedWrites(
	tx: Transaction<AppDatabase>,
	scope: DeploymentScope,
	target: DeploymentTargetKey,
	writeIds: readonly string[],
	writeKinds: readonly HqRemoteWriteKind[],
	requiredWriteGroups?: readonly (readonly HqRemoteWriteKind[])[],
	remoteId?: string,
): Promise<void> {
	let query = tx
		.selectFrom("hq_remote_writes")
		.select(["id", "write_kind"])
		.where(sql<SqlBool>`id = ANY(${sql.val(writeIds)}::uuid[])`)
		.where("app_id", "=", scope.appId)
		.where("project_id", "=", scope.projectId)
		.where("actor_user_id", "=", scope.actorUserId)
		.where("server", "=", target.server)
		.where("domain", "=", target.domain)
		.where("write_kind", "in", [...writeKinds]);
	if (remoteId !== undefined) query = query.where("resource_id", "=", remoteId);
	const admitted = await query.execute();
	if (admitted.length !== new Set(writeIds).size) throw deploymentNotFound();
	const admittedKinds = new Set(admitted.map((write) => write.write_kind));
	if (
		requiredWriteGroups?.some(
			(group) => !group.some((kind) => admittedKinds.has(kind)),
		)
	)
		throw deploymentNotFound();
}

export interface ApplyObservationInput {
	readonly importReplyId?: string;
	/** A publish read can determine that the next publish must create a replacement.
	 * Check its management authority at the accepted mapping. Independent status
	 * reads and an admitted import’s own reply retain their original authority. */
	readonly publishRead?: {
		readonly documentManagesInstallations: boolean;
		readonly grant: HqManagementGrant | null;
	};
	/** The CommCare HQ app the observation asked about. */
	readonly observedRemoteId: string;
	/** The accepted push identity read before asking CommCare HQ. A republish
	 * keeps the remote id and may share its timestamp and source revision,
	 * but always gets a fresh token. */
	readonly observedPushToken: string;
	/** In phase order, ready for the state machine to fold. */
	readonly outcomes: readonly (readonly [
		DeploymentPhase,
		DeploymentPhaseOutcome,
	])[];
	/** CommCare HQ's own version of the app, when it answered. */
	readonly remoteRevision: number | null;
}

/**
 * Fold what an observation heard into the record, but only while the
 * mapping it observed is still the publish it read.
 *
 * Observation reads the record, spends seconds asking CommCare HQ about
 * the app it names, then comes back here. If a publish landed in that
 * window, the answers describe what the target held BEFORE it, and
 * writing them would overwrite the fresh record with stale facts. So the
 * write re-reads the active mapping under the row lock and discards the
 * observation unless both the remote id AND the publish token
 * (`observedPushToken`) still match, returning the fresh view either way;
 * `applied` says which happened. A mapping another Nova app's birth
 * released in that window is discarded too: CommCare HQ's answers are then
 * about that app's publishes.
 */
export async function applyDeploymentObservation(
	scope: DeploymentScope,
	target: DeploymentTargetKey,
	input: ApplyObservationInput,
	requireRefresh?: HqManagementGrant,
): Promise<{
	readonly view: DeploymentWithResources;
	readonly applied: boolean;
}> {
	return withDeploymentRow(
		scope,
		target,
		{ ensure: false },
		async (tx, row) => {
			await requireRefresh?.(tx);
			const now = new Date();
			const active = await tx
				.selectFrom("app_deployment_resources")
				.select(["remote_id", "push_token"])
				.where("deployment_id", "=", row.id)
				.where("kind", "=", "app")
				.where("nova_resource_id", "=", scope.appId)
				.where("superseded_at", "is", null)
				.where("released_at", "is", null)
				.executeTakeFirst();
			if (
				active === undefined ||
				active.remote_id !== input.observedRemoteId ||
				active.push_token !== input.observedPushToken
			) {
				return {
					view: await loadWithinTransaction(tx, row.id),
					applied: false,
				};
			}
			const record = toDeploymentRecord(row);
			const next = applyObservation(record, input.outcomes);
			if (input.importReplyId)
				await verifyAdmittedWrites(
					tx,
					scope,
					target,
					[input.importReplyId],
					["import"],
					undefined,
					input.observedRemoteId,
				);
			else if (input.publishRead)
				await authorizePublishDecision(
					tx,
					scope,
					row.id,
					input.publishRead.documentManagesInstallations
						? input.publishRead.grant
						: null,
				);
			await tx
				.updateTable("app_deployments")
				.set({
					...progressUpdate(next, next.phases, now),
					last_observed_at: now,
				})
				.where("id", "=", row.id)
				.execute();
			await notifyAppDeployments(tx, scope.appId);
			/* Whether CommCare HQ holds the app is a fact about the target, so
			 * the mapping carries it: the next publish creates afresh while it
			 * is set. HQ answering for the app again, after its own undo, clears
			 * it. Outside the push-token trigger's columns, so it rotates no
			 * token. */
			const upload = input.outcomes.find(([phase]) => phase === "upload")?.[1];
			const gone =
				upload?.status === "failed" &&
				upload.failure.code === "remote_app_missing";
			const answered = upload?.status === "succeeded";
			if (input.remoteRevision !== null || gone || answered) {
				await tx
					.updateTable("app_deployment_resources")
					.set({
						/* What CommCare HQ says its own version is, kept separate
						 * from the pushed revision on purpose: one is what Nova
						 * sent, the other is what the target holds, and collapsing
						 * them would make a hand-edited remote app look like Nova's
						 * own work. */
						...(input.remoteRevision !== null && {
							remote_revision: input.remoteRevision,
							remote_observed_at: now,
						}),
						...(gone && {
							remote_missing_at: sql<Date>`COALESCE(remote_missing_at, ${now})`,
						}),
						...(answered && { remote_missing_at: null }),
					})
					.where("deployment_id", "=", row.id)
					.where("kind", "=", "app")
					.where("nova_resource_id", "=", scope.appId)
					.where("superseded_at", "is", null)
					.execute();
			}
			return { view: await loadWithinTransaction(tx, row.id), applied: true };
		},
	);
}

/**
 * Superseded completion proves the remote write order uncertain. Fail closed.
 *
 * When every admission was already settled under an earlier generation, the
 * current generation began after everything the publisher sent. Its evidence stands.
 * A deployment ended since the publish read it answers false and writes
 * nothing: the ending already cleared the manifest and rotated the
 * generation.
 *
 * `admitted` names every write the publish let out, which authorize the
 * write. Only a real remote write can leave the ordering uncertain enough
 * to invalidate another publisher's accepted generation. With no admission
 * a failed attempt leaves the later generation alone. Finishing a previously
 * acknowledged import without a new remote write consumes the current grant.
 */
export async function finishDeploymentContentWrite(
	scope: DeploymentScope,
	target: DeploymentTargetKey,
	generation: string,
	manifest: PublishedEntryPointManifest | null,
	fence: DeploymentFence,
	admitted?: AdmittedRecord,
): Promise<boolean> {
	const hasRemoteWrite = !!admitted?.writeIds.length;
	if (!hasRemoteWrite && !manifest) return false;
	return withRecordRow(
		scope,
		target,
		{
			admitted,
			writeKinds: [
				"create",
				"import",
				"media",
				"workbook",
				"lookup-json",
				"places",
			],
		},
		async (tx, row) => {
			if (
				row.endings !== fence.expectedEndings ||
				admitted?.writeIds.length === 0
			)
				return false;
			if (row.content_generation !== generation) {
				if (!hasRemoteWrite) return false;
				const ids = admitted?.writeIds ?? [];
				const currentGeneration = row.content_generation;
				if (currentGeneration && ids.length) {
					// Admission ownership was checked by withRecordRow. Only a
					// positive receipt for every write orders this whole attempt.
					const unknown = await tx
						.selectFrom("hq_remote_writes")
						.select("id")
						.where("id", "in", ids)
						.where((eb) =>
							eb.or([
								eb("settled_generation", "is", null),
								eb("settled_generation", "=", currentGeneration),
							]),
						)
						.executeTakeFirst();
					if (!unknown) return false;
				}
				await tx
					.updateTable("app_deployments")
					.set({
						content_generation: crypto.randomUUID(),
						entry_point_manifest: null,
					})
					.where("id", "=", row.id)
					.execute();
				return false;
			}
			if (!hasRemoteWrite)
				await authorizePublishDecision(
					tx,
					scope,
					row.id,
					fence.manageInstallations,
				);
			const active = await tx
				.selectFrom("app_deployment_resources")
				.select([
					"id",
					"remote_id",
					"released_at",
					"claim_generation",
					"review_generation",
				])
				.where("deployment_id", "=", row.id)
				.where("kind", "=", "app")
				.where("superseded_at", "is", null)
				.executeTakeFirst();
			const accepted =
				manifest !== null &&
				manifest.generation === generation &&
				active?.remote_id === manifest.remoteAppId &&
				(await admittedAppState(
					tx,
					row,
					manifest.remoteAppId,
					active,
					admitted,
				)) === "current";
			await tx
				.updateTable("app_deployments")
				.set({
					entry_point_manifest: accepted ? JSON.stringify(manifest) : null,
				})
				.where("id", "=", row.id)
				.execute();
			return accepted;
		},
	);
}

export async function readEntryPointEvidence(
	scope: DeploymentScope,
	target: DeploymentTargetKey,
) {
	return withDeploymentRow(
		scope,
		target,
		{ ensure: false },
		async (_tx, row) => ({
			generation: row.content_generation,
			manifest: row.entry_point_manifest,
			observation: row.entry_point_observation,
		}),
	);
}

/** The observed mapping and content generation must still be current. */
export async function recordEntryPointObservation(
	scope: DeploymentScope,
	target: DeploymentTargetKey,
	observedPushToken: string,
	observation: import("./entryPointTypes").EntryPointObservation,
): Promise<boolean> {
	return withDeploymentRow(
		scope,
		target,
		{ ensure: false },
		async (tx, row) => {
			await scope.requireOperation?.(tx);
			const app = await tx
				.selectFrom("apps")
				.select("mutation_seq")
				.where("id", "=", scope.appId)
				.executeTakeFirst();
			if (
				app === undefined ||
				safePersistedSequence(
					app.mutation_seq,
					"entry point observation app.mutation_seq",
				) !== observation.sourceSequence ||
				row.entry_point_manifest?.sourceSequence !== observation.sourceSequence
			)
				return false;
			if (
				row.content_generation !== observation.generation ||
				row.entry_point_manifest?.generation !== observation.generation
			)
				return false;
			const active = await tx
				.selectFrom("app_deployment_resources")
				.select(["remote_id", "push_token"])
				.where("deployment_id", "=", row.id)
				.where("kind", "=", "app")
				.where("superseded_at", "is", null)
				.where("released_at", "is", null)
				.executeTakeFirst();
			if (
				active?.remote_id !== observation.remoteAppId ||
				active.push_token !== observedPushToken
			)
				return false;
			await tx
				.updateTable("app_deployments")
				.set({ entry_point_observation: JSON.stringify(observation) })
				.where("id", "=", row.id)
				.execute();
			return true;
		},
	);
}
