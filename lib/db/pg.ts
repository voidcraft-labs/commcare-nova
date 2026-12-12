import type {
	RetainedSource,
	SourceProvenance,
} from "@/lib/chat/retainedSource";
import type { SelectedSourceDocument } from "@/lib/chat/selectedSources";
// Kysely typing + handle for the app-state tables (`apps`,
// `blueprint_entities`, `app_changes`, `events`, `threads`,
// `run_summaries`, `presence`, `user_settings`, the two monthly ledgers, media
// assets, and Project-scoped lookup data) — the storage layer behind every
// `lib/db` module. DDL lives in `lib/case-store/migrations/`; these types and
// their owning migration must move in lockstep.
//
// Runs on the SHARED case-store pool (one pool per instance — the connection
// budget in `lib/case-store/postgres/connection.ts`), the same pattern as
// `lib/auth/db.ts`. The pool's lifecycle is owned by the connection layer;
// this module never ends it.
//
// `withAppTx` is the one transaction entry point: every multi-statement
// read-modify-write in `lib/db` runs through it so deadlock/serialization
// retries are uniform. Lock ordering discipline: a transaction that touches an
// app row and any other row (credit months, entities, the stream) locks the
// APP ROW FIRST (`SELECT … FOR UPDATE`), so app-scoped transactions serialize
// per app and can't deadlock across tables.

import {
	type ColumnType,
	type Generated,
	type IsolationLevel,
	type JSONColumnType,
	Kysely,
	PostgresDialect,
	type PostgresPool,
	sql,
	type Transaction,
} from "kysely";
import { getCaseStorePool } from "@/lib/case-store/postgres/connection";
import type { InputRound } from "@/lib/chat/inputRound";
import type { EntityRowKind } from "@/lib/db/blueprintRows";
import type { Mutation } from "@/lib/doc/types";
import type {
	AppLocalization,
	AppSettings,
	CaseType,
	ConnectRole,
	MediaAssetId,
	Uuid,
} from "@/lib/domain";
import type {
	LookupColumnId,
	LookupMemberId,
	LookupRowId,
	LookupTableId,
} from "@/lib/domain/lookupIds";
import { log } from "@/lib/logger";
import type { Location } from "@/lib/routing/types";
import { delay } from "@/lib/utils/delay";

/** Server-set timestamp: read as `Date`, write as `Date`/ISO, omit when defaulted. */
type Timestamp = ColumnType<Date, Date | string | undefined, Date | string>;
/** `bigint` counters read through the shared nonnegative safe-integer boundary. */
type BigIntColumn = ColumnType<string | number, number, number>;
/** Integer counter with a database default, optional only on INSERT. */
type DefaultedNumberColumn = ColumnType<number, number | undefined, number>;
/** Lookup revisions stay exact decimal strings on every application boundary. */
type LookupRevisionColumn = ColumnType<string, string, string>;
/** Exact lookup revision with a database default, so INSERT may omit it. */
type DefaultedLookupRevisionColumn = ColumnType<
	string,
	string | undefined,
	string
>;
/** Server-defaulted branded UUIDv7 identity: optional on INSERT, immutable on UPDATE. */
type DefaultedUuidV7Column<Identity extends string> = ColumnType<
	Identity,
	Identity | undefined,
	never
>;

export interface AppsTable {
	id: string;
	owner: string;
	project_id: string;
	app_name: string;
	app_name_lower: string;
	connect_roles: ColumnType<
		ConnectRole[] | null,
		ConnectRole[] | undefined,
		ConnectRole[]
	>;
	case_types: JSONColumnType<CaseType[] | null, string | null, string | null>;
	localization: JSONColumnType<
		AppLocalization | null,
		string | null,
		string | null
	>;
	/** The document's `appSettings` root. Nullable only in its DDL: every row
	 * holds an object, and a NULL fails the document's strict parse. */
	app_settings: JSONColumnType<
		AppSettings | null,
		string | null,
		string | null
	>;
	logo: MediaAssetId | null;
	module_count: number;
	form_count: number;
	mutation_seq: BigIntColumn;
	status: string;
	awaiting_input: boolean;
	error_type: string | null;
	deleted_at: ColumnType<
		Date | null,
		Date | string | null,
		Date | string | null
	>;
	recoverable_until: ColumnType<
		Date | null,
		Date | string | null,
		Date | string | null
	>;
	run_id: string | null;
	res_period: string | null;
	res_reserved: number | null;
	res_settled: boolean | null;
	res_user_id: string | null;
	res_run_id: string | null;
	lock_run_id: string | null;
	lock_actor_user_id: string | null;
	lock_expire_at: ColumnType<
		Date | null,
		Date | string | null,
		Date | string | null
	>;
	/** Server-minted generation of the current (or most recently reaped) holder.
	 * Concrete on every nonce-capable holder; null marks legacy/corrupt state. */
	run_holder_nonce: ColumnType<
		string | null,
		string | null | undefined,
		string | null
	>;
	created_at: Timestamp;
	updated_at: Timestamp;
}

export interface BlueprintEntitiesTable {
	app_id: string;
	uuid: Uuid;
	/** The kind union lives on `EntityRowKind` in `lib/db/blueprintRows.ts`
	 *  beside the decompose/assemble pair, and the SQL `CHECK` constraint
	 *  mirrors it. */
	kind: EntityRowKind;
	parent_uuid: Uuid | null;
	/** Index within the owning membership array at write time. Nested rows use
	 *  their parent's array; Blueprint-root and flat rows use their root array.
	 *  The array is the sequence, so every ordered kind — including the three
	 *  flat user collections — stores a real ordinal. */
	ordinal: number;
	// The entity record verbatim (a `Module` / `Form` / `Field` / `UserProperty`
	// / `UserType` / `Persona`); typed loosely here because every kind shares
	// one table — the assembler Zod-parses the assembled doc at the boundary,
	// not per row.
	data: JSONColumnType<Record<string, unknown>>;
}

export interface AppChangesTable {
	app_id: string;
	seq: BigIntColumn;
	batch_id: string;
	run_id: string | null;
	actor_id: string;
	kind: string;
	mutations: JSONColumnType<Mutation[]>;
	from_project_id: string | null;
	to_project_id: string | null;
	ts: Timestamp;
}

/** Immutable canonical snapshot establishing one explicit app-change fold
 * horizon. Runtime may read these rows but only a schema migration inserts
 * them; database triggers reject update/delete. */
export interface AppChangeFoldBaselinesTable {
	app_id: string;
	seq: BigIntColumn;
	project_id: string;
	snapshot: JSONColumnType<Record<string, unknown>>;
	snapshot_digest: string;
	created_at: Timestamp;
}

export interface EventsTable {
	id: ColumnType<string | number, never, never>;
	app_id: string;
	run_id: string;
	ts: BigIntColumn;
	seq: number;
	source: string;
	kind: string;
	event: JSONColumnType<Record<string, unknown>>;
}

/**
 * Chat threads — one row per CONVERSATION (not per run; a thread spans many
 * runs). Ordered `thread_messages` and `thread_message_parts` children hold
 * the transcript; `threadTranscript.ts` assembles the logical UIMessage array.
 * Each completed step persists only changed parts. `active_stream_id` points
 * at the in-flight POST's durable chunk-log stream (the page-refresh resume
 * handle) and is cleared in the same transaction as the final snapshot. Timestamps are ISO-8601 text (this
 * table's convention); `updated_at` orders the thread list.
 */
export interface ThreadsTable {
	thread_id: string;
	/** Exactly one generation target: `app_id` XOR `design_session_id`
	 * (`threads_exactly_one_target`). A build thread stays design-session-
	 * targeted after materialization; the target resolver supplies the app. */
	app_id: string | null;
	design_session_id: string | null;
	created_at: string;
	updated_at: string;
	thread_type: string;
	summary: string;
	run_id: string;
	active_stream_id: string | null;
	/** Operational continuation binding; never selected into ordinary thread
	 * metadata/messages and cleared when its exact stream finishes unpaused. */
	active_holder_nonce: ColumnType<
		string | null,
		string | null | undefined,
		string | null
	>;
	selected_sources: JSONColumnType<
		SelectedSourceDocument[],
		string | undefined,
		string
	>;
	input_round: JSONColumnType<
		InputRound | null,
		string | null | undefined,
		string | null
	>;
	/** Claw-back tombstones for assistant message ids the server has ruled on
	 * and not re-authored since. Two shapes coexist:
	 *  - a plain string — the id's stored copy was removed or reverted to its
	 *    pre-run seed (a continuation claw-back, a re-drive trim); a client
	 *    copy is capped to that stored copy, or refused when none exists.
	 *  - `{ id, cap }` — the display-keeping claw-back: the failed turn's
	 *    partial STAYS in `messages` as the user-visible record, and `cap`
	 *    bounds what a client copy may contribute (0 = never admitted; the
	 *    stored partial is the one authentic copy).
	 * A fold snapshot that re-authors an id clears its tombstone. */
	clawed_back_ids: JSONColumnType<
		ClawedBackEntry[],
		string | undefined,
		string
	>;
}

/** A transcript's envelope and ordered parts are separate physical rows. */
export interface ThreadMessagesTable {
	thread_id: string;
	ordinal: number;
	message_id: string;
	data: JSONColumnType<Record<string, unknown>>;
	digest: string;
	part_count: number;
}
export interface ThreadMessagePartsTable {
	thread_id: string;
	message_ordinal: number;
	ordinal: number;
	data: JSONColumnType<Record<string, unknown>>;
	digest: string;
}

export interface ThreadSourceContentsTable {
	thread_id: string;
	revision: string;
	content: JSONColumnType<Omit<RetainedSource, "filename">>;
	digest: string;
}
export interface ThreadSourceLinksTable {
	reference_key: string;
	thread_id: string;
	message_id: string;
	asset_id: string;
	revision: string | null;
	provenance: SourceProvenance;
	filename: string;
}

/** See `threads.clawed_back_ids`. Defined here beside the column it types;
 *  `lib/db/threads.ts` owns the semantics. */
export type ClawedBackEntry = string | { id: string; cap: number };

/**
 * The durable chat-stream chunk log — one row per flushed batch of UI message
 * chunks, `first_index` the stream-wide index of `chunks[0]`. Short-lived
 * operational state (pruned past the retention window), read back by the
 * resumable-stream endpoint. `chunks` holds AI SDK `UIMessageChunk` objects;
 * typed as the wire-opaque record shape here because the data layer never
 * inspects them.
 */
