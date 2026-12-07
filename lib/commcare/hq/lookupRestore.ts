import { nativeFixtureIndexName } from "../lookup/fixtureIndexName";
import "server-only";

import { createHash } from "node:crypto";
import { SaxesParser, type SaxesTagNS } from "saxes";
import { z } from "zod";
import { recordFromEntries } from "@/lib/domain/records";
import type { WorkerGroupRow } from "@/lib/domain/workerGroups";
import { RUNTIME_CAPABILITIES } from "@/lib/runtimeCapabilities";
import {
	canonicalJsonDigest,
	canonicalJsonText,
} from "@/lib/utils/canonicalJson";
import {
	HQ_LOOKUP_PROJECTION_BYTES,
	HQ_LOOKUP_RESTORE_WORK_BYTES,
	XML_DOCUMENT_MAX_DEPTH,
	XML_DOCUMENT_MAX_NAMESPACE_DECLARATIONS,
	XML_DOCUMENT_MAX_NODES,
} from "./bounds";
import { withHqRequestDeadline } from "./deadline";
import {
	baseUrl,
	type CommCareApiError,
	type CommCareCredentials,
	HQ_MALFORMED_ANSWER,
	type HqAnswer,
	hqDomainPath,
	hqPathOf,
	INVALID_DOMAIN_SLUG,
	isValidDomainSlug,
	sendHq,
	unansweredRead,
	warnAndReturnError,
} from "./http";
import type { HqLookupTable } from "./lookupTables";

const RESPONSE = "http://openrosa.org/http/response";
const SYNC = "http://commcarehq.org/sync";
const REGISTRATION = "http://openrosa.org/user/registration";
const FIXTURE_PREFIX = "item-list:";

const RESTORE_TOKEN = /^[\w-]{1,150}$/;

/** A row as this worker's phone receives it. It has no HQ row identity. */
export interface WorkerLookupRow {
	readonly attributes: Readonly<Record<string, string>>;
	readonly fields: readonly {
		name: string;
		text: string;
		properties: Readonly<Record<string, string>>;
	}[];
}

export interface LookupWorker {
	readonly username: string;
	/** Required for a known mobile worker. For a web user's own global restore the registration supplies it. */
	readonly userId?: string;
}

export interface LookupWorkerProjection {
	readonly sourceDigest: string;
	readonly workerId: string;
	readonly workerName: string;
	readonly principal: "web" | "commcare";
	readonly observedAt: string;
	readonly baseToken: string;
	readonly continuationToken: string;
	readonly read: "full" | "continuous-delta";
	readonly indexedFields: readonly string[];
	readonly indexedFieldSequence?: readonly string[];
	readonly rows: readonly WorkerLookupRow[];
}

export type LookupRestoreCursor = Pick<
	LookupWorkerProjection,
	"sourceDigest" | "workerId" | "baseToken" | "continuationToken"
>;

export const lookupRestoreCursorSchema = z.strictObject({
	sourceDigest: z.string().regex(/^[0-9a-f]{64}$/),
	workerId: z.string().min(1),
	baseToken: z.string().regex(/^[\w-]{1,150}$/),
	continuationToken: z.string().regex(/^[\w-]{1,150}$/),
});

class RestoreReadError extends Error {
	constructor(readonly kind: "malformed" | "too-large" = "malformed") {
		super("The selected worker fixture could not be verified.");
	}
}

function plainAttributes(tag: SaxesTagNS) {
	const pairs = Object.values(tag.attributes).filter(
		(attr) => attr.uri !== "http://www.w3.org/2000/xmlns/",
	);
	if (pairs.some((attr) => attr.uri !== "")) throw new RestoreReadError();
	return recordFromEntries(pairs.map((attr) => [attr.local, attr.value]));
}

export function cleanLookupFixtureField(name: string) {
	const escaped = name.replace(/[/\\<>\s]/gu, "_");
	return escaped.startsWith("xml") ? `_${escaped.slice(3)}` : escaped;
}

/** HQ writes the same physical values at every position where a field is
 * declared. Verify the entire order and recover the single stored list per
 * field so later fixture exports can apply that layout exactly once. */
