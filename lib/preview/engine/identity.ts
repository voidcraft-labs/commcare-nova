// lib/preview/engine/identity.ts
//
// ResolvedPreviewIdentity — the one identity contract every preview surface
// speaks: Search and Results session evaluation, form XPath `#user/*`, the
// SQL compiler's session bindings, and the acting user behind case writes
// all derive from a single resolved identity instead of ad-hoc projections.
//
// TWO IDS, AND THEY ARE NOT INTERCHANGEABLE. `actorUserId` is the signed-in
// Nova member: it is the ONLY thing that ever authorizes anything, and it
// is always a real account. `ownerId` is the CommCare worker the preview is
// acting AS: the value stamped on `owner_id` when the preview writes a case
// row, and the value `session/context/userid` resolves to. Previewing as
// yourself makes them the same string; previewing as a persona makes
// `ownerId` that persona's UUID while `actorUserId` stays you. Keying an
// authorization decision on `ownerId` would let an authored blueprint value
// choose whose data a request may read — `__tests__/identity.test.ts` pins
// that they cannot be conflated.
//
// Providers are the only constructors of the type. Server Actions resolve
// the identity at their own boundary and never accept one from the client;
// a persona is named by UUID and resolved against the COMMITTED blueprint,
// so a client can select an identity but never assert one.
//
// The identity carries TWO projections of the same worker, because the wire
// has two. `session` is `instance('commcaresession')/session/…`, built by
// `commcare-core .../SessionInstanceBuilder.java::addMetadata` +
// `::addUserProperties` from the restore's registration block. `usercase` is
// the `commcare-user` case that `#user/<prop>` reads, built independently by
// `commcare-hq .../callcenter/sync_usercase.py::_get_user_case_fields`. They
// share the authored user data and differ in their built-in keys, so
// collapsing them would make one of the two lie.

import {
	assignedLocationUuids,
	asUuid,
	BUILT_IN_USER_PROPERTIES,
	COMMCARE_MOBILE_WORKER_USER_TYPE,
	COMMCARE_STANDARD_USER_TYPE,
	declaredUsercaseSlots,
	mergeOwnRecords,
	type Persona,
	personaUserData,
	recordFromEntries,
	splitWorkerName,
	type UserCollections,
	type UsercaseWorker,
	type Uuid,
	usercaseRecord,
	usercaseValuesBySlug,
	userPropertiesOf,
} from "@/lib/domain";
import type { SessionContextField } from "@/lib/domain/expression";
import { type PreviewPlatformRules, previewPlatformRules } from "../platform";
import type { DayNumberEpoch } from "../xpath/coreDays";
import { type PreviewDevice, previewDeviceContext } from "./previewDevice";

/**
 * The session slices a preview expression can read on the device: the
 * closed-namespace context fields and the open-namespace user-data map.
 *
 * User-data keys are ABSENT when the worker has no value — never coerced
 * to an empty string — preserving the wire's absent-node comparison split.
 * Each evaluation layer applies its own documented blank fallback where
 * the device would read an absent node as blank.
 */
export interface PreviewSearchSessionValues {
	/** Client hydration has not resolved a worker. This is not a blank worker. */
	readonly identityPending?: true;
	readonly context: Readonly<Partial<Record<SessionContextField, string>>>;
	readonly user: Readonly<Record<string, string>>;
	/** Stable custom-property identity → current worker-data wire slug. */
	readonly userPropertySlugs: Readonly<Record<string, string>>;
	/** The device's platform's day-number epoch (`lib/preview/platform.ts`,
	 * `dayNumberEpoch`), which every evaluation context built over these
	 * values sets. The device supplies it through `previewSessionValues`; an
	 * identity's own session never carries it. */
	readonly dayNumberEpoch?: DayNumberEpoch;
	readonly hiddenSearchField?: PreviewPlatformRules["hiddenSearchField"];
	readonly searchFieldChecks?: boolean;
	readonly searchAnswerSource?: PreviewPlatformRules["searchAnswerSource"];
	readonly keepsSearchAnswersAfterQuery?: boolean;
	readonly searchAddressPicker?: boolean;
	readonly fixtureIteration?: PreviewPlatformRules["fixtureIteration"];
	/** The worker's record as the identity holds it
	 * (`ResolvedPreviewIdentity.usercase`), which a list's worker-record read
	 * answers from where the store holds no row for the worker, as a form's
	 * does (`previewWorkerPropertyBinding`). `previewSessionValues` supplies
	 * it; an identity's own session never carries it. */
	readonly usercase?: Readonly<Record<string, string>>;
}