export interface ChatStreamChunksTable {
	stream_id: string;
	first_index: number;
	/** Exactly one generation target: `app_id` XOR `design_session_id`
	 * (`chat_stream_chunks_exactly_one_target`). */
	app_id: string | null;
	design_session_id: string | null;
	run_id: string;
	chunks: JSONColumnType<Record<string, unknown>[]>;
	terminal: boolean;
	/** The run's fold outcome, stamped on the terminal row by the writer's
	 * close ("completed" | "paused" | "failed" | "aborted" | "skip"). Null on
	 * non-terminal rows and on terminal rows sealed before this column
	 * existed. The dead-marker reconciler reads it to tell a finished turn
	 * whose marker-clear write was lost from a run that died mid-turn. */
	terminal_outcome: string | null;
	created_at: Timestamp;
}

export interface RunSummariesTable {
	/** Exactly one generation target: `app_id` XOR `design_session_id`
	 * (`run_summaries_exactly_one_target`); the old `(app_id, run_id)` primary
	 * key is now the pair of partial unique indexes `run_summaries_app_run` /
	 * `run_summaries_design_session_run`. */
	app_id: string | null;
	design_session_id: string | null;
	run_id: string;
	started_at: string;
	finished_at: string;
	prompt_mode: string;
	app_ready: boolean;
	module_count: number;
	step_count: number;
	model: string;
	input_tokens: BigIntColumn;
	output_tokens: BigIntColumn;
	cache_read_tokens: BigIntColumn;
	cache_write_tokens: BigIntColumn;
	cost_estimate: number;
	tool_call_count: number;
}

export interface PresenceTable {
	app_id: string;
	user_id: string;
	session_id: string;
	name: string;
	image: string | null;
	email: string;
	color: string;
	location: JSONColumnType<Location>;
	updated_at: Timestamp;
	expire_at: Timestamp;
}

export interface UserSettingsTable {
	user_id: string;
	commcare_username: string;
	commcare_api_key: string;
	commcare_server: string | null;
	approved_domains: JSONColumnType<{ name: string; displayName: string }[]>;
	/** A fresh uuid each time the key, user name or server is saved: the
	 * connection's version, which bindings name in place of the key. */
	connection_epoch: Generated<string>;
	updated_at: Timestamp;
}

export interface UsageMonthsTable {
	user_id: string;
	period: string;
	input_tokens: BigIntColumn;
	output_tokens: BigIntColumn;
	cost_estimate: number;
	request_count: number;
	updated_at: Timestamp;
}

export interface CreditMonthsTable {
	user_id: string;
	period: string;
	allowance: number;
	consumed: number;
	bonus: number;
	updated_at: Timestamp;
}

export interface CreditGrantsTable {
	id: ColumnType<string | number, never, never>;
	user_id: string;
	amount: number;
	type: "reset" | "grant";
	actor: string;
	actor_email: string;
	reason: string | null;
	period: string;
	created_at: Timestamp;
}

export interface MediaAssetsTable {
	id: MediaAssetId;
	project_id: string;
	owner: string;
	content_hash: string;
	mime_type: string;
	extension: string;
	size_bytes: BigIntColumn;
	dimensions: JSONColumnType<
		{ width: number; height: number } | null,
		string | null,
		string | null
	>;
	duration_ms: ColumnType<string | number | null, number | null, number | null>;
	kind: string;
	gcs_object_key: string;
	original_filename: string;
	display_name: string | null;
	status: string;
	// `MediaAssetExtract` with `extractedAt` as epoch ms (jsonb carries no Date).
	extract: JSONColumnType<
		Record<string, unknown> | null,
		string | null,
		string | null
	>;
	/** The media variant the bytes are (`MEDIA_FORMATS`) or `unplayable`;
	 *  NULL on a document or a pending row. */
	media_format: ColumnType<
		string | null,
		string | null | undefined,
		string | null
	>;
	created_at: Timestamp;
}

export interface MediaAssetRefsTable {
	project_id: string;
	asset_id: MediaAssetId;
	app_id: string;
}

/**
 * Exact conversation attachment references — one row per `(thread, asset)`,
 * replaced under the thread's own transcript transaction. The split half of
 * the media projection: `media_asset_refs` carries ONLY authored Blueprint
 * references, this table ONLY conversation carriers. Deletion checks both.
 */
export interface ThreadMediaRefsTable {
	thread_id: string;
	asset_id: MediaAssetId;
	project_id: string;
}

/** One successful pending-attempt id -> canonical ready asset replay record. */
export interface MediaUploadAliasesTable {
	attempt_asset_id: MediaAssetId;
	project_id: string;
	content_hash: string;
	canonical_asset_id: MediaAssetId;
	created_at: Timestamp;
	expires_at: Timestamp;
}

export interface LookupProjectStateTable {
	project_id: string;
	/** Project-wide invalidation clock; never coerce to a JavaScript number. */
	revision: DefaultedLookupRevisionColumn;
	updated_at: Timestamp;
}

export interface LookupTablesTable {
	worker_access: ColumnType<
		"all" | "assigned",
		"all" | "assigned" | undefined,
		"all" | "assigned"
	>;
	project_id: string;
	id: DefaultedUuidV7Column<LookupTableId>;
	name: string;
	tag: string;
	/** Definition and row revisions are exact signed-int64 decimal strings. */
	definition_revision: LookupRevisionColumn;
	rows_revision: LookupRevisionColumn;
	/** Maintained with child writes under the locked table row. */
	column_count: number;
	row_count: ColumnType<number, number | undefined, number>;
	data_bytes: ColumnType<string, number | string | undefined, number | string>;
	active_generation_id: string | null;
	created_by: string;
	updated_by: string;
	created_at: Timestamp;
	updated_at: Timestamp;
	fixture_layout: JSONColumnType<
		Readonly<Record<string, unknown>> | null,
		string | null | undefined,
		string | null
	>;
	/** Where the table came from in CommCare HQ. The first eight are all set
	 * or all null (`lookup_tables_hq_origin_whole`); the server is one of the
	 * deployment ledger's names. */
	hq_server: string | null;
	hq_domain: string | null;
	hq_remote_id: string | null;
	/** The canonical value of CommCare HQ's table at the last refresh, an
	 * object whose `digest` is 64 lowercase hex digits. */
	hq_source_observation: JSONColumnType<
		Readonly<Record<string, unknown>> | null,
		string | null | undefined,
		string | null
	>;
	hq_canonical: JSONColumnType<
		Readonly<Record<string, unknown>> | null,
		string | null,
		string | null
	>;
	hq_brought_in_at: Timestamp | null;
	hq_brought_in_by: string | null;
	hq_refreshed_at: Timestamp | null;
	hq_refreshed_by: string | null;
	/** A person chose to manage the table in Nova: both set or both null, and
	 * only on a table with an origin (`lookup_tables_hq_takeover_attributed`). */
	hq_taken_over_at: Timestamp | null;
	hq_taken_over_by: string | null;
}

export type StoredLookupColumnDataType =
	| "text"
	| "int"
	| "decimal"
	| "date"
	| "time"
	| "datetime";

export interface LookupMembersTable {
	project_id: string;
	table_id: LookupTableId;
	column_id: LookupColumnId | null;
	id: DefaultedUuidV7Column<LookupMemberId>;
	wire_name: string;
	label: string;
	position: number;
}

export interface LookupColumnsTable {
	repeated: ColumnType<boolean, boolean | undefined, boolean>;
	index_status: ColumnType<
		"off" | "indexed" | "unobserved",
		"off" | "indexed" | "unobserved" | undefined,
		"off" | "indexed" | "unobserved"
	>;
	project_id: string;
	table_id: LookupTableId;
	id: DefaultedUuidV7Column<LookupColumnId>;
	wire_name: string;
	label: string;
	data_type: StoredLookupColumnDataType;
	order_key: string;
}

export interface LookupRowsTable {
	external_bytes: ColumnType<string, never | undefined, never>;
	hq_row_id: string | null;
	hq_sort_key: number | null;
	content: ColumnType<unknown, string | undefined, string>;
	project_id: string;
	table_id: LookupTableId;
	id: DefaultedUuidV7Column<LookupRowId>;
	order_key: string;
	/** UUID-keyed scalar cells; runtime validation owns the per-column shape. */
	values: JSONColumnType<Record<LookupColumnId, string | number>>;
	/** Postgres-generated `octet_length(values::text)`; never caller-written. */
	value_bytes: ColumnType<number, never, never>;
	created_by: string;
	updated_by: string;
	created_at: Timestamp;
	updated_at: Timestamp;
}

/** One exact app -> lookup-table target. Structural occurrence paths stay in memory. */
export interface LookupTableReferencesTable {
	project_id: string;
	table_id: LookupTableId;
	app_id: string;
}

/** One exact app -> lookup-column target; its parent table edge must also exist. */
export interface LookupColumnReferencesTable {
	project_id: string;
	table_id: LookupTableId;
	column_id: LookupColumnId;
	app_id: string;
}

export interface AppOrganizationStateTable {
	app_id: string;
	revision: DefaultedLookupRevisionColumn;
	location_count: ColumnType<number, number | undefined, number>;
	updated_at: Timestamp;
	/** Where the app's places came from in CommCare HQ: all set or all null
	 * (`app_organization_state_hq_origin_whole`). */
	hq_server: string | null;
	hq_domain: string | null;
	/** 64 lowercase hex digits. */
	hq_places_digest: string | null;
	/** How many active places of CommCare HQ the copy left out because their
	 * level is not in the app, by level code. */
	hq_left_out: JSONColumnType<
		Readonly<Record<string, number>> | null,
		string | null,
		string | null
	>;
	hq_brought_in_at: Timestamp | null;
	hq_brought_in_by: string | null;
	hq_refreshed_at: Timestamp | null;
	hq_refreshed_by: string | null;
}

export interface AppLocationsTable {
	hq_observation: ColumnType<
		string | null,
		string | null | undefined,
		string | null
	>;
	id: DefaultedUuidV7Column<string>;
	app_id: string;
	level_uuid: Uuid;
	parent_id: string | null;
	site_code: string;
	name: string;
	external_id: string | null;
	/** Postgres numeric columns are returned as exact decimal strings. */
	latitude: string | null;
	longitude: string | null;
	values: JSONColumnType<Record<string, string>>;
	archived_at: ColumnType<
		Date | null,
		Date | string | null | undefined,
		Date | string | null
	>;
	order_key: string;
	created_at: Timestamp;
	updated_at: Timestamp;
	created_by: string | null;
	updated_by: string | null;
	/** CommCare HQ's id of a place CommCare HQ manages; never blank. */
	hq_location_id: string | null;
	/**
	 * When a refresh of a managed copy found this place gone from CommCare
	 * HQ's list and kept it live because the app still uses it; null for
	 * every place CommCare HQ lists, and for every place of an unmanaged app.
	 */
	hq_gone_at: ColumnType<
		Date | null,
		Date | string | null | undefined,
		Date | string | null
	>;
}

