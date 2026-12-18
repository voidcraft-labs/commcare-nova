import { INSTALLATION_REVIEW_TOKEN } from "@/lib/publish/installationReviewToken";
/**
 * Publish an app to CommCare HQ: POST /api/commcare/upload.
 *
 * The route is a thin authorization and transport shell. Everything a
 * publish MEANS lives in `lib/deployment/service.ts::publishAppToHq`, so
 * this path and the MCP `upload_app_to_hq` tool share one lifecycle
 * instead of hand-rolling two that drift apart.
 *
 * That lifecycle records what happened. A publish is not a fire-and-forget
 * POST any more: it creates or advances a durable deployment for the
 * (app, Project, server, domain) target, records the CommCare HQ app it
 * created or updated in place, and hands back the state, the preflight
 * findings, and the setup instructions the target still needs by hand.
 * Whether to update or create is decided server-side from the deployment
 * ledger; the request shape carries no say in it.
 *
 * A preflight refusal answers 200 with an `incomplete` deployment rather
 * than an error status. That is deliberate: the request succeeded, the
 * deployment is the answer, and the caller renders which edge stopped it.
 * A 4xx here would throw away the record that says where to retry from.
 *
 * `adopt_resources` and `discard_remote_changes` are the two fields that
 * say something about the target rather than the app. Nova never takes over
 * a CommCare HQ resource because a name matched, so a name clash refuses;
 * sending the exact Nova ids back — a lookup table's or a place's — is how a
 * person says "yes, that one is mine". Nova never writes over a change made
 * in CommCare HQ since its last publish there, so such a change refuses with
 * `hq_changed`; sending each listed change back with the digest of the
 * state it was shown in is how a person says "publish over it", and a
 * digest for a state HQ has since left refuses again. Both are per-request
 * and never remembered as a preference: the next publish decides again.
 *
 * `confirm` is the third: what a person confirmed about the project space
 * that no API key reads (a plan feature, the flat location list, a Connect
 * forwarder, sync on form entry turned off), each named after an `hq_confirmation_needed` refusal or the
 * pre-publish check listed it. Unlike the other two it is remembered, but
 * only once a publish passes preflight: the deployment keeps it until
 * someone withdraws it.
 *
 * `confirmWebApps` answers an `hq_web_apps_change` refusal: the Web App
 * setting a person agreed to write, which is the value the app's
 * declaration writes. It answers that publish alone and is never
 * remembered.
 *
 * `acceptPlacementMoves` answers a refusal whose `refusal.placementMoves`
 * offered to move case changes: the offer's reason and digest, once a person
 * agreed. It answers that publish alone. A publish records where CommCare HQ
 * keeps each case change it sends for the first time, which changes the
 * saved app, so every answer carries `placements`: how many this attempt
 * recorded and how many of them an accepted offer moved.
 *
 * `viewer` is the reader's locale and time zone, which name the day in a
 * sentence about a change made in CommCare HQ since Nova brought the app in.
 * Unlike the fields above it decides nothing the publish writes, so it is
 * read leniently: anything but an object of two strings is no viewer, and a
 * locale or zone the date formatter refuses reads as the default's.
 */

import { type NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import {
	ApiError,
	BLUEPRINT_REQUEST_MAX_BYTES,
	handleApiError,
	readJsonBody,
} from "@/lib/apiError";
import { requireSession } from "@/lib/auth-utils";
import { isValidDomainSlug } from "@/lib/commcare/client";
import { resolveAppAccess } from "@/lib/db/appAccess";
import { getCommCareSettings } from "@/lib/db/settings";
import { previewDeploymentAnswerFor } from "@/lib/deployment/previewSpace";
import { leftBehindResources } from "@/lib/deployment/resources";
import {
	currentResourceIdentities,
	landedDeploymentKept,
	landedFirstPublish,
	publishAppToHq,
} from "@/lib/deployment/service";
import { sessionManagementGrant } from "@/lib/deployment/sessionManagementGrant";
import {
	type DeploymentConfirmationKey,
	deploymentConfirmationKeySchema,
	lookupPublishContinuationSchema,
	type RemoteChangeDiscard,
} from "@/lib/deployment/types";
import { hydratePersistedBlueprint } from "@/lib/doc/fieldParent";
import type { PersistableDoc } from "@/lib/domain";
import type { DriftDateOptions } from "@/lib/publish/driftReference";
import {
	type AcceptPlacementMoves,
	acceptPlacementMovesSchema,
} from "@/lib/publish/placementMoves";

/**
 * Read the explicit adoption list off the request.
 *
 * Anything that is not a list of strings is a malformed request rather than
 * a request to adopt nothing, because silently reading it as an empty list
 * would turn a client bug into a refused publish nobody can explain.
 */
function readAdoptResourceIds(value: unknown): readonly string[] {
	if (value === undefined || value === null) return [];
	if (
		!Array.isArray(value) ||
		value.some((entry) => typeof entry !== "string")
	) {
		throw new ApiError(
			"Which existing tables to use has to be a list of table ids.",
			400,
		);
	}
	return value as readonly string[];
}

const REMOTE_CHANGE_KINDS: ReadonlySet<string> = new Set([
	"app",
	"lookup-table",
	"location",
]);

function isRemoteChangeDiscard(entry: unknown): entry is RemoteChangeDiscard {
	if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
		return false;
	}
	const { kind, novaResourceId, observedDigest } = entry as Record<
		string,
		unknown
	>;
	return (
		typeof kind === "string" &&
		REMOTE_CHANGE_KINDS.has(kind) &&
		typeof novaResourceId === "string" &&
		typeof observedDigest === "string"
	);
}