/** Narrow user shape shared by Better Auth's client and server session. */
export interface PreviewSessionUser {
	readonly id: string;
	readonly name?: string | null;
	readonly email?: string | null;
}

/**
 * One resolved identity for the whole preview runtime.
 *
 * `actorUserId` authorizes; `ownerId` owns. `session` and `usercase` are
 * the two wire projections of the same worker. `personaUuid` is present
 * only while previewing as a named persona, and exists so surfaces can say
 * whose session they are showing.
 */
export interface ResolvedPreviewIdentity {
	readonly actorUserId: string;
	readonly ownerId: string;
	readonly session: PreviewSearchSessionValues;
	readonly usercase: Readonly<Record<string, string>>;
	/** The selected Preview restore has no profile-managed worker record. */
	readonly withoutWorkerProfileRecords?: true;
	readonly personaUuid?: string;
}

/**
 * The projection with no worker: device context only, no user values. This
 * is NOT an identity, and its empty user data is not a worker who holds no
 * keys: see {@link awaitsPreviewIdentity}.
 */
const ANONYMOUS_SESSION_VALUES: PreviewSearchSessionValues = {
	identityPending: true,
	context: {},
	user: {},
	userPropertySlugs: {},
};

/**
 * Whether the session is still waiting for its worker: the signed-in
 * member's session has not resolved, so the session is not yet the worker's.
 * Nothing reads a worker key against it, because a device refuses a read of a
 * key its worker lacks and this session lacks every key: a read would show
 * that refusal for a worker whose device holds the key. Every screen that
 * reads the session waits instead, as a menu's display condition does
 * (`displayConditionEvaluation.ts`), the form engine holds its entry
 * (`EngineController.setPreviewIdentityPending`), and the Search screen and a
 * form's search answers wait with the rest of their world
 * (`useSearchCsqlRuntime.ts::searchWorld`).
 */
export function awaitsPreviewIdentity(
	session: Pick<PreviewSearchSessionValues, "identityPending">,
): boolean {
	return session.identityPending === true;
}

/**
 * The framework keys CommCare injects into `session/user/data` AFTER the
 * authored data, so they win every collision
 * (`users/models.py::CouchUser.get_user_session_data`).
 *
 * Only the ones Nova can honestly know are emitted. `commcare_project` is
 * the HQ domain, so it appears exactly when a deployment has put this app
 * on one project space and stays ABSENT otherwise — including when two
 * project spaces hold it, where picking one would be a guess. Inventing a
 * slug to make a condition pass is exactly the dishonesty the preview
 * contract forbids. First name, last name, and phone number are
 * different: HQ writes all three keys unconditionally, so Preview preserves
 * their present-empty shape when Nova has no value. The location keys are absent while
 * nobody is assigned anywhere, which is what HQ does too:
 * `get_user_session_data` writes all three or none.
 *
 * `commcare_profile` IS emitted, empty — not by this function but by
 * `UserData.to_dict`, which always includes the slot
 * (`user_data.py::UserData._provided_by_system`). Nova deliberately does
 * not use profiles, so empty is the true value rather than a missing one.
 *
 * `user_type` is emitted too, and it is the one key the RESTORE does not
 * decide. HQ sends it only for a practice user, but the client seeds it:
 * every `commcare-core .../User.java` constructor calls
 * `setUserType(STANDARD)` — a plain `properties.put` — and
 * `UserXmlParser::parse` builds the User before applying any `<data key>`.
 * So the device always has it, `"standard"` for an ordinary worker, and
 * leaving it absent here would make a condition on it fire on a device and
 * not in Preview.
 */
function frameworkSessionKeys(
	displayName: string,
	projectSpace: string | null,
): Record<string, string> {
	const { first, last } = splitWorkerName(displayName);
	return {
		commcare_first_name: first,
		commcare_last_name: last,
		commcare_phone_number: "",
		commcare_user_type: COMMCARE_MOBILE_WORKER_USER_TYPE,
		commcare_profile: "",
		user_type: COMMCARE_STANDARD_USER_TYPE,
		...(projectSpace === null ? {} : { commcare_project: projectSpace }),
	};
}

/**
 * Build both wire projections for one worker.
 *
 * The layering is CommCare's: declared slots blank, authored values over
 * them, framework keys last so they win every collision — the exact order
 * `get_user_session_data` writes in.
 */