export interface AppLocationReferencesTable {
	app_id: string;
	location_id: string;
}

/**
 * One app, published to one CommCare HQ project space.
 *
 * Keyed by `(app_id, project_id, server, domain)`: all four pick out a
 * different publication, since the same app in another Project belongs to
 * another tenant and CommCare HQ's US, India, and EU installations share
 * no account database.
 *
 * `project_id` deliberately does NOT take the composite tenant key `cases`
 * uses: the auth-app tenancy migration keeps an exact catalog of everything
 * referencing `apps.project_id` and blocks additions, so a second one would
 * fail the migration job. Coherence comes from
 * `lib/deployment/store.ts::lockAppForDeploymentWrite`, which compares the
 * locked app's Project before any write, and from the Project move updating
 * these rows in the same transaction.
 */
export interface AppDeploymentsTable {
	content_generation: ColumnType<
		string | null,
		string | null | undefined,
		string | null
	>;
	entry_point_manifest: JSONColumnType<
		| import("@/lib/deployment/entryPointTypes").PublishedEntryPointManifest
		| null,
		string | null | undefined,
		string | null
	>;
	entry_point_observation: JSONColumnType<
		import("@/lib/deployment/entryPointTypes").EntryPointObservation | null,
		string | null | undefined,
		string | null
	>;
	id: DefaultedUuidV7Column<string>;
	app_id: string;
	project_id: string;
	server: string;
	domain: string;
	state: string;
	resume_phase: string | null;
	phases: JSONColumnType<Record<string, unknown>>;
	created_by: string;
	created_at: Timestamp;
	updated_at: Timestamp;
	last_observed_at: ColumnType<
		Date | null,
		Date | string | null | undefined,
		Date | string | null
	>;
	/** The logo content hash the deployment last told a person to upload in
	 * CommCare HQ; a hash, not an asset id, so a Project move's asset remap
	 * leaves it meaningful. */
	offered_logo_content_hash: ColumnType<
		string | null,
		string | null | undefined,
		string | null
	>;
	/** The project space's empty-list text flag as the last publish read it;
	 * null until a publish has read it. */
	target_empty_case_list_text: ColumnType<
		boolean | null,
		boolean | null | undefined,
		boolean | null
	>;
	/** How many times a person stopped publishing to this project space. Every
	 * store write of a publish compares it with the count the publish read. */
	endings: ColumnType<number, number | undefined, number>;
}

/**
 * What Nova calls a resource, and what CommCare HQ calls the same thing.
 *
 * The ownership ledger: Nova repoints or updates only what it created, and
 * never infers ownership from a name. A row whose `superseded_at` is set
 * names a resource a later publish left behind on the target project
 * space, kept precisely so the author can be told it is still there.
 */
export interface AppDeploymentResourcesTable {
	/** Changes when a take adopts different target facts on this claim. */
	review_generation: ColumnType<string | null, never, string | null>;
	/** Latest taken content revision of this mapping, retained across release and restore. */
	reviewed_nova_revision: ColumnType<
		string | number | null,
		never,
		number | null
	>;
	/** Last save a person took on this continuous HQ claim, until a confirmed newer publish. */
	reviewed_remote_revision: ColumnType<
		string | number | null,
		number | null | undefined,
		number | null
	>;
	/** Null on the original claim, where id itself identifies that claim. */
	claim_generation: ColumnType<string | null, never, never>;
	/** Database-generated on insert, every update of push fields, and every change of claim. */
	push_token: ColumnType<string, never, never>;
	id: DefaultedUuidV7Column<string>;
	deployment_id: string;
	kind: string;
	nova_resource_id: string;
	remote_id: string;
	ownership: string;
	/**
	 * The external name the resource was pushed under: a lookup table's
	 * tag, a place's site code, a worker's username. Null for a kind that
	 * has no external name of its own, and for rows written before a kind
	 * had one. It is what lets Nova name a resource an earlier publish
	 * left behind after a rename, which the remote id alone cannot do:
	 * the thing left behind is findable on CommCare HQ by its name.
	 */
	pushed_identity: ColumnType<
		string | null,
		string | null | undefined,
		string | null
	>;
	/** Set together with `ownership = 'adopted'`, never on its own. */
	adopted_at: ColumnType<
		Date | null,
		Date | string | null | undefined,
		Date | string | null
	>;
	/** The member who explicitly took over an existing remote resource. */
	adopted_by: ColumnType<
		string | null,
		string | null | undefined,
		string | null
	>;
	pushed_revision: ColumnType<
		string | number | null,
		number | null | undefined,
		number | null
	>;
	pushed_at: ColumnType<
		Date | null,
		Date | string | null | undefined,
		Date | string | null
	>;
	remote_revision: ColumnType<
		string | number | null,
		number | null | undefined,
		number | null
	>;
	remote_observed_at: ColumnType<
		Date | null,
		Date | string | null | undefined,
		Date | string | null
	>;
	/** CommCare HQ's save counter as the import that wrote the push fields
	 * acknowledged it; null where no import acknowledged one. A push records
	 * only where it is not below this, so two publishes of one app land in
	 * HQ's save order. */
	pushed_remote_revision: ColumnType<
		string | number | null,
		number | null | undefined,
		number | null
	>;
	superseded_at: ColumnType<
		Date | null,
		Date | string | null | undefined,
		Date | string | null
	>;
	/** Set when CommCare HQ reported this app gone; only an `app` mapping
	 * carries one. Outside the push-token trigger's columns. */
	remote_missing_at: ColumnType<
		Date | null,
		Date | string | null | undefined,
		Date | string | null
	>;
	/** The deployment's server and project space, copied by a `BEFORE INSERT`
	 * trigger and held to the deployment by a composite foreign key, so no
	 * writer sets either. */
	server: ColumnType<string, never, never>;
	domain: ColumnType<string, never, never>;
	/** Set only on a live `app` mapping whose HQ app another Nova app took, or
	 * took back, while this mapping's app was in recently deleted. */
	released_at: ColumnType<
		Date | null,
		Date | string | null | undefined,
		Date | string | null
	>;
	/** Who ended the deployment, set with `ended_reason` on the superseded
	 * `app` mapping an ending wrote, never on its own. */
	ended_by: ColumnType<string | null, string | null | undefined, string | null>;
	/** 'stopped' | 'claimed-elsewhere', reasserted on read. */
	ended_reason: ColumnType<
		string | null,
		string | null | undefined,
		string | null
	>;
	created_at: Timestamp;
}

/**
 * One id a deployment's target holds that is not Nova's derivation, for a
 * module or a form. Inserted when an app or a change made in CommCare HQ is
 * brought in and deleted when the deployment is ended; never changed and
 * never row-locked.
 */
export interface AppDeploymentIdentitiesTable {
	deployment_id: string;
	/** 'module' | 'form', reasserted on read. */
	entity_kind: string;
	nova_entity_uuid: string;
	unique_id: string | null;
	xmlns: string | null;
	recorded_at: Timestamp;
}

/**
 * The path CommCare HQ keeps one media file under for one deployment
 * (`wire_path`, without `jr://file/`). Inserted and deleted, never changed
 * and never row-locked; it cascades with its deployment and its asset.
 */
export interface AppDeploymentMediaPathsTable {
	deployment_id: string;
	media_asset_id: MediaAssetId;
	wire_path: string;
	recorded_at: Timestamp;
}

/**
 * The word CommCare HQ keeps a case list column's property under on one
 * screen (`short` or `long`) of one deployment, where it is not the word
 * Nova writes (`lib/commcare/suite/wire.ts::hqColumnFieldText`). Inserted and
 * deleted with the deployment's identity rows, never changed and never
 * row-locked.
 */
export interface AppDeploymentInstallationReviewTable {
	deployment_id: string;
	actor_id: string;
	checkpoint: JSONColumnType<
		import("@/lib/deployment/installationProfileReview").InstallationProfileCheckpoint
	>;
}

export interface AppDeploymentInstallationProfileTable {
	deployment_id: string;
	nova_profile_uuid: string;
	profile_key: string;
	practice_worker_id: string | null;
	practice_witness: JSONColumnType<
		| import("@/lib/deployment/installationProfileReview").InstallationPracticeWitness
		| null,
		string | null | undefined,
		string | null
	>;
}

export interface AppDeploymentColumnFieldWordsTable {
	deployment_id: string;
	nova_column_uuid: string;
	screen: string;
	field_word: string;
	recorded_at: Timestamp;
}

/**
 * The id prefix a create keyed by an answer writes on the project space an
 * app was brought in from, by operation, with the case type it was derived
 * with. Inserted and deleted with the deployment's identity rows, never
 * changed and never row-locked.
 */
export interface AppDeploymentKeyedCaseIdsTable {
	deployment_id: string;
	nova_operation_uuid: string;
	case_type: string;
	case_id_prefix: string;
	local_case_id_prefix: Generated<string | null>;
	recorded_at: Timestamp;
}

/**
 * One write Nova let out to CommCare HQ, open while `settled_at` is null and
 * `held_until` is in the future (`openRemoteWrite.ts`): an app's create,
 * import or media bundle, a lookup table workbook, a batch of places or a
 * worker account. Inserted under the admission's locks, updated when it
 * settles, never deleted and never row-locked.
 */
/** `lookup_json_destinations`: one Nova table on one project space, as Nova last wrote it there through CommCare HQ's JSON resources. */
export interface LookupJsonDestinationsTable {
	project_id: string;
	server: string;
	domain: string;
	table_id: LookupTableId;
	tag: string;
	/** CommCare HQ's id of the table, null until the journal identifies its create. */
	remote_table_id: string | null;
	definition_digest: string;
	retained_policy: ColumnType<
		import("@/lib/deployment/lookupJsonLedger").LookupJsonRetainedPolicy | null,
		string | null | undefined,
		string | null
	>;
	/** Moves with every acknowledged write, so a plan made over an older ledger is stale. */
	revision: ColumnType<string, number | string | undefined, number | string>;
	/** A bounded comparison may finish across several requests. */
	inventory_comparison: ColumnType<
		import("@/lib/deployment/lookupJsonLedger").LookupJsonComparison | null,
		string | null | undefined,
		string | null
	>;
	/** A verified fixture awaiting its refresh or removal of the rowless creation witness. */
	pending_fixture_activation: ColumnType<
		| import("@/lib/deployment/lookupJsonLedger").LookupJsonFixtureActivation
		| null,
		string | null | undefined,
		string | null
	>;
	/** Older destinations may already be serving workers. */
	may_have_live_readers: Generated<boolean>;
	/** One explicit no-edit and no-sync window for the exact rewrite. */
	rewrite_window: ColumnType<
		import("@/lib/deployment/lookupJsonLedger").LookupJsonRewriteWindow | null,
		string | null | undefined,
		string | null
	>;
	/** Authorization to continue one already compared write batch. */
	write_batch_binding: string | null;
	/** A complete observation from an unfinished multi-table publish. */
	verified_publish_binding: string | null;
	created_by: string;
	created_at: Timestamp;
	updated_at: Timestamp;
}

