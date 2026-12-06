import "server-only";

import type { Transaction } from "kysely";
import { roleAllowsApp } from "@/lib/auth/projectRoles";
import {
	appendSyntheticBatchInTransaction,
	loadAppInTransaction,
} from "@/lib/db/apps";
import { BlueprintCommitRejectedError } from "@/lib/db/commitGuard";
import { readLookupReferencingApps } from "@/lib/db/lookupReferenceEdges";
import { type AppDatabase, withAppTx } from "@/lib/db/pg";
import {
	hydratePersistedBlueprint,
	toPersistableDoc,
} from "@/lib/doc/fieldParent";
import { extractLookupReferenceTargets } from "@/lib/doc/lookupReferences";
import { type BlueprintDoc, searchInputOptions } from "@/lib/domain";
import { walkExpression } from "@/lib/domain/expression/walk";
import type { LookupOptionsSource } from "@/lib/domain/lookupCarriers";
import {
	type LookupColumnId,
	type LookupTableId,
	lookupTableIdSchema,
} from "@/lib/domain/lookupIds";
import { type LookupRead, lookupReadSchema } from "@/lib/domain/lookupRead";
import { expressionSlotValues } from "@/lib/domain/referenceSlots";
import { applyLookupAuthoringBatchInTransaction } from "@/lib/lookup/authoringBatch";
import {
	LOOKUP_MAX_CHANGE_BYTES,
	LOOKUP_MAX_COLUMNS,
	LOOKUP_MAX_TABLE_NAME_LENGTH,
	LOOKUP_MAX_TAG_LENGTH,
} from "@/lib/lookup/constants";
import { copyLookupTableRows } from "@/lib/lookup/copyTableRows";
import { LookupError } from "@/lib/lookup/errors";
import { lookupStorageRefusal } from "@/lib/lookup/generations/budget";
import { readLookupTableReviewSnapshot } from "@/lib/lookup/managed";
import { readTableMembers } from "@/lib/lookup/members";
import { getLookupManifest } from "@/lib/lookup/service";
import type {
	LookupAuthoringCreateTable,
	LookupReferencingAppSummary,
	LookupScope,
	LookupTableDefinition,
	LookupTableManifestEntry,
} from "@/lib/lookup/types";
import {
	authorizeLookupWriteInTransaction,
	LookupAuthorityError,
	type LookupWriteAuthority,
	lockLookupProjectState,
} from "@/lib/lookup/writerTransaction";
import {
	appsThatReadIt,
	MANAGEMENT_REVIEW_MOVED,
	REFRESH_NEEDS_EDITOR,
	SEPARATE_TABLE_ASSIGNED,
	SEPARATE_TABLE_INDEXES,
	SEPARATE_TABLE_NO_APPS,
	SEPARATE_TABLE_NO_READERS,
	SEPARATE_TABLE_NO_ROOM,
	SEPARATE_TABLE_OWNED,
	SEPARATE_TABLE_ROWS_UNAVAILABLE,
	SEPARATE_TABLE_TOO_LARGE,
	separateTableAppChanged,
	separateTableBody,
	separateTableTitle,
} from "@/lib/publish/managedData";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import { LOOKUP_TABLE_NOT_FOUND } from "./managedData";

/**
 * Create a separate table: a new Project table made from what a table holds
 * now, under its own name and export name, and the chosen apps that read the
 * old table rebound to the new one by identity, in one transaction.
 *
 * It is the answer for a table a destination cannot take as it stands
 * (Nova's copy of a table another project space manages, whose indexes
 * CommCare HQ never showed Nova, or a shared table a change cannot reach
 * safely while other apps read it): the new table is Nova's, authored in
 * full, so the next publish of the chosen apps sends it under its new
 * export name, and the old table, its rows, its origin and every other app
 * stay as they were. Two apps that shared the old table never gain
 * independent authority over it: the old one keeps its one origin and its
 * mappings, and the new one is a new resource with none.
 *
 * The confirmation binds the table's two revisions and the apps that read
 * it (`reviewDigest`). Under the Project state and the old table's row
 * `FOR UPDATE`, the write compares both again, creates the new table through
 * the shared authoring batch (`applyLookupAuthoringBatchInTransaction`) and
 * rewrites each chosen app's references through the guarded synthetic
 * writer (`appendSyntheticBatchInTransaction`), which locks the app at the
 * sequence it read, rechecks the member's edit, gates the rebound document
 * against the new table in this transaction and replaces its reference
 * edges. Any refusal leaves the Project's data and every app as they were.
 */

