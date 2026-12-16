import { uuidSchema as workerUuidSchema } from "@/lib/domain/uuid";
import "server-only";
import { createHash } from "node:crypto";
import {
	assertAndroidPreviewProject,
	getPreviewSession,
} from "@/lib/auth/androidPreviewSession";
import { type AppCapability, roleAllowsApp } from "@/lib/auth/projectRoles";
import { getSession } from "@/lib/auth-utils";
import {
	type CaseStore,
	type ReadOnlyWorkerProfile,
	withProjectContext,
} from "@/lib/case-store";
import {
	resolveAppScope,
	resolveAuthorizedAppSnapshot,
} from "@/lib/db/appAccess";
import {
	readOnlyUsercase,
	syncUsercaseRow,
	workerFromPersona,
} from "@/lib/db/syncUsercaseRow";
import { previewRestoreSettingsFor } from "@/lib/deployment/previewSpace";
import { hydratePersistedBlueprint } from "@/lib/doc/fieldParent";
import {
	type BlueprintDoc,
	ownRecordValue,
	type PersistableDoc,
	personasOf,
	personaUserData,
	type UserCollections,
	type UsercaseWorker,
} from "@/lib/domain";
import { effectiveAppLocalization } from "@/lib/domain/localization";
import { declaredPlatforms } from "@/lib/domain/platforms";
import { log } from "@/lib/logger";
import { schemaHealingCaseStore } from "./caseDataBindingHelpers";
import {
	previewAsMe,
	previewAsPersona,
	type ResolvedPreviewIdentity,
	withoutWorkerProfileRecords,
} from "./identity";
import {
	defaultPreviewDevice,
	type PreviewDevice,
	previewDeviceInput,
	withRecordedWorkerRestore,
} from "./previewDevice";
import { resolveRestoreScope, type WorkerRestoreScope } from "./restoreScope";
import type { PreviewLookupScope } from "./workerLookupScope";

// Request authentication stays outside the production I/O helpers, which also
// serve explicitly authorized background and disposable-test transactions.
/**
 * Resolve a member identity, or project a persona from a document the caller
 * already owns. Member-only case-data actions use this low-level helper;
 * app-facing persona selectors use `resolveAuthorizedPreviewContext` so access
 * is proven before the document is loaded. `null` means no authenticated
 * worker. The client never supplies an identity to an action.
 */
export async function resolvePreviewIdentity(
	doc?: UserCollections,
	personaUuid?: string,
	projectSpace?: string | null,
): Promise<ResolvedPreviewIdentity | null> {
	const session = await getSession();
	if (!session) return null;
	if (doc === undefined || personaUuid === undefined) {
		return previewAsMe(session.user, doc, projectSpace);
	}
	// This low-level projection is used only when the caller already owns the
	// document. App-facing selectors use `resolveAuthorizedPreviewContext`,
	// whose stale-persona arm refuses rather than changing worker identities.
	const persona = ownRecordValue(personasOf(doc), personaUuid);
	if (persona === undefined)
		return previewAsMe(session.user, doc, projectSpace);
	return previewAsPersona(session.user, persona, doc, projectSpace);
}

/**
 * The Project store of a running worker's read that resolves no persona and
 * no device. The Android Preview host's app-bound session reads it as a
 * member's session does, held to the Project the host was opened for. `null`
 * means no authenticated worker.
 */
export async function resolveWorkerCaseStore(
	appId: string,
	required: AppCapability,
): Promise<CaseStore | null> {
	const session = await getPreviewSession(appId);
	const identity = previewAsMe(session?.user);
	if (!session || identity === null) return null;
	const { projectId } = await resolveAppScope(
		appId,
		identity.actorUserId,
		required,
	);
	assertAndroidPreviewProject(session, projectId);
	return schemaHealingCaseStore(
		await withProjectContext(projectId, identity.actorUserId, identity.ownerId),
		{ appId },
	);
}

/**
 * One authorized action context. Membership is proven before any blueprint
 * read, the selected persona resolves only from that authorized snapshot,
 * and the store keeps the Nova actor separate from the CommCare owner.
 */
