import { type Kysely, type RawBuilder, sql, type Transaction } from "kysely";
import type { Uuid } from "@/lib/domain";
import type { Database } from "../sql/database";
import type { SelectedParentCases } from "../store";

/** Every caller derives this audience from the committed app and authenticated
 * worker. A handle is an address in this audience, never authorization. */
export interface PreviewSelectionAudience {
	readonly app: string;
	readonly project: string;
	readonly actor: string;
	readonly session: string;
	readonly worker: string;
	readonly run: Uuid;
	readonly module: Uuid;
	readonly blueprintDigest: string;
}

interface SelectionHeader {
	readonly id: Uuid;
	readonly offered_count: number;
	readonly selected_count: number;
	readonly maximum: number;
	readonly next_selection_ordinal: string;
	readonly sealed_revision: Uuid | null;
	readonly parent_scope: SelectedParentCases | null;
}

export interface PreviewSelectionStatus {
	readonly id: Uuid;
	readonly offered: number;
	readonly selected: number;
	readonly maximum: number;
	readonly revision: Uuid | null;
}

function status(row: SelectionHeader): PreviewSelectionStatus {
	return {
		id: row.id,
		offered: row.offered_count,
		selected: row.selected_count,
		maximum: row.maximum,
		revision: row.sealed_revision,
	};
}

function audienceFilter(
	audience: PreviewSelectionAudience,
): RawBuilder<boolean> {
	return sql<boolean>`s.app_id = ${audience.app}
		AND s.project_id = ${audience.project}
		AND s.actor_id = ${audience.actor}
		AND s.session_id = ${audience.session}
		AND s.worker_id = ${audience.worker}
		AND s.preview_run = ${audience.run}
		AND s.module_uuid = ${audience.module}
		AND s.blueprint_digest = ${audience.blueprintDigest}
		AND s.expires_at > statement_timestamp()
		AND EXISTS (SELECT 1 FROM public.apps a
			WHERE a.id = s.app_id AND a.project_id = s.project_id AND a.deleted_at IS NULL)
		AND EXISTS (SELECT 1 FROM public.auth_session i
			WHERE i.id = s.session_id AND i."userId" = s.actor_id AND i."expiresAt" > statement_timestamp())`;
}

/** Store the list query's identities directly in SQL, in the same snapshot
 * as the worker's authorization. The list supplies a stable total order. */
export async function materializePreviewSelection(
	tx: Transaction<Database>,
	audience: PreviewSelectionAudience,
	population: RawBuilder<unknown>,
	maximum: number,
	selectAll: boolean,
	parents: SelectedParentCases | undefined,
): Promise<PreviewSelectionStatus | undefined> {
	const created = await sql<{ id: Uuid }>`
		INSERT INTO public.preview_case_selections
			(app_id, project_id, actor_id, session_id, worker_id, preview_run, module_uuid, blueprint_digest, maximum, parent_scope)
		SELECT a.id, a.project_id, i."userId", i.id, ${audience.worker}, ${audience.run},
			${audience.module}, ${audience.blueprintDigest}, ${maximum}, ${parents === undefined ? null : JSON.stringify(parents)}::jsonb
		FROM public.apps a JOIN public.auth_session i ON i.id = ${audience.session}
		WHERE a.id = ${audience.app} AND a.project_id = ${audience.project} AND a.deleted_at IS NULL
			AND i."userId" = ${audience.actor} AND i."expiresAt" > statement_timestamp()
		RETURNING id`.execute(tx);
	const id = created.rows[0]?.id;
	if (!id) return;
	const result = await sql<SelectionHeader>`
		WITH eligible AS MATERIALIZED (${population}),
		counts AS (SELECT count(*)::integer AS offered FROM eligible),
		choice AS (
			SELECT offered, CASE WHEN ${selectAll} AND offered <= ${maximum} THEN offered ELSE 0 END AS selected
			FROM counts
		), inserted AS (
			INSERT INTO public.preview_case_selection_items
				(selection_id, case_id, case_type, case_name, held_on_device, offered_ordinal, selected_ordinal)
			SELECT ${id}, case_id, case_type, case_name, held_on_device, ordinal, CASE WHEN selected > 0 THEN ordinal END
			FROM eligible CROSS JOIN choice
			RETURNING 1
		)
		UPDATE public.preview_case_selections s
		SET offered_count = c.offered, selected_count = c.selected, next_selection_ordinal = c.selected::bigint + 1
		FROM choice c WHERE s.id = ${id}
		RETURNING s.*`.execute(tx);
	return status(result.rows[0]);
}

export type PreviewSelectionEdit =
	| {
			readonly kind: "choose";
			readonly caseId: string;
			readonly checked: boolean;
	  }
	| { readonly kind: "choose-page"; readonly caseIds: readonly string[] }
	| { readonly kind: "clear" | "all" | "seal" | "snapshot" };