export interface SeparateTableReview {
	readonly title: string;
	readonly lines: readonly string[];
	/** The apps that read the table now, each of which the person may choose. */
	readonly apps: readonly LookupReferencingAppSummary[];
	/** A name and an export name the Project holds no table under. */
	readonly suggested: { readonly name: string; readonly tag: string };
	readonly reviewDigest: string;
}

export type SeparateTableOutcome =
	| {
			readonly ok: true;
			readonly table: LookupTableManifestEntry;
			/** The apps rebound to the new table. */
			readonly appIds: readonly string[];
	  }
	| {
			readonly ok: false;
			readonly reason:
				| "not-found"
				| "not-permitted"
				| "unsupported"
				| "invalid-input"
				| "review-moved"
				| "app-changed";
			readonly message: string;
	  };

type Refused = Extract<SeparateTableOutcome, { readonly ok: false }>;

function refused(reason: Refused["reason"], message: string): Refused {
	return { ok: false, reason, message };
}

/** The digest of what the confirmation showed: the table's revisions and its readers. */
function separateReviewDigest(snapshot: {
	readonly tableId: LookupTableId;
	readonly definitionRevision: string;
	readonly rowsRevision: string;
	readonly readerAppIds: readonly string[];
}): string {
	return canonicalJsonDigest({
		v: 1,
		action: "separate-table",
		tableId: snapshot.tableId,
		definitionRevision: snapshot.definitionRevision,
		rowsRevision: snapshot.rowsRevision,
		readerAppIds: [...snapshot.readerAppIds].sort(),
	});
}

/** The first name of the form `<base>_<n>` (or the base itself) `taken` holds none of, ignoring case. */
function vacant(
	base: string,
	taken: ReadonlySet<string>,
	join: string,
	maxLength: number,
) {
	for (let n = 2; ; n++) {
		const suffix = `${join}${n}`;
		const available = maxLength - suffix.length;
		let end = 0;
		for (const char of base) {
			if (end + char.length > available) break;
			end += char.length;
		}
		const candidate = base.slice(0, end) + suffix;
		if (!taken.has(candidate.toLowerCase())) return candidate;
	}
}

/**
 * What Create a separate table would do, writing nothing. Null where the
 * Project holds no such table. Source-owned assignments need a verified transfer
 * into Nova before this operation can copy them.
 */
export async function reviewSeparateTable(
	scope: LookupScope,
	tableIdInput: LookupTableId,
): Promise<
	{ readonly ok: true; readonly review: SeparateTableReview } | Refused
> {
	const parsed = lookupTableIdSchema.safeParse(tableIdInput);
	if (!parsed.success) return refused("not-found", LOOKUP_TABLE_NOT_FOUND);
	const snapshot = await readLookupTableReviewSnapshot(
		scope.projectId,
		parsed.data,
	);
	if (snapshot === null) return refused("not-found", LOOKUP_TABLE_NOT_FOUND);
	if (!roleAllowsApp(scope.role, "edit"))
		return refused("not-permitted", REFRESH_NEEDS_EDITOR);
	if (snapshot.readers.length === 0)
		return refused("unsupported", SEPARATE_TABLE_NO_READERS);
	const table = snapshot.definition;
	const unavailable = copyUnavailable(table);
	if (unavailable) return unavailable;
	const manifest = await getLookupManifest(scope);
	const tags = new Set(manifest.tables.map((one) => one.tag.toLowerCase()));
	const names = new Set(manifest.tables.map((one) => one.name.toLowerCase()));
	const lines = [separateTableBody(table.name)];
	if (table.columns.some((column) => column.index === "unobserved"))
		lines.push(SEPARATE_TABLE_INDEXES);
	lines.push(SEPARATE_TABLE_OWNED);
	const readers = appsThatReadIt(snapshot.readers);
	if (readers !== null) lines.push(readers);
	return {
		ok: true,
		review: {
			title: separateTableTitle(table.name),
			lines,
			apps: snapshot.readers,
			suggested: {
				name: vacant(table.name, names, " ", LOOKUP_MAX_TABLE_NAME_LENGTH),
				tag: vacant(table.tag, tags, "_", LOOKUP_MAX_TAG_LENGTH),
			},
			reviewDigest: separateReviewDigest(snapshot),
		},
	};
}