export function collapseRepeatedLookupFields(
	layout: readonly string[],
	fields: WorkerLookupRow["fields"],
): WorkerLookupRow["fields"] | undefined {
	const multiplicity = new Map<string, number>();
	for (const name of layout)
		multiplicity.set(name, (multiplicity.get(name) ?? 0) + 1);
	const groups = new Map<string, WorkerLookupRow["fields"][number][]>();
	for (const field of fields) {
		if (!multiplicity.has(field.name)) return undefined;
		const group = groups.get(field.name) ?? [];
		group.push(field);
		groups.set(field.name, group);
	}
	const values = new Map<string, WorkerLookupRow["fields"]>();
	for (const [name, copies] of multiplicity) {
		const group = groups.get(name) ?? [];
		if (group.length % copies !== 0) return undefined;
		values.set(name, group.slice(0, group.length / copies));
	}
	let position = 0;
	for (const name of layout) {
		for (const expected of values.get(name) ?? []) {
			const actual = fields[position++];
			if (
				actual?.name !== expected.name ||
				actual.text !== expected.text ||
				(actual !== expected &&
					canonicalJsonText(actual.properties) !==
						canonicalJsonText(expected.properties))
			)
				return undefined;
		}
	}
	return position === fields.length ? [...values.values()].flat() : undefined;
}

function validIndexDeclarations(
	fields: readonly string[],
	indices: readonly string[],
) {
	const remaining = new Map<string, number>();
	for (const field of fields)
		remaining.set(field, (remaining.get(field) ?? 0) + 1);
	return indices.every((name) => {
		const count = remaining.get(name) ?? 0;
		if (!count) return false;
		remaining.set(name, count - 1);
		return true;
	});
}

interface RestoreFixtureTarget {
	readonly table: HqLookupTable | null;
	readonly observeRow?: (row: WorkerLookupRow) => void;
}

function restoreFixtureState(target: RestoreFixtureTarget) {
	const names = [...new Set(target.table?.fields ?? [])];
	const fieldNames = new Map(
		names.map((field, index) => [cleanLookupFixtureField(field), index]),
	);
	if (fieldNames.size !== names.length) throw new RestoreReadError();
	const repeatedLayout =
		names.length === target.table?.fields.length
			? undefined
			: target.table?.fields.map(cleanLookupFixtureField);
	return {
		...target,
		fieldNames,
		repeatedLayout,
		id: undefined as string | undefined,
		indexed: false,
		containerSeen: false,
		indexContainerSeen: false,
		schemaSeen: false,
		indices: [] as string[],
		rows: [] as WorkerLookupRow[],
		rowCount: 0,
	};
}

/** Project a streamed OpenRosaResponse onto the selected worker, tables and schemas.
 * Cases, passwords, unrelated fixtures and other registration data are never retained. */
