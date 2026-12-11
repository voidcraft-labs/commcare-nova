import "server-only";
import { mapWithConcurrency } from "@/lib/utils/concurrency";
import {
	type CommCareApiError,
	type CommCareCredentials,
	HQ_MALFORMED_ANSWER,
	hqDomainPath,
	INVALID_DOMAIN_SLUG,
	isValidDomainSlug,
} from "./http";
import { giveBackHeld } from "./memoryMeter";
import {
	HQ_LIST_MOVED,
	type HqPastLimit,
	isHqObject,
	readHqCollection,
} from "./readCollection";
import { readHqJson } from "./readJson";

const validId = (id: unknown): id is string =>
	typeof id === "string" && /^[\w-]{1,128}$/.test(id);

export interface HqMobileLookupPrincipal {
	readonly userId: string;
	readonly username: string;
	readonly primaryLocationId: string | null;
}

function mobileIdentity(raw: unknown) {
	if (
		!isHqObject(raw) ||
		!validId(raw.id) ||
		typeof raw.username !== "string" ||
		!raw.username.includes("@") ||
		raw.username.length > 255
	)
		return null;
	return { userId: raw.id, username: raw.username };
}

function mobileRecord(raw: unknown): HqMobileLookupPrincipal | null {
	const identity = mobileIdentity(raw);
	if (!identity || !isHqObject(raw)) return null;
	const location = raw.primary_location;
	const primaryLocationId =
		location === null || location === "" ? null : location;
	if (primaryLocationId !== null && !validId(primaryLocationId)) return null;
	return { ...identity, primaryLocationId };
}

type MobileDirectory =
	| readonly HqMobileLookupPrincipal[]
	| HqPastLimit
	| CommCareApiError;

async function readCouchUserDirectory(
	creds: CommCareCredentials,
	root: string,
	cancel?: AbortSignal,
	authorizeSend?: () => Promise<void>,
) {
	return readHqCollection(creds, {
		label: "project space user identities",
		firstUrl: `${root}/domain_usernames/v1/?limit=1000`,
		maxRows: 300_000,
		maxPages: 300,
		maxBytes: 64 * 1024 * 1024,
		cancel,
		authorizePage: authorizeSend,
		deadline: "page",
		row(raw) {
			if (
				!isHqObject(raw) ||
				!validId(raw.user_id) ||
				typeof raw.user_name !== "string" ||
				!raw.user_name ||
				raw.user_name.length > 255
			)
				return null;
			return { userId: raw.user_id, name: raw.user_name };
		},
		identity: (row) => row.userId,
	});
}

async function readCurrentMobilePrincipal(
	creds: CommCareCredentials,
	root: string,
	member: Pick<HqMobileLookupPrincipal, "userId">,
	cancel?: AbortSignal,
	authorizeSend?: () => Promise<void>,
) {
	const body = await readHqJson(
		creds,
		`${root}/user/v1/${member.userId}/`,
		"selected mobile worker",
		{ cancel, authorizeSend, maxBytes: 128 * 1024 },
	);
	if ("success" in body) return body;
	try {
		const found = mobileRecord(body.data);
		return found?.userId === member.userId ? found : HQ_LIST_MOVED;
	} finally {
		giveBackHeld("text", body.bytes);
	}
}

async function readIndexedArchivedMobiles(
	creds: CommCareCredentials,
	root: string,
	cancel?: AbortSignal,
	authorizeSend?: () => Promise<void>,
) {
	return readHqCollection(creds, {
		label: "archived mobile worker identities",
		firstUrl: `${root}/user/v1/?limit=100&archived=true`,
		maxRows: 10_000,
		maxPages: 100,
		maxBytes: 32 * 1024 * 1024,
		cancel,
		authorizePage: authorizeSend,
		deadline: "page",
		row: mobileIdentity,
		identity: (row) => row.userId,
	});
}