/** A protected source must have a usable inventory and known assignments
 * before it can supply rows for an independently managed table. */
function copyUnavailable(table: LookupTableDefinition): Refused | undefined {
	const source =
		table.hq?.managedBy === "commcare-hq" ? table.hq.source : undefined;
	if (source?.distribution === "assigned")
		return refused("unsupported", SEPARATE_TABLE_ASSIGNED);
	if (source?.inventory === "unavailable")
		return refused("unsupported", SEPARATE_TABLE_ROWS_UNAVAILABLE);
	if (source?.storage === "generation")
		return refused("unsupported", SEPARATE_TABLE_TOO_LARGE);
}

/** The new definition, keyed by the source identities. Its rows are copied in Postgres. */
function separateDraft(
	table: LookupTableDefinition,
	name: string,
	tag: string,
): LookupAuthoringCreateTable {
	return {
		key: table.id,
		name,
		tag,
		...(table.attributes?.length
			? {
					attributes: table.attributes.map(({ wireName, label }) => ({
						wireName,
						label,
					})),
				}
			: {}),
		columns: table.columns.map((column) => ({
			key: column.id,
			wireName: column.wireName,
			label: column.label,
			dataType: column.dataType,
			...(column.repeated ? { repeated: true as const } : {}),
			...(column.properties?.length
				? {
						properties: column.properties.map(({ wireName, label }) => ({
							wireName,
							label,
						})),
					}
				: {}),
			/* An index CommCare HQ never showed Nova is not authored as one: the
			 * confirmation said the new table indexes none. */
			...(column.index === "indexed" ? { indexed: true } : {}),
		})),
		rows: [],
	};
}

async function createSeparateDefinition(
	tx: Transaction<AppDatabase>,
	authority: LookupWriteAuthority,
	draft: LookupAuthoringCreateTable,
) {
	// Reserve room for the operation's envelope and column keys. An imported
	// definition can be wider than one authoring change, even without rows.
	const batches: LookupAuthoringCreateTable["columns"][] = [];
	let batch: LookupAuthoringCreateTable["columns"] = [];
	let bytes = 0;
	for (const column of draft.columns) {
		const size = Buffer.byteLength(JSON.stringify(column));
		if (
			batch.length &&
			(batch.length === LOOKUP_MAX_COLUMNS ||
				bytes + size > LOOKUP_MAX_CHANGE_BYTES / 2)
		) {
			batches.push(batch);
			batch = [];
			bytes = 0;
		}
		batch.push(column);
		bytes += size;
	}
	if (batch.length) batches.push(batch);
	const [first, ...rest] = batches;
	if (!first) throw new Error("The source table has no columns.");

	const initial = await applyLookupAuthoringBatchInTransaction(tx, authority, {
		createTables: [{ ...draft, columns: first }],
	});
	const [created] = initial.tables;
	if (!created?.revisions)
		throw new Error("The separate table's batch made no table.");
	const { tableId } = created;
	const columns = new Map<string, LookupColumnId>(
		created.columnIds.map(({ key, id }) => [key, id]),
	);
	let revision = created.revisions.tableRevision;
	for (const chunk of rest) {
		const receipt = await applyLookupAuthoringBatchInTransaction(
			tx,
			authority,
			{
				updateTables: [
					{
						tableId,
						expectedTableRevision: revision,
						columnOperations: chunk.map(({ key, ...column }) => ({
							kind: "add",
							key,
							column,
						})),
					},
				],
			},
		);
		const [updated] = receipt.tables;
		if (!updated?.revisions)
			throw new Error("The separate table's batch lost its new columns.");
		revision = updated.revisions.tableRevision;
		for (const { key, id } of updated.columnIds) columns.set(key, id);
	}
	return { tableId, columns };
}

/** Rebind the identities in the document's lookup carriers, leaving literal
 * text and unrelated objects alone even if they contain identical UUIDs. */
