import { INSTALLATION_REVIEW_TOKEN } from "@/lib/publish/installationReviewToken";
// lib/deployment/types.ts
//
// The public shapes of a deployment: one app, published to one CommCare HQ
// project space, tracked over time.
//
// Kept import-light so client surfaces can bind against these without
// pulling the server-only HQ client or the persistence layer into a bundle.
//
// A deployment is durable TARGET state. It is not a second Blueprint, a
// draft document, or a release flag on the app: the app is always exactly
// one valid document, and this records what a particular HQ domain
// currently holds of it.

import { z } from "zod";
import type { PreviewTargetFacts } from "@/lib/collab/previewTargetFactsFrame";
import type { LookupRestoreCursor } from "@/lib/commcare/hq/lookupRestore";
import {
	COMMCARE_SERVER_IDS,
	COMMCARE_SERVERS,
	type CommCareServer,
} from "@/lib/commcare/servers";
import type { WireIdentityOverride } from "@/lib/commcare/wireIdentity";
import { organizationLevelSchema } from "@/lib/domain/organization";
import type { LookupSourceFacts } from "@/lib/lookup/source";
import type { DriftReference } from "@/lib/publish/driftReference";
import type { StoredFirstPublish } from "@/lib/publish/firstPublishChangeIds";
import type { KeptListValues } from "@/lib/publish/keptValues";
import type { PlacementMoveOfferView } from "@/lib/publish/placementMoves";
import {
	PLAN_FEATURE_IDS,
	type PlanFeatureId,
	PROJECT_SPACE_SETTING_KINDS,
} from "@/lib/publish/planFeatures";
import type { WebAppsChange } from "@/lib/publish/webApps";
import type { HqMediaRecord } from "./hqMedia";

/* `z.enum` takes a non-empty tuple; the ids are a fixed, non-empty list. */
export const PLAN_FEATURE_ID_LIST = PLAN_FEATURE_IDS as unknown as readonly [
	PlanFeatureId,
	...PlanFeatureId[],
];

export type { CommCareServer } from "@/lib/commcare/servers";

/**
 * Every state a deployment can be in.
 *
 * The six progress states are ordered and each one means something a
 * person can check on CommCare HQ. `incomplete` is the refusal: it is
 * reachable from any progress state, and while a deployment sits there
 * Nova withholds both `released` and `runnable` rather than reporting a
 * partial success as a whole one.
 *
 * `ended` is not a progress state either: someone stopped publishing this
 * app to the project space, and the HQ app there stays as it was. A
 * preflight that passes moves it to `preflight`, and the publish goes on
 * as a first publish that makes a new app beside the old one.
 */
export const DEPLOYMENT_STATES = [
	"preflight",
	"resources",
	"uploaded",
	"built",
	"released",
	"runnable",
	"incomplete",
	"ended",
] as const;
export type DeploymentState = (typeof DEPLOYMENT_STATES)[number];

/**
 * Why a deployment ended. `stopped`: a person stopped publishing there.
 * `claimed-elsewhere`: another Nova app publishes to that HQ app now.
 */
export const DEPLOYMENT_END_REASONS = ["stopped", "claimed-elsewhere"] as const;
export type DeploymentEndReason = (typeof DEPLOYMENT_END_REASONS)[number];

/**
 * The ordered states a deployment advances through. `incomplete` is
 * deliberately absent: it is a refusal, not a rung on the ladder, which is
 * why a failed deployment records the phase it must retry rather than
 * pretending to hold a position on this list.
 */
export const DEPLOYMENT_PROGRESS_STATES = [
	"preflight",
	"resources",
	"uploaded",
	"built",
	"released",
	"runnable",
] as const;
export type DeploymentProgressState =
	(typeof DEPLOYMENT_PROGRESS_STATES)[number];

/**
 * One independently retryable unit of work.
 *
 * Nova drives the first three and only observes the last three. That split
 * is forced by CommCare HQ, not chosen: `import_app_api` accepts an API
 * key (`app_import_api.py::import_app_api` passes
 * `login_decorator=api_auth()`), while making a build
 * (`views/releases.py::save_copy`) and releasing one
 * (`views/releases.py::release_build`) both go through
 * `require_can_edit_apps`, which is `require_permission(HqPermissions.edit_apps)`
 * with `login_and_domain_required`: a browser session and nothing else.
 * So a person makes the build and releases it in CommCare HQ, and Nova
 * reports what it can see.
 */
export const DEPLOYMENT_PHASES = [
	"preflight",
	"resources",
	"upload",
	"build",
	"release",
	"probe",
] as const;
export type DeploymentPhase = (typeof DEPLOYMENT_PHASES)[number];

/**
 * The phases a person's click actually DRIVES.
 *
 * Nova performs these; it only asks CommCare HQ about the rest. The
 * distinction is not cosmetic: a driven phase's failure belongs to the
 * attempt (this key, this draft, this moment) and must not rewrite what
 * the project space already holds, which is exactly the rule
 * `applyAttemptOutcome` enforces. An observed phase's answer is about the
 * target and folds unconditionally.
 */
export const DRIVEN_DEPLOYMENT_PHASES = [
	"preflight",
	"resources",
	"upload",
] as const;
export type DrivenDeploymentPhase = (typeof DRIVEN_DEPLOYMENT_PHASES)[number];

/** The state a phase runs from. */
export const DEPLOYMENT_PHASE_ENTRY_STATE: Readonly<
	Record<DeploymentPhase, DeploymentProgressState>
> = {
	preflight: "preflight",
	resources: "preflight",
	upload: "resources",
	build: "uploaded",
	release: "built",
	probe: "released",
};