/**
 * Read the changes in CommCare HQ the person chose to publish over.
 *
 * As strict as the adoption list: a malformed entry is a client bug, and
 * reading it as "publish over nothing" would answer with the very refusal
 * the person just confirmed, with nothing to say why.
 */
function readDiscardRemoteChanges(
	value: unknown,
): readonly RemoteChangeDiscard[] {
	if (value === undefined || value === null) return [];
	if (!Array.isArray(value) || !value.every(isRemoteChangeDiscard)) {
		throw new ApiError(
			"Which changes in CommCare HQ to publish over has to be a list, each naming its kind, its Nova id and the state it was shown in.",
			400,
		);
	}
	return value.map(({ kind, novaResourceId, observedDigest }) => ({
		kind,
		novaResourceId,
		observedDigest,
	}));
}

const confirmationKeysSchema = z.array(deploymentConfirmationKeySchema);

/**
 * Read what the person confirmed about the project space: a list of the
 * keys a refusal names, as the withdraw action reads one.
 *
 * As strict as the adoption list: a malformed entry is a client bug, and
 * reading it as "confirmed nothing" would answer with the very refusal the
 * person just answered, with nothing to say why.
 */
function readConfirmations(
	value: unknown,
): readonly DeploymentConfirmationKey[] {
	if (value === undefined || value === null) return [];
	const keys = confirmationKeysSchema.safeParse(value);
	if (!keys.success) {
		throw new ApiError(
			"The confirmations sent with this publish have to be a list of what Nova asked about, each with its kind, and a plan feature's id for a plan feature.",
			400,
		);
	}
	return keys.data;
}

/**
 * Whether to change the app's Web App setting, as the person answered the
 * `hq_web_apps_change` question. Absent or null is no answer; anything but a
 * boolean is a client bug.
 */
function readConfirmWebApps(value: unknown): boolean | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value === "boolean") return value;
	throw new ApiError(
		"Whether to change the app's Web App setting has to be true or false.",
		400,
	);
}

/**
 * The move offer the person accepted, named by the reason and digest a
 * refusal offered. Absent or null accepts nothing; anything else is a client
 * bug, and reading it as "accept nothing" would answer with the very offer
 * the person just accepted.
 */
function readAcceptPlacementMoves(
	value: unknown,
): AcceptPlacementMoves | undefined {
	if (value === undefined || value === null) return undefined;
	const accepted = acceptPlacementMovesSchema.safeParse(value);
	if (!accepted.success) {
		throw new ApiError(
			"The move to accept has to name the reason and digest the publish offered.",
			400,
		);
	}
	return accepted.data;
}

/**
 * The reader's locale and time zone, or nothing. Never a refusal: this
 * decides how one date is spelled and nothing about what is written, so a
 * malformed value publishes with the default day.
 */
function readViewer(value: unknown): DriftDateOptions | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return undefined;
	}
	const { locale, timeZone } = value as Record<string, unknown>;
	if (typeof locale !== "string" || typeof timeZone !== "string") {
		return undefined;
	}
	return { locale, timeZone };
}