/** `lookup_json_destination_rows`: a Nova row and the CommCare HQ row id minted for it. */
export interface LookupJsonDestinationRowsTable {
	project_id: string;
	server: string;
	domain: string;
	table_id: LookupTableId;
	row_id: LookupRowId;
	remote_row_id: string;
	sort_key: number;
	digest: string;
	retained_owner_edges: ColumnType<
		unknown,
		string | null | undefined,
		string | null
	>;
}

/** `lookup_json_operations`: one JSON request, journaled before it is sent. */
export interface LookupJsonOperationsTable {
	id: DefaultedUuidV7Column<string>;
	project_id: string;
	server: string;
	domain: string;
	table_id: LookupTableId;
	app_id: string;
	actor_user_id: string;
	/** Journal operation type, decoded by the destination ledger. */
	kind: string;
	row_id: LookupRowId | null;
	remote_id: string | null;
	intended: JSONColumnType<Record<string, unknown>, string, string>;
	before: JSONColumnType<
		Record<string, unknown> | null,
		string | null,
		string | null
	>;
	/** 'admitted' | 'applied' | 'not-applied' | 'uncertain' | 'review', reasserted on read. */
	state: string;
	result_remote_id: string | null;
	admitted_at: Timestamp;
	settled_at: ColumnType<
		Date | null,
		Date | string | null | undefined,
		Date | string | null
	>;
}

export interface HqRemoteWritesTable {
	/** Current deployment generation when HQ was first known to be finished. */
	settled_generation: ColumnType<string | null, never, string | null>;
	/** The continuous mapping claim under which this app import was admitted. */
	claim_generation: ColumnType<string | null, string | null | undefined, never>;
	identity_digest: ColumnType<string | null, string | null | undefined, never>;
	review_generation: ColumnType<
		string | null,
		string | null | undefined,
		never
	>;
	accepted_remote_revision: ColumnType<string | number | null, never, number>;
	import_acknowledged_at: ColumnType<
		Date | null,
		Date | string | null | undefined,
		Date | string | null
	>;
	import_acknowledged_version: ColumnType<
		string | null,
		number | null | undefined,
		number | null
	>;
	id: DefaultedUuidV7Column<string>;
	deployment_id: string;
	server: string;
	domain: string;
	app_id: string;
	project_id: string;
	actor_user_id: string;
	/** 'app' | 'lookup-table' | 'location' | 'worker', reasserted on read. */
	resource_kind: string;
	/** The HQ app's id, the Nova table's, the Nova place's, or the persona's; null only on a create whose app is not recorded yet. */
	resource_id: ColumnType<string | null, string | null, string | null>;
	/** 'create' | 'import' | 'media' | 'workbook' | 'lookup-json' | 'places' | 'worker', reasserted on read. */
	write_kind: string;
	opened_at: Timestamp;
	/** When the write stops being open if its process never settles it. */
	held_until: ColumnType<Date, Date | string, Date | string>;
	/** When its process said CommCare HQ is done with it; null while it is not. */
	settled_at: ColumnType<
		Date | null,
		Date | string | null | undefined,
		Date | string | null
	>;
	/** The media job CommCare HQ named, polled by this id. */
	hq_job_id: ColumnType<
		string | null,
		string | null | undefined,
		string | null
	>;
}

export interface AppHqCaseKeyAliasesTable {
	deployment_id: string;
	remote_app_id: string;
	wire_prefix: string;
	local_prefix: string;
	original_scope: ColumnType<unknown, string | null, never>;
}

export interface AppRecoveredCaseKeysTable {
	app_id: string;
	prefix: string;
	form_uuid: string;
	operation_uuid: string;
	case_type: string;
	anchor: boolean;
}

/**
 * What a person confirmed about one project space, for one app. Inserted on
 * confirm, withdrawn by update, never deleted and never row-locked.
 */
export interface AppDeploymentConfirmationsTable {
	id: DefaultedUuidV7Column<string>;
	deployment_id: string;
	/** 'plan-feature' | 'flat-location-fixture' | 'connect-forwarder' | 'form-entry-sync-off' | 'commtrack-off' | 'worker-level'. */
	kind: string;
	subject: string;
	confirmed_by: string;
	confirmed_at: Timestamp;
	withdrawn_by: string | null;
	withdrawn_at: ColumnType<
		Date | null,
		Date | string | null | undefined,
		Date | string | null
	>;
}

/**
 * The app as CommCare HQ returned it when Nova last read it: gzip of the
 * canonical JSON text of the normalized read, never the compared projection.
 * Upserted only, serialized by the deployment row's lock.
 */
export interface AppDeploymentBaselinesTable {
	/** The bracketed HQ save of these source bytes. A passive refresh has no counter. */
	reviewed_remote_revision: ColumnType<
		string | number | null,
		number | null | undefined,
		number | null
	>;
	/** The accepted publish and original digest of its read-back. Old rows
	 * have neither. An older writer can replace source without updating this
	 * pair, so acknowledge it only when both token and digest still match. */
	readback_push_token: ColumnType<
		string | null,
		string | null | undefined,
		string | null
	>;
	readback_source_digest: ColumnType<
		string | null,
		string | null | undefined,
		string | null
	>;
	reference_fold_seq: ColumnType<
		string | number | null,
		number | null | undefined,
		number | null
	>;
	reference_source_digest: ColumnType<
		string | null,
		string | null | undefined,
		string | null
	>;
	installation_review: JSONColumnType<
		Record<string, unknown> | null,
		string | null | undefined,
		string | null
	>;
	deployment_id: string;
	remote_app_id: string;
	/** 'create' | 'push' | 'cutover' | 'read' | 'changes' | 'unread'. */
	origin: string;
	source_gzip: Buffer | null;
	source_bytes: number | null;
	source_digest: string | null;
	ownership: JSONColumnType<
		Record<string, unknown> | null,
		string | null,
		string | null
	>;
	observed_at: ColumnType<Date, Date | string, Date | string>;
	observed_by: string;
	discarded_digest: string | null;
	discarded_by: string | null;
	discarded_at: ColumnType<
		Date | null,
		Date | string | null | undefined,
		Date | string | null
	>;
	/** The revision of this app the stored source describes, 0 or more. */
	nova_revision: ColumnType<
		string | number | null,
		number | null | undefined,
		number | null
	>;
	/** Wire path to CommCare HQ's id of the file there, for each path this app
	 * publishes to the deployment. */
	media_files: JSONColumnType<
		Readonly<Record<string, string>> | null,
		string | null | undefined,
		string | null
	>;
	/** The first-publish list a brought-in source carries. Ids stay `string`:
	 * a stored list can hold an id the registry has since dropped, which the
	 * column's reader takes out before it parses the value. */
	first_publish_changes: JSONColumnType<
		{
			readonly ids: readonly string[];
			readonly lookupSessionMenus?: readonly string[];
			readonly reviewed?: 1;
			readonly reviewedInputs?: 1;
			readonly removedFiles?: readonly string[];
			readonly webAppsOnInHq: boolean;
			readonly of: "first-publish" | "next-publish";
		} | null,
		string | null | undefined,
		string | null
	>;
}

/**
 * A lookup table or a place as CommCare HQ returned it when a Nova app of this
 * Project last read it, keyed by the HQ resource so apps that map one HQ
 * resource share one row. Upserted only; nothing deletes a row.
 */
export interface ProjectSpaceResourceBaselinesTable {
	project_id: string;
	server: string;
	domain: string;
	/** 'lookup-table' | 'location'. */
	kind: string;
	remote_id: string;
	/** 'push' | 'cutover' | 'unread'. */
	origin: string;
	canonical: JSONColumnType<
		Record<string, unknown> | null,
		string | null,
		string | null
	>;
	digest: string | null;
	observed_at: ColumnType<Date, Date | string, Date | string>;
	observed_by: string;
	/** Provenance only, with no foreign key. */
	observed_from_app_id: string;
	discarded_digest: string | null;
	discarded_by: string | null;
	discarded_at: ColumnType<
		Date | null,
		Date | string | null | undefined,
		Date | string | null
	>;
}

/**
 * One app's notice of what a stored-shape cutover changed in it. Only a
 * migration writes these rows; the runtime role reads them.
 */
export interface AppMigrationNoticesTable {
	id: DefaultedUuidV7Column<string>;
	app_id: string;
	cutover: string;
	/** The cutover's lines for this app (`lib/notices/migrationNotice.ts`),
	 * parsed on read. */
	entries: JSONColumnType<unknown[], string, never>;
	created_at: Timestamp;
}

/**
 * One member, server and project space whose stored CommCare HQ key a
 * cutover's execute run sent, with the span from that run's first send of
 * the key to its last. Only a migration writes these rows.
 */
export interface AppMigrationNoticeKeyReadersTable {
	cutover: string;
	user_id: string;
	server: string;
	domain: string;
	first_used_at: ColumnType<Date, Date | string, Date | string>;
	last_used_at: ColumnType<Date, Date | string, Date | string>;
}

/**
 * One member's dismissal of one notice (`surface = 'app'`, `notice_id` set)
 * or of one cutover's home line (`surface = 'key-reader'`, `cutover` set).
 * Append-only.
 */
export interface AppMigrationNoticeDismissalsTable {
	id: DefaultedUuidV7Column<string>;
	user_id: string;
	/** 'app' | 'key-reader'. */
	surface: string;
	notice_id: string | null;
	cutover: string | null;
	dismissed_at: Timestamp;
}

/**
 * One private Atomic Change Set — the mutable authority row for a slice
 * executor's durable staging workspace (`lib/agent/change-set/`).
 *
 * `base_project_id` is the CAPTURED base scope, never live tenancy: a
 * Project move deliberately strands open sets (their commit rejects), so
 * no move transaction touches these rows. `design_session_id` is bound to
 * `design_sessions(id)`; the remaining design/plan identity columns stay
 * opaque until the orchestrator unit adds its tables and foreign keys.
 */
