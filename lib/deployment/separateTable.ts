import "server-only";

import { sql, type Transaction } from "kysely";
import type { ProjectDataGrant } from "@/lib/auth/dataGrant";
import { roleAllowsApp } from "@/lib/auth/projectRoles";
import { COMMCARE_SERVERS, isCommCareServer } from "@/lib/commcare/servers";
import {
	appendSyntheticBatchInTransaction,
	loadAppInTransaction,
} from "@/lib/db/apps";
import { lockAppRow } from "@/lib/db/canonicalCommitKernel";
import { BlueprintCommitRejectedError } from "@/lib/db/commitGuard";
import { readLookupReferencingApps } from "@/lib/db/lookupReferenceEdges";
import { type AppDatabase, withAppTx } from "@/lib/db/pg";
import {
	hydratePersistedBlueprint,
	toPersistableDoc,
} from "@/lib/doc/fieldParent";
import { extractLookupReferenceTargets } from "@/lib/doc/lookupReferences";
import { type BlueprintDoc, searchInputOptions } from "@/lib/domain";
import type { Expression } from "@/lib/domain/expression/types";
import { walkExpression } from "@/lib/domain/expression/walk";
import { entrySelectionSettings } from "@/lib/domain/formEntryCases";
import { translationSourceFingerprintsEqual } from "@/lib/domain/localization";
import type { LookupOptionsSource } from "@/lib/domain/lookupCarriers";
import {
	type LookupColumnId,
	type LookupTableId,
	lookupColumnIdSchema,
	lookupTableIdSchema,
} from "@/lib/domain/lookupIds";
import { type LookupRead, lookupReadSchema } from "@/lib/domain/lookupRead";
import { expressionSlotValues } from "@/lib/domain/referenceSlots";
import { settledEditOf } from "@/lib/domain/settled";
import { translationUnitsById } from "@/lib/domain/translationUnits";
import {
	applyLookupAuthoringBatchInTransaction,
	createTable,
} from "@/lib/lookup/authoringBatch";
import {
	LOOKUP_MAX_CHANGE_BYTES,
	LOOKUP_MAX_COLUMNS,
	LOOKUP_MAX_TABLE_NAME_LENGTH,
	LOOKUP_MAX_TAG_LENGTH,
} from "@/lib/lookup/constants";
import { copyLookupTableRows } from "@/lib/lookup/copyTableRows";
import { readLookupDefinitionsInTransaction } from "@/lib/lookup/definitionSnapshot";
import { LookupError } from "@/lib/lookup/errors";
import { lookupStorageRefusal } from "@/lib/lookup/generations/budget";
import { copyInventoryRows } from "@/lib/lookup/generations/materialize";
import { readInventoryStatus } from "@/lib/lookup/generations/read";
import {
	type InventoryAccess,
	lockInventoryScope,
} from "@/lib/lookup/generations/scope";
import { readLookupTableReviewSnapshot } from "@/lib/lookup/managed";
import { insertLookupMembers, readTableMembers } from "@/lib/lookup/members";
import { lookupTableNameSchema, lookupTagSchema } from "@/lib/lookup/schema";
import { getLookupManifest } from "@/lib/lookup/service";
import {
	remapRetainedFixtureLayout,
	retainedFixtureLayout,
} from "@/lib/lookup/source";
import {
	installSourceAssignments,
	type SourceAssignments,
} from "@/lib/lookup/sourceAssignments";
import type {
	LookupAuthoringCreateTable,
	LookupReferencingAppSummary,
	LookupScope,
	LookupTableDefinition,
	LookupTableManifestEntry,
} from "@/lib/lookup/types";
import { stageInlineLookupWorkbook } from "@/lib/lookup/workbookUpload/store";
import {
	advanceLookupProjectRevision,
	authorizeLookupWriteInTransaction,
	LookupAuthorityError,
	type LookupWriteAuthority,
	lockLookupProjectState,
	notifyCommittedLookupMutation,
} from "@/lib/lookup/writerTransaction";
import {
	appsThatReadIt,
	HQ_WORKBOOK_DOWNLOAD_NOT_CONFIRMED,
	MANAGEMENT_REVIEW_MOVED,
	REFRESH_NEEDS_EDITOR,
	SEPARATE_TABLE_INDEXES,
	SEPARATE_TABLE_NO_APPS,
	SEPARATE_TABLE_NO_READERS,
	SEPARATE_TABLE_NO_ROOM,
	SEPARATE_TABLE_OWNED,
	SEPARATE_TABLE_ROWS_UNAVAILABLE,
	SEPARATE_TABLE_SOURCE_WORKBOOK,
	SEPARATE_TABLE_TOO_LARGE,
	separateTableAppChanged,
	separateTableBody,
	separateTableTitle,
} from "@/lib/publish/managedData";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import {
	assignedSourceReviewEvidence,
	beginSourceOwnershipReview,
	scopedSourceWorkbookUpload,
	withVerifiedSourceOwners,
} from "./assignedSourceTransfer";
import { LOOKUP_TABLE_NOT_FOUND } from "./managedData";
import { inspectSourceInventory } from "./managedInventory";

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
	readonly sourceWorkbookRequired: boolean;
	readonly sourceReviewToken?: string;
	readonly sourceWorkbookHref?: string;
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
function separateReviewDigest(
	snapshot: {
		readonly tableId: LookupTableId;
		readonly definitionRevision: string;
		readonly rowsRevision: string;
		readonly readerAppIds: readonly string[];
	},
	source: CopySource,
): string {
	return canonicalJsonDigest({
		v: 1,
		action: "separate-table",
		tableId: snapshot.tableId,
		definitionRevision: snapshot.definitionRevision,
		rowsRevision: snapshot.rowsRevision,
		readerAppIds: [...snapshot.readerAppIds].sort(),
		...(source.kind === "protected" && {
			sourceScope: source.verifiedScope,
			generation: source.generationId,
			assigned: source.assigned,
			captureAssignments: source.captureAssignments,
		}),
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
 * Project holds no such table. Source-owned assignments are verified from
 * the current selected-table workbook before the new table is written.
 */
export async function reviewSeparateTable(
	scope: LookupScope,
	tableIdInput: LookupTableId,
	grant?: ProjectDataGrant,
	preserveGlobalAssignments?: true,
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
	const source = await copySource(
		scope,
		table,
		grant,
		preserveGlobalAssignments,
	);
	if (!source.ok) return source;
	const manifest = await getLookupManifest(scope);
	const tags = new Set(manifest.tables.map((one) => one.tag.toLowerCase()));
	const names = new Set(manifest.tables.map((one) => one.name.toLowerCase()));
	const lines = [separateTableBody(table.name)];
	const sourceWorkbookRequired =
		source.kind === "protected" && source.captureAssignments;
	if (
		!sourceWorkbookRequired &&
		table.columns.some((column) => column.index === "unobserved")
	)
		lines.push(SEPARATE_TABLE_INDEXES);
	lines.push(SEPARATE_TABLE_OWNED);
	if (sourceWorkbookRequired) lines.push(SEPARATE_TABLE_SOURCE_WORKBOOK);
	const reviewDigest = separateReviewDigest(snapshot, source);
	let sourceReviewToken: string | undefined;
	if (source.kind === "protected" && source.captureAssignments) {
		try {
			sourceReviewToken = await beginSourceOwnershipReview(
				source.access,
				source.verifiedScope,
				reviewDigest,
				!source.assigned,
			);
		} catch (error) {
			if (error instanceof LookupError)
				return refused(
					error.code === "conflict" ? "review-moved" : "not-permitted",
					error.message,
				);
			throw error;
		}
	}
	const origin = table.hq;
	const sourceWorkbookHref =
		sourceWorkbookRequired && origin && isCommCareServer(origin.server)
			? `${COMMCARE_SERVERS[origin.server].baseUrl}/a/${encodeURIComponent(origin.domain)}/fixtures/edit_lookup_tables/`
			: undefined;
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
			reviewDigest,
			sourceWorkbookRequired,
			sourceReviewToken,
			sourceWorkbookHref,
		},
	};
}

type CopySource =
	| { readonly ok: true; readonly kind: "live-rows" }
	| {
			readonly ok: true;
			readonly kind: "protected";
			readonly access: InventoryAccess;
			readonly verifiedScope: string;
			readonly generationId: string | null;
			readonly assigned: boolean;
			readonly captureAssignments: boolean;
	  };

/** A protected source must have a usable inventory and a current grant
 * before it can supply rows for an independently managed table. */
async function copySource(
	scope: LookupScope,
	table: LookupTableDefinition,
	grant: ProjectDataGrant | undefined,
	preserveGlobalAssignments?: true,
): Promise<CopySource | Refused> {
	const source =
		table.hq?.managedBy === "commcare-hq" ? table.hq.source : undefined;
	const assigned = source?.distribution === "assigned";
	const captureAssignments =
		assigned ||
		(preserveGlobalAssignments === true &&
			table.hq?.managedBy === "commcare-hq");
	if (source?.inventory === "unavailable")
		return refused("unsupported", SEPARATE_TABLE_ROWS_UNAVAILABLE);
	const paged = source?.storage === "generation";
	if (!captureAssignments && !paged) return { ok: true, kind: "live-rows" };
	if (!grant)
		return refused(
			"not-permitted",
			"You can connect to the project space that manages this inventory to make a separate table.",
		);
	const access = { scope, tableId: table.id, grant };
	try {
		return await inspectSourceInventory(
			access,
			async (verifiedScope) => {
				const active = paged
					? (await readInventoryStatus(access, verifiedScope)).active
					: undefined;
				if (paged && !active)
					return refused("unsupported", SEPARATE_TABLE_ROWS_UNAVAILABLE);
				return {
					ok: true,
					kind: "protected",
					access,
					verifiedScope,
					generationId: active?.generationId ?? null,
					assigned,
					captureAssignments,
				};
			},
			!assigned,
		);
	} catch (error) {
		if (error instanceof LookupError && error.code === "not_found")
			return refused("not-permitted", error.message);
		if (error instanceof LookupError && error.code === "conflict")
			return refused("review-moved", error.message);
		throw error;
	}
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
	if (!draft.columns.length && !draft.attributes?.length) {
		const name = lookupTableNameSchema.safeParse(draft.name);
		const tag = lookupTagSchema.safeParse(draft.tag);
		if (!name.success || !tag.success)
			throw new LookupError(
				"invalid_input",
				"The separate table needs a valid name and export name.",
			);
		// A locked native table can contain rows without any named members.
		// This transfer only copies that reviewed definition.
		const {
			rows: [minted],
		} = await sql<{ id: string }>`SELECT uuidv7() AS id`.execute(tx);
		const tableId = lookupTableIdSchema.parse(minted.id);
		const revision = await advanceLookupProjectRevision(
			tx,
			authority.projectId,
		);
		await createTable(tx, authority, revision, draft, {
			tableId,
			columnIds: [],
		});
		await notifyCommittedLookupMutation(tx, authority.projectId, revision);
		return { tableId, columns: new Map<string, LookupColumnId>() };
	}

	// Reserve room for the operation's envelope and column keys. An imported
	// definition can be wider than one authoring change, even without rows.
	const batches: LookupAuthoringCreateTable["columns"][] = [];
	let batch: LookupAuthoringCreateTable["columns"] = [];
	let bytes = 0;
	for (const { properties: _properties, ...column } of draft.columns) {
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
	const [first = [], ...rest] = batches;
	const initialAttributes = first.length
		? []
		: (draft.attributes ?? []).slice(0, 1);

	const initial = await applyLookupAuthoringBatchInTransaction(tx, authority, {
		createTables: [{ ...draft, attributes: initialAttributes, columns: first }],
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
	// These details come from the locked, admitted source definition. The
	// interactive authoring request cap does not limit copies of that shape.
	await insertLookupMembers(
		tx,
		authority.projectId,
		tableId,
		null,
		(draft.attributes ?? []).slice(initialAttributes.length),
		undefined,
		initialAttributes.length,
	);
	for (const column of draft.columns) {
		if (!column.properties?.length) continue;
		const id = columns.get(column.key);
		if (!id)
			throw new Error(
				"The separate table lost a column before copying its details.",
			);
		await insertLookupMembers(
			tx,
			authority.projectId,
			tableId,
			id,
			column.properties,
		);
	}
	return { tableId, columns };
}

/** `doc` with the identities in its lookup carriers rebound, leaving literal
 * text and unrelated objects alone even if they contain identical UUIDs. */
function reboundLookupReferences(
	doc: BlueprintDoc,
	oldTableId: LookupTableId,
	newTableId: LookupTableId,
	ids: ReadonlyMap<string, string>,
): BlueprintDoc {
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
								propertyId:
									typeof value.propertyId === "string"
										? replacement(value.propertyId)
										: value.propertyId,
							}),
							...(value.where && {
								where: {
									...value.where,
									propertyId:
										typeof value.where.propertyId === "string"
											? replacement(value.where.propertyId)
											: value.where.propertyId,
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
	const rebindExpression = (expression: Expression) => {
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
				if (node.kind !== "table-column" || node.tableId !== oldTableId) return;
				node.tableId = newTableId;
				node.columnId = read(node.columnId);
			},
		});
	};
	const translations = Object.values(doc.localization?.translations ?? {});
	const before = translations.length ? translationUnitsById(doc) : undefined;
	const rebound = settledEditOf(doc, (draft) => {
		for (const field of Object.values(draft.fields)) {
			if (
				(field.kind === "single_select" || field.kind === "multi_select") &&
				field.optionsSource.kind === "lookup"
			)
				rebindOptions(field.optionsSource);
		}
		for (const module of Object.values(draft.modules)) {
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
		for (const form of Object.values(draft.forms)) {
			for (const { source } of entrySelectionSettings(form) ?? []) {
				if (source.kind === "table" && source.table === oldTableId) {
					source.table = newTableId;
					source.column = lookupColumnIdSchema.parse(
						replacement(source.column),
					);
				}
			}
		}
		for (const [entity, owners] of [
			["field", draft.fields],
			["form", draft.forms],
			["module", draft.modules],
		] as const) {
			for (const { uuid } of Object.values(owners))
				for (const { expression } of expressionSlotValues(draft, {
					entity,
					uuid,
				}))
					rebindExpression(expression);
		}
	});
	if (!before) return rebound;
	// The expression registry includes live independent translations. Update
	// saved shared expressions and fallbacks too, so a later review cannot
	// bring the original table back. Refresh only current source stamps.
	const after = translationUnitsById(rebound);
	return settledEditOf(rebound, (draft) => {
		for (const language of Object.values(
			draft.localization?.translations ?? {},
		)) {
			for (const [unitId, entry] of Object.entries(language)) {
				const oldSource = before.get(unitId)?.sourceFingerprint;
				const newSource = after.get(unitId)?.sourceFingerprint;
				for (const wording of [entry, entry.workerFallback]) {
					if (!wording) continue;
					if (typeof wording.value !== "string")
						for (const part of wording.value.parts)
							if (part.kind === "value") rebindExpression(part.expression);
					if (
						oldSource &&
						newSource &&
						oldSource !== newSource &&
						translationSourceFingerprintsEqual(
							oldSource,
							wording.sourceFingerprint,
						)
					)
						wording.sourceFingerprint = newSource;
				}
			}
		}
	});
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
		readonly sourceReviewToken?: string;
		readonly sourceWorkbookConfirmed?: true;
		readonly preserveGlobalAssignments?: true;
	},
	grant?: ProjectDataGrant,
	workbook?: Buffer | { uploadId: string },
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
	if (appIds.some((appId) => !snapshot.readerAppIds.includes(appId)))
		return refused("review-moved", MANAGEMENT_REVIEW_MOVED);
	const table = snapshot.definition;
	const source = await copySource(
		scope,
		table,
		grant,
		input.preserveGlobalAssignments,
	);
	if (!source.ok) return source;
	if (separateReviewDigest(snapshot, source) !== input.reviewDigest)
		return refused("review-moved", MANAGEMENT_REVIEW_MOVED);
	const names = new Map(
		snapshot.readers.map((app) => [app.appId, app.appName]),
	);
	const captureAssignments =
		source.kind === "protected" && source.captureAssignments;
	const assigned = source.kind === "protected" && source.assigned;
	if (captureAssignments && (!workbook || !input.sourceReviewToken))
		return refused("invalid-input", SEPARATE_TABLE_SOURCE_WORKBOOK);
	if (captureAssignments && input.sourceWorkbookConfirmed !== true)
		return refused("invalid-input", HQ_WORKBOOK_DOWNLOAD_NOT_CONFIRMED);
	try {
		const write = async (
			tx: Transaction<AppDatabase>,
			assignments?: SourceAssignments,
			indexedFields?: readonly string[],
			indexedDeclarations?: readonly number[],
		) => {
			const authority = await authorizeLookupWriteInTransaction(
				tx,
				scope,
				"edit",
			);
			/* The lookup lock order (lib/lookup/CLAUDE.md § Valid writes): a
			 * protected source's inventory scope locks the data grant before
			 * Project state, as the workbook path's transaction already holds
			 * them, so Project state is never held while the grant is asked. */
			const inventory =
				source.kind === "protected"
					? await lockInventoryScope(tx, source.access)
					: undefined;
			if (!inventory) await lockLookupProjectState(tx, authority);
			if (
				source.kind === "protected" &&
				(!inventory ||
					inventory.scopeDigest !== source.verifiedScope ||
					inventory.table.active_generation_id !== source.generationId)
			)
				throw new LookupError("conflict", MANAGEMENT_REVIEW_MOVED);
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
			const draft = separateDraft(table, input.name, input.tag);
			if (indexedFields) {
				const indexes = new Set(indexedFields);
				for (const column of draft.columns)
					column.indexed = indexes.has(column.wireName);
			}
			const created = await createSeparateDefinition(tx, authority, draft);
			const ids = await idMap(
				tx,
				scope.projectId,
				table,
				created.tableId,
				created.columns,
			);
			const fixtureLayout = retainedFixtureLayout(table, indexedDeclarations);
			if (fixtureLayout)
				await tx
					.updateTable("lookup_tables")
					.set({
						fixture_layout: JSON.stringify(
							remapRetainedFixtureLayout(fixtureLayout, ids),
						),
					})
					.where("project_id", "=", scope.projectId)
					.where("id", "=", created.tableId)
					.execute();

			if (inventory?.table.active_generation_id) {
				const [definition] = (
					await readLookupDefinitionsInTransaction(tx, scope.projectId, [
						created.tableId,
					])
				).definitions;
				if (!definition)
					throw new Error("The separate inventory has no definition.");
				const dataBytes = await copyInventoryRows(
					tx,
					{
						projectId: scope.projectId,
						tableId,
						generationId: inventory.table.active_generation_id,
					},
					created.tableId,
					scope.actorId,
					definition,
					snapshot.rowCount,
					assignments !== undefined,
				);
				await tx
					.updateTable("lookup_tables")
					.set({ data_bytes: dataBytes, row_count: snapshot.rowCount })
					.where("project_id", "=", scope.projectId)
					.where("id", "=", created.tableId)
					.execute();
			} else {
				await copyLookupTableRows(tx, authority, {
					source: table.id,
					destination: created.tableId,
					rowCount: snapshot.rowCount,
					assigned: table.workerAccess === "assigned" || assigned,
					bindSourceAssignments: assignments !== undefined,
					definitionIds: ids,
				});
			}
			if (assignments !== undefined) {
				await installSourceAssignments(
					tx,
					scope.projectId,
					created.tableId,
					assignments,
				);
				await tx
					.updateTable("lookup_rows")
					.set({ hq_row_id: null })
					.where("project_id", "=", scope.projectId)
					.where("table_id", "=", created.tableId)
					.execute();
				if (assigned && inventory?.table.active_generation_id)
					await tx
						.updateTable("lookup_tables")
						.set({ worker_access: "assigned" })
						.where("project_id", "=", scope.projectId)
						.where("id", "=", created.tableId)
						.execute();
			}
			for (const appId of appIds) {
				const app = await loadAppInTransaction(tx, appId);
				if (app === null || app.project_id !== scope.projectId)
					throw new AppMovedError(names.get(appId) ?? appId);
				const candidate = reboundLookupReferences(
					hydratePersistedBlueprint(app.blueprint),
					table.id,
					created.tableId,
					ids,
				);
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
		};
		/* The chosen apps' rows come first, in id order, before the member's
		 * authority, the data grant, Project state and the tables: an app-bound
		 * writer that reads or writes a lookup table holds its app row first,
		 * so a separation that asked for an app after Project state could wait
		 * on it in a cycle (lib/lookup/CLAUDE.md § Valid writes). */
		const lockApps = async (tx: Transaction<AppDatabase>) => {
			for (const appId of appIds) {
				const app = await lockAppRow(tx, appId);
				if (app === undefined || app.project_id !== scope.projectId)
					throw new AppMovedError(names.get(appId) ?? appId);
			}
		};
		let newTableId: LookupTableId;
		if (captureAssignments && workbook && input.sourceReviewToken) {
			const sourceReview = assignedSourceReviewEvidence(
				input.sourceReviewToken,
				input.reviewDigest,
			);
			const access = scopedSourceWorkbookUpload(
				source.access,
				"read",
				input.sourceReviewToken,
				input.reviewDigest,
			);
			const uploadId = Buffer.isBuffer(workbook)
				? await stageInlineLookupWorkbook(access, workbook)
				: workbook.uploadId;
			newTableId = await withVerifiedSourceOwners(
				source.access,
				"read",
				{ uploadId, access },
				(tx, evidence) => {
					if (evidence.locked.scopeDigest !== source.verifiedScope)
						throw new LookupError("conflict", MANAGEMENT_REVIEW_MOVED);
					return write(
						tx,
						evidence.assignments,
						evidence.receipt.indexedFields,
						evidence.receipt.indexedDeclarations,
					);
				},
				{
					review: sourceReview,
					...(!assigned && { expectedGlobal: true as const }),
					lockFirst: lockApps,
				},
			);
		} else
			newTableId = await withAppTx(async (tx) => {
				await lockApps(tx);
				return write(tx);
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
			if (error.code === "not_found")
				return refused("not-permitted", error.message);
			if (error.code === "conflict")
				return refused("review-moved", MANAGEMENT_REVIEW_MOVED);
			if (
				error.code === "invalid_input" ||
				error.code === "tag_taken" ||
				error.code === "managed_in_hq"
			)
				return refused("invalid-input", error.message);
			if (error.code === "storage_limit")
				return refused("unsupported", SEPARATE_TABLE_TOO_LARGE);
		}
		throw error;
	}
}