function rebindLookupReferences(
	doc: BlueprintDoc,
	oldTableId: LookupTableId,
	newTableId: LookupTableId,
	ids: ReadonlyMap<string, string>,
) {
	const replacement = (id: string) => ids.get(id) ?? id;
	const read = (value: LookupRead): LookupRead =>
		lookupReadSchema.parse(
			typeof value === "string"
				? replacement(value)
				: "attributeId" in value
					? { attributeId: replacement(value.attributeId) }
					: {
							...value,
							columnId: replacement(value.columnId),
							...(value.propertyId && {
								propertyId: replacement(value.propertyId),
							}),
							...(value.where && {
								where: {
									...value.where,
									propertyId: replacement(value.where.propertyId),
								},
							}),
						},
		);
	const rebindOptions = (source: LookupOptionsSource) => {
		if (source.tableId !== oldTableId) return;
		source.tableId = newTableId;
		source.valueColumnId = read(source.valueColumnId);
		source.labelColumnId = read(source.labelColumnId);
		if (source.sortColumnId) source.sortColumnId = read(source.sortColumnId);
	};
	for (const field of Object.values(doc.fields)) {
		if (
			(field.kind === "single_select" || field.kind === "multi_select") &&
			field.optionsSource.kind === "lookup"
		)
			rebindOptions(field.optionsSource);
	}
	for (const module of Object.values(doc.modules)) {
		for (const input of module.caseListConfig?.searchInputs ?? []) {
			if (
				"options" in input &&
				(input.options.kind === "restored-case-names" ||
					input.options.kind === "query") &&
				input.options.tableId === oldTableId
			)
				input.options.tableId = newTableId;
			const source = searchInputOptions(input);
			if (source) rebindOptions(source);
		}
	}
	for (const [entity, owners] of [
		["field", doc.fields],
		["form", doc.forms],
		["module", doc.modules],
	] as const) {
		for (const { uuid } of Object.values(owners)) {
			for (const { expression } of expressionSlotValues(doc, {
				entity,
				uuid,
			})) {
				walkExpression(expression, {
					visitExpression(node) {
						if (
							(node.kind !== "table-lookup" && node.kind !== "table-rows") ||
							node.tableId !== oldTableId
						)
							return;
						node.tableId = newTableId;
						if (node.kind === "table-lookup")
							node.resultColumnId = read(node.resultColumnId);
					},
					visitTerm(node) {
						if (node.kind !== "table-column" || node.tableId !== oldTableId)
							return;
						node.tableId = newTableId;
						node.columnId = read(node.columnId);
					},
				});
			}
		}
	}
}

/** The old ids of the table, its columns and its details to the new ones. */
async function idMap(
	tx: Transaction<AppDatabase>,
	projectId: string,
	table: LookupTableDefinition,
	newTableId: LookupTableId,
	columnIds: ReadonlyMap<string, string>,
): Promise<ReadonlyMap<string, string>> {
	const ids = new Map<string, string>([[table.id, newTableId], ...columnIds]);
	const members = await readTableMembers(tx, projectId, newTableId);
	const newAttributes = new Map(
		(members.get(null) ?? []).map((member) => [member.wireName, member.id]),
	);
	for (const member of table.attributes ?? []) {
		const id = newAttributes.get(member.wireName);
		if (id === undefined)
			throw new Error(
				`The separate table lost the row detail ${member.wireName} it was made with.`,
			);
		ids.set(member.id, id);
	}
	for (const column of table.columns) {
		const newColumnId = columnIds.get(column.id);
		const properties = new Map(
			(members.get(newColumnId as never) ?? []).map((member) => [
				member.wireName,
				member.id,
			]),
		);
		for (const member of column.properties ?? []) {
			const id = properties.get(member.wireName);
			if (id === undefined)
				throw new Error(
					`The separate table lost the value detail ${member.wireName} of a column it was made with.`,
				);
			ids.set(member.id, id);
		}
	}
	return ids;
}

class AppMovedError extends Error {
	constructor(readonly appName: string) {
		super(`The app ${appName} moved while a separate table was being made.`);
	}
}