function lookupRestoreReader(targets: readonly RestoreFixtureTarget[]) {
	const fixtures = new Map(
		targets.map((target) => [
			target.table ? FIXTURE_PREFIX + target.table.tag : "user-groups",
			restoreFixtureState(target),
		]),
	);
	if (fixtures.size !== targets.length) throw new RestoreReadError();
	let active: ReturnType<typeof restoreFixtureState> | undefined;
	const parser = new SaxesParser({
		xmlns: true,
		defaultXMLVersion: "1.0",
		forceXMLVersion: true,
	});
	let lastToken = 0;
	let tagAttributes = 0;
	const boundary = () => {
		if (parser.position - lastToken > HQ_LOOKUP_PROJECTION_BYTES)
			throw new RestoreReadError("too-large");
		lastToken = parser.position;
	};
	parser.on("opentagstart", () => {
		boundary();
		tagAttributes = 0;
	});
	parser.on("attribute", () => {
		boundary();
		if (++tagAttributes > XML_DOCUMENT_MAX_NODES)
			throw new RestoreReadError("too-large");
	});
	parser.on("comment", boundary);
	parser.on("processinginstruction", boundary);
	const names: string[] = [];
	const scopeDeclarations: number[] = [];
	let selectedNodes = 0,
		declarations = 0,
		selectedBytes = 0;
	let block:
		| "groups"
		| "fixture"
		| "schema"
		| "sync"
		| "registration"
		| "ignored" = "ignored";
	let registrationCount = 0,
		syncCount = 0,
		successSeen = false;
	const metadata = new Map<string, string>();
	let scalar: { key: string; depth: number; value: string } | undefined;
	let row:
		| {
				attributes: Record<string, string>;
				fields: {
					name: string;
					text: string;
					properties: Record<string, string>;
				}[];
		  }
		| undefined;
	const groups: WorkerGroupRow[] = [];
	let group:
		| {
				id: string;
				name?: string;
				details: { key: string; value: string }[];
				dataSeen: boolean;
		  }
		| undefined;
	let detailKey: string | undefined;

	function countBytes(text: string) {
		selectedBytes += Buffer.byteLength(text);
		if (selectedBytes > HQ_LOOKUP_PROJECTION_BYTES)
			throw new RestoreReadError("too-large");
	}
	let lastFieldIndex = -1;
	parser.on("doctype", () => {
		throw new RestoreReadError();
	});
	parser.on("xmldecl", (decl) => {
		boundary();
		if (decl.version !== "1.0") throw new RestoreReadError();
	});
	parser.on("opentag", (tag) => {
		boundary();
		names.push(tag.local);
		const depth = names.length;
		const attrs = Object.values(tag.attributes);
		const added = attrs.filter(
			(attr) => attr.uri === "http://www.w3.org/2000/xmlns/",
		).length;
		scopeDeclarations.push(added);
		declarations += added;
		if (block === "fixture" || block === "groups")
			selectedNodes += 1 + attrs.length;
		if (
			depth > XML_DOCUMENT_MAX_DEPTH ||
			selectedNodes > XML_DOCUMENT_MAX_NODES ||
			declarations > XML_DOCUMENT_MAX_NAMESPACE_DECLARATIONS
		)
			throw new RestoreReadError("too-large");
		if (scalar) throw new RestoreReadError();
		if (depth === 1) {
			if (tag.local !== "OpenRosaResponse" || tag.uri !== RESPONSE)
				throw new RestoreReadError();
		} else if (depth === 2) {
			const named = tag.attributes.id?.value;
			const fixture = named === undefined ? undefined : fixtures.get(named);
			if (tag.uri === SYNC && tag.local === "Sync") {
				if (++syncCount !== 1) throw new RestoreReadError();
				block = "sync";
			} else if (tag.uri === REGISTRATION && tag.local === "Registration") {
				if (++registrationCount !== 1) throw new RestoreReadError();
				block = "registration";
			} else if (
				tag.uri === RESPONSE &&
				tag.local === "message" &&
				tag.attributes.nature?.value === "ota_restore_success"
			) {
				successSeen = true;
			} else if (
				tag.uri === RESPONSE &&
				tag.local === "fixture" &&
				fixture !== undefined
			) {
				if (fixture.id !== undefined || !tag.attributes.user_id?.value)
					throw new RestoreReadError();
				fixture.id = tag.attributes.user_id.value;
				if (tag.attributes.indexed && tag.attributes.indexed.value !== "true")
					throw new RestoreReadError();
				fixture.indexed = tag.attributes.indexed?.value === "true";
				active = fixture;
				block = fixture.table ? "fixture" : "groups";
			} else if (
				tag.uri === RESPONSE &&
				tag.local === "schema" &&
				fixture !== undefined
			) {
				if (fixture.schemaSeen || fixture.id !== undefined || !fixture.table)
					throw new RestoreReadError();
				fixture.schemaSeen = true;
				active = fixture;
				block = "schema";
			}
		} else if (block === "groups" && active) {
			if (tag.uri !== RESPONSE) throw new RestoreReadError();
			const attributes = plainAttributes(tag),
				keys = Object.keys(attributes);
			countBytes(tag.name);
			for (const key of keys) countBytes(key + attributes[key]);
			if (
				depth === 3 &&
				tag.local === "groups" &&
				!keys.length &&
				!active.containerSeen
			)
				active.containerSeen = true;
			else if (
				depth === 4 &&
				tag.local === "group" &&
				active.containerSeen &&
				keys.length === 1 &&
				attributes.id
			)
				group = { id: attributes.id, details: [], dataSeen: false };
			else if (
				depth === 5 &&
				group &&
				tag.local === "name" &&
				!keys.length &&
				group.name === undefined &&
				!group.dataSeen
			)
				scalar = { key: "group-name", depth, value: "" };
			else if (
				depth === 5 &&
				group &&
				tag.local === "group_data" &&
				!keys.length &&
				group.name !== undefined &&
				!group.dataSeen
			)
				group.dataSeen = true;
			else if (
				depth === 6 &&
				group?.dataSeen &&
				names[depth - 2] === "group_data" &&
				tag.local === "data" &&
				keys.length === 1 &&
				Object.hasOwn(attributes, "key")
			) {
				detailKey = attributes.key;
				scalar = { key: "group-detail", depth, value: "" };
			} else throw new RestoreReadError();
		} else if (block === "fixture" && active?.table) {
			const { table, fieldNames } = active;
			if (tag.uri !== RESPONSE) throw new RestoreReadError();
			countBytes(tag.name);
			for (const attr of attrs) countBytes(attr.name + attr.value);
			if (
				depth === 3 &&
				tag.local === `${table.tag}_list` &&
				!active.containerSeen
			)
				active.containerSeen = true;
			else if (depth === 4 && tag.local === table.tag && active.containerSeen) {
				const attributes = plainAttributes(tag);
				if (
					Object.keys(attributes).length !==
						new Set(table.itemAttributes).size ||
					table.itemAttributes.some((name) => !Object.hasOwn(attributes, name))
				)
					throw new RestoreReadError();
				row = { attributes, fields: [] };
				lastFieldIndex = -1;
			} else if (depth === 5 && fieldNames.has(tag.local) && row) {
				const position = fieldNames.get(tag.local) ?? -1;
				if (!active.repeatedLayout && position < lastFieldIndex)
					throw new RestoreReadError();
				lastFieldIndex = position;
				row.fields.push({
					name: tag.local,
					text: "",
					properties: plainAttributes(tag),
				});
				scalar = { key: "field", depth, value: "" };
			} else throw new RestoreReadError();
		} else if (block === "schema" && active) {
			if (tag.uri !== RESPONSE) throw new RestoreReadError();
			if (depth === 3 && tag.local === "indices" && !active.indexContainerSeen)
				active.indexContainerSeen = true;
			else if (
				depth === 4 &&
				tag.local === "index" &&
				active.indexContainerSeen
			)
				scalar = { key: "index", depth, value: "" };
			else throw new RestoreReadError();
		} else if (
			block === "sync" &&
			tag.uri === SYNC &&
			depth === 3 &&
			tag.local === "restore_id"
		)
			scalar = { key: "token", depth, value: "" };
		else if (block === "registration" && tag.uri === REGISTRATION) {
			if (depth === 3 && (tag.local === "uuid" || tag.local === "username"))
				scalar = { key: tag.local, depth, value: "" };
			else if (
				depth === 4 &&
				names[2] === "user_data" &&
				tag.local === "data"
			) {
				const key = tag.attributes.key?.value;
				if (key === "commcare_project" || key === "commcare_user_type")
					scalar = { key, depth, value: "" };
			}
		}
	});
	const text = (value: string) => {
		boundary();
		if (scalar) {
			countBytes(value);
			scalar.value += value;
		} else if (
			(block === "groups" || block === "fixture" || block === "schema") &&
			value.trim() !== ""
		)
			throw new RestoreReadError();
	};
	parser.on("text", text);
	parser.on("cdata", text);
	parser.on("closetag", () => {
		boundary();
		const depth = names.length;
		if (scalar && scalar.depth === depth) {
			if (scalar.key === "group-name" && group) group.name = scalar.value;
			else if (
				scalar.key === "group-detail" &&
				group &&
				detailKey !== undefined
			) {
				group.details.push({ key: detailKey, value: scalar.value });
				detailKey = undefined;
			} else if (scalar.key === "field" && row)
				row.fields[row.fields.length - 1].text = scalar.value;
			else if (scalar.key === "index") {
				if (
					!active?.table ||
					active.indices.length >= active.table.fields.length
				)
					throw new RestoreReadError();
				active.indices.push(scalar.value);
			} else {
				if (metadata.has(scalar.key)) throw new RestoreReadError();
				metadata.set(scalar.key, scalar.value);
			}
			scalar = undefined;
		}
		if (block === "groups" && depth === 4 && group) {
			if (group.name === undefined) throw new RestoreReadError();
			groups.push({ id: group.id, name: group.name, details: group.details });
			group = undefined;
		}
		if (block === "fixture" && depth === 4 && row && active) {
			if (
				active.repeatedLayout &&
				!collapseRepeatedLookupFields(active.repeatedLayout, row.fields)
			)
				throw new RestoreReadError();
			active.rowCount++;
			if (active.observeRow) {
				active.observeRow(row);
				selectedBytes = 0;
				selectedNodes = 0;
			} else active.rows.push(row);
			row = undefined;
		}
		if (depth === 2) {
			block = "ignored";
			active = undefined;
		}
		names.pop();
		declarations -= scopeDeclarations.pop() ?? 0;
	});
	const decoder = new TextDecoder("utf-8", { fatal: true });
	return {
		chunk(bytes: Uint8Array) {
			for (let offset = 0; offset < bytes.length; offset += 128 * 1024) {
				parser.write(
					decoder.decode(bytes.subarray(offset, offset + 128 * 1024), {
						stream: true,
					}),
				);
				if (parser.position - lastToken > HQ_LOOKUP_PROJECTION_BYTES)
					throw new RestoreReadError("too-large");
			}
		},
		finish() {
			parser.write(decoder.decode()).close();
			const token = metadata.get("token"),
				workerId = metadata.get("uuid"),
				workerName = metadata.get("username");
			const domain = metadata.get("commcare_project"),
				principal = metadata.get("commcare_user_type");
			if (
				!successSeen ||
				!token ||
				!RESTORE_TOKEN.test(token) ||
				!workerId ||
				!workerName ||
				!domain ||
				(principal !== "web" && principal !== "commcare")
			)
				throw new RestoreReadError();
			for (const fixture of fixtures.values()) {
				if (
					fixture.id !== undefined &&
					(fixture.id !== workerId ||
						!fixture.containerSeen ||
						fixture.indexed !== fixture.schemaSeen)
				)
					throw new RestoreReadError();
				if (
					fixture.schemaSeen &&
					(!fixture.id ||
						!fixture.indexContainerSeen ||
						!fixture.indices.length ||
						!validIndexDeclarations(
							fixture.table?.fields ?? [],
							fixture.indices,
						))
				)
					throw new RestoreReadError();
			}
			return {
				token,
				workerId,
				workerName,
				domain,
				principal: principal as "web" | "commcare",
				fixtures,
				groups,
			};
		},
	};
}