/** The state a phase produces when it succeeds. */
export const DEPLOYMENT_PHASE_SUCCESS_STATE: Readonly<
	Record<DeploymentPhase, DeploymentProgressState>
> = {
	preflight: "preflight",
	resources: "resources",
	upload: "uploaded",
	build: "built",
	release: "released",
	probe: "runnable",
};

/**
 * The phase whose success PRODUCES each progress state: the inverse of
 * `DEPLOYMENT_PHASE_SUCCESS_STATE`. The ladder and the display predicate
 * both need it, and each keeping its own copy is how the two would drift.
 */
export const DEPLOYMENT_STATE_PRODUCING_PHASE: Readonly<
	Record<DeploymentProgressState, DeploymentPhase>
> = {
	preflight: "preflight",
	resources: "resources",
	uploaded: "upload",
	built: "build",
	released: "release",
	runnable: "probe",
};

/**
 * Why a phase stopped.
 *
 * Closed, because every arm has a distinct person-facing recovery and a
 * caller that guesses from a message string will get one of them wrong.
 */
export const DEPLOYMENT_FAILURE_CODES = [
	/** No CommCare HQ connection, or the stored key no longer works. */
	"hq_not_connected",
	/** The key cannot reach the project space this deployment targets. */
	"domain_not_authorized",
	/** The app itself has findings that must be fixed before it can go out. */
	"app_not_ready",
	/**
	 * The target project space is missing support the app requires, or Nova
	 * could not confirm that support. No remote write starts in this state.
	 */
	"project_space_incompatible",
	/**
	 * CommCare HQ would not say what the target already holds, so Nova
	 * stopped rather than push over something it cannot account for.
	 */
	"hq_resource_state_unknown",
	/** A lookup publish saved a settled checkpoint before the app upload. */
	"hq_lookup_publish_checkpoint",
	/** Continue after coordinating an update window for a shared lookup table. */
	"hq_lookup_coordination_needed",
	/**
	 * The target already holds a resource under a name this app needs, and
	 * Nova did not create it. Nova never takes one over on its own.
	 */
	"hq_resource_conflict",
	/**
	 * A lookup table under one of this app's export tags holds in CommCare
	 * HQ what Nova's push would remove: field properties, row attributes or
	 * rows limited to certain users. Nothing was sent, and neither an
	 * adoption nor a discard resolves it: a new export tag does.
	 */
	"hq_table_content_unsupported",
	/**
	 * A lookup table the app reads is managed in CommCare HQ in the target,
	 * and changed there in a way the app depends on: a column it reads is
	 * gone, the table is gone, or it now holds what Nova can't hold. Nothing
	 * was sent and no lookup table was written; `details` names each change
	 * and what the person can do.
	 */
	"hq_managed_data_changed",
	/**
	 * A lookup table the app reads became managed in CommCare HQ from the
	 * target between preflight and the workbook upload. Nothing of the
	 * workbook or the app's content was sent; the next publish leaves that
	 * table out.
	 */
	"managed_table_handed_back",
	/**
	 * The app's organization does not fit the levels the target defines,
	 * so CommCare HQ would refuse the places rather than hold them. Its
	 * own recovery: change the tree in Nova, or the levels over there.
	 */
	"hq_organization_mismatch",
	"hq_place_ids_need_setup",
	/** CommCare HQ refused one of the resources this app needs. */
	"hq_rejected_resource_push",
	/** CommCare HQ refused the upload. */
	"hq_rejected_upload",
	/**
	 * Nova could not safely read the current HQ app source before an in-place
	 * update, so it refused to replace the target-owned profile configuration.
	 */
	"hq_app_state_unknown",
	/** The app Nova published is no longer on the target project space. */
	"remote_app_missing",
	/**
	 * Something this app publishes is not what CommCare HQ held when Nova
	 * last published it. Nothing was sent; a person may publish over each
	 * listed change by naming it back with the state they were shown.
	 */
	"hq_changed",
	/**
	 * The app needs something of the project space that no API key reads (a
	 * plan feature, the flat location list, a Connect forwarder, sync on form
	 * entry turned off), and a person has not confirmed it there. Nothing was sent.
	 */
	"hq_confirmation_needed",
	/**
	 * The app's Web App setting on CommCare HQ differs from where the app
	 * runs, and a person has not said to change it. Nothing was sent.
	 */
	"hq_web_apps_change",
	/**
	 * The app on CommCare HQ is set to a CommCare version below the one Nova's
	 * apps need. Nothing of this publish's content was sent.
	 */
	"hq_app_version_below_floor",
	/**
	 * A build profile of the app on CommCare HQ names a language this app no
	 * longer has, and no API key can change a build profile. Nothing of this
	 * publish's content was sent.
	 */
	"hq_build_profile_language_missing",
	"hq_installation_profile_review",
	/**
	 * CommCare HQ made the new app with Web Apps off, which it does where the
	 * plan has no Web Apps, for an app that runs in Web Apps. Only the empty
	 * app was made, and the person's plan answer is withdrawn.
	 */
	"hq_plan_lacks_web_apps",
	/**
	 * The app changed three times while Nova recorded where CommCare HQ keeps
	 * its case changes, each time after preflight had read it. Nothing was
	 * sent; a person publishes again once the edits settle.
	 */
	"app_changed_while_publishing",
	/**
	 * The case changes a person agreed to move are no longer the ones Nova
	 * would move, because the app changed since the offer. Nothing was moved
	 * or sent; the refusal carries the offer as it stands now.
	 */
	"hq_placement_moves_changed",
	/** The released build did not serve the profile a device installs from. */
	"build_not_installable",
	/**
	 * Someone stopped publishing this app to the project space while this
	 * publish was getting ready or running, so every later write of it was
	 * refused. Publishing again makes a new app there.
	 */
	"publishing_stopped",
] as const;
export type DeploymentFailureCode = (typeof DEPLOYMENT_FAILURE_CODES)[number];