/** Writers serialize on the header. The selected order is the worker's
 * choice order, or the offered order for Select all. A sealed revision is
 * immutable and can be referenced by a signed form opening. */
export async function editPreviewSelection(
	db: Kysely<Database>,
	audience: PreviewSelectionAudience,
	id: Uuid,
	edit: PreviewSelectionEdit,
): Promise<PreviewSelectionStatus | undefined> {
	return db.transaction().execute(async (tx) => {
		const held = await sql<SelectionHeader>`SELECT s.*
			FROM public.preview_case_selections s WHERE s.id = ${id} AND ${audienceFilter(audience)}
			FOR UPDATE OF s`.execute(tx);
		const row = held.rows[0];
		if (!row) return;
		if (row.sealed_revision)
			return edit.kind === "seal" ? status(row) : undefined;
		let count = row.selected_count;
		let next = BigInt(row.next_selection_ordinal);
		if (edit.kind === "snapshot") {
			if (!count) return;
			// A worker can change the list after returning from a form. Give
			// each form an immutable copy of the chosen records and leave the
			// selection on the list available for further edits.
			const copy = await sql<SelectionHeader>`
				WITH snapshot AS (
					INSERT INTO public.preview_case_selections
						(app_id, project_id, actor_id, session_id, worker_id, preview_run,
						 module_uuid, blueprint_digest, maximum, parent_scope, expires_at,
						 offered_count, selected_count, next_selection_ordinal, sealed_revision)
					SELECT app_id, project_id, actor_id, session_id, worker_id, preview_run,
						module_uuid, blueprint_digest, maximum, parent_scope, expires_at,
						selected_count, selected_count, next_selection_ordinal, pg_catalog.uuidv7()
					FROM public.preview_case_selections WHERE id = ${id}
					RETURNING *
				), copied AS (
					INSERT INTO public.preview_case_selection_items
						(selection_id, case_id, case_type, case_name, held_on_device, offered_ordinal, selected_ordinal)
					SELECT s.id, i.case_id, i.case_type, i.case_name, i.held_on_device,
						row_number() OVER (ORDER BY i.selected_ordinal)::integer, i.selected_ordinal
					FROM public.preview_case_selection_items i CROSS JOIN snapshot s
					WHERE i.selection_id = ${id} AND i.selected_ordinal IS NOT NULL
					RETURNING 1
				)
				SELECT s.* FROM snapshot s WHERE selected_count = (SELECT count(*) FROM copied)
			`.execute(tx);
			if (!copy.rows[0])
				throw new Error("The selected records changed during the snapshot.");
			return status(copy.rows[0]);
		}
		if (edit.kind === "seal") {
			if (!count) return;
			const sealed =
				await sql<SelectionHeader>`UPDATE public.preview_case_selections
				SET sealed_revision = pg_catalog.uuidv7() WHERE id = ${id} RETURNING *`.execute(
					tx,
				);
			return status(sealed.rows[0]);
		}
		if (edit.kind === "clear" || edit.kind === "all") {
			if (edit.kind === "all" && row.offered_count > row.maximum) return;
			const checked = edit.kind === "all";
			await sql`UPDATE public.preview_case_selection_items SET selected_ordinal = NULL
				WHERE selection_id = ${id} AND selected_ordinal IS NOT NULL`.execute(
				tx,
			);
			if (checked)
				await sql`UPDATE public.preview_case_selection_items SET selected_ordinal = offered_ordinal
					WHERE selection_id = ${id}`.execute(tx);
			count = checked ? row.offered_count : 0;
			next = BigInt(count) + BigInt(1);
		} else if (edit.kind === "choose-page") {
			const choices = await sql<{
				case_id: string;
				selected_ordinal: string | null;
			}>`
				SELECT i.case_id, i.selected_ordinal FROM unnest(${edit.caseIds}::text[]) WITH ORDINALITY AS request(id, n)
				INNER JOIN public.preview_case_selection_items i ON i.selection_id = ${id} AND i.case_id = request.id
				ORDER BY request.n`.execute(tx);
			if (
				choices.rows.length !== edit.caseIds.length ||
				new Set(edit.caseIds).size !== edit.caseIds.length
			)
				return;
			const changes = choices.rows
				.filter((item) => item.selected_ordinal === null)
				.map((item) => item.case_id);
			if (count + changes.length > row.maximum) return;
			await sql`UPDATE public.preview_case_selection_items i
				SET selected_ordinal = ${next.toString()}::bigint + choice.n - 1
				FROM unnest(${changes}::text[]) WITH ORDINALITY AS choice(case_id, n)
				WHERE i.selection_id = ${id} AND i.case_id = choice.case_id`.execute(
				tx,
			);
			count += changes.length;
			next += BigInt(changes.length);
		} else if (edit.kind === "choose") {
			const choice = await sql<{
				checked: boolean;
			}>`SELECT selected_ordinal IS NOT NULL AS checked
				FROM public.preview_case_selection_items WHERE selection_id = ${id} AND case_id = ${edit.caseId}`.execute(
				tx,
			);
			const before = choice.rows[0];
			if (!before) return;
			if (before.checked === edit.checked) return status(row);
			if (edit.checked && count === row.maximum) return;
			await sql`UPDATE public.preview_case_selection_items SET selected_ordinal = ${edit.checked ? next.toString() : null}
				WHERE selection_id = ${id} AND case_id = ${edit.caseId}`.execute(tx);
			count += edit.checked ? 1 : -1;
			if (edit.checked) next += BigInt(1);
		}
		const updated =
			await sql<SelectionHeader>`UPDATE public.preview_case_selections
			SET selected_count = ${count}, next_selection_ordinal = ${next.toString()}
			WHERE id = ${id} RETURNING *`.execute(tx);
		return status(updated.rows[0]);
	});
}

