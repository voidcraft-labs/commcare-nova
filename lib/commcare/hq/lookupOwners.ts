import "server-only";

import { createHash } from "node:crypto";

import { type CommCareCredentials, hqDomainPath } from "./http";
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
import { findHqMobileWorkers } from "./workers";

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
	return lookupNamedPrincipals(creds, domain, names, cancel);
}

async function selectedWorkbookUsers(
	creds: CommCareCredentials,
	domain: string,
	names: readonly string[],
	cancel?: AbortSignal,
) {
	cancel?.throwIfAborted();
	if (names.some((name) => !/^[\w.+-]{1,128}$/.test(name)))
		throw new LookupWorkbookMismatch();
	const full = new Map(
		names.map((name) => [`${name}@${domain}.commcarehq.org`, name]),
	);
	const response = await findHqMobileWorkers(creds, domain, [...full.keys()]);
	if ("success" in response) throw new LookupWorkbookMismatch();
	return response.flatMap((worker) => {
		const name = full.get(worker.username);
		return name ? [{ name, id: worker.userId }] : [];
	});
}

function lookupWorkbookDirectory(
	domain: string,
	kind: "group" | "location",
	projectName: (name: string) => string,
	cancel?: AbortSignal,
) {
	return {
		label: "lookup assignment directory",
		firstUrl:
			hqDomainPath(domain) +
			"/api/" +
			(kind === "group" ? "group/v1" : "location/v2") +
			"/?limit=100",
		maxBytes: 8 * 1024 * 1024,
		maxRows: 50_000,
		maxPages: 500,
		cancel,
		row(raw: unknown) {
			if (!isHqObject(raw)) return null;
			const id = kind === "group" ? raw.id : raw.location_id;
			const name = kind === "group" ? raw.name : raw.site_code;
			if (
				typeof id !== "string" ||
				!id ||
				typeof name !== "string" ||
				(raw.domain !== undefined && raw.domain !== domain)
			)
				return null;
			return { id, name: projectName(name) };
		},
		identity: (row: { id: string }) => row.id,
	};
}

/** Resolve the selected names in bounded slices. Group and place lists do not
 * have a name filter, so compare their ordered directory observations once
 * and let the receipt store match the submitted names by exact spelling. */
export async function resolvePagedWorkbookOwners(
	creds: CommCareCredentials,
	domain: string,
	options: {
		readNames: (
			kind: LookupOwnerKind,
			after?: string,
		) => Promise<readonly { name: string; cursor: string }[]>;
		bindNames: (
			kind: LookupOwnerKind,
			names: readonly { name: string; id: string }[],
		) => Promise<void>;
		projectName: (name: string) => string;
		cancel: AbortSignal;
		authorizePage: () => Promise<void>;
	},
) {
	for (const kind of lookupOwnerKinds) {
		let page = await options.readNames(kind);
		if (!page.length) continue;
		if (kind === "user") {
			while (page.length) {
				await options.authorizePage();
				await options.bindNames(
					kind,
					await selectedWorkbookUsers(
						creds,
						domain,
						page.map(({ name }) => name),
						options.cancel,
					),
				);
				page = await options.readNames(kind, page.at(-1)?.cursor);
			}
			continue;
		}
		const directory = await stageHqCollection(
			creds,
			{
				...lookupWorkbookDirectory(
					domain,
					kind,
					options.projectName,
					options.cancel,
				),
				// The native directory sends membership and metadata beside each
				// name. Keep only the selected names, one verified page at a time.
				maxBytes: 64 * 1024 ** 3,
				maxPageBytes: 32 * 1024 ** 2,
				halvePageOnSizeRefusal: true,
				maxRows: 2_000_000,
				maxPages: 20_000,
				deadline: "page",
				authorizePage: options.authorizePage,
				identity: ({ id }) => createHash("sha256").update(id).digest("base64"),
			},
			(rows) => options.bindNames(kind, rows),
		);
		if ("success" in directory || "kind" in directory)
			throw new LookupWorkbookMismatch();
	}
}

export async function lookupNamedPrincipals(
	creds: CommCareCredentials,
	domain: string,
	namesByKind: Record<LookupOwnerKind, ReadonlySet<string>>,
	cancel?: AbortSignal,
	projectName: (name: string) => string = (name) => name,
) {
	const principals: ResolvedLookupPrincipal[] = [];
	for (const kind of lookupOwnerKinds) {
		const names = namesByKind[kind];
		if (!names.size) continue;
		if (kind === "user") {
			const wanted = [...names];
			for (let i = 0; i < wanted.length; i += 100)
				for (const owner of await selectedWorkbookUsers(
					creds,
					domain,
					wanted.slice(i, i + 100),
					cancel,
				))
					principals.push({ kind, ...owner });
			continue;
		}
		// Location and group responses are bounded and compared across passes. Keep
		// the stable identity for the paging check, and only the selected name.
		const list = await readHqCollection(
			creds,
			lookupWorkbookDirectory(domain, kind, projectName, cancel),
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