export async function separateLookupTable(
	scope: LookupScope,
	tableIdInput: LookupTableId,
	input: {
		readonly name: string;
		readonly tag: string;
		readonly appIds: readonly string[];
		readonly reviewDigest: string;
	},
): Promise<SeparateTableOutcome> {
	const parsed = lookupTableIdSchema.safeParse(tableIdInput);
	if (!parsed.success) return refused("not-found", LOOKUP_TABLE_NOT_FOUND);
	const tableId = parsed.data;
	if (!roleAllowsApp(scope.role, "edit"))
		return refused("not-permitted", REFRESH_NEEDS_EDITOR);
	const appIds = [...new Set(input.appIds)].sort();
	if (appIds.length === 0)
		return refused("invalid-input", SEPARATE_TABLE_NO_APPS);
	const snapshot = await readLookupTableReviewSnapshot(
		scope.projectId,
		tableId,
	);
	if (snapshot === null) return refused("not-found", LOOKUP_TABLE_NOT_FOUND);
	if (
		separateReviewDigest(snapshot) !== input.reviewDigest ||
		appIds.some((appId) => !snapshot.readerAppIds.includes(appId))
	)
		return refused("review-moved", MANAGEMENT_REVIEW_MOVED);
	const table = snapshot.definition;
	const unavailable = copyUnavailable(table);
	if (unavailable) return unavailable;
	const names = new Map(
		snapshot.readers.map((app) => [app.appId, app.appName]),
	);
	try {
		const newTableId = await withAppTx(async (tx) => {
			const authority = await authorizeLookupWriteInTransaction(
				tx,
				scope,
				"edit",
			);
			await lockLookupProjectState(tx, authority);
			const held = await tx
				.selectFrom("lookup_tables")
				.select(["definition_revision", "rows_revision"])
				.where("project_id", "=", scope.projectId)
				.where("id", "=", tableId)
				.forUpdate()
				.executeTakeFirst();
			const readers = (
				await readLookupReferencingApps(tx, {
					projectId: scope.projectId,
					tableId,
				})
			)
				.map((app) => app.appId)
				.sort();
			if (
				held === undefined ||
				String(held.definition_revision) !== snapshot.definitionRevision ||
				String(held.rows_revision) !== snapshot.rowsRevision ||
				readers.join() !== snapshot.readerAppIds.join()
			)
				throw new LookupError("conflict", MANAGEMENT_REVIEW_MOVED);
			const created = await createSeparateDefinition(
				tx,
				authority,
				separateDraft(table, input.name, input.tag),
			);
			const ids = await idMap(
				tx,
				scope.projectId,
				table,
				created.tableId,
				created.columns,
			);
			await copyLookupTableRows(tx, authority, {
				source: table.id,
				destination: created.tableId,
				rowCount: snapshot.rowCount,
				assigned: table.workerAccess === "assigned",
				definitionIds: ids,
			});
			for (const appId of appIds) {
				const app = await loadAppInTransaction(tx, appId);
				if (app === null || app.project_id !== scope.projectId)
					throw new AppMovedError(names.get(appId) ?? appId);
				const candidate = hydratePersistedBlueprint(app.blueprint);
				rebindLookupReferences(candidate, table.id, created.tableId, ids);
				const left = extractLookupReferenceTargets(candidate);
				if (left.tableIds.includes(tableId))
					throw new Error(
						`The app ${appId} still names the old table after its references were rebound.`,
					);
				try {
					await appendSyntheticBatchInTransaction(tx, {
						appId,
						expectedBaseSeq: app.mutation_seq,
						targetDoc: toPersistableDoc(candidate),
						authority: { kind: "user", actorUserId: scope.actorId },
					});
				} catch (error) {
					if (error instanceof BlueprintCommitRejectedError)
						throw new AppMovedError(names.get(appId) ?? appId);
					throw error;
				}
			}
			return created.tableId;
		});
		const manifest = await getLookupManifest(scope);
		const entry = manifest.tables.find((one) => one.id === newTableId);
		if (entry === undefined)
			return refused("not-found", LOOKUP_TABLE_NOT_FOUND);
		return { ok: true, table: entry, appIds };
	} catch (error) {
		/* The Project's lookup storage would run past what it holds once the
		 * copy's rows land: Postgres's own ledger refuses the insert. */
		if (lookupStorageRefusal(error) !== null)
			return refused("unsupported", SEPARATE_TABLE_NO_ROOM);
		if (error instanceof AppMovedError)
			return refused("app-changed", separateTableAppChanged(error.appName));
		if (error instanceof LookupAuthorityError)
			return error.standing === "not-a-member"
				? refused("not-found", LOOKUP_TABLE_NOT_FOUND)
				: refused("not-permitted", REFRESH_NEEDS_EDITOR);
		if (error instanceof LookupError) {
			if (error.code === "conflict")
				return refused("review-moved", MANAGEMENT_REVIEW_MOVED);
			if (error.code === "invalid_input" || error.code === "tag_taken")
				return refused("invalid-input", error.message);
			if (error.code === "storage_limit")
				return refused("unsupported", SEPARATE_TABLE_TOO_LARGE);
		}
		throw error;
	}
}