function projections(
	worker: UsercaseWorker,
	authored: Record<string, string>,
	doc: UserCollections,
	projectSpace: string | null,
): Pick<ResolvedPreviewIdentity, "session" | "usercase"> {
	const declared = declaredUsercaseSlots(doc);
	const values = usercaseValuesBySlug(authored, doc);
	return {
		session: {
			context: {
				userid: worker.id,
				username: worker.username,
			},
			user: mergeOwnRecords(
				declared,
				values,
				frameworkSessionKeys(worker.personName, projectSpace),
			),
			userPropertySlugs: recordFromEntries(
				Object.values(userPropertiesOf(doc)).map(
					(property) => [property.uuid, property.slug] as const,
				),
			),
		},
		// The SAME derivation the materializer writes into the stored row, not a
		// parallel one. `#user/` resolves from `casedb` on the wire, so the row
		// is the truth; a projection computed separately here would answer
		// differently the moment a worker's case had been saved once.
		usercase: usercaseRecord(worker, authored, doc, projectSpace),
	};
}

/**
 * Preview as the signed-in member. The member is both the actor and the
 * worker, so their own case rows are the ones the preview reads and
 * writes and owner-scoped expressions behave truthfully.
 *
 * Refuses (returns `null`) without a persisted user id — the seam every
 * provider shares, so nothing downstream ever handles an unpersisted
 * actor. A member carries no authored user data: they are a Nova account,
 * not a worker the app defines, so every declared property reads as the
 * blank a worker without a value would have.
 */
export function previewAsMe(
	user: PreviewSessionUser | null | undefined,
	doc: UserCollections = {},
	projectSpace: string | null = null,
): ResolvedPreviewIdentity | null {
	if (user === null || user === undefined) return null;
	if (user.id.trim() === "") return null;

	const email = user.email?.trim() ?? "";
	const name = user.name?.trim() ?? "";

	return {
		actorUserId: user.id,
		ownerId: user.id,
		...projections(
			{
				id: user.id,
				username: email || name || user.id,
				personName: name || email || user.id,
				email,
				// A member is a Nova account rather than a worker the app
				// assigns, so they are assigned nowhere — which is a real answer
				// and the same one the restore scope gives them.
				locationIds: [],
			},
			{},
			doc,
			projectSpace,
		),
	};
}

/**
 * Preview as a named persona: the signed-in member still authorizes, but
 * the app runs as that persona.
 *
 * The persona's UUID is its CommCare identity — cases the preview creates
 * are owned by it, and `session/context/userid` resolves to it — so a
 * case list filtered to the current user shows that persona's caseload
 * rather than the member's. Its user data is the role's defaults with the
 * persona's own overrides on top.
 *
 * Refuses without a persisted actor for the same reason `previewAsMe`
 * does: a persona never authorizes anything on its own.
 */
export function previewAsPersona(
	user: PreviewSessionUser | null | undefined,
	persona: Persona,
	doc: UserCollections,
	projectSpace: string | null = null,
): ResolvedPreviewIdentity | null {
	if (user === null || user === undefined) return null;
	if (user.id.trim() === "") return null;

	const locationIds = assignedLocationUuids(persona.locations);
	const projected = projections(
		{
			id: persona.uuid,
			username: persona.name,
			personName: persona.name,
			email: "",
			locationIds,
		},
		personaUserData(persona, doc),
		doc,
		projectSpace,
	);
	const primary = locationIds[0];
	const locationSession: Record<string, string> =
		primary === undefined
			? {}
			: {
					commcare_location_id: primary,
					commcare_location_ids: locationIds.join(" "),
					commcare_primary_case_sharing_id: primary,
				};
	return {
		actorUserId: user.id,
		ownerId: persona.uuid,
		personaUuid: persona.uuid,
		session: {
			...projected.session,
			user: mergeOwnRecords(projected.session.user, locationSession),
		},
		// No location overlay here: the assignment is one of the worker's facts,
		// so `usercaseBuiltInValues` writes those three keys and the stored row
		// carries the same values. An overlay would put them on the projection
		// and not on the row, and `#user/commcare_location_id` would answer one
		// way in Preview and another on a device.
		usercase: projected.usercase,
	};
}

/**
 * Project an identity — or its absence — and the device it runs on into the
 * session vocabulary expression evaluation reads. The identity supplies the
 * worker's values (`userid`, `username`, the user data); the device supplies
 * the runtime's (`deviceid`, `appversion`, `drift`, `window_width`,
 * `applanguage`, `previewDevice.ts::previewDeviceContext`) and its
 * platform's day-number epoch. `null` yields the anonymous projection, which
 * carries the device's values only.
 */