/**
 * A phase failure, written the way a person reads it: what Nova tried,
 * what went wrong, and what to look at. `details` carries the individual
 * app findings when the app itself is what stopped it.
 */
export interface DeploymentFailure {
	readonly code: DeploymentFailureCode;
	readonly installationProfileConfirmation?: string;
	readonly installationProfileChoices?: readonly {
		readonly label: string;
		readonly confirmation: string;
	}[];
	readonly installationProfileReviewUrl?: string;
	readonly message: string;
	readonly details: readonly string[];
}

/**
 * What happened the last time a phase ran.
 *
 * `pending` is a first-class answer, not a soft failure: "CommCare HQ has
 * no build of this app yet" is the normal state of a freshly uploaded app,
 * and recording it as a failure would put a deployment into `incomplete`
 * for doing exactly what it should.
 */
export type DeploymentPhaseOutcome =
	| { readonly status: "succeeded"; readonly at: string }
	| { readonly status: "pending"; readonly at: string; readonly reason: string }
	| {
			readonly status: "failed";
			readonly at: string;
			readonly failure: DeploymentFailure;
	  };

/** Per-phase history. A phase that has never run is `null`. */
export type DeploymentPhaseOutcomes = Readonly<
	Record<DeploymentPhase, DeploymentPhaseOutcome | null>
>;

export const lookupPublishContinuationSchema = z.uuidv4();

/**
 * Why THIS publish attempt did not land.
 *
 * Deliberately separate from the record: the record describes the TARGET,
 * and an attempt a person's own expired key refused says nothing about
 * what the project space holds. Reading "which failure stopped me just
 * now" out of the durable phase history is how a stale failure from last
 * week ends up explaining today's refusal, so the attempt carries its own
 * answer instead.
 */
export interface DeploymentAttemptRefusal {
	/** Echoed only by a caller continuing this lookup publish. */
	readonly lookupContinuation?: string;
	/** The phase this attempt stopped in. Publishing drives only these three. */
	readonly phase: DrivenDeploymentPhase;
	readonly failure: DeploymentFailure;
	/**
	 * The resources this attempt refused to write over, when that is why it
	 * stopped. Empty every other time.
	 *
	 * Structured rather than folded into `failure.details`, because both
	 * moves a caller has need the ids: a person picks the exact resources to
	 * take over and the caller sends those ids back in `adoptResourceIds`,
	 * while the display needs the author's own name for each one beside the
	 * name CommCare HQ shows.
	 */
	readonly resourceConflicts: readonly DeploymentResourceConflict[];
	/**
	 * Non-empty exactly for `hq_changed` at `preflight`. The `upload` stop
	 * (a change during the resource push) carries none and offers no
	 * discard: any resend runs preflight again, which reads CommCare HQ
	 * afresh and lists the change with its current digest.
	 */
	readonly remoteChanges: readonly DeploymentRemoteChange[];
	/**
	 * Non-empty exactly for `hq_confirmation_needed`: what a person has to
	 * confirm about the project space before this publish goes ahead.
	 */
	readonly confirmationsNeeded: readonly DeploymentConfirmationNeeded[];
	/** Non-null exactly for `hq_web_apps_change`. */
	readonly webAppsChange: WebAppsChange | null;
	/**
	 * The case changes Nova can move so this project space can take the app,
	 * which a person may accept by naming its reason and digest back. Non-null
	 * only on `hq_confirmation_needed` asking for Save to Case where such a
	 * move exists, on `project_space_incompatible` whose report holds links
	 * between cases of the same type missing or unverified, and on
	 * `hq_placement_moves_changed`, where it is the offer as it stands now.
	 */
	readonly placementMoves: PlacementMoveOfferView | null;
}

/**
 * What a caller names when a person confirmed it about the project space,
 * sent back with the publish that the refusal asked for it.
 */
export type DeploymentConfirmationKey =
	| { readonly kind: "plan-feature"; readonly subject: PlanFeatureId }
	| { readonly kind: "flat-location-fixture" }
	| { readonly kind: "connect-forwarder" }
	| { readonly kind: "form-entry-sync-off" }
	| { readonly kind: "commtrack-off" }
	/**
	 * That places at one level of a project space whose places CommCare HQ
	 * manages for the app take workers there, by the level's code: HQ's level
	 * API does not say, and provisioning stands workers there only once a
	 * person said so. Asked by provisioning alone, never by a publish.
	 */
	| { readonly kind: "worker-level"; readonly subject: string };

/**
 * One thing a publish asks a person to confirm, with the words to ask it in:
 * a plan feature's label, the current plans that include it (empty for a
 * project-space setting no plan decides), what goes wrong without it, and
 * why this app needs it.
 */
export interface DeploymentConfirmationNeeded {
	readonly kind: PublishConfirmationKind;
	/** A plan feature's id, or the kind's own name for the other kinds. */
	readonly subject: string;
	readonly label: string;
	readonly plans: string;
	readonly consequence: string;
	readonly reasons: readonly string[];
	/** What a person can do where the project space lacks it, or null where Nova has nothing to offer. */
	readonly whereMissing: string | null;
}

/** The subject a confirmation key is stored under. */
export function confirmationSubject(key: DeploymentConfirmationKey): string {
	return key.kind === "plan-feature" || key.kind === "worker-level"
		? key.subject
		: key.kind;
}

/** Names one HQ table or place a baseline is kept for. */
export interface ResourceBaselineRef {
	readonly kind: "lookup-table" | "location";
	readonly remoteId: string;
}