export interface AuthoringPlansTable {
	session_id: string;
	revision: ColumnType<string | number, number | undefined, number>;
	review_id: ColumnType<
		string | null,
		string | null | undefined,
		string | null
	>;
	review_complete: ColumnType<boolean, boolean | undefined, boolean>;
	reviewed_revision: ColumnType<
		string | number | null,
		number | null | undefined,
		number | null
	>;
}
export interface AuthoringPlanRevisionsTable {
	session_id: string;
	revision: BigIntColumn;
	markdown: string;
	editor: string;
	run_id: string;
	request_id: string;
	request_digest: string;
	created_at: Timestamp;
}

export interface AuthoringReviewsTable {
	issuing_turn_id: ColumnType<string | null, string | null | undefined, string>;
	predecessor_review_id: ColumnType<
		string | null,
		string | null | undefined,
		never
	>;
	paused_at: ColumnType<Date | null, Date | null | undefined, Date>;
	checkpoint_summary: ColumnType<
		string | null,
		string | null | undefined,
		string
	>;
	checkpoint_context_id: ColumnType<
		string | null,
		string | null | undefined,
		string
	>;
	summary_available: ColumnType<
		boolean | null,
		boolean | null | undefined,
		boolean
	>;

	focus: ColumnType<string | null, string | null | undefined, never>;
	created_at: Timestamp;
	id: string;
	session_id: string;
	request_id: string;
	plan_revision: BigIntColumn;
	source_digest: string | null;
	app_seq: ColumnType<string | number | null, number | null, never>;
	context_id: ColumnType<string | null, string | null | undefined, string>;
	summary: ColumnType<string | null, string | null | undefined, string>;
	completed_revision: ColumnType<
		string | number | null,
		number | null | undefined,
		number
	>;
}

export interface DesignChangeSetsTable {
	id: string;
	design_session_id: string;
	design_revision_id: string;
	design_revision_digest: string;
	build_plan_id: string;
	build_plan_digest: string;
	slice_id: string;
	attempt_id: string;
	kind: string;
	app_id: string | null;
	proposed_app_id: string | null;
	base_seq: ColumnType<string | number | null, number | null, never>;
	base_project_id: string;
	base_snapshot_digest: string;
	revision: ColumnType<string | number, number | undefined, number>;
	next_ordinal: ColumnType<string | number, number | undefined, number>;
	exclusive_kind: string | null;
	owner_user_id: string;
	owner_run_id: string;
	status: string;
	committed_seq: ColumnType<string | number | null, number | null, number>;
	committed_batch_id: string | null;
	committed_snapshot_digest: string | null;
	created_at: Timestamp;
	updated_at: Timestamp;
}

export interface AuthoringSessionsTable {
	id: string;
	actor_user_id: string;
	project_id: string;
	origin: "chat" | "mcp";
	thread_id: string | null;
	app_id: string | null;
	proposed_app_id: string | null;
	app_name: string;
	active_candidate_id: string | null;
	begin_request_id: string;
	begin_input_digest: string;
	created_at: Timestamp;
	updated_at: Timestamp;
}
export interface AuthoringSessionRequestsTable {
	ordinary_session_id: string | null;
	design_session_id: string | null;
	request_id: string;
	operation: string;
	input_digest: string;
	candidate_id: string | null;
	result_json: JSONColumnType<
		Record<string, unknown> | null,
		string | null,
		string | null
	>;
	created_at: Timestamp;
}

export interface AuthoringWorkspacesTable {
	id: string;
	design_session_id: string | null;
	authoring_session_id: ColumnType<
		string | null,
		string | null | undefined,
		string | null
	>;
	plan_revision: ColumnType<
		string | number | null,
		number | null,
		number | null
	>;
	kind: string;
	app_id: string | null;
	proposed_app_id: string | null;
	base_seq: ColumnType<string | number | null, number | null, never>;
	base_project_id: string;
	base_snapshot_digest: string;
	revision: ColumnType<string | number, number | undefined, number>;
	next_ordinal: ColumnType<string | number, number | undefined, number>;
	exclusive_kind: string | null;
	owner_user_id: string;
	owner_run_id: string | null;
	status: string;
	committed_seq: ColumnType<string | number | null, number | null, number>;
	committed_batch_id: string | null;
	committed_snapshot_digest: string | null;
	created_at: Timestamp;
	updated_at: Timestamp;
}

export interface LookupAuthoringReceiptsTable {
	required_capability: "edit" | "delete" | null;
	project_id: string;
	target_key: string;
	request_id: string;
	input_digest: string;
	receipt: JSONColumnType<
		import("@/lib/lookup/types").LookupAuthoringBatchReceipt
	>;
	actor_id: string;
	run_id: string;
	created_at: Timestamp;
}

/** One durable staging request — the idempotency ledger's receipt row. */
export interface DesignChangeSetRequestsTable {
	change_set_id: string;
	request_id: string;
	tool_name: string;
	input_digest: string;
	expected_revision: BigIntColumn;
	resulting_revision: BigIntColumn;
	status: string;
	rejection_code: string | null;
	/** The exact `StageRequestReceipt` — read as `::text`, strict-parsed. */
	receipt: JSONColumnType<Record<string, unknown>>;
	created_at: Timestamp;
}

/** One admitted staged step — exact canonical mutations, append-only. */
export interface DesignChangeSetStepsTable {
	change_set_id: string;
	ordinal: BigIntColumn;
	request_id: string;
	tool_name: string;
	/** Exact admitted batch — read as `::text` through mutation admission. */
	mutations: JSONColumnType<Mutation[]>;
	mutation_digest: string;
	read_set: JSONColumnType<Record<string, unknown>[]>;
	created_at: Timestamp;
}

/** A step's stage ranges — names + mutation spans, never duplicated bytes. */
export interface DesignChangeSetStepStagesTable {
	change_set_id: string;
	step_ordinal: BigIntColumn;
	stage_ordinal: number;
	stage_name: string;
	mutation_start: number;
	mutation_count: number;
}

/** One private handle binding — `@name` → server-minted canonical UUID. */
export interface DesignChangeSetHandlesTable {
	change_set_id: string;
	handle: string;
	uuid: string;
	entity_kind: string;
	binding_request_id: string;
	created_at: Timestamp;
}

/** The immutable committed-slice receipt, inserted by the commit sidecar. */
export interface DesignCommittedSlicesTable {
	id: string;
	design_session_id: string;
	design_revision_id: string;
	design_revision_digest: string;
	build_plan_id: string;
	build_plan_digest: string;
	slice_id: string;
	slice_attempt_id: string;
	change_set_id: string;
	app_id: string;
	seq: BigIntColumn;
	batch_id: string;
	committed_snapshot_digest: string;
	mutation_count: number;
	committed_at: Timestamp;
}

export interface AuthoringCheckpointsTable {
	id: string;
	design_session_id: string | null;
	authoring_session_id: ColumnType<
		string | null,
		string | null | undefined,
		string | null
	>;
	request_id: string;
	plan_revision: ColumnType<
		string | number | null,
		number | null,
		number | null
	>;
	change_set_id: string;
	app_id: string;
	seq: BigIntColumn;
	batch_id: string;
	committed_snapshot_digest: string;
	mutation_count: number;
	migration_report: ColumnType<
		import("./migrationOutcome").MigrationOutcome | null,
		string | null | undefined,
		never
	>;
	committed_at: Timestamp;
}

/**
 * One append-only orchestration transition — the chain the build
 * orchestrator folds into its current state (`lib/agent/build/`). Every
 * event names its predecessor by id AND digest; the partial unique index on
 * `(design_session_id, predecessor_event_id)` makes two continuations
 * structurally unable to advance the same state. Raw holder nonces never
 * land here — `holder_nonce_digest` is the safe audit projection.
 */
export interface DesignOrchestrationEventsTable {
	design_session_id: string;
	revision: BigIntColumn;
	event_id: string;
	predecessor_event_id: string | null;
	predecessor_digest: string | null;
	run_id: string;
	holder_nonce_digest: string;
	kind: string;
	/** The strict per-kind state payload — read as `::text`, strict-parsed. */
	payload: JSONColumnType<Record<string, unknown>>;
	created_at: Timestamp;
}

/**
 * One bounded executor run over one build slice — the mutable
 * execution-control row (`lib/agent/build/executor.ts`). Input identities
 * are immutable; only `status` (+ failure metadata and the once-set
 * `change_set_id`) moves. A partial unique index permits one `running`
 * attempt per `(design_session_id, build_plan_id, slice_id)`.
 */
export interface DesignSliceAttemptsTable {
	id: string;
	design_session_id: string;
	design_revision_id: string;
	design_revision_digest: string;
	build_plan_id: string;
	build_plan_digest: string;
	slice_id: string;
	attempt: number;
	base_kind: string;
	base_app_id: string | null;
	base_proposed_app_id: string | null;
	base_seq: BigIntColumn | null;
	base_snapshot_digest: string;
	change_set_id: string | null;
	executor_model: string;
	prompt_version: string;
	brief_digest: string;
	model_steps_used: DefaultedNumberColumn;
	mutation_calls_used: DefaultedNumberColumn;
	commit_attempts_used: DefaultedNumberColumn;
	blocker_reports_used: DefaultedNumberColumn;
	execution_run_ids: JSONColumnType<string[], string | undefined, string>;
	wire_invalid_count: DefaultedNumberColumn;
	private_mutation_rejected_count: DefaultedNumberColumn;
	validator_repair_count: DefaultedNumberColumn;
	outcome_evidence_state: ColumnType<string, string | undefined, string>;
	/** Active wall-clock spend in milliseconds — accrued only at genuine
	 * budget claims, so the gap a dead process leaves never counts. */
	wall_clock_ms_used: ColumnType<string | number, number | undefined, number>;
	/** The instant the wall-clock integrator last accrued to; recovery
	 * resets it without accruing. */
	wall_clock_accrued_at: Timestamp;
	status: string;
	failure_code: string | null;
	created_at: Timestamp;
	updated_at: Timestamp;
}

/** One idempotency fence for a slice attempt's externally meaningful budget
 * unit. Replaying the same executor call reuses this row instead of spending
 * another unit. */
export interface DesignSliceAttemptBudgetClaimsTable {
	attempt_id: string;
	claim_key: string;
	counter: string;
	created_at: Timestamp;
}