/** The application stores verified checkpoints server-side. Ordinary worker actions
 * always request a full observation; an omitted fixture in a continuous delta can
 * recover historical state but cannot attest current assignments. */
let restoresInFlight = 0;

interface RestoreWorkBudget {
	readonly maxBytes: number;
	readonly deadlineMs: number;
}

async function readSelectedRestore(
	creds: CommCareCredentials,
	domain: string,
	targets: readonly RestoreFixtureTarget[],
	worker: LookupWorker,
	options: {
		cancel?: AbortSignal;
		previous?: LookupWorkerProjection;
		binding: string;
		work?: RestoreWorkBudget;
		authorizeSend?: () => Promise<void>;
	},
): Promise<
	| (Omit<LookupWorkerProjection, "rows" | "indexedFields"> & {
			groups: readonly WorkerGroupRow[];
			fixtures: ReadonlyMap<string, ReturnType<typeof restoreFixtureState>>;
			previous?: LookupWorkerProjection;
	  })
	| CommCareApiError
> {
	if (
		!isValidDomainSlug(domain) ||
		!worker.username.trim() ||
		worker.username.length > 255 ||
		!options.binding
	)
		return INVALID_DOMAIN_SLUG;
	const sourceDigest = canonicalJsonDigest([
		"lookup-worker-v1",
		options.binding,
		creds.server,
		domain,
		creds.username,
		targets.length === 1 ? targets[0].table : targets.map(({ table }) => table),
		worker,
	]);
	const previous =
		options.previous?.sourceDigest === sourceDigest
			? options.previous
			: undefined;
	const url = new URL(`${hqDomainPath(domain)}/phone/restore/`, baseUrl(creds));
	if (worker.username !== creds.username)
		url.searchParams.set("as", worker.username);
	url.searchParams.set("overwrite_cache", "true");
	if (previous) url.searchParams.set("since", previous.continuationToken);
	// Each decoder retains up to one complete selected worker projection.
	// Concurrent full restores must also fit the process memory allowance.
	if (restoresInFlight >= 2) return { success: false, status: 503 };
	restoresInFlight++;
	try {
		return await withHqRequestDeadline(
			async (signal) => {
				await options.authorizeSend?.();
				signal.throwIfAborted();
				let answer: HqAnswer;
				try {
					answer = await sendHq(creds, hqPathOf(url), {
						accept: "application/xml",
						noStore: true,
						signal,
					});
				} catch {
					return unansweredRead("selected lookup restore", signal);
				}
				if (!answer.ok) {
					return {
						...(await warnAndReturnError(
							"selected worker restore refused",
							answer,
						)),
						workerRestore: true as const,
					};
				}
				let parsed: ReturnType<
					ReturnType<typeof lookupRestoreReader>["finish"]
				>;
				try {
					const reader = lookupRestoreReader(targets);
					const result = await answer.consume(
						options.work?.maxBytes ?? HQ_LOOKUP_RESTORE_WORK_BYTES,
						reader.chunk,
						options.work ? "lookup-restore" : undefined,
					);
					if (result !== "read")
						return result === "too-long"
							? ({ success: false, status: 502, cause: "too-large" } as const)
							: unansweredRead("selected lookup restore", signal);
					parsed = reader.finish();
				} catch (error) {
					await answer.discard();
					if (signal.aborted)
						return unansweredRead("selected lookup restore", signal);
					return error instanceof RestoreReadError && error.kind === "too-large"
						? ({ success: false, status: 502, cause: "too-large" } as const)
						: HQ_MALFORMED_ANSWER;
				}
				const { token, workerId, workerName, principal, fixtures } = parsed;
				const expectedName =
					principal === "web" ? worker.username : worker.username.split("@")[0];
				if (
					parsed.domain !== domain ||
					workerName !== expectedName ||
					(worker.userId !== undefined && worker.userId !== workerId) ||
					(principal === "web" && creds.username !== worker.username)
				)
					return HQ_MALFORMED_ANSWER;
				for (const { table, indices, id, rowCount } of fixtures.values()) {
					if (
						(id === undefined && !previous) ||
						(principal === "web" && table && !table.isGlobal && rowCount > 0)
					)
						return HQ_MALFORMED_ANSWER;
					const invalid = indices.find((name) => !nativeFixtureIndexName(name));
					if (invalid !== undefined && table)
						return {
							...HQ_MALFORMED_ANSWER,
							invalidFixtureIndex: { table: table.tag, field: invalid },
						};
				}
				if (
					previous &&
					(previous.workerId !== workerId ||
						previous.continuationToken === token)
				)
					return HQ_MALFORMED_ANSWER;
				return {
					sourceDigest,
					workerId,
					workerName,
					principal,
					observedAt: new Date().toISOString(),
					baseToken: previous?.baseToken ?? token,
					continuationToken: token,
					read: previous ? ("continuous-delta" as const) : ("full" as const),
					groups: parsed.groups,
					fixtures,
					previous,
				};
			},
			options.work?.deadlineMs ?? 60_000,
			options.cancel,
		);
	} finally {
		restoresInFlight--;
	}
}