/** What a caller names when a person chose to write over an HQ-side change. */
export interface RemoteChangeDiscard {
	readonly kind: "app" | "lookup-table" | "location";
	readonly novaResourceId: string;
	readonly observedDigest: string;
}

/**
 * One thing this app publishes that CommCare HQ holds differently from
 * Nova's last read of it, as an `hq_changed` refusal lists it.
 */
export interface DeploymentRemoteChange {
	readonly kind: "app" | "lookup-table" | "location";
	readonly novaResourceId: string;
	/** The author's name for it. */
	readonly name: string;
	/** What CommCare HQ shows it as: the HQ app id, a table's tag, or a place's site code. */
	readonly identity: string;
	/** What changed or what the next import would remove. The list is bounded. */
	readonly parts: readonly string[];
	/** One sentence shown after the parts, outside the bound. */
	readonly note: string | null;
	/** The digest of CommCare HQ's state as shown, which a discard names back. */
	readonly observedDigest: string;
	/**
	 * False when no earlier source can be compared: an `unread` baseline,
	 * or a live mapping with no baseline row, where no rule that needs no
	 * baseline applied. A table `deleted` or `renamed` and a place `missing`
	 * are named whatever the baseline, so they carry their part and read true.
	 * A file the current app import would prune is named even on an unknown baseline.
	 */
	readonly baselineKnown: boolean;
	/**
	 * What the change is measured against: the app's from its baseline's
	 * origin (`remoteChanges.ts::driftReferenceOf`); a table's and a place's
	 * always `published`, since a push writes their baselines.
	 */
	readonly since: DriftReference;
	/**
	 * Whether Nova can bring this change in to the app: true for the app's
	 * change where its deployment has a usable pair, false for a table and a
	 * place.
	 */
	readonly canBringIn: boolean;
	readonly requiresReview?: true;
	/**
	 * The parts begin with menu layouts CommCare HQ holds that no baseline
	 * accounts for and this publish would replace (`legacyMenuLayouts.ts`).
	 */
	readonly replacesMenuLayouts?: true;
}

/**
 * A discard a person confirmed, recorded with the baseline its push
 * produces. It carries no person: `discarded_by` is the scope's actor and
 * `discarded_at` the transaction's `now()`.
 */
export interface BaselineDiscardWrite {
	/** The HQ state the person chose to write over. */
	readonly digest: string;
}

/**
 * What the app baseline writers take. Gzip and digests are computed before the transaction.
 * `cutover` is written only by a refresh, which keeps the origin the baseline it replaces held.
 * `read` is an adoption's: CommCare HQ's source as Nova brought the app in. `changes` is a
 * bring-in of changes': the source as that bring-in left it.
 */
export interface AppBaselineWrite {
	readonly origin:
		| "create"
		| "push"
		| "cutover"
		| "read"
		| "changes"
		| "unread";
	readonly remoteAppId: string;
	readonly sourceGzip: Buffer | null;
	readonly sourceBytes: number | null;
	readonly sourceDigest: string | null;
	readonly ownership: AppOwnership | null;
	readonly observedAt: string;
	readonly discard: BaselineDiscardWrite | null;
	/**
	 * The revision of the Nova app this source describes; null where it
	 * describes none (a `create` and an `unread` baseline).
	 */
	readonly novaRevision: number | null;
	/**
	 * Which CommCare HQ file stands at each path the app publishes. A `keep`
	 * keeps the row's value where the HQ app is the same and writes null
	 * where it is another app.
	 */
	readonly mediaFiles:
		| { readonly kind: "keep" }
		| { readonly kind: "set"; readonly files: HqMediaRecord | null };
	/**
	 * What the next publish changes in CommCare HQ. A `keep` keeps the row's
	 * list where the HQ app is the same and writes null where it is another
	 * app; a push writes `set` with null, which ends the list.
	 */
	readonly firstPublish:
		| { readonly kind: "keep" }
		| { readonly kind: "set"; readonly list: StoredFirstPublish | null };
}

/** What the resource baseline writers take, one HQ table or place each. */
export interface ResourceBaselineWrite {
	readonly origin: "push" | "unread";
	readonly kind: "lookup-table" | "location";
	readonly remoteId: string;
	readonly canonical: CanonicalLookupTable | CanonicalPlace | null;
	readonly digest: string | null;
	readonly observedAt: string;
	readonly discard: BaselineDiscardWrite | null;
}

/**
 * A remote resource the target already holds under the name this app's
 * resource needs, which Nova did not create.
 *
 * Naming one back through `adoptResourceIds` is the ONLY way it is ever
 * taken over. See `DEPLOYMENT_RESOURCE_OWNERSHIPS` for why a name match is
 * never enough on its own.
 */
export interface DeploymentResourceConflict {
	readonly kind: DeploymentResourceKind;
	/** The Nova id to name in `adoptResourceIds` to take this one over. */
	readonly novaResourceId: string;
	/** What the author calls it in Nova. */
	readonly name: string;
	/**
	 * What CommCare HQ shows it as: a table's tag, a place's site code, or
	 * a worker's full username.
	 */
	readonly identity: string;
	/** CommCare HQ's own id for the resource already sitting there. */
	readonly remoteId: string;
}

/** Every phase, never run. */
export const NO_DEPLOYMENT_PHASE_OUTCOMES: DeploymentPhaseOutcomes = {
	preflight: null,
	resources: null,
	upload: null,
	build: null,
	release: null,
	probe: null,
};

/**
 * How Nova came to hold a remote resource.
 *
 * `nova-created` is the ordinary way: Nova made it, so Nova may keep
 * pointing at it. `adopted` is the only other way, and it is never
 * inferred — a person is shown the exact resource already sitting on the
 * target under the name this app needs, and says to take it over. There
 * is deliberately no arm for "matched by name": two project spaces can
 * hold two unrelated tables called `districts`, and picking one on a name
 * match would silently attach a deployment to somebody else's work.
 *
 * An adoption is attributed. `DeploymentResource.adoptedAt` / `adoptedBy`
 * are set together with it and never on their own, which the ledger
 * enforces rather than trusting every writer to remember.
 */