async function readMobileBeyondSearchWindow(
	creds: CommCareCredentials,
	root: string,
	expected: number,
	needPlaces: boolean,
	cancel?: AbortSignal,
	authorizeSend?: () => Promise<void>,
): Promise<MobileDirectory> {
	// The Couch directory crosses the ES offset window. Intersect its scoped
	// IDs with exact-match slices of the same active user index that gives
	// the total. That independent total also catches dropped or unindexed IDs.
	const directory = await readCouchUserDirectory(
		creds,
		root,
		cancel,
		authorizeSend,
	);
	if ("success" in directory || "kind" in directory) return directory;
	try {
		const active: HqMobileLookupPrincipal[] = [];
		for (let offset = 0; offset < directory.rows.length; offset += 24) {
			const ids = new Set(
				directory.rows.slice(offset, offset + 24).map(({ userId }) => userId),
			);
			const q = `doc_type:CommCareUser AND _id:(${[...ids].map((id) => `"${id}"`).join(" OR ")})`;
			const query = new URLSearchParams([
				["limit", String(ids.size + 1)],
				["fields", "id"],
				["fields", "username"],
				["q", q],
			]);
			const chosen = await readHqCollection(creds, {
				label: "selected active mobile worker identities",
				firstUrl: `${root}/bulk-user/v1/?${query}`,
				maxRows: ids.size,
				maxPages: 1,
				maxBytes: 128 * 1024,
				cancel,
				authorizePage: authorizeSend,
				row: mobileIdentity,
				identity: (row) => row.userId,
			});
			if ("success" in chosen || "kind" in chosen) return chosen;
			try {
				for (const member of chosen.rows) {
					if (!ids.has(member.userId)) return HQ_MALFORMED_ANSWER;
					active.push({ ...member, primaryLocationId: null });
				}
			} finally {
				giveBackHeld("text", chosen.bytes);
			}
		}
		if (active.length !== expected) return HQ_LIST_MOVED;
		const detail = needPlaces
			? await mapWithConcurrency(active, 4, async (member) => {
					const found = await readCurrentMobilePrincipal(
						creds,
						root,
						member,
						cancel,
						authorizeSend,
					);
					return "success" in found || found.username === member.username
						? found
						: HQ_LIST_MOVED;
				})
			: active;
		const result: HqMobileLookupPrincipal[] = [];
		for (const member of detail) {
			if ("success" in member) return member;
			result.push(member);
		}
		return result.sort((a, b) => a.userId.localeCompare(b.userId));
	} finally {
		giveBackHeld("text", directory.bytes);
	}
}

/** The pinned Couch directory is ordered as active mobile, active web,
 * inactive mobile, then inactive web. An authenticated web member of this
 * project supplies a positive checkpoint inside the active web segment.
 * The indexed list can supply an unchanged identity or save a detail read,
 * but the Couch segment decides which workers need to be checked. */
export async function readHqMobileLookupPrincipals(
	creds: CommCareCredentials,
	domain: string,
	cancel?: AbortSignal,
	needPlaces = false,
	authorizeSend?: () => Promise<void>,
): Promise<MobileDirectory> {
	if (!isValidDomainSlug(domain)) return INVALID_DOMAIN_SLUG;
	const root = `${hqDomainPath(domain)}/api`;
	const directory = await readCouchUserDirectory(
		creds,
		root,
		cancel,
		authorizeSend,
	);
	if ("success" in directory || "kind" in directory) return directory;
	try {
		const actor = creds.username.toLowerCase();
		if (
			actor.includes("@") &&
			directory.rows.some(({ name }) => name === actor)
		) {
			// A direct Web member anchors the active mobile segment of the live
			// directory. The email required by HQ's User API is optional for
			// mobile workers. Use the roster's ID and name for verified restores.
			const firstWeb = directory.rows.findIndex(({ name }) =>
				name.includes("@"),
			);
			const prefix = directory.rows.slice(0, firstWeb);
			const active = await mapWithConcurrency(prefix, 4, async (entry) => {
				const username = `${entry.name}@${domain}.commcarehq.org`;
				if (!needPlaces)
					return { userId: entry.userId, username, primaryLocationId: null };
				const found = await readCurrentMobilePrincipal(
					creds,
					root,
					entry,
					cancel,
					authorizeSend,
				);
				return "success" in found || found.username === username
					? found
					: HQ_LIST_MOVED;
			});
			const result: HqMobileLookupPrincipal[] = [];
			for (const entry of active) {
				if ("success" in entry) return entry;
				result.push(entry);
			}
			return result;
		}
		// Enterprise administrators may have no direct project membership.
		// Reconcile both indexed worker cohorts against the live directory.
		const firstUrl = `${root}/user/v1/?limit=100`;
		// The backed search has a finite offset window. Past it this list alone
		// cannot establish absence. The caller must establish population completeness
		// before turning any verified individual restore into a general receipt.
		const result = await readHqCollection(creds, {
			label: "active mobile lookup audience",
			firstUrl,
			maxRows: 10_000,
			maxPages: 100,
			maxBytes: 32 * 1024 * 1024,
			cancel,
			authorizePage: authorizeSend,
			deadline: "page",
			row: mobileRecord,
			identity: (row) => row.userId,
		});
		if ("success" in result || ("kind" in result && result.by !== "rows"))
			return result;
		try {
			const active =
				"kind" in result
					? await readMobileBeyondSearchWindow(
							creds,
							root,
							result.totalCount,
							needPlaces,
							cancel,
							authorizeSend,
						)
					: result.rows;
			if ("success" in active || "kind" in active) return active;
			const archived = await readIndexedArchivedMobiles(
				creds,
				root,
				cancel,
				authorizeSend,
			);
			if ("success" in archived || "kind" in archived) return archived;
			try {
				const byId = new Map(
					directory.rows.map((entry, index) => [
						entry.userId,
						{ ...entry, index },
					]),
				);
				const activeById = new Map(
					active.map((entry) => [entry.userId, entry]),
				);
				const archivedById = new Map(
					archived.rows.map((entry) => [entry.userId, entry]),
				);
				const firstArchived = archived.rows.reduce(
					(first, { userId }) => Math.min(first, byId.get(userId)?.index ?? -1),
					directory.rows.length,
				);
				const identityMatches = (
					{ userId, name }: (typeof directory.rows)[number],
					row: HqMobileLookupPrincipal | { username: string },
				) =>
					byId.has(userId) &&
					row.username === `${name}@${domain}.commcarehq.org`;
				if (
					active.some((entry) => {
						const row = byId.get(entry.userId);
						return (
							!row || row.index >= firstArchived || !identityMatches(row, entry)
						);
					}) ||
					archived.rows.some((entry) => {
						const row = byId.get(entry.userId);
						return !row || !identityMatches(row, entry);
					}) ||
					directory.rows.some(
						(entry) =>
							!entry.name.includes("@") &&
							!activeById.has(entry.userId) &&
							!archivedById.has(entry.userId),
					)
				)
					return HQ_LIST_MOVED;
				return active;
			} finally {
				giveBackHeld("text", archived.bytes);
			}
		} finally {
			if (!("kind" in result)) giveBackHeld("text", result.bytes);
		}
	} finally {
		giveBackHeld("text", directory.bytes);
	}
}