export interface DesignExternalActionReceiptsTable {
	id: string;
	design_session_id: string;
	build_plan_id: string;
	external_action_id: string;
	project_id: string;
	app_id: string | null;
	action_digest: string;
	outcome: string;
	evidence: JSONColumnType<Record<string, unknown>>;
	completed_at: Timestamp;
}

/** Immutable accepted-design receipt for one atomic Project-data write. */
export interface DesignLookupMaterializationsTable {
	id: string;
	design_session_id: string;
	design_revision_id: string;
	design_revision_digest: string;
	project_id: string;
	project_revision: LookupRevisionColumn;
	result_digest: string;
	mapping: JSONColumnType<Record<string, unknown>>;
	created_by_run_id: string;
	created_at: Timestamp;
}

/** Temporary destructive-governance edge before canonical app genesis. */
export interface DesignLookupProtectionsTable {
	id: DefaultedUuidV7Column<string>;
	materialization_id: string;
	project_id: string;
	table_id: LookupTableId;
	column_id: LookupColumnId | null;
	created_at: Timestamp;
}

/** One immutable provider-contract generation and mutable append ordinal per
 * long-lived reviewed-design role. The item table owns model-visible bytes;
 * a linked successor is inserted only when that provider contract changes. */
export interface DesignModelContextsTable {
	id: string;
	design_session_id: string;
	context_kind: string;
	generation: number;
	supersedes_context_id: string | null;
	model_id: string;
	prompt_version: string;
	toolset_digest: string;
	context_version: string;
	revision: BigIntColumn;
	created_at: Timestamp;
	updated_at: Timestamp;
}

/** Exact append-only ModelMessages. These are tenant data, not operational
 * logs; payload-free logging remains a separate boundary. */
export interface DesignModelContextItemsTable {
	context_id: string;
	ordinal: BigIntColumn;
	append_key: string;
	append_index: number;
	item_digest: string;
	message: JSONColumnType<Record<string, unknown>, string, never>;
	created_by_run_id: string;
	created_at: Timestamp;
}

/** Payload-free, append-only request lifecycle evidence for one model step. */
export interface DesignModelStepsTable {
	response_append_key: ColumnType<
		string | null,
		string | null | undefined,
		never
	>;
	admission: JSONColumnType<
		Record<string, unknown> | null,
		string | null | undefined,
		never
	>;
	turn_provenance_digest: ColumnType<
		string | null,
		string | null | undefined,
		never
	>;
	turn_provenance_id: ColumnType<
		string | null,
		string | null | undefined,
		never
	>;
	context_id: string;
	step_key: string;
	event_kind: string;
	event_digest: string;
	request_digest: string | null;
	response_digest: string | null;
	usage: JSONColumnType<Record<string, unknown> | null, string | null, never>;
	created_by_run_id: string;
	created_at: Timestamp;
}

export interface DesignModelStepUsageAccountsTable {
	context_id: string;
	step_key: string;
	event_kind: string;
	run_id: string;
	accounted_at: Timestamp;
}

/** One post-slice localization authority row for an exact accepted plan. */
export interface DesignLocalizationAttemptsTable {
	id: string;
	design_session_id: string;
	design_revision_id: string;
	design_revision_digest: string;
	build_plan_id: string;
	build_plan_digest: string;
	app_id: string;
	source_seq: BigIntColumn;
	source_snapshot_digest: string;
	intent_digest: string;
	intent: JSONColumnType<Record<string, unknown>, string, never>;
	status: string;
	committed_seq: BigIntColumn | null;
	committed_batch_id: string | null;
	committed_snapshot_digest: string | null;
	created_by_run_id: string;
	updated_by_run_id: string;
	created_at: Timestamp;
	updated_at: Timestamp;
}

/** One stable translation batch; the accepted output and usage publish
 * together after the provider call. */
export interface DesignLocalizationBatchesTable {
	id: string;
	attempt_id: string;
	batch_index: number;
	source_language: string;
	target_language: string;
	unit_ids: JSONColumnType<readonly string[], string, never>;
	input_digest: string;
	model_id: string;
	prompt_version: string;
	schema_version: string;
	status: string;
	claim_token: string | null;
	claimed_by_run_id: string | null;
	output: JSONColumnType<
		Record<string, unknown> | null,
		string | null,
		string | null
	>;
	usage: JSONColumnType<
		Record<string, unknown> | null,
		string | null,
		string | null
	>;
	failure_code: string | null;
	created_at: Timestamp;
	updated_at: Timestamp;
}

/** Immutable proof that one localization attempt owns the canonical head. */
export interface DesignLocalizationReceiptsTable {
	id: string;
	attempt_id: string;
	design_session_id: string;
	design_revision_id: string;
	design_revision_digest: string;
	build_plan_id: string;
	build_plan_digest: string;
	app_id: string;
	source_seq: BigIntColumn;
	source_snapshot_digest: string;
	seq: BigIntColumn;
	batch_id: string;
	committed_snapshot_digest: string;
	mutation_count: number;
	created_at: Timestamp;
}

/** Exact-once bridge from an accepted/failed paid batch to run billing. */
export interface DesignLocalizationBatchUsageAccountsTable {
	batch_id: string;
	run_id: string;
	accounted_at: Timestamp;
}

export interface DesignIdentityHandlesTable {
	design_session_id: string;
	handle: string;
	design_id: string;
	entity_kind: string;
	workspace_id: string;
	tool_call_id: string;
	created_by_run_id: string;
	created_at: Timestamp;
}

/**
 * One persisted design source package — references, normalized claims, and
 * the canonical digest over the exact projection the models consumed
 * (`lib/agent/design/sourcePackage.ts`). Raw extracts and transcripts are
 * never duplicated here. `design_session_id` is bound to
 * `design_sessions(id)`.
 */
export interface DesignSourcePackagesTable {
	id: string;
	design_session_id: string;
	project_id: string;
	package_digest: string;
	created_by_run_id: string;
	/** The `PersistedSourcePackage` — read as `::text`, strict-parsed. */
	payload: JSONColumnType<Record<string, unknown>>;
	created_at: Timestamp;
}

/** One immutable Design Contract revision — lifecycle fixed at insert;
 *  acceptance is a NEW accepted row, never an update. */
export interface DesignRevisionsTable {
	id: string;
	design_session_id: string;
	revision: BigIntColumn;
	parent_revision_id: string | null;
	lifecycle: string;
	artifact_digest: string;
	contract_digest: string;
	source_package_digest: string;
	producer_model: string;
	prompt_version: string;
	created_by_run_id: string;
	/** The full `DesignArtifactEnvelope<AppDesignContract>` — `::text` read. */
	envelope: JSONColumnType<Record<string, unknown>>;
	created_at: Timestamp;
}

/** One independent fresh-context review of one exact contract revision. */
export interface DesignReviewsTable {
	id: string;
	design_session_id: string;
	design_revision_id: string;
	review_ordinal: number;
	reviewed_revision_digest: string;
	artifact_digest: string;
	producer_model: string;
	prompt_version: string;
	created_by_run_id: string;
	/** The full `DesignArtifactEnvelope<DesignReview>` — `::text` read. */
	envelope: JSONColumnType<Record<string, unknown>>;
	created_at: Timestamp;
}

/** Exactly one disposition per dispositioned finding, naming the revision
 *  that resolved it. */
export interface DesignReviewDispositionsTable {
	review_id: string;
	finding_id: string;
	status: string;
	resulting_revision_id: string;
	/** The exact `FindingDisposition` — `::text` read, strict-parsed. */
	payload: JSONColumnType<Record<string, unknown>>;
	created_at: Timestamp;
}

/** One immutable build plan, digest-bound to its accepted revision. */
export interface DesignBuildPlansTable {
	id: string;
	design_session_id: string;
	design_revision_id: string;
	design_revision_digest: string;
	plan_digest: string;
	artifact_digest: string;
	producer_model: string;
	prompt_version: string;
	created_by_run_id: string;
	/** The full `DesignArtifactEnvelope<BuildPlan>` — `::text` read. */
	envelope: JSONColumnType<Record<string, unknown>>;
	created_at: Timestamp;
}

export interface DesignConformanceReportsTable {
	id: string;
	design_session_id: string;
	design_revision_id: string;
	build_plan_id: string;
	app_id: string;
	app_seq: BigIntColumn;
	snapshot_digest: string;
	assessment_digest: string;
	artifact_digest: string;
	created_by_run_id: string;
	envelope: JSONColumnType<Record<string, unknown>>;
	created_at: Timestamp;
}

/** Mutable authority row for one private contract/revision/plan authoring
 * workspace. Its append-only steps are replayed into the candidate; only a
 * complete validated candidate can atomically finalize an immutable artifact. */
export interface DesignArtifactWorkspacesTable {
	id: string;
	design_session_id: string;
	artifact_kind: string;
	lineage_digest: string;
	lineage: JSONColumnType<Record<string, unknown>>;
	revision: BigIntColumn;
	status: string;
	finalized_artifact_id: string | null;
	created_by_run_id: string;
	updated_by_run_id: string;
	created_at: Timestamp;
	updated_at: Timestamp;
	finalized_at: Timestamp | null;
}

/** One exact, idempotent, bounded operation in an artifact workspace. */
export interface DesignArtifactWorkspaceStepsTable {
	workspace_id: string;
	revision: BigIntColumn;
	tool_call_id: string;
	input_digest: string;
	operation: JSONColumnType<Record<string, unknown>>;
	created_by_run_id: string;
	created_at: Timestamp;
}

/**
 * One design session — the pre-app generation target (mode `build`) or a
 * design-aware edit's artifact scope (mode `edit`, whose bound app row stays
 * the sole run/credit authority). A build session carries the same holder +
 * reservation nullable column groups the `apps` row carries; the migration's
 * CHECKs make a partial group, a holder on an edit session, and authority
 * columns on a terminal session unrepresentable. Lifecycle writers live in
 * `lib/db/designSessions.ts` and mirror the app run protocol exactly.
 */
export interface DesignSessionsTable {
	id: string;
	authoring_version: ColumnType<number, number | undefined, number>;
	mode: string;
	project_id: string;
	owner_user_id: string;
	proposed_app_id: string | null;
	app_id: string | null;
	state: string;
	awaiting_input: ColumnType<boolean, boolean | undefined, boolean>;
	run_id: string | null;
	run_holder_nonce: string | null;
	run_actor_user_id: string | null;
	run_mode: string | null;
	run_lease_expires_at: ColumnType<
		Date | null,
		Date | string | null | undefined,
		Date | string | null
	>;
	res_period: string | null;
	res_reserved: number | null;
	res_settled: boolean | null;
	res_user_id: string | null;
	res_run_id: string | null;
	last_error_type: string | null;
	active_design_revision_id: string | null;
	active_build_plan_id: string | null;
	created_at: Timestamp;
	updated_at: Timestamp;
}