export function previewSessionValues(
	identity: ResolvedPreviewIdentity | null,
	device: PreviewDevice,
): PreviewSearchSessionValues {
	const base = identity?.session ?? ANONYMOUS_SESSION_VALUES;
	const rules = previewPlatformRules(device.platform);
	return {
		...base,
		context: { ...base.context, ...previewDeviceContext(device) },
		dayNumberEpoch: rules.dayNumberEpoch,
		fixtureIteration: rules.fixtureIteration,
		hiddenSearchField: rules.hiddenSearchField,
		searchFieldChecks: rules.searchFieldChecks,
		searchAnswerSource: rules.searchAnswerSource,
		keepsSearchAnswersAfterQuery: rules.keepsSearchAnswersAfterQuery,
		searchAddressPicker: rules.searchAddressPicker,
		...(identity === null ? {} : { usercase: identity.usercase }),
	};
}

/** Project the serializable identity record into emitter/compiler bindings. */
export function previewUserPropertySlugMap(
	session: PreviewSearchSessionValues,
): ReadonlyMap<Uuid, string> {
	return new Map(
		Object.entries(session.userPropertySlugs).map(([uuid, slug]) => [
			asUuid(uuid),
			slug,
		]),
	);
}

/**
 * The built-in properties Nova cannot honestly supply while the app has
 * only been previewed — the ones an authoring surface should label rather
 * than let an author write a condition against and watch it never fire.
 */
export const UNAVAILABLE_BUILT_IN_USER_PROPERTIES =
	BUILT_IN_USER_PROPERTIES.filter(
		(property) =>
			property.availability !== "derived" &&
			property.availability !== "constant",
	).map((property) => property.slug);

export function withoutWorkerProfileRecords(
	identity: ResolvedPreviewIdentity,
): ResolvedPreviewIdentity {
	return { ...identity, usercase: {}, withoutWorkerProfileRecords: true };
}

/**
 * Material equality over the resolved identity — used to distinguish a
 * re-derived-but-identical identity (a session refetch minting new object
 * references) from a real identity change that must rebuild evaluation
 * state.
 */
export function samePreviewIdentity(
	a: ResolvedPreviewIdentity | null,
	b: ResolvedPreviewIdentity | null,
): boolean {
	if (a === null || b === null) return a === b;
	return (
		a.actorUserId === b.actorUserId &&
		a.ownerId === b.ownerId &&
		a.personaUuid === b.personaUuid &&
		a.withoutWorkerProfileRecords === b.withoutWorkerProfileRecords &&
		sameStringRecord(a.session.context, b.session.context) &&
		sameStringRecord(a.session.user, b.session.user) &&
		sameStringRecord(
			a.session.userPropertySlugs,
			b.session.userPropertySlugs,
		) &&
		sameStringRecord(a.usercase, b.usercase)
	);
}

/**
 * What Preview is selected to run as: the resolved identity (`null` while
 * the member's session has not resolved), or a selected persona the
 * document no longer holds, which must never run as anyone.
 */
export type SelectedPreviewIdentityState =
	| {
			readonly kind: "ready";
			readonly identity: ResolvedPreviewIdentity | null;
	  }
	| { readonly kind: "persona-unavailable"; readonly personaUuid: string };

/**
 * The selection to hand on once `next` is derived: the one already `held`
 * while `next` names the same worker ({@link samePreviewIdentity}) or the
 * same missing persona, else `next`. A session refetch mints a new user
 * object and so a new identity object for the same worker; keeping the held
 * one means every consumer that keys a reset, an effect or a cache on the
 * selection by reference (the refusal backstop's reset keys, the engine
 * provider's install) changes exactly when the worker does.
 */
export function heldSelectedPreviewIdentityState(
	held: SelectedPreviewIdentityState,
	next: SelectedPreviewIdentityState,
): SelectedPreviewIdentityState {
	if (held.kind === "ready" && next.kind === "ready")
		return samePreviewIdentity(held.identity, next.identity) ? held : next;
	if (
		held.kind === "persona-unavailable" &&
		next.kind === "persona-unavailable"
	)
		return held.personaUuid === next.personaUuid ? held : next;
	return next;
}

function sameStringRecord(
	a: Readonly<Record<string, string | undefined>>,
	b: Readonly<Record<string, string | undefined>>,
): boolean {
	const aKeys = Object.keys(a);
	const bKeys = Object.keys(b);
	return (
		aKeys.length === bKeys.length && aKeys.every((key) => a[key] === b[key])
	);
}