export const DEPLOYMENT_RESOURCE_OWNERSHIPS = [
	"nova-created",
	"adopted",
] as const;
export type DeploymentResourceOwnership =
	(typeof DEPLOYMENT_RESOURCE_OWNERSHIPS)[number];

/**
 * Which kind of remote thing a mapping names.
 *
 * All four share one mapping shape rather than a table each, because they
 * answer the same four questions: which Nova thing, which CommCare HQ
 * thing, under what claim, and by what name over there. A worker's
 * `novaResourceId` is its PERSONA — a design actor, which is why one
 * persona can hold a different username on each project space and why the
 * username lives in `pushedIdentity` rather than in the blueprint.
 */
export const DEPLOYMENT_RESOURCE_KINDS = [
	"app",
	"lookup-table",
	"location",
	"worker",
] as const;
export type DeploymentResourceKind = (typeof DEPLOYMENT_RESOURCE_KINDS)[number];

/**
 * One Nova resource, and the CommCare HQ resource it corresponds to.
 *
 * `novaResourceId` is the Nova side of the pair. For an `app` it is the
 * Nova app id; for the later kinds it is the authored UUID of the table,
 * place, or worker. It is deliberately plain text rather than a Nova
 * `Uuid`, because an app id is an opaque storage identity and not an
 * authored entity address.
 *
 * A superseded mapping is kept rather than deleted. An ordinary republish
 * updates the mapped app in place and supersedes nothing; a mapping is
 * replaced only when a publish had to start fresh — the mapped app was
 * deleted on CommCare HQ, or the row predates in-place updates, whose
 * every publish made a new app beside the old one. The author needs to be
 * told what an earlier publish may have left sitting on their project
 * space, which is only possible if Nova remembers it.
 */
export interface DeploymentResource {
	readonly deploymentId: string;
	readonly kind: DeploymentResourceKind;
	readonly novaResourceId: string;
	readonly remoteId: string;
	readonly ownership: DeploymentResourceOwnership;
	/**
	 * The external name the resource carries on CommCare HQ: a lookup
	 * table's tag, a place's site code, a worker's full username. Null for
	 * the `app` kind, whose remote id IS how CommCare HQ names it.
	 *
	 * A resource the app stops carrying is what makes this load-bearing.
	 * Whatever Nova pushed is still sitting on the project space under the
	 * name it was pushed under, and per the deployment contract Nova does
	 * not delete it — so that name is the only way anybody will find it
	 * there. A renamed lookup table, an archived place, and a deleted
	 * persona's worker all reach the left-behind report through this
	 * column.
	 */
	readonly pushedIdentity: string | null;
	/** When somebody took over a resource Nova did not create. */
	readonly adoptedAt: string | null;
	/** Who took it over. Set together with `adoptedAt`, never alone. */
	readonly adoptedBy: string | null;
	/** The Nova mutation sequence this remote resource was built from. */
	readonly pushedRevision: number | null;
	readonly pushedAt: string | null;
	/** Unique identity of this accepted mapping write and its continuous HQ claim. */
	readonly pushToken: string;
	/** The last change a person took from this HQ app. Absent before its first changed review. */
	readonly reviewGeneration?: string;
	/** CommCare HQ's own version number, as of the last observation. */
	readonly remoteRevision: number | null;
	readonly remoteObservedAt: string | null;
	/** Set once a newer mapping replaced this one. */
	readonly supersededAt: string | null;
	/** Set when CommCare HQ reported this app gone; null for every other kind. */
	readonly remoteMissingAt: string | null;
	/** `auth_user.name` of `adoptedBy`, or "A former member"; null exactly where `adoptedBy` is. */
	readonly adoptedByName: string | null;
	/**
	 * Set on a live `app` mapping whose HQ app another Nova app took, or took
	 * back, while this mapping's Nova app was in recently deleted. No publish
	 * plans an update over a released mapping; null for every other mapping.
	 */
	readonly releasedAt: string | null;
	/** Why this superseded `app` mapping ended its deployment; null for every other mapping. */
	readonly endedReason: DeploymentEndReason | null;
	/** `auth_user.name` of whoever ended it, or "A former member"; null exactly where `endedReason` is. */
	readonly endedByName: string | null;
	/**
	 * True on a superseded `app` mapping whose HQ app a live, unreleased `app`
	 * mapping of another deployment holds now (the predicate of
	 * `app_deployment_resources_hq_app_claim`): another Nova app publishes to
	 * it, so it is never something this deployment left behind. False for
	 * every other mapping.
	 */
	readonly heldByAnotherApp: boolean;
}

/**
 * One app's deployment to one CommCare HQ project space.
 *
 * The key is `(app, Project, server, domain)`. The Project is part of it
 * because the same app moved to another Project is a different tenant's
 * publication, and the server is part of it because CommCare HQ runs three
 * independent deployments whose account databases do not share anything:
 * a key issued by the US server authenticates nowhere else.
 */