/**
 * One file a worker attached to a form in the running preview.
 *
 * A submission-scoped lane, deliberately NOT `media_assets`: a captured
 * photo is data, not an authoring asset. Tenancy is `(app_id,
 * project_id)` like case rows; `created_by` is the narrower axis that
 * keeps entry reservation and clear/replace on the acting member's rows.
 */
export interface FormAttachmentsTable {
	attachment_id: string;
	/** The value the form answer holds — `<attachment_id><extension>`. */
	attachment_name: string;
	app_id: string;
	project_id: string;
	created_by: string;
	/** One form entry (an `activateForm`), the idempotency/reservation scope. */
	entry_key: string;
	field_uuid: Uuid;
	/** Concrete engine path, so replace/clear targets one repeat instance. */
	instance_path: string;
	original_filename: string;
	extension: string;
	content_type: string;
	size_bytes: BigIntColumn;
	gcs_object_key: string;
	/** Immutable GCS generation captured at confirm; null only while pending. */
	object_generation: string | null;
	/** GCS CRC32C used to prove an idempotent destination is the same bytes. */
	object_checksum: string | null;
	/** Verified deterministic final-key generation before atomic acceptance. */
	prepared_generation: string | null;
	/** `pending` | `staged` | `preparing` | `prepared` | `discarding` | `submitted`. */
	status: string;
	preparation_attempts: ColumnType<number, number | undefined, number>;
	last_preparation_error: string | null;
	next_preparation_at: ColumnType<
		Date | null,
		Date | string | null | undefined,
		Date | string | null
	>;
	created_at: Timestamp;
	/** Bounds every unsubmitted state; submitted rows are never swept. */
	expires_at: Timestamp;
	submitted_at: Timestamp | null;
}

/** One committed preview submission, keyed by the form-entry generation. */
export interface FormSubmissionIntentsTable {
	app_id: string;
	project_id: string;
	created_by: string;
	entry_key: string;
	form_uuid: Uuid;
	app_mutation_seq: BigIntColumn;
	request_digest: string;
	/** Null exists only inside the transaction while the envelope executes. */
	result: JSONColumnType<Record<string, unknown> | null, string | null, string>;
	created_at: Timestamp;
	/** Null for historical receipts and submissions outside a device run. */
	device_journal_order: ColumnType<
		string | null,
		number | null | undefined,
		number | null
	>;
}

/** One bounded fixed-minute initiation counter per Project actor. */
export interface FormAttachmentRateLimitsTable {
	project_id: string;
	actor_user_id: string;
	window_started_at: Timestamp;
	attempt_count: number;
}

/** Disposable runtime state, pinned to a saved app and a real authorized actor. */
export interface AppTestSessionsTable {
	id: string;
	app_id: string;
	project_id: string;
	created_by: string;
	request_id: string;
	request_digest: string;
	blueprint_seq: BigIntColumn;
	blueprint_digest: string;
	runtime_version: number;
	snapshot: JSONColumnType<Record<string, unknown>>;
	state: JSONColumnType<Record<string, unknown>>;
	step: DefaultedNumberColumn;
	created_at: Timestamp;
	expires_at: Timestamp;
	disposed_at: ColumnType<
		Date | null,
		Date | string | null | undefined,
		Date | string | null
	>;
}

export interface AppTestStepsTable {
	test_id: string;
	step: number;
	request_id: string;
	request_digest: string;
	action: JSONColumnType<Record<string, unknown>>;
	observation: JSONColumnType<Record<string, unknown>>;
	created_at: Timestamp;
}

export interface AppTestRequestsTable {
	test_id: string;
	request_id: string;
	request_digest: string;
	response: JSONColumnType<Record<string, unknown>>;
	created_at: Timestamp;
}

export interface AppDatabase {
	app_test_sessions: AppTestSessionsTable;
	app_test_steps: AppTestStepsTable;
	app_test_requests: AppTestRequestsTable;
	apps: AppsTable;
	blueprint_entities: BlueprintEntitiesTable;
	app_changes: AppChangesTable;
	app_change_fold_baselines: AppChangeFoldBaselinesTable;
	events: EventsTable;
	threads: ThreadsTable;
	thread_source_contents: ThreadSourceContentsTable;
	thread_source_links: ThreadSourceLinksTable;
	thread_messages: ThreadMessagesTable;
	thread_message_parts: ThreadMessagePartsTable;
	chat_stream_chunks: ChatStreamChunksTable;
	run_summaries: RunSummariesTable;
	presence: PresenceTable;
	user_settings: UserSettingsTable;
	usage_months: UsageMonthsTable;
	credit_months: CreditMonthsTable;
	credit_grants: CreditGrantsTable;
	media_assets: MediaAssetsTable;
	media_asset_refs: MediaAssetRefsTable;
	media_upload_aliases: MediaUploadAliasesTable;
	form_attachments: FormAttachmentsTable;
	form_attachment_rate_limits: FormAttachmentRateLimitsTable;
	form_submission_intents: FormSubmissionIntentsTable;
	lookup_project_state: LookupProjectStateTable;
	lookup_tables: LookupTablesTable;
	lookup_json_destinations: LookupJsonDestinationsTable;
	lookup_json_destination_rows: LookupJsonDestinationRowsTable;
	lookup_json_operations: LookupJsonOperationsTable;
	lookup_columns: LookupColumnsTable;
	lookup_rows: LookupRowsTable;
	lookup_members: LookupMembersTable;
	lookup_project_edit_receipts: {
		required_capability: "edit" | "delete";
		project_id: string;
		actor_id: string;
		operation_id: string;
		digest: string;
		receipt: JSONColumnType<Record<string, unknown>>;
		created_at: Timestamp;
	};
	lookup_member_references: {
		project_id: string;
		table_id: LookupTableId;
		member_id: LookupMemberId;
		app_id: string;
	};
	lookup_table_references: LookupTableReferencesTable;
	lookup_column_references: LookupColumnReferencesTable;
	app_organization_state: AppOrganizationStateTable;
	app_locations: AppLocationsTable;
	app_location_references: AppLocationReferencesTable;
	app_deployments: AppDeploymentsTable;
	app_deployment_resources: AppDeploymentResourcesTable;
	app_deployment_identities: AppDeploymentIdentitiesTable;
	app_deployment_media_paths: AppDeploymentMediaPathsTable;
	app_deployment_keyed_case_ids: AppDeploymentKeyedCaseIdsTable;
	app_recovered_case_keys: AppRecoveredCaseKeysTable;
	app_hq_case_key_aliases: AppHqCaseKeyAliasesTable;
	app_deployment_column_field_words: AppDeploymentColumnFieldWordsTable;
	app_deployment_search_bindings: {
		deployment_id: string;
		search_uuid: string;
		endpoint_id: number;
	};
	app_deployment_installation_profiles: AppDeploymentInstallationProfileTable;
	app_deployment_installation_reviews: AppDeploymentInstallationReviewTable;
	hq_remote_writes: HqRemoteWritesTable;
	app_deployment_confirmations: AppDeploymentConfirmationsTable;
	app_deployment_baselines: AppDeploymentBaselinesTable;
	app_deployment_fold_references: {
		deployment_id: string;
		fold_seq: ColumnType<string | number, number, never>;
		app_id: string;
		mapping_id: string;
		published_revision: ColumnType<string | number, number, never>;
		original_source_digest: string;
		state: JSONColumnType<Record<string, unknown>, string, never>;
	};
	project_space_resource_baselines: ProjectSpaceResourceBaselinesTable;
	assigned_lookup_publish_reviews: {
		project_id: string;
		table_id: LookupTableId;
		server: string;
		domain: string;
		actor_id: string;
		review_id: string;
		expires_at: ColumnType<Date, Date, Date>;
		evidence: JSONColumnType<Record<string, unknown>, string, string>;
	};
	app_migration_notices: AppMigrationNoticesTable;
	app_migration_notice_key_readers: AppMigrationNoticeKeyReadersTable;
	app_migration_notice_dismissals: AppMigrationNoticeDismissalsTable;
	authoring_plans: AuthoringPlansTable;
	authoring_reviews: AuthoringReviewsTable;
	authoring_plan_revisions: AuthoringPlanRevisionsTable;
	design_change_sets: DesignChangeSetsTable;
	authoring_sessions: AuthoringSessionsTable;
	authoring_session_requests: AuthoringSessionRequestsTable;
	authoring_workspaces: AuthoringWorkspacesTable;
	authoring_workspace_folds: {
		change_set_id: string;
		project_id: string;
		app_id: string;
		source_base_seq: BigIntColumn | null;
		effective_base_seq: BigIntColumn | null;
		source_base_digest: string;
		effective_base_digest: string;
		source_digest: string;
		candidate_digest: string;
		source_step_count: BigIntColumn;
		base_snapshot: ColumnType<unknown, string | null, never>;
	};
	authoring_step_folds: {
		change_set_id: string;
		ordinal: BigIntColumn;
		source_mutation_digest: string;
		mutation_digest: string;
		mutations: ColumnType<unknown, string, never>;
		mutation_lengths: ColumnType<unknown, string, never>;
	};
	organization_authoring_receipts: {
		app_id: string;
		request_id: string;
		input_digest: string;
		receipt_digest: string;
		receipt: JSONColumnType<Record<string, unknown>, string, never>;
		created_at: Timestamp;
	};
	lookup_authoring_receipts: LookupAuthoringReceiptsTable;
	authoring_requests: DesignChangeSetRequestsTable;
	authoring_steps: Omit<DesignChangeSetStepsTable, "read_set">;
	authoring_step_stages: DesignChangeSetStepStagesTable;
	authoring_checkpoints: AuthoringCheckpointsTable;
	design_change_set_requests: DesignChangeSetRequestsTable;
	design_change_set_steps: DesignChangeSetStepsTable;
	design_change_set_step_stages: DesignChangeSetStepStagesTable;
	design_change_set_handles: DesignChangeSetHandlesTable;
	design_committed_slices: DesignCommittedSlicesTable;
	design_source_packages: DesignSourcePackagesTable;
	design_revisions: DesignRevisionsTable;
	design_reviews: DesignReviewsTable;
	design_review_dispositions: DesignReviewDispositionsTable;
	design_build_plans: DesignBuildPlansTable;
	design_conformance_reports: DesignConformanceReportsTable;
	design_artifact_workspaces: DesignArtifactWorkspacesTable;
	design_artifact_workspace_steps: DesignArtifactWorkspaceStepsTable;
	design_sessions: DesignSessionsTable;
	design_orchestration_events: DesignOrchestrationEventsTable;
	authoring_events: DesignOrchestrationEventsTable;
	design_slice_attempts: DesignSliceAttemptsTable;
	design_slice_attempt_budget_claims: DesignSliceAttemptBudgetClaimsTable;
	design_external_action_receipts: DesignExternalActionReceiptsTable;
	design_lookup_materializations: DesignLookupMaterializationsTable;
	design_lookup_protections: DesignLookupProtectionsTable;
	design_model_contexts: DesignModelContextsTable;
	design_model_context_items: DesignModelContextItemsTable;
	design_model_steps: DesignModelStepsTable;
	design_model_step_usage_accounts: DesignModelStepUsageAccountsTable;
	design_localization_attempts: DesignLocalizationAttemptsTable;
	design_localization_batches: DesignLocalizationBatchesTable;
	design_localization_receipts: DesignLocalizationReceiptsTable;
	design_localization_batch_usage_accounts: DesignLocalizationBatchUsageAccountsTable;
	design_identity_handles: DesignIdentityHandlesTable;
	thread_media_refs: ThreadMediaRefsTable;
}