export interface PreviewSelectionItem {
	readonly caseId: string;
	readonly caseType: string;
	readonly caseName: string;
	readonly heldOnDevice: boolean | null;
	readonly ordinal: number;
	readonly checked: boolean;
}

export async function readPreviewSelectionPage(
	db: Kysely<Database>,
	audience: PreviewSelectionAudience,
	id: Uuid,
	after: number,
	size: number,
	chosenOnly = false,
): Promise<
	| {
			selection: PreviewSelectionStatus;
			items: readonly PreviewSelectionItem[];
	  }
	| undefined
> {
	return db
		.transaction()
		.setIsolationLevel("repeatable read")
		.execute(async (tx) => {
			const found =
				await sql<SelectionHeader>`SELECT s.* FROM public.preview_case_selections s
			WHERE s.id = ${id} AND ${audienceFilter(audience)}`.execute(tx);
			const row = found.rows[0];
			if (!row) return;
			const ordinal = chosenOnly ? sql`selected_ordinal` : sql`offered_ordinal`;
			const page =
				await sql<PreviewSelectionItem>`SELECT case_id AS "caseId", case_type AS "caseType",
				case_name AS "caseName", held_on_device AS "heldOnDevice",
				${ordinal}::double precision AS ordinal, selected_ordinal IS NOT NULL AS checked
			FROM public.preview_case_selection_items
			WHERE selection_id = ${id} AND ${ordinal} > ${after}
			ORDER BY ${ordinal} LIMIT ${size}`.execute(tx);
			return { selection: status(row), items: page.rows };
		});
}

/** Called while the submission's app and case authorization is locked. The
 * caller checks the current population and executes the operation program in
 * the same transaction. A once-valid snapshot grants no current case access. */
export async function readSealedPreviewSelection(
	tx: Transaction<Database>,
	audience: PreviewSelectionAudience,
	id: Uuid,
	revision: Uuid,
	maximum: number,
	linked?: {
		readonly entry: string;
		readonly form: Uuid;
		readonly openingCarryScope: string;
	},
): Promise<
	| {
			readonly records: readonly { caseId: string; caseType: string }[];
			readonly parents: SelectedParentCases | null;
	  }
	| undefined
> {
	const found =
		await sql<SelectionHeader>`SELECT s.* FROM public.preview_case_selections s
		WHERE s.id = ${id} AND s.sealed_revision = ${revision} AND ${audienceFilter(audience)}
		AND s.selected_count BETWEEN 1 AND ${maximum}
		${
			linked === undefined
				? sql``
				: sql`AND EXISTS (
			SELECT 1 FROM public.form_submission_intents f
			WHERE f.app_id = s.app_id AND f.project_id = s.project_id AND f.created_by = s.actor_id
				AND f.entry_key = ${linked.entry} AND f.form_uuid = ${linked.form}
				AND f.result->>'openingCarryScope' = ${linked.openingCarryScope}
				AND f.result->>'blueprintDigest' = s.blueprint_digest
				AND f.result->'recordSelection' = jsonb_build_object('id', s.id, 'revision', s.sealed_revision)
		)`
		}
		FOR SHARE OF s`.execute(tx);
	const row = found.rows[0];
	if (!row) return;
	const selected = await sql<{ caseId: string; caseType: string }>`
		SELECT case_id AS "caseId", case_type AS "caseType"
		FROM public.preview_case_selection_items
		WHERE selection_id = ${id} AND selected_ordinal IS NOT NULL
		ORDER BY selected_ordinal`.execute(tx);
	return selected.rows.length === row.selected_count
		? { records: selected.rows, parents: row.parent_scope }
		: undefined;
}