export interface DeploymentRecord {
	readonly id: string;
	readonly appId: string;
	readonly projectId: string;
	readonly server: CommCareServer;
	readonly domain: string;
	readonly state: DeploymentState;
	/**
	 * While `state` is `incomplete`, the phase a retry re-enters. Null in
	 * every other state. `DEPLOYMENT_PHASE_ENTRY_STATE` turns it back into
	 * the state the failure happened in, so the two facts cannot disagree.
	 */
	readonly resumePhase: DeploymentPhase | null;
	readonly phases: DeploymentPhaseOutcomes;
	readonly createdBy: string;
	readonly createdAt: string;
	readonly updatedAt: string;
	readonly lastObservedAt: string | null;
	/** The logo content hash this deployment last told a person to upload in CommCare HQ. */
	readonly offeredLogoContentHash: string | null;
	/** The target's empty case list text flag as the last publish read it; null until a publish has read it. */
	readonly targetEmptyCaseListText: boolean | null;
	/**
	 * How many times this deployment has ended. A publish carries the count
	 * it first read on every store write, so an ending in between refuses
	 * the rest of that publish.
	 */
	readonly endings: number;
}

/** A deployment plus the resource mappings that belong to it. */
export interface DeploymentWithResources {
	readonly deployment: DeploymentRecord;
	/** The mapping currently in force for each Nova resource. */
	readonly active: readonly DeploymentResource[];
	/**
	 * Mappings a later publish replaced. These name real things still
	 * sitting on the target project space, so every surface that reports a
	 * deployment reports these too.
	 */
	readonly superseded: readonly DeploymentResource[];
	/** What a person confirmed about this project space that is still in force (not withdrawn). */
	readonly confirmations: readonly DeploymentConfirmation[];
}

/** What a person can confirm about a project space before a publish there. */
export const DEPLOYMENT_CONFIRMATION_KINDS = [
	"plan-feature",
	...PROJECT_SPACE_SETTING_KINDS,
	"worker-level",
] as const;
export type DeploymentConfirmationKind =
	(typeof DEPLOYMENT_CONFIRMATION_KINDS)[number];
/** What a publish asks a person to confirm: every kind but the levels provisioning asks about. */
export type PublishConfirmationKind = Exclude<
	DeploymentConfirmationKind,
	"worker-level"
>;

/** One confirmation in force on a deployment. */
export interface DeploymentConfirmation {
	readonly kind: DeploymentConfirmationKind;
	/** The confirmed subject: the kind's own name for the single-subject kinds. */
	readonly subject: string;
	/** `auth_user.name` by left join, or "A former member". The confirming user's id stays in the row and reaches no projection. */
	readonly confirmedByName: string;
	readonly confirmedAt: string;
}

/**
 * One id this target holds that is not Nova's derivation. Never part of
 * DeploymentWithResources. The shape is the emission boundary's, which the
 * deployment layer consumes and never the reverse.
 */
export type DeploymentIdentityOverride = WireIdentityOverride;

/** What Nova's upload owned inside the overlay keys when a baseline was recorded. */
export interface AppOwnership {
	/**
	 * The baseline's read holds no menu layout the document lacks, so the
	 * layouts Nova writes are accounted for (`legacyMenuLayouts.ts`). Absent
	 * on every baseline written before Nova wrote them.
	 */
	readonly menuLayouts?: true;
	readonly addOns: readonly string[];
	readonly profileProperties: readonly string[];
	readonly profileCustomProperties: readonly string[];
	/** Absent on baselines recorded before Nova authored profile features. */
	readonly profileFeatures?: readonly string[];
	readonly autoGpsCapture: boolean;
	/** Absent on baselines recorded before Nova owned case sharing. */
	readonly caseSharing?: boolean;
}

/**
 * The kept list of one deployment: the settings its project space holds in
 * CommCare HQ at another value than a new app's, as label ids in the list's
 * order, and the date of the baseline they were read from (an ISO 8601
 * instant). Empty `labels` is a list that names nothing, which still has a date.
 */
export interface DeploymentKept extends KeptListValues {
	readonly observedAt: string;
}

/**
 * What Preview may name and play of where an app is published: the project
 * space `commcare_project` resolves to, and what that one project space
 * holds of the two kept settings Preview plays (fuzzy search in a case list,
 * and the asterisk on a required question).
 *
 * `targetFacts` is `null` where Preview holds no facts (no reached project
 * space, several, or a baseline Nova never read), and Preview plays Nova's
 * own value of each, which is what a new project space gives.
 */
export interface PreviewDeploymentAnswer {
	readonly projectSpace: string | null;
	readonly targetFacts: PreviewTargetFacts | null;
}

/** The exact accessible baseline and published revision a certified comparison describes. */
export interface DeploymentFoldBinding {
	readonly deploymentId: string;
	readonly appId: string;
	readonly projectId: string;
	readonly remoteAppId: string;
	readonly mappingToken: string;
	readonly sourceDigest: string;
	readonly novaRevision: number;
	readonly foldSeq: number;
}