export type AuthorizedPreviewContext =
	| { kind: "unauthenticated" }
	| { kind: "persona-unavailable"; message: string }
	| { kind: "platform-unavailable"; message: string }
	| { kind: "language-unavailable"; message: string }
	| {
			kind: "ready";
			identity: ResolvedPreviewIdentity;
			/** The authenticated session holding this worker entry. */
			sessionId?: string;
			/**
			 * The device Preview runs on: the one the client sent, checked
			 * against the committed blueprint (its platform declared, its
			 * language one of the app's), else the app's default. Every
			 * server-side session read binds `previewSessionValues(identity,
			 * device)`, so the SQL session bindings, the Search session and
			 * the form's session cannot answer two ways.
			 */
			device: PreviewDevice;
			store: CaseStore;
			scope: PreviewLookupScope;
			blueprint?: BlueprintDoc;
			baseSeq?: number;
			/**
			 * What this worker's device would hold — pass it to every RUNNING
			 * read and to none of the authoring ones.
			 *
			 * It rides here rather than on `ResolvedPreviewIdentity` because it
			 * is not part of the evaluation world. The identity is the ONE
			 * contract the browser and the server both speak, and the browser
			 * cannot derive this: expanding a persona's assignments into the
			 * places it receives cases from reads the app's place tree out of
			 * Postgres. Putting a server-only field on the shared identity would
			 * make the client's copy quietly wrong, and `samePreviewIdentity`
			 * would then compare a field only one side can fill.
			 *
			 * The worker's claims are case rows it owns, so the scope's owned
			 * seed already holds them and their hosts.
			 */
			restoreScope: WorkerRestoreScope;
	  };

export const PERSONA_UNAVAILABLE_MESSAGE =
	"The selected preview persona is no longer available. Choose another worker and try again.";

export const PLATFORM_UNAVAILABLE_MESSAGE =
	"This app no longer runs on the platform Preview is playing. Choose another in the Runs on menu and try again.";

export const PREVIEW_LANGUAGE_UNAVAILABLE_MESSAGE =
	"This app no longer has the language Preview is showing. Choose another language and try again.";