export async function POST(req: NextRequest) {
	try {
		const session = await requireSession(req);
		// Cap the body before materializing it. Only identifiers cross the
		// wire; the blueprint is loaded server-side from the app row.
		const body = (await readJsonBody(req, BLUEPRINT_REQUEST_MAX_BYTES)) as {
			domain?: string;
			appName?: string;
			appId?: string;
			adopt_resources?: unknown;
			discard_remote_changes?: unknown;
			confirm?: unknown;
			confirmWebApps?: unknown;
			confirmInstallationProfiles?: unknown;
			lookupSessionNotice?: unknown;
			lookupContinuation?: unknown;
			acceptPlacementMoves?: unknown;
			viewer?: unknown;
		} | null;

		if (!body) throw new ApiError("App data is required", 400);
		if (typeof body.domain !== "string" || !body.domain.trim()) {
			throw new ApiError("Project space is required", 400);
		}
		if (!isValidDomainSlug(body.domain.trim())) {
			throw new ApiError("Invalid project space name", 400);
		}
		if (typeof body.appName !== "string" || !body.appName.trim()) {
			throw new ApiError("App name is required", 400);
		}
		if (typeof body.appId !== "string") {
			throw new ApiError("App data is required", 400);
		}
		/* Validated to a list of strings here rather than trusted: these ids
		 * decide whether Nova writes over a CommCare HQ table or place it did
		 * not make, and `publishAppToHq` matches them against the exact
		 * conflicts it found, so anything else is simply not a conflict it can
		 * resolve. Absent means adopt nothing. */
		const adoptResourceIds = readAdoptResourceIds(body.adopt_resources);
		/* Each bound to the state the person was shown: `publishAppToHq`
		 * proceeds only when every change it finds now is named here with
		 * the digest it reads now. Absent means publish over nothing. */
		const discardRemoteChanges = readDiscardRemoteChanges(
			body.discard_remote_changes,
		);
		/* What the person ticked in the dialog. Preflight keeps only those
		 * the app needs, and stores them once a publish passes it. */
		const confirm = readConfirmations(body.confirm);
		/* The person's answer to the Web Apps question, for this publish alone. */
		const confirmWebApps = readConfirmWebApps(body.confirmWebApps);
		/* The move offer the person accepted, for this publish alone. */
		const acceptPlacementMoves = readAcceptPlacementMoves(
			body.acceptPlacementMoves,
		);
		/* Whose day a drift sentence names. */
		const driftDate = readViewer(body.viewer);

		/* Publishing to CommCare HQ requires edit, not view: a viewer can't
		 * push a shared app out of the Project. An `AppAccessError` maps to
		 * 404, so a foreign app is indistinguishable from a missing one. */
		const access = await resolveAppAccess(body.appId, session.user.id, "edit");
		const { app } = access;

		/* Which CommCare deployment the stored key belongs to. A key only
		 * authenticates against the server that issued it, so the server is
		 * part of the deployment's identity rather than a display detail.
		 * The settings read validates the stored server against the closed
		 * catalog itself, collapsing an unrecognized one to not-configured,
		 * so a configured result always names a real installation. */
		const settings = await getCommCareSettings(session.user.id);
		if (!settings.configured) {
			throw new ApiError(
				"CommCare HQ is not configured. Add your API key in Settings.",
				400,
			);
		}

		const scope = {
			appId: body.appId,
			projectId: access.projectId,
			role: access.role,
			actorUserId: session.user.id,
			requireOperation: sessionManagementGrant(
				session.user.id,
				session.session.id,
			),
			requireInstallationManagement: sessionManagementGrant(
				session.user.id,
				session.session.id,
			),
		};
		// The reply must describe the last head preflight saw, including a
		// case lookup a collaborator restored while the dialog was open.
		let doc = hydratePersistedBlueprint(app.blueprint as PersistableDoc);
		const appId = body.appId;
		const lookupContinuation = lookupPublishContinuationSchema
			.optional()
			.safeParse(body.lookupContinuation);
		if (!lookupContinuation.success)
			throw new ApiError("Choose a valid lookup publish continuation.", 400);
		const outcome = await publishAppToHq({
			lookupSessionNotice:
				typeof body.lookupSessionNotice === "string"
					? body.lookupSessionNotice
					: undefined,
			lookupContinuation: lookupContinuation.data,
			dataGrant: { kind: "session", sessionId: session.session.id },
			requireHqImport: null,
			scope,
			doc,
			compiledAtSeq: app.mutation_seq,
			/* The head again, under the same edit check, where the app moved
			 * while the publish recorded its placements. A lost edit role
			 * throws `AppAccessError`, answered as the first read's is. */
			reloadHead: async () => {
				const fresh = await resolveAppAccess(appId, session.user.id, "edit");
				doc = hydratePersistedBlueprint(fresh.app.blueprint as PersistableDoc);
				return { doc, seq: fresh.app.mutation_seq };
			},
			...(acceptPlacementMoves !== undefined && { acceptPlacementMoves }),
			appName: body.appName.trim(),
			server: settings.server,
			domain: body.domain.trim(),
			adoptResourceIds,
			discardRemoteChanges,
			confirm,
			...(confirmWebApps !== undefined && { confirmWebApps }),
			...(typeof body.confirmInstallationProfiles === "string" &&
				INSTALLATION_REVIEW_TOKEN.test(body.confirmInstallationProfiles) && {
					confirmInstallationProfiles: body.confirmInstallationProfiles,
				}),
			...(driftDate !== undefined && { driftDate }),
		});

		/* Whether THIS publish got the app there, which is not the same as
		 * where the deployment stands. A blocked preflight against an app
		 * that is already released leaves the record released, because it
		 * still is — reading success off the state would report a publish
		 * that never happened as a success. */
		const succeeded = outcome.landed;
		/* What Preview may honestly name and play now. Resolved here rather
		 * than in the browser because only the server can see whether this
		 * app is live on more than one project space, which is exactly when
		 * `commcare_project` has two real answers and Nova must name
		 * neither. Null where the read faulted: the answer then carries
		 * neither key, the tab keeps what it holds, and the stream's
		 * deployment lane brings the new answer. */
		const preview = await previewDeploymentAnswerFor(scope);
		/* The settings the project space keeps in CommCare HQ, with the date
		 * of the read this publish left, or null. A read that faulted leaves
		 * the key out rather than failing an answer whose publish may have
		 * landed. */
		const kept =
			outcome.deployment === null
				? null
				: await landedDeploymentKept(scope, outcome.deployment, "publish");
		/* What the next publish there changes beyond the person's edits, as
		 * the baseline keeps it: none after a push, which ends the list, and
		 * the list as it stood after a refused attempt. A read that faulted
		 * leaves the key out, as `kept` does. */
		const firstPublish =
			outcome.deployment === null
				? null
				: await landedFirstPublish(scope, outcome.deployment, doc, "publish");
		/* What an earlier publish left on this project space and the app no
		 * longer points at. Derived here rather than in the dialog: telling a
		 * rename (something really is sitting there) from a recreate
		 * (nothing is) needs the names the tables carry NOW, which is a
		 * server-side read. */
		const identities =
			outcome.deployment === null
				? null
				: await currentResourceIdentities(scope, doc);
		return NextResponse.json(
			{
				success: succeeded,
				/* Which way the app landed: updated in place, or created fresh.
				 * Null on a refusal, where nothing landed. */
				hq_app_action: outcome.landed ? outcome.hqAppAction : null,
				/* The App Preview statement, on a publish that wrote over the
				 * app without knowing it unchanged. Null otherwise. */
				app_preview_note: outcome.landed ? outcome.appPreviewNote : null,
				/* The logo a publish never sends, offered to add in CommCare
				 * HQ. Null on a refusal and for an app with no logo. */
				logo_step: outcome.landed ? outcome.logoStep : null,
				...(preview !== null && {
					preview_project_space: preview.projectSpace,
					/* What that one project space keeps of the settings Preview
					 * plays, under the same rule, or null. */
					preview_target_facts: preview.targetFacts,
				}),
				/* Null when the app has never reached this target: a refused
				 * first publish leaves nothing durable behind, and the refusal
				 * below is the whole answer. Null on a landed publish too, where
				 * the publisher was removed from the app's Project, or the app
				 * was deleted, after the import went: the app is there and
				 * recorded, and `sent` is what the publish put there. */
				deployment: outcome.deployment,
				...(outcome.landed &&
					outcome.deployment === null && { sent: outcome.sent }),
				/* Never inferred from `deployment.superseded` by the client:
				 * a table recreated after being deleted on CommCare HQ
				 * supersedes its mapping and leaves nothing there. The one
				 * selector the builder and MCP share answers where the names
				 * could not be read (`identities` null) too. */
				left_behind:
					outcome.deployment === null
						? []
						: leftBehindResources(outcome.deployment, identities),
				...(kept !== "unread" && { kept }),
				...(firstPublish !== "unread" && { first_publish: firstPublish }),
				/* Why THIS attempt stopped, when it did. The record cannot
				 * carry it: a refusal against an already-live deployment
				 * deliberately writes nothing durable. */
				refusal: outcome.refusal,
				/* What this attempt recorded of where CommCare HQ keeps the
				 * app's case changes, landed or refused: a stop after the
				 * record keeps the holds. */
				placements: outcome.placements,
				preflight: outcome.checks,
				setup_artifact: outcome.artifact,
				warnings: outcome.warnings,
				project_space_compatibility: outcome.projectSpaceCompatibility,
				url: outcome.hqAppUrl,
			},
			/* 201 only when the publish actually created the HQ app; an
			 * in-place update created no resource, so it answers 200. */
			{
				status: outcome.landed && outcome.hqAppAction === "created" ? 201 : 200,
			},
		);
	} catch (err) {
		return handleApiError(
			err instanceof Error ? err : new Error("Upload failed"),
		);
	}
}