/** The native restore recognizes the canonical mobile login even when HQ's
 * untyped username roster contains a web account with the same short name. */
export async function readLookupMobileRegistration(
	creds: CommCareCredentials,
	domain: string,
	name: string,
	options: {
		binding: string;
		cancel: AbortSignal;
		authorizeSend?: () => Promise<void>;
	},
) {
	if (!name || name.includes("@")) return HQ_MALFORMED_ANSWER;
	const result = await readSelectedRestore(
		creds,
		domain,
		[],
		{ username: `${name}@${domain}.commcarehq.org` },
		{
			...options,
			work: {
				maxBytes: 64 * 1024 ** 3,
				deadlineMs: (RUNTIME_CAPABILITIES.cloudRunRequestSeconds - 30) * 1000,
			},
		},
	);
	if ("success" in result) return result;
	return result.principal === "commcare"
		? { id: result.workerId, name: result.workerName }
		: HQ_MALFORMED_ANSWER;
}

async function readRestore(
	creds: CommCareCredentials,
	domain: string,
	table: HqLookupTable | null,
	worker: LookupWorker,
	options: Parameters<typeof readSelectedRestore>[4],
	observeRow?: (row: WorkerLookupRow) => void,
): Promise<
	| (LookupWorkerProjection & { groups: readonly WorkerGroupRow[] })
	| CommCareApiError
