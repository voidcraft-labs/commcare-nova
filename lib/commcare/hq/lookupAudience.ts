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

async function readMobileBeyondSearchWindow(
	creds: CommCareCredentials,
	root: string,
	expected: number,
	needPlaces: boolean,
	cancel?: AbortSignal,
): Promise<MobileDirectory> {
	// The Couch directory crosses the ES offset window. Intersect its scoped
	// IDs with exact-match slices of the same active user index that gives
	// the total. That independent total also catches dropped or unindexed IDs.
	const directory = await readHqCollection(creds, {
		label: "project space user identities",
		firstUrl: `${root}/domain_usernames/v1/?limit=1000`,
		maxRows: 300_000,
		maxPages: 300,
		maxBytes: 64 * 1024 * 1024,
		cancel,
		deadline: "page",
		row(raw) {
			return isHqObject(raw) && validId(raw.user_id) ? raw.user_id : null;
		},
		identity: (id) => id,
	});
	if ("success" in directory || "kind" in directory) return directory;
	try {
		const active: HqMobileLookupPrincipal[] = [];
		for (let offset = 0; offset < directory.rows.length; offset += 24) {
			const ids = new Set(directory.rows.slice(offset, offset + 24));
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
					const body = await readHqJson(
						creds,
						`${root}/user/v1/${member.userId}/`,
						"selected worker's primary place",
						{ cancel, maxBytes: 128 * 1024 },
					);
					if ("success" in body) return body;
					try {
						const found = mobileRecord(body.data);
						return found?.username === member.username &&
							found.userId === member.userId
							? found
							: HQ_LIST_MOVED;
					} finally {
						giveBackHeld("text", body.bytes);
					}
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

/** HQ's registered user list is the active mobile directory. Only retain
 * the facts needed to address a restore and resolve primary-place ancestry.
 * The selected groups resource supplies the live group membership instead of
 * this list's indexed membership snapshot. */
export async function readHqMobileLookupPrincipals(
	creds: CommCareCredentials,
	domain: string,
	cancel?: AbortSignal,
	needPlaces = false,
): Promise<MobileDirectory> {
	if (!isValidDomainSlug(domain)) return INVALID_DOMAIN_SLUG;
	const root = `${hqDomainPath(domain)}/api`;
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
		deadline: "page",
		row: mobileRecord,
		identity: (row) => row.userId,
	});
	if ("kind" in result && result.by === "rows")
		return readMobileBeyondSearchWindow(
			creds,
			root,
			result.totalCount,
			needPlaces,
			cancel,
		);
	if ("success" in result || "kind" in result) return result;
	try {
		const names = new Set(result.rows.map(({ username }) => username));
		return names.size === result.rows.length
			? result.rows
			: HQ_MALFORMED_ANSWER;
	} finally {
		giveBackHeld("text", result.bytes);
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