export interface HqWebLookupPrincipal {
	readonly userId: string;
	readonly username: string;
}

/** Only the active web members who have permission to open the canonical app.
 * HQ's legacy ApplicationAccess group restriction exempts web members.
 * A first publication has no app-specific grants yet. */
export async function readHqWebLookupPrincipals(
	creds: CommCareCredentials,
	domain: string,
	appId: string | undefined,
	cancel?: AbortSignal,
) {
	if (!isValidDomainSlug(domain)) return INVALID_DOMAIN_SLUG;
	const result = await readHqCollection(creds, {
		label: "active Web Apps lookup audience",
		firstUrl: `${hqDomainPath(domain)}/api/web-user/v1/?limit=100`,
		maxRows: 10_000,
		maxPages: 100,
		maxBytes: 32 * 1024 * 1024,
		cancel,
		deadline: "page",
		row(raw): (HqWebLookupPrincipal & { usesApp: boolean }) | null {
			if (
				!isHqObject(raw) ||
				!validId(raw.id) ||
				typeof raw.username !== "string" ||
				!raw.username ||
				raw.username.length > 255 ||
				typeof raw.is_active_in_domain !== "boolean" ||
				typeof raw.is_admin !== "boolean" ||
				!isHqObject(raw.permissions)
			)
				return null;
			const { access_web_apps, web_apps_list } = raw.permissions;
			if (
				(access_web_apps !== undefined &&
					typeof access_web_apps !== "boolean") ||
				(web_apps_list !== undefined &&
					(!Array.isArray(web_apps_list) || !web_apps_list.every(validId)))
			)
				return null;
			return {
				userId: raw.id,
				username: raw.username,
				usesApp:
					raw.is_active_in_domain &&
					(raw.is_admin ||
						access_web_apps === true ||
						(appId !== undefined &&
							Array.isArray(web_apps_list) &&
							web_apps_list.includes(appId))),
			};
		},
		identity: (row) => row.userId,
	});
	if ("success" in result || "kind" in result) return result;
	try {
		const names = new Set(result.rows.map(({ username }) => username));
		if (names.size !== result.rows.length) return HQ_MALFORMED_ANSWER;
		return result.rows.flatMap(({ usesApp, userId, username }) =>
			usesApp ? [{ userId, username }] : [],
		);
	} finally {
		giveBackHeld("text", result.bytes);
	}
}