> {
	const result = await readSelectedRestore(
		creds,
		domain,
		[{ table, observeRow }],
		worker,
		options,
	);
	if ("success" in result) return result;
	const { fixtures, previous, ...common } = result;
	const fixture = fixtures.get(
		table ? FIXTURE_PREFIX + table.tag : "user-groups",
	);
	return {
		...common,
		rows: fixture?.id ? fixture.rows : (previous?.rows ?? []),
		indexedFields: fixture?.id
			? [...new Set(fixture.indices)]
			: (previous?.indexedFields ?? []),
		indexedFieldSequence: fixture?.id
			? fixture.indices
			: previous?.indexedFieldSequence,
	};
}

/** Stable for a table and an authenticated restore principal across API-key
 * rotation. The decoder also binds the real credential username and HQ server. */
export function assignedLookupRevisionBinding(table: HqLookupTable): string {
	return canonicalJsonDigest([
		"assigned-lookup-publication-revision",
		table.id,
	]);
}

/** Observe native change presence without projecting any worker's data.
 * The authenticated web editor receives an empty fixture when an assigned
 * table has changed and no fixture when it hasn't. */
export function readAssignedLookupRevision(
	creds: CommCareCredentials,
	domain: string,
	table: HqLookupTable,
	options: LookupOwnershipRevisionOptions,
) {
	return table.isGlobal
		? Promise.resolve(HQ_MALFORMED_ANSWER)
		: readLookupOwnershipRevision(creds, domain, table, options);
}

