import "server-only";

import { createHash } from "node:crypto";
import { z } from "zod";

import {
	type CommCareApiError,
	type CommCareCredentials,
	hqDomainPath,
} from "./http";
import { readLookupMobileRegistration } from "./lookupRestore";
import {
	type LookupOwnerKind,
	LookupWorkbookMismatch,
	lookupOwnerKinds,
	type ResolvedLookupPrincipal,
	type WorkbookRowOwners,
} from "./lookupWorkbook";
import { giveBackHeld } from "./memoryMeter";
import {
	isHqObject,
	readHqCollection,
	stageHqCollection,
} from "./readCollection";
import { readHqJson } from "./readJson";

/** Resolve only names on the submitted selected-table sheet. HQ's group API
 * has no name selector: the editor authorizes checking its directory explicitly.
 * Group memberships and unselected names never leave the response decoder.
 * A selected export uses exact location site codes (download.py::OwnerNames). */
export async function lookupWorkbookPrincipals(
	creds: CommCareCredentials,
	domain: string,
	rows: readonly WorkbookRowOwners[],
	cancel?: AbortSignal,
) {
	const names = {
		user: new Set<string>(),
		group: new Set<string>(),
		location: new Set<string>(),
	};
	for (const row of rows)
		for (const kind of lookupOwnerKinds)
			for (const name of row.owners[kind]) names[kind].add(name);
	return lookupNamedPrincipals(creds, domain, names, {
		cancel,
		verifyMobileRegistration: true,
	});
}

export type WorkbookDirectoryPrincipal = {
	id: string;
	name: string;
	revision: string | null;
};

function workbookDirectory(
	domain: string,
	kind: LookupOwnerKind,
	projectName: (name: string) => string,
	cancel?: AbortSignal,
) {
	const api = {
		user: "domain_usernames/v1",
		group: "group/v1",
		location: "location/v2",
	}[kind];
	const row = (raw: unknown): WorkbookDirectoryPrincipal | null => {
		if (!isHqObject(raw)) return null;
		const id =
			kind === "location"
				? raw.location_id
				: kind === "user"
					? raw.user_id
					: raw.id;
		const name =
			kind === "location"
				? raw.site_code
				: kind === "user"
					? raw.user_name
					: raw.name;
		if (
			typeof id !== "string" ||
			!id ||
			typeof name !== "string" ||
			(raw.domain !== undefined && raw.domain !== domain)
		)
			return null;
		return {
			id,
			name: projectName(name),
			revision:
				kind === "location" && typeof raw.last_modified === "string"
					? raw.last_modified
					: null,
		};
	};
	return {
		label: "lookup assignment directory",
		firstUrl: `${hqDomainPath(domain)}/api/${api}/?limit=${kind === "user" ? 1000 : 100}`,
		maxBytes: 8 * 1024 * 1024,
		maxRows: 50_000,
		maxPages: 500,
		cancel,
		row,
		identity: (row: WorkbookDirectoryPrincipal) => row.id,
	};
}

function pagedWorkbookDirectory(
	domain: string,
	kind: LookupOwnerKind,
	projectName: (name: string) => string,
	options: { cancel?: AbortSignal; authorizePage?: () => Promise<void> },
) {
	const spec = workbookDirectory(domain, kind, projectName, options.cancel);
	return {
		...spec,
		// Only the name-to-identity mapping is evidence from this directory.
		// Group membership, location hierarchy and worker access are checked
		// separately; a user's profile or an unrelated column need not match.
		digestRow: (raw: unknown) => JSON.stringify(spec.row(raw)),
		maxBytes: 64 * 1024 ** 3,
		maxPageBytes: 32 * 1024 ** 2,
		halvePageOnSizeRefusal: true,
		maxRows: 2_000_000,
		maxPages: 20_000,
		deadline: "page" as const,
		authorizePage: options.authorizePage,
		identity: ({ id }: WorkbookDirectoryPrincipal) =>
			createHash("sha256").update(id).digest("base64"),
	};
}