export async function resolveAuthorizedPreviewContext(args: {
	readonly appId: string;
	readonly personaUuid?: string;
	readonly required: AppCapability;
	/** Submission program derivation needs the committed blueprint even while
	 * previewing as the signed-in member. Persona selection implies a load. */
	readonly loadBlueprint?: boolean;
	/** The device Preview runs on, client input parsed by
	 *  `previewDeviceInput`; a supplied device implies a blueprint load. */
	readonly device?: unknown;
	/** Only a worker-facing Preview action can authorize the app-bound host
	 * cookie, and every action the running app reaches passes it: the Android
	 * Preview host holds no other session. The builder's own surfaces (the
	 * identity menu's claim count and release, sample data, Case data, the
	 * persona removal count) leave it unset and read the member's session. */
	readonly workerSession?: true;
}): Promise<AuthorizedPreviewContext> {
	const suppliedDevice =
		args.device === undefined ? undefined : previewDeviceInput(args.device);
	const session = await (args.workerSession
		? getPreviewSession(args.appId)
		: getSession());
	const memberIdentity = previewAsMe(session?.user);
	if (!session || memberIdentity === null) return { kind: "unauthenticated" };

	// The app id is client input. Blueprint-needed paths use the locked
	// authorization snapshot so membership, Project, cursor, and document
	// cannot straddle a concurrent app move or commit. Member-only paths avoid
	// the full document through the lightweight scope resolver.
	const needsBlueprint =
		args.loadBlueprint === true ||
		args.personaUuid !== undefined ||
		suppliedDevice !== undefined;
	const snapshot = needsBlueprint
		? await resolveAuthorizedAppSnapshot(
				args.appId,
				memberIdentity.actorUserId,
				args.required,
			)
		: undefined;
	const access =
		snapshot ??
		(await resolveAppScope(
			args.appId,
			memberIdentity.actorUserId,
			args.required,
		));
	assertAndroidPreviewProject(session, access.projectId);
	/* The committed blueprint is hydrated here, where the action first holds
	 * it, so every read of this context derives from one settled document. */
	const blueprint =
		snapshot === undefined
			? undefined
			: hydratePersistedBlueprint(snapshot.app.blueprint);
	if (needsBlueprint && blueprint === undefined) {
		throw new Error("The app changed while Preview was loading it.");
	}

	/* The SAME project space the client form engine sees. This identity is
	 * what binds `sessionUser` for the SQL compiler, so leaving it out here
	 * while the browser's copy carries it would make one expression answer
	 * two ways depending on which side evaluated it — the hardest kind of
	 * difference to notice, because both halves look right alone. */
	const { projectSpace, workerRecords } = await previewRestoreSettingsFor(
		{
			appId: args.appId,
			projectId: access.projectId,
			role: access.role,
			actorUserId: memberIdentity.actorUserId,
		},
		suppliedDevice?.searchConfiguration,
	);

	/* `memberIdentity` above proved the session exists, so every
	 * `previewAsMe` here returns non-null for the same user; the earlier
	 * `?? memberIdentity` fallbacks were unreachable and the no-blueprint
	 * identity was rebuilt and discarded whenever one was loaded. */
	let identity =
		blueprint === undefined
			? (previewAsMe(session?.user, undefined, projectSpace) ?? memberIdentity)
			: memberIdentity;
	if (blueprint !== undefined) {
		if (args.personaUuid === undefined) {
			identity =
				previewAsMe(session?.user, blueprint, projectSpace) ?? memberIdentity;
		} else {
			const persona = ownRecordValue(personasOf(blueprint), args.personaUuid);
			if (persona === undefined) {
				return {
					kind: "persona-unavailable",
					message: PERSONA_UNAVAILABLE_MESSAGE,
				};
			}
			const resolved = previewAsPersona(
				session?.user,
				persona,
				blueprint,
				projectSpace,
			);
			if (resolved === null) return { kind: "unauthenticated" };
			identity = resolved;
		}
	}

	/* The device is checked against the same locked snapshot as the persona:
	 * a platform the committed app no longer declares, or a language it no
	 * longer holds, refuses rather than reading as another device. */
	const admitted = admitPreviewDevice(
		blueprint,
		withRecordedWorkerRestore(suppliedDevice, workerRecords),
	);
	if (admitted.kind !== "device") return admitted;
	const device = admitted.device;

	// Keep the order of the same authenticated worker's device across opens and
	// syncs. A tab's install ID also distinguishes separate Web Apps sessions.
	const deviceRestoreKey =
		session?.session?.id && suppliedDevice !== undefined
			? createHash("sha256")
					.update(
						JSON.stringify([
							"preview-restore-v1",
							session.session.id,
							identity.actorUserId,
							identity.ownerId,
							identity.personaUuid ?? null,
							device.platform,
							device.androidDeviceId,
							device.searchConfiguration?.withoutWorkerProfileRecords === true,
						]),
					)
					.digest("hex")
			: undefined;
	const store = schemaHealingCaseStore(
		await withProjectContext(
			access.projectId,
			identity.actorUserId,
			identity.ownerId,
			deviceRestoreKey,
		),
		{ appId: args.appId },
	);
	// The worker's own case, created if this is the first time anyone previewed
	// as them. The commit path syncs it whenever a worker CHANGES, but a
	// persona authored before the usercase existed has no row and nothing would
	// ever give it one — and `#user/<prop>` resolves from `casedb`, so the
	// difference is visible immediately as blank worker data in a running form.
	//
	// Best-effort: previewing must not fail because a bookkeeping row could not
	// be written. The projection on `identity` still answers `#user/` from the
	// same derivation, so a failed create degrades to exactly today's behaviour
	// rather than to a broken screen. A member whose role cannot write case
	// data (a viewer) never attempts the create: they read the row where one
	// exists and the derived record where none does.
	const workerRecord: {
		identity: ResolvedPreviewIdentity;
		profile?: ReadOnlyWorkerProfile;
	} =
		workerRecords === false
			? { identity: withoutWorkerProfileRecords(identity) }
			: await withMaterializedUsercase({
					appId: args.appId,
					identity,
					blueprint,
					store,
					mayCreate: roleAllowsApp(access.role, "edit"),
				});

	const identityOnRecord = workerRecord.identity;
	const restoreScope = await resolveRestoreScope({
		projectId: access.projectId,
		appId: args.appId,
		identity: identityOnRecord,
		blueprint,
	});
	return {
		kind: "ready",
		identity: identityOnRecord,
		...(session?.session?.id && { sessionId: session.session.id }),
		device,
		restoreScope:
			workerRecord.profile === undefined
				? restoreScope
				: { ...restoreScope, readOnlyWorkerProfile: workerRecord.profile },
		store,
		scope: {
			projectId: access.projectId,
			actorId: identityOnRecord.actorUserId,
			worker: {
				scope: {
					appId: args.appId,
					projectId: access.projectId,
					actorUserId: identityOnRecord.actorUserId,
				},
				grant: { kind: "session", sessionId: session.session.id },
				personaUuid: workerUuidSchema
					.optional()
					.parse(identityOnRecord.personaUuid),
			},
			role: access.role,
		},
		...(blueprint !== undefined && { blueprint }),
		...(snapshot !== undefined && { baseSeq: snapshot.baseSeq }),
	};
}

/**
 * The device a server read binds: the one the client sent, when the committed
 * blueprint declares its platform and holds its language, else a refusal
 * naming which; with none sent, the platform the app previews on by default
 * and its default language.
 */