type LookupOwnershipRevisionOptions = {
	readonly binding: string;
	readonly observeGlobalRow?: (row: WorkerLookupRow) => void;
	readonly since?: LookupRestoreCursor;
	readonly cancel?: AbortSignal;
	readonly work?: RestoreWorkBudget;
	readonly authorizeSend?: () => Promise<void>;
};

/** A full global fixture can be large. The restore parser verifies its framing
 * and record scope but keeps only index details and change presence here. */
export async function readLookupOwnershipRevision(
	creds: CommCareCredentials,
	domain: string,
	table: HqLookupTable,
	options: LookupOwnershipRevisionOptions,
) {
	const previous: LookupWorkerProjection | undefined = options.since && {
		...options.since,
		workerName: creds.username,
		principal: "web",
		observedAt: "",
		read: "full",
		indexedFields: [],
		rows: [],
	};
	const result = await readSelectedRestore(
		creds,
		domain,
		[
			{
				table,
				...(table.isGlobal && {
					observeRow: options.observeGlobalRow ?? (() => {}),
				}),
			},
			{ table: null },
		],
		{ username: creds.username },
		{
			binding: options.binding,
			cancel: options.cancel,
			previous,
			work: options.work,
			authorizeSend: options.authorizeSend,
		},
	);
	if ("success" in result) return result;
	if (
		result.principal !== "web" ||
		(options.since !== undefined && result.read !== "continuous-delta")
	)
		return HQ_MALFORMED_ANSWER;
	const fixture = result.fixtures.get(FIXTURE_PREFIX + table.tag);
	// HQ can suppress every fixture on a delta. Its user-groups provider
	// always emits a container when fixture generation ran, even for a web
	// editor with no groups.
	if (!fixture || result.fixtures.get("user-groups")?.id === undefined)
		return HQ_MALFORMED_ANSWER;
	const cursor: LookupRestoreCursor = {
		workerId: result.workerId,
		sourceDigest: result.sourceDigest,
		baseToken: result.baseToken,
		continuationToken: result.continuationToken,
	};
	return {
		cursor,
		changed: fixture.id !== undefined,
		observedAt: result.observedAt,
		indexedFields: [...new Set(fixture.indices)],
		indexedFieldSequence: fixture.indices,
	};
}

export function readLookupWorkerRestore(
	creds: CommCareCredentials,
	domain: string,
	table: HqLookupTable,
	worker: LookupWorker,
	options: {
		cancel?: AbortSignal;
		previous?: LookupWorkerProjection;
		binding: string;
	},
) {
	return readRestore(creds, domain, table, worker, options).then((result) => {
		if ("success" in result) return result;
		const { groups: _, ...lookup } = result;
		return lookup;
	});
}

/** Stage each selected row under a caller-owned resource budget. A caller
 * can use staged data only after the registration and entire fixture verify.
 * Consumer errors remain local and are returned only after authorization. */