export const workbookOwnerDirectoryProofSchema = z.strictObject({
	user: z.uuid().nullable(),
	group: z.uuid().nullable(),
	location: z.uuid().nullable(),
});
export type WorkbookOwnerDirectoryProof = z.infer<
	typeof workbookOwnerDirectoryProofSchema
>;

/** In the authoritative Couch directory, HQ publishes raw names for mobile
 * workers and full email identities for web users. The workbook only assigns
 * to mobile workers, including archived users. */
function workbookOwnersInPage(
	kind: LookupOwnerKind,
	rows: readonly WorkbookDirectoryPrincipal[],
) {
	return kind === "user"
		? rows.filter(({ name }) => !name.includes("@"))
		: rows;
}

/** Start observing the actual exported names before the workbook is downloaded.
 * A reader may lack a directory permission. That matters only if the selected
 * workbook needs names from that directory. */
export async function captureWorkbookOwnerDirectories(
	creds: CommCareCredentials,
	domain: string,
	projectName: (name: string) => string,
	options: {
		snapshot: string;
		stage: (
			kind: LookupOwnerKind,
			rows: readonly WorkbookDirectoryPrincipal[],
		) => Promise<void>;
		cancel?: AbortSignal;
		authorizePage: () => Promise<void>;
	},
): Promise<WorkbookOwnerDirectoryProof> {
	const proof: WorkbookOwnerDirectoryProof = {
		user: null,
		group: null,
		location: null,
	};
	for (const kind of lookupOwnerKinds) {
		options.cancel?.throwIfAborted();
		const snapshot = await stageHqCollection(
			creds,
			pagedWorkbookDirectory(domain, kind, projectName, options),
			(rows) => options.stage(kind, workbookOwnersInPage(kind, rows)),
		);
		if ("digest" in snapshot) proof[kind] = options.snapshot;
	}
	return proof;
}

/** Bind selected names from a complete current directory, then verify only
 * those names against the review snapshot. Equal-valued rows can conceal
 * an owner rename even when the worker fixtures match. */
export async function resolvePagedWorkbookOwners(
	creds: CommCareCredentials,
	domain: string,
	options: {
		directories: WorkbookOwnerDirectoryProof;
		hasNames: (kind: LookupOwnerKind) => Promise<boolean>;
		bindNames: (
			kind: LookupOwnerKind,
			names: readonly WorkbookDirectoryPrincipal[],
		) => Promise<void>;
		matchesReview: (
			kind: LookupOwnerKind,
			snapshot: string,
		) => Promise<boolean>;
		projectName: (name: string) => string;
		cancel: AbortSignal;
		authorizePage: () => Promise<void>;
		onReadFailure?: (error: CommCareApiError) => void;
	},
) {
	for (const kind of lookupOwnerKinds) {
		if (!(await options.hasNames(kind))) continue;
		const before = options.directories[kind];
		if (before === null)
			throw new LookupWorkbookMismatch(
				"Nova couldn’t read the owner directory when this review opened. You can check your access in CommCare HQ and start a new review.",
			);
		const current = await stageHqCollection(
			creds,
			pagedWorkbookDirectory(domain, kind, options.projectName, options),
			(rows) => options.bindNames(kind, workbookOwnersInPage(kind, rows)),
		);
		if (!("digest" in current)) {
			if ("success" in current) options.onReadFailure?.(current);
			throw new LookupWorkbookMismatch(
				"Nova couldn’t recheck the owner directory in CommCare HQ. You can start a new review and download the table again.",
			);
		}
		if (!(await options.matchesReview(kind, before)))
			throw new LookupWorkbookMismatch(
				"Worker, group or place names changed during this workbook review. You can open a new review and download the table again.",
			);
	}
}

/** The group list uses Elasticsearch. Check the selected names at the
 * authoritative APIs. Worker names already came from the live Couch roster. */