export function admitPreviewDevice(
	blueprint: PersistableDoc | undefined,
	supplied: PreviewDevice | undefined,
):
	| { readonly kind: "device"; readonly device: PreviewDevice }
	| { readonly kind: "platform-unavailable"; readonly message: string }
	| { readonly kind: "language-unavailable"; readonly message: string } {
	if (supplied === undefined || blueprint === undefined) {
		return {
			kind: "device",
			device: defaultPreviewDevice(blueprint, undefined),
		};
	}
	if (!declaredPlatforms(blueprint).includes(supplied.platform)) {
		return {
			kind: "platform-unavailable",
			message: PLATFORM_UNAVAILABLE_MESSAGE,
		};
	}
	const wireCodes = Object.values(
		effectiveAppLocalization(blueprint.localization).wireCodes,
	);
	if (!wireCodes.includes(supplied.appLanguage)) {
		return {
			kind: "language-unavailable",
			message: PREVIEW_LANGUAGE_UNAVAILABLE_MESSAGE,
		};
	}
	return { kind: "device", device: supplied };
}

/**
 * Point the identity's usercase at the stored row, creating it if it is
 * missing.
 *
 * Two jobs, and they belong together because the second needs the first's
 * result. The commit path owns keeping a worker's case in STEP; this owns its
 * EXISTENCE, for the two workers the commit path structurally cannot reach: a
 * persona authored before this feature existed, and the signed-in member, who
 * is a worker Nova never commits a document about.
 *
 * Then the row wins. `#user/<prop>` compiles to a `casedb` join
 * (`app_manager/xpath.py::UsercaseXPath.case()`), so the ROW is what a device
 * reads and the derived record is only ever an input to it. The two can
 * genuinely differ today: `usercaseChangedFields` never removes a key, so a
 * property dropped from the worker-property catalog is still on the row while
 * the derivation has forgotten it — and a device would still answer with it.
 * Reading the row is what keeps Preview's answer and the field's answer the
 * same one.
 *
 * Best-effort by design. A worker whose row could not be written still gets a
 * running preview off the derived record, which is what this returns
 * unchanged — a case list that will not load is a far worse answer than a
 * usercase value that is momentarily derived rather than stored.
 *
 * `projectSpace` is deliberately null. The CommCare domain is a deployment
 * fact rather than a document one, and an absent `commcare_project` reads
 * blank on a device, which is what an unpublished app has.
 *
 * Creating the row is a case write, which the case store authorizes against
 * the member's `edit` capability. A member who cannot write (`mayCreate`
 * false, a viewer) only reads: the row where an editor's preview or the
 * commit path made one, else the derived record unchanged, the same answer a
 * failed create leaves (`previewWorkerPropertyBinding` prints it where the
 * device snapshot holds no row for the worker).
 */
async function withMaterializedUsercase(args: {
	readonly appId: string;
	readonly identity: ResolvedPreviewIdentity;
	readonly blueprint: PersistableDoc | undefined;
	readonly store: CaseStore;
	readonly mayCreate: boolean;
}): Promise<{
	identity: ResolvedPreviewIdentity;
	profile?: ReadOnlyWorkerProfile;
}> {
	const { appId, identity, blueprint, store, mayCreate } = args;
	if (blueprint === undefined) return { identity };
	const persona =
		identity.personaUuid === undefined
			? undefined
			: ownRecordValue(personasOf(blueprint), identity.personaUuid);
	// Previewing as the signed-in member: in a restore with worker records,
	// they have one too. The session's username is the honest name — a
	// member is a Nova account rather than a worker the app defines, so there
	// is nothing else to call them.
	const memberName = identity.session.context.username ?? identity.ownerId;
	const worker: UsercaseWorker =
		persona === undefined
			? {
					id: identity.ownerId,
					username: memberName,
					personName: memberName,
					email: "",
					locationIds: [],
				}
			: workerFromPersona(persona);
	const authored =
		persona === undefined ? {} : personaUserData(persona, blueprint);
	try {
		const profile = {
			appId,
			worker,
			authored,
			doc: blueprint,
			projectSpace: null,
		};
		if (!mayCreate) {
			const read = await readOnlyUsercase(store, profile);
			return {
				identity:
					read.stored === undefined
						? identity
						: { ...identity, usercase: read.stored },
				profile: read.profile,
			};
		}
		// A Preview open ensures existence. Persona edits synchronize the
		// profile so opening again keeps changes made by a form.
		const { stored } = await syncUsercaseRow(store, {
			...profile,
			ensureOnly: true,
		});
		return {
			identity:
				stored === undefined ? identity : { ...identity, usercase: stored },
		};
	} catch (err) {
		log.warn("[preview] usercase row read failed", {
			appId,
			workerId: worker.id,
			error: err instanceof Error ? err.message : String(err),
		});
		return { identity };
	}
}