/** The app as CommCare HQ returned it when Nova last read it, or the fact that Nova could not read it. */
export type AppBaseline =
	| {
			readonly origin: "create" | "push" | "cutover" | "read" | "changes";
			readonly remoteAppId: string;
			/** The normalized read. */
			readonly source: unknown;
			readonly sourceDigest: string;
			readonly ownership: AppOwnership;
			readonly observedAt: string;
			readonly observedBy: string;
			/** The revision of the Nova app this source describes; null where it describes none. */
			readonly novaRevision: number | null;
			/** Which CommCare HQ file stands at each path the app publishes. */
			readonly mediaFiles: HqMediaRecord | null;
			/** The row's `source_bytes`. */
			readonly sourceBytes: number;
			/** The target has accepted first- or next-publish changes to preserve across passive reads. */
			readonly hasPublishList?: true;
			readonly hasFileRemovalWarning?: true;
			/** An earlier reading disclosed that Nova would compare moments. */
			readonly hasInstantComparisonWarning?: true;
			/** An older first-publish card may predate the source left by a passive Refresh. */
			readonly firstPublishReview?: "required" | "current";
			readonly unverifiedNextChanges?: StoredFirstPublish["ids"];
			/** The stored list's changes a person's answer to a review made
			 *  (`ANSWERED_FIRST_PUBLISH_CHANGES`), which a later list keeps only from here. */
			readonly answeredPublishChanges?: StoredFirstPublish["ids"];
			readonly approvedFileRemovals?: readonly string[];
			readonly foldBinding?: DeploymentFoldBinding;
	  }
	| {
			readonly origin: "unread";
			/** An older first-publish card may predate the source left by a passive Refresh. */
			readonly firstPublishReview?: "required" | "current";
			readonly unverifiedNextChanges?: StoredFirstPublish["ids"];
			/** The stored list's changes a person's answer to a review made
			 *  (`ANSWERED_FIRST_PUBLISH_CHANGES`), which a later list keeps only from here. */
			readonly answeredPublishChanges?: StoredFirstPublish["ids"];
			readonly approvedFileRemovals?: readonly string[];
			readonly remoteAppId: string;
			readonly observedAt: string;
			readonly observedBy: string;
			/**
			 * What the row's `origin` column holds: `unread` for a read that
			 * failed, else the origin of a stored source Nova could not verify.
			 */
			readonly storedOrigin:
				| "create"
				| "push"
				| "cutover"
				| "read"
				| "changes"
				| "unread";
			readonly novaRevision: number | null;
			readonly mediaFiles: HqMediaRecord | null;
	  };

/** A lookup table as CommCare HQ returned it, without its row values. */
export interface CanonicalLookupTable {
	readonly source?: LookupSourceFacts;
	/** A private native restore cursor on which a repeat assigned-table write can rely. */
	readonly assignmentCursor?: LookupRestoreCursor;
	readonly remoteId: string;
	readonly tag: string;
	readonly isGlobal: boolean;
	readonly fields: readonly {
		readonly name: string;
		readonly properties: readonly string[];
	}[];
	readonly itemAttributes: readonly string[];
	readonly rowCount: number | null;
	/** sha256 over the rows in HQ's order. */
	readonly rowsDigest: string;
	/** sha256 over tag, isGlobal, fields and itemAttributes. */
	readonly definitionDigest: string;
	/** sha256 over everything above except remoteId. */
	readonly digest: string;
}

/** A place as CommCare HQ returned it, restricted to what a push modeled. */
export interface CanonicalPlace {
	/** A reviewed pending native workbook, anchored to this observed destination. */
	readonly pendingExternalId?: string | null;
	readonly observed?: {
		readonly externalId: string | null;
		readonly nameIsNull: boolean;
		readonly keys: string;
		readonly wire: string;
	};
	readonly remoteId: string;
	readonly name: string;
	readonly siteCode: string;
	readonly locationTypeCode: string;
	readonly parentRemoteId: string | null;
	/** As CommCare HQ returned it. */
	readonly latitude: string | null;
	readonly longitude: string | null;
	/** location_data restricted to ownedKeys. */
	readonly ownedData: Readonly<Record<string, unknown>>;
	/** The place-information slugs that push modeled. */
	readonly ownedKeys: readonly string[];
	/** sha256 over everything above except remoteId. */
	readonly digest: string;
}

/** A lookup table or place as CommCare HQ returned it, or the fact that Nova could not read it. */
export type ResourceBaseline =
	| {
			readonly origin: "push" | "cutover";
			readonly kind: "lookup-table" | "location";
			readonly remoteId: string;
			readonly canonical: CanonicalLookupTable | CanonicalPlace;
			readonly digest: string;
			readonly observedAt: string;
	  }
	| {
			readonly origin: "unread";
			readonly kind: "lookup-table" | "location";
			readonly remoteId: string;
			readonly observedAt: string;
	  };

// ── Wire schemas ────────────────────────────────────────────────────────
//
// These validate what crosses an HTTP, Server Action, or MCP boundary.
// The stored columns are typed independently in `lib/db/pg.ts`; this is
// the request/response contract, not a second storage shape.

export const deploymentStateSchema = z.enum(DEPLOYMENT_STATES);
export const deploymentPhaseSchema = z.enum(DEPLOYMENT_PHASES);
export const deploymentServerSchema = z.enum(COMMCARE_SERVER_IDS);
export const deploymentResourceKindSchema = z.enum(DEPLOYMENT_RESOURCE_KINDS);
export const deploymentResourceOwnershipSchema = z.enum(
	DEPLOYMENT_RESOURCE_OWNERSHIPS,
);

export const deploymentFailureSchema = z.strictObject({
	code: z.enum(DEPLOYMENT_FAILURE_CODES),
	installationProfileConfirmation: z
		.string()
		.regex(/^[a-f0-9]{64}$/)
		.optional(),
	installationProfileReviewUrl: z.url().optional(),
	installationProfileChoices: z
		.array(
			z.strictObject({
				label: z.string(),
				confirmation: z.string().regex(INSTALLATION_REVIEW_TOKEN),
			}),
		)
		.readonly()
		.optional(),
	message: z.string().min(1),
	details: z.array(z.string()).readonly(),
});

export const deploymentPhaseOutcomeSchema = z.discriminatedUnion("status", [
	z.strictObject({ status: z.literal("succeeded"), at: z.string().min(1) }),
	z.strictObject({
		status: z.literal("pending"),
		at: z.string().min(1),
		reason: z.string().min(1),
	}),
	z.strictObject({
		status: z.literal("failed"),
		at: z.string().min(1),
		failure: deploymentFailureSchema,
	}),
]);

/**
 * The stored `phases` column, reasserted on every read.
 *
 * A durable JSON carrier is validated coming back out, not only going in:
 * this column outlives the release that wrote it, and a shape change that
 * silently reads as something else would put a deployment in a state
 * nobody can act on. Every phase key is required and nullable, so "never
 * ran" is an explicit `null` rather than an absent key.
 */