let injectedForTests: Kysely<AppDatabase> | null = null;

/**
 * Test-only seam: point `getAppDb` at a specific handle (a per-test Postgres
 * from the testcontainers harness). Pass `null` to clear.
 */
export function __setAppDbForTests(db: Kysely<AppDatabase> | null): void {
	injectedForTests = db;
}

let injectedPoolForTests: unknown = null;

/**
 * Test-only seam for the POOL behind `getAppPool`. Separate from the handle
 * above because a session advisory lock needs one checked-out connection it
 * can hold statements on, which a Kysely wrapper cannot hand back.
 */
export function __setAppPoolForTests(pool: unknown): void {
	injectedPoolForTests = pool;
}

/**
 * The pool app-state work runs on, for the rare caller that needs a
 * connection rather than a query interface — today only the session advisory
 * lock, which must hold one session across several transactions.
 */
export async function getAppPool(): Promise<
	Awaited<ReturnType<typeof getCaseStorePool>>
> {
	if (injectedPoolForTests !== null) {
		return injectedPoolForTests as Awaited<ReturnType<typeof getCaseStorePool>>;
	}
	return getCaseStorePool();
}

/**
 * The `Kysely<AppDatabase>` handle for app-state reads/writes, on the shared
 * pool. A fresh wrapper each call (cheap — no connection opens until a query);
 * the cached resource is the POOL, owned by `getCaseStorePool` — caching a
 * pool-derived handle here would survive `closeCaseStoreDatabase` and throw
 * "Cannot use a pool after calling end" on every later query.
 */
export async function getAppDb(): Promise<Kysely<AppDatabase>> {
	if (injectedForTests) return injectedForTests;
	const pool = await getCaseStorePool();
	return new Kysely<AppDatabase>({
		dialect: new PostgresDialect({ pool: pool as unknown as PostgresPool }),
	});
}

/** Postgres SQLSTATEs worth a bounded in-process retry: deadlock and
 * serialization failure. Everything else propagates on the first attempt. */
function isRetryableTxError(err: unknown): boolean {
	const code = (err as { code?: unknown })?.code;
	return code === "40P01" || code === "40001";
}

const TX_RETRY_DELAYS_MS = [50, 150, 400];

/**
 * Run `body` in a transaction with a bounded deadlock/serialization retry.
 * The body re-runs from scratch on a retry, so it must stay pure of external
 * side effects.
 * Domain rejections (`OutOfCreditsError`, commit-gate errors) are not
 * retryable SQLSTATEs, so they propagate on the first attempt.
 */
export async function withAppTx<T>(
	body: (tx: Transaction<AppDatabase>) => Promise<T>,
	options?: {
		readonly isolationLevel?: IsolationLevel;
		/** Absolute wall-clock deadline for this transaction. PostgreSQL 18's
		 * transaction timeout is the rollback authority; retry attempts consume
		 * the same deadline rather than receiving a fresh budget. */
		readonly deadlineAt?: number;
	},
): Promise<T> {
	const db = await getAppDb();
	for (let attempt = 0; ; attempt++) {
		let bodyFailure: { error: unknown } | undefined;
		try {
			const transaction = db.transaction();
			const executeBody = async (tx: Transaction<AppDatabase>): Promise<T> => {
				try {
					if (options?.deadlineAt !== undefined) {
						const remainingMs = Math.floor(options.deadlineAt - Date.now());
						if (remainingMs <= 0) {
							throw new Error(
								"The transaction deadline expired before it began.",
							);
						}
						await sql`SELECT set_config('transaction_timeout', ${`${remainingMs}ms`}, true)`.execute(
							tx,
						);
					}
					return await body(tx);
				} catch (error) {
					bodyFailure = { error };
					throw error;
				}
			};
			return await (options?.isolationLevel === undefined
				? transaction
				: transaction.setIsolationLevel(options.isolationLevel)
			).execute(executeBody);
		} catch (err) {
			if (bodyFailure !== undefined && bodyFailure.error !== err) {
				log.warn("[database] rollback failed after a transaction error", {
					operation: "rollback",
					errorType: err instanceof Error ? err.name : typeof err,
					originalErrorType:
						bodyFailure.error instanceof Error
							? bodyFailure.error.name
							: typeof bodyFailure.error,
				});
				// A dead socket may make Kysely's rollback reject. Keep the exception
				// that aborted the body; the rollback failure must not erase its cause.
				throw bodyFailure.error;
			}
			if (attempt === TX_RETRY_DELAYS_MS.length || !isRetryableTxError(err)) {
				throw err;
			}
			await delay(TX_RETRY_DELAYS_MS[attempt]);
		}
	}
}

// ── Realtime pokes ──────────────────────────────────────────────────
//
// LISTEN/NOTIFY carries only the POKE — `(appId, seq)` for a committed batch,
// `(appId)` for a presence change, `(projectId, revision)` for lookup
// invalidation. Payloads are capped at 8000 bytes by Postgres, so the data
// itself never rides the channel: relays SELECT authoritative rows on each
// poke. A NOTIFY issued inside a transaction is delivered only on commit,
// which is exactly the ordering the streams need.

/** One channel per poke kind, all consumed by the shared dedicated listener. */
export const APP_STREAM_CHANNEL = "nova_app_stream";
export const PRESENCE_CHANNEL = "nova_presence";
export const CHAT_STREAM_CHANNEL = "nova_chat_stream";
export const LOOKUP_STREAM_CHANNEL = "nova_lookup_stream";
export const ORGANIZATION_STREAM_CHANNEL = "nova_organization_stream";

/** Poke the stream channel from INSIDE the commit transaction. */
export async function notifyAppStream(
	tx: Transaction<AppDatabase>,
	appId: string,
	seq: number,
): Promise<void> {
	await sql`SELECT pg_notify(${APP_STREAM_CHANNEL}, ${JSON.stringify({ appId, seq })})`.execute(
		tx,
	);
}

/** Poke the stream channel's run-lifecycle-STATUS lane from INSIDE the
 * transaction that changes `apps.status`. Same channel as the mutation poke
 * (one LISTEN covers both), distinguished by the `statusChanged` marker so
 * the relay re-reads the app row instead of the mutation log. Today only
 * build completion sends it: that is the one transition that changes a
 * connected tab's pricing (`generating` → `complete` releases the client's
 * build-rate latch), and without it the release rides the relay's ~10 s
 * reauthorization cadence. The other transitions (`error`, a re-drive's
 * `generating`) move between build-priced states and stay on the cadence. */
export async function notifyAppStatus(
	tx: Transaction<AppDatabase>,
	appId: string,
): Promise<void> {
	await sql`SELECT pg_notify(${APP_STREAM_CHANNEL}, ${JSON.stringify({ appId, statusChanged: true })})`.execute(
		tx,
	);
}

/** Poke the stream channel's DEPLOYMENT lane from INSIDE the transaction
 * that writes a deployment record. Same channel as the mutation poke (one
 * LISTEN covers both), distinguished by the `deploymentChanged` marker so
 * the relay re-resolves what Preview may name for `commcare_project`
 * instead of re-reading the mutation log. This is how a co-member's open
 * tab learns a publish landed (or an observation walked a deployment back)
 * without a page load: the server-side identity resolvers always read the
 * table fresh, so the browser's copy is the one that needs the poke. */
export async function notifyAppDeployments(
	tx: Transaction<AppDatabase>,
	appId: string,
): Promise<void> {
	await sql`SELECT pg_notify(${APP_STREAM_CHANNEL}, ${JSON.stringify({ appId, deploymentChanged: true })})`.execute(
		tx,
	);
}

/** Poke lookup subscribers from INSIDE the mutation transaction. Revisions
 * stay strings so JSON never rounds a signed-int64 value. */
export async function notifyLookupProject(
	tx: Transaction<AppDatabase>,
	projectId: string,
	revision: string,
): Promise<void> {
	await sql`SELECT pg_notify(${LOOKUP_STREAM_CHANNEL}, ${JSON.stringify({ projectId, revision })})`.execute(
		tx,
	);
}

/** Poke organization subscribers after one app-scoped tree revision commits. */
export async function notifyAppOrganization(
	tx: Transaction<AppDatabase>,
	appId: string,
	revision: string,
): Promise<void> {
	await sql`SELECT pg_notify(${ORGANIZATION_STREAM_CHANNEL}, ${JSON.stringify({ appId, revision })})`.execute(
		tx,
	);
}

/** Poke presence subscribers from INSIDE the presence mutation transaction. */
export async function notifyPresence(
	tx: Transaction<AppDatabase>,
	appId: string,
): Promise<void> {
	await sql`SELECT pg_notify(${PRESENCE_CHANNEL}, ${JSON.stringify({ appId })})`.execute(
		tx,
	);
}

/** Poke a chat stream's tailers after a chunk-batch insert (plain connection —
 *  the append is a single INSERT, so there is no transaction to ride; issued
 *  after the insert resolves, so a tailer's re-SELECT sees the rows). */
export async function notifyChatStream(streamId: string): Promise<void> {
	const db = await getAppDb();
	await sql`SELECT pg_notify(${CHAT_STREAM_CHANNEL}, ${JSON.stringify({ streamId })})`.execute(
		db,
	);
}