export async function verifyWorkbookOwnerName(
	creds: CommCareCredentials,
	domain: string,
	kind: Exclude<LookupOwnerKind, "user">,
	principal: WorkbookDirectoryPrincipal,
	projectName: (name: string) => string,
	options: {
		cancel: AbortSignal;
		authorizePage: () => Promise<void>;
		onReadFailure?: (error: CommCareApiError) => void;
	},
) {
	if (!/^[a-zA-Z0-9_-]{1,128}$/.test(principal.id))
		throw new LookupWorkbookMismatch();
	const api = kind === "group" ? "group/v1" : "location/v2";
	const response = await readHqJson(
		creds,
		`${hqDomainPath(domain)}/api/${api}/${principal.id}/`,
		"selected lookup assignment owner",
		{
			cancel: options.cancel,
			authorizeSend: options.authorizePage,
			maxBytes: 32 * 1024 ** 2,
		},
	);
	if ("success" in response) {
		options.onReadFailure?.(response);
		throw new LookupWorkbookMismatch();
	}
	try {
		const raw = response.data;
		if (!isHqObject(raw)) throw new LookupWorkbookMismatch();
		const id = kind === "location" ? raw.location_id : raw.id;
		const name = kind === "location" ? raw.site_code : raw.name;
		if (
			id !== principal.id ||
			(kind === "location" &&
				(raw.last_modified ?? null) !== principal.revision) ||
			(raw.domain !== undefined && raw.domain !== domain) ||
			typeof name !== "string" ||
			projectName(name) !== principal.name
		)
			throw new LookupWorkbookMismatch(
				"An owner name in the workbook differs from its current name in CommCare HQ. You can open a new review and download the table again.",
			);
	} finally {
		giveBackHeld("text", response.bytes);
	}
}

async function selectedWorkbookUsers(
	creds: CommCareCredentials,
	domain: string,
	names: ReadonlySet<string>,
	verifyMobileRegistration: boolean,
	cancel = new AbortController().signal,
) {
	const candidates = new Map<string, string | null>();
	const directory = await stageHqCollection(
		creds,
		pagedWorkbookDirectory(domain, "user", (name) => name, { cancel }),
		async (rows) => {
			for (const { id, name } of workbookOwnersInPage("user", rows)) {
				if (!names.has(name)) continue;
				candidates.set(name, candidates.has(name) ? null : id);
			}
		},
	);
	if (!("digest" in directory)) throw new LookupWorkbookMismatch();
	const principals: ResolvedLookupPrincipal[] = [];
	for (const [name, id] of candidates) {
		if (id !== null && !verifyMobileRegistration) {
			principals.push({ kind: "user", name, id });
			continue;
		}
		const worker = await readLookupMobileRegistration(creds, domain, name, {
			binding: "selected-workbook-worker-name",
			cancel,
		});
		if (
			"success" in worker ||
			worker.name !== name ||
			(id !== null && worker.id !== id)
		)
			throw new LookupWorkbookMismatch();
		principals.push({ kind: "user", name, id: worker.id });
	}
	return principals;
}

export async function lookupNamedPrincipals(
	creds: CommCareCredentials,
	domain: string,
	namesByKind: Record<LookupOwnerKind, ReadonlySet<string>>,
	options: { cancel?: AbortSignal; verifyMobileRegistration?: boolean } = {},
) {
	const { cancel } = options;
	const principals: ResolvedLookupPrincipal[] = [];
	for (const kind of lookupOwnerKinds) {
		const names = namesByKind[kind];
		if (!names.size) continue;
		if (kind === "user") {
			for (const owner of await selectedWorkbookUsers(
				creds,
				domain,
				names,
				options.verifyMobileRegistration === true,
				cancel,
			))
				principals.push(owner);
			continue;
		}
		// Location and group responses are bounded and compared across passes. Keep
		// the stable identity for the paging check, and only the selected name.
		const list = await readHqCollection(
			creds,
			workbookDirectory(domain, kind, (name) => name, cancel),
		);
		if ("success" in list || "kind" in list) throw new LookupWorkbookMismatch();
		try {
			for (const row of list.rows)
				if (names.has(row.name))
					principals.push({ kind, id: row.id, name: row.name });
		} finally {
			giveBackHeld("text", list.bytes);
		}
	}
	return principals;
}