export async function stageFullWorkerLookupRows(
	creds: CommCareCredentials,
	domain: string,
	table: HqLookupTable,
	worker: LookupWorker,
	options: {
		binding: string;
		cancel?: AbortSignal;
		work?: RestoreWorkBudget;
		authorizeSend?: () => Promise<void>;
	},
	stage: (row: WorkerLookupRow) => void,
) {
	let failed: { error: unknown } | undefined;
	const result = await readRestore(
		creds,
		domain,
		table,
		worker,
		options,
		(row) => {
			if (!failed) {
				try {
					stage(row);
				} catch (error) {
					failed = { error };
				}
			}
		},
	);
	if ("success" in result) return result;
	if (failed) throw failed.error;
	const { groups: _, rows: _rows, ...observation } = result;
	return observation;
}

/** Observe the selected tables and, when requested, the worker's groups in
 * the same native restore. No staged row is usable until its worker and all
 * requested fixtures have verified. */
export async function stageFullWorkerLookupTables(
	creds: CommCareCredentials,
	domain: string,
	worker: LookupWorker,
	tables: readonly {
		table: HqLookupTable;
		stage: (row: WorkerLookupRow) => void;
	}[],
	options: { binding: string; groups?: boolean; cancel?: AbortSignal },
) {
	let failed: { error: unknown } | undefined;
	const fixtures = tables.map(
		({ table, stage }): RestoreFixtureTarget => ({
			table,
			observeRow(row) {
				if (failed) return;
				try {
					stage(row);
				} catch (error) {
					failed = { error };
				}
			},
		}),
	);
	if (options.groups) fixtures.push({ table: null });
	if (fixtures.length === 0) return HQ_MALFORMED_ANSWER;
	const result = await readSelectedRestore(
		creds,
		domain,
		fixtures,
		worker,
		options,
	);
	if ("success" in result) return result;
	if (failed) throw failed.error;
	return {
		workerId: result.workerId,
		principal: result.principal,
		groups: result.groups,
		indexFieldsByTag: new Map(
			[...result.fixtures.values()].flatMap(({ table, indices }) =>
				table ? [[table.tag, [...new Set(indices)]] as const] : [],
			),
		),
	};
}

/** Ordered length-framed hashes of complete rows. Row counts alone cannot distinguish
 * drift, duplicate-visible rows or a projection that drops a repeated field. */
export function lookupDeviceWitness() {
	const hash = createHash("sha256");
	let count = 0;
	return {
		observe(row: WorkerLookupRow) {
			hash.update(canonicalJsonDigest(row));
			count++;
		},
		finish() {
			return { digest: hash.digest("hex"), count };
		},
	};
}

/** Only disclose the comparison evidence after the entire restore, selected fixture,
 * registration and credential have verified. Bound heap by one row during parsing. */
export async function readGlobalLookupRestoreWitness(
	creds: CommCareCredentials,
	domain: string,
	table: HqLookupTable,
	options: {
		binding: string;
		cancel?: AbortSignal;
		work?: RestoreWorkBudget;
		stageRow?: (row: WorkerLookupRow) => void;
	},
) {
	if (!table.isGlobal) return HQ_MALFORMED_ANSWER;
	const witness = lookupDeviceWitness();
	const result = await stageFullWorkerLookupRows(
		creds,
		domain,
		table,
		{ username: creds.username },
		options,
		(row) => {
			witness.observe(row);
			options.stageRow?.(row);
		},
	);
	if ("success" in result) return result;
	return {
		...witness.finish(),
		workerId: result.workerId,
		indexedFields: result.indexedFields,
		indexedFieldSequence: result.indexedFieldSequence ?? result.indexedFields,
	};
}

/** A full worker restore verifies identity and scope even for an empty groups
 * container. Missing fixtures and partial deltas cannot stand for no groups. */
export async function readWorkerGroupsRestore(
	creds: CommCareCredentials,
	domain: string,
	worker: LookupWorker,
	binding: string,
	cancel?: AbortSignal,
) {
	const result = await readRestore(creds, domain, null, worker, {
		binding,
		cancel,
	});
	if ("success" in result) return result;
	return {
		groups: result.groups,
		workerId: result.workerId,
		workerName: result.workerName,
		principal: result.principal,
		observedAt: result.observedAt,
	};
}