export const deploymentPhaseOutcomesSchema = z.strictObject({
	preflight: deploymentPhaseOutcomeSchema.nullable(),
	resources: deploymentPhaseOutcomeSchema.nullable(),
	upload: deploymentPhaseOutcomeSchema.nullable(),
	build: deploymentPhaseOutcomeSchema.nullable(),
	release: deploymentPhaseOutcomeSchema.nullable(),
	probe: deploymentPhaseOutcomeSchema.nullable(),
});

/** An app id as a caller states it, before it is authorized. */
export const deploymentAppIdSchema = z.string().trim().min(1).max(255);

/** The (app, server, project space) triple every deployment call names. */
export const deploymentTargetSchema = z.strictObject({
	appId: deploymentAppIdSchema,
	server: deploymentServerSchema,
	domain: z.string().trim().min(1).max(255),
});
export type DeploymentTarget = z.infer<typeof deploymentTargetSchema>;

/** CommCare HQ's id of an app, as a deployment's `app` mapping holds it. */
export const hqAppIdSchema = z.string().regex(/^[\w-]{1,255}$/);

/**
 * A stop as the browser sends it: the deployment, and the HQ app the person
 * was looking at, whose mapping the stop ends or nothing
 * (`store.ts::endDeployment`).
 */
export const stopPublishingSchema = deploymentTargetSchema.extend({
	hqAppId: hqAppIdSchema,
});
export type StopPublishingRequest = z.infer<typeof stopPublishingSchema>;

/** An organization level's code, the subject of a `worker-level` confirmation. */
export const organizationLevelCodeSchema = organizationLevelSchema.shape.code;

/** One confirmation key as a caller states it, in the vocabulary a refusal named. */
export const deploymentConfirmationKeySchema = z.discriminatedUnion("kind", [
	z.strictObject({
		kind: z.literal("plan-feature"),
		subject: z.enum(PLAN_FEATURE_ID_LIST),
	}),
	z.strictObject({ kind: z.literal("flat-location-fixture") }),
	z.strictObject({ kind: z.literal("connect-forwarder") }),
	z.strictObject({ kind: z.literal("form-entry-sync-off") }),
	z.strictObject({ kind: z.literal("commtrack-off") }),
	z.strictObject({
		kind: z.literal("worker-level"),
		subject: organizationLevelCodeSchema,
	}),
]);

/** Withdraw one confirmation from the deployment on one target. */
export const withdrawDeploymentConfirmationSchema =
	deploymentTargetSchema.extend({
		confirmation: deploymentConfirmationKeySchema,
	});
export type WithdrawDeploymentConfirmationRequest = z.infer<
	typeof withdrawDeploymentConfirmationSchema
>;

/**
 * How many workers one provisioning call may ask for.
 *
 * Not a CommCare HQ limit: an account is made one request at a time and
 * the whole call is one person's deliberate act, so the ceiling is about
 * how many credentials it is reasonable to hand somebody on one screen.
 * An app with more personas than this provisions them in batches, which
 * is also how anybody would want to hand them out.
 */
export const MAX_WORKERS_PER_PROVISION_CALL = 50;

/**
 * How many levels one provisioning call may confirm: a bound on what one call
 * carries, since a call names a level only where a worker it makes stands at
 * one of its places.
 */
export const MAX_WORKER_LEVELS_PER_PROVISION_CALL = 100;

/**
 * One provisioning call, as the browser and MCP both state it.
 *
 * The username lives HERE rather than on the persona, because a persona
 * is a design actor and the same one can be provisioned on several
 * project spaces under a different name on each. Omitting it takes Nova's
 * suggestion from the persona's name; the surfaces show that suggestion
 * in an editable box rather than deciding silently.
 */
export const provisionWorkersSchema = z.strictObject({
	appId: deploymentAppIdSchema,
	server: deploymentServerSchema,
	domain: z.string().trim().min(1).max(255),
	workers: z
		.array(
			z.strictObject({
				personaUuid: z.string().min(1),
				username: z.string().trim().min(1).max(128).optional(),
			}),
		)
		.min(1)
		.max(MAX_WORKERS_PER_PROVISION_CALL)
		.readonly(),
	/**
	 * The personas whose username already belongs to an account Nova did
	 * not create, and which the caller is choosing to take over. Nothing
	 * is ever adopted without being named here.
	 */
	adoptPersonaUuids: z.array(z.string().min(1)).readonly().optional(),
	/**
	 * The codes of the levels a person confirmed take workers in this project
	 * space, after a refusal named them (`worker_levels_unconfirmed`). Only a
	 * level of places CommCare HQ manages for the app there is ever asked.
	 */
	confirmWorkerLevels: z
		.array(organizationLevelCodeSchema)
		.max(MAX_WORKER_LEVELS_PER_PROVISION_CALL)
		.readonly()
		.optional(),
});
export type ProvisionWorkersRequest = z.infer<typeof provisionWorkersSchema>;

/** Narrow an arbitrary string to a known CommCare server, or refuse. */
export function isDeploymentServer(value: string): value is CommCareServer {
	return (COMMCARE_SERVER_IDS as readonly string[]).includes(value);
}

/**
 * The server's short human label ("US", "India", "EU"), for surfaces that
 * must tell two same-named project spaces on different installations
 * apart. Re-exposed here because `lib/commcare` is import-restricted and
 * components reach deployment vocabulary through this package.
 */
export function deploymentServerLabel(server: CommCareServer): string {
	return COMMCARE_SERVERS[server].label;
}

/** What a publish recorded of where CommCare HQ keeps its case changes. */
export interface PublishPlacements {
	readonly recorded: number;
	readonly moved: number;
}
