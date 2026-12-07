import "server-only";

import { sql, type Transaction } from "kysely";
import type { AppDatabase } from "@/lib/db/pg";
import type { LookupTableId } from "@/lib/domain/lookupIds";
import type { LookupWriteAuthority } from "./writerTransaction";

/** Transfer the locked table's live rows to a newly created definition in the
 * same transaction. Keep the complete row map in Postgres. Large-value refs
 * may share immutable bytes within a Project, and storage triggers charge the
 * new rows and refs independently. */
export async function copyLookupTableRows(
	tx: Transaction<AppDatabase>,
	scope: LookupWriteAuthority,
	input: {
		readonly source: LookupTableId;
		readonly destination: LookupTableId;
		readonly rowCount: number;
		readonly assigned: boolean;
		readonly bindSourceAssignments?: boolean;
		readonly definitionIds: ReadonlyMap<string, string>;
	},
) {
	const { projectId, actorId } = scope;
	const { source, destination, rowCount, assigned } = input;
	const definitionIds = JSON.stringify(Object.fromEntries(input.definitionIds));

	await sql`
		CREATE TEMP TABLE nova_separate_lookup_rows ON COMMIT DROP AS
		SELECT id AS source_id, uuidv7() AS destination_id,
		    lpad(to_hex(row_number() OVER (ORDER BY order_key, id)), 16, '0') || '1' AS order_key
		FROM lookup_rows WHERE project_id=${projectId} AND table_id=${source}
	`.execute(tx);
	await sql`
		CREATE UNIQUE INDEX ON pg_temp.nova_separate_lookup_rows(source_id)
	`.execute(tx);
	const rows = await sql`
		INSERT INTO lookup_rows(project_id,table_id,id,order_key,"values",content,hq_row_id,created_by,updated_by)
		SELECT r.project_id,${destination},copy.destination_id,copy.order_key,
			(SELECT coalesce(jsonb_object_agg(ids.map->>cell.key,cell.value),'{}'::jsonb) FROM jsonb_each(r."values") cell),
			CASE WHEN r.content ? 'attributes' THEN jsonb_build_object('attributes',
				(SELECT coalesce(jsonb_object_agg(ids.map->>attr.key,attr.value),'{}'::jsonb)
				FROM jsonb_each(r.content->'attributes') attr)) ELSE '{}'::jsonb END
			||
			CASE WHEN r.content ? 'occurrences' THEN jsonb_build_object('occurrences',
				(SELECT coalesce(jsonb_object_agg(ids.map->>col.key,
					(SELECT coalesce(jsonb_agg(item.value || jsonb_build_object(
						'properties',(SELECT coalesce(jsonb_object_agg(ids.map->>prop.key,prop.value),'{}'::jsonb)
							FROM jsonb_each(item.value->'properties') prop)
					) ORDER BY item.position),'[]'::jsonb)
					FROM jsonb_array_elements(col.value) WITH ORDINALITY AS item(value,position))
				),'{}'::jsonb) FROM jsonb_each(r.content->'occurrences') col)) ELSE '{}'::jsonb END
			|| CASE WHEN r.content ? 'dormant' THEN jsonb_build_object('dormant',r.content->'dormant') ELSE '{}'::jsonb END,
			${input.bindSourceAssignments ? sql`r.hq_row_id` : null},${actorId},${actorId}
		FROM lookup_rows r
		JOIN pg_temp.nova_separate_lookup_rows copy ON copy.source_id=r.id
		CROSS JOIN (SELECT ${definitionIds}::jsonb AS map) ids
		WHERE r.project_id=${projectId} AND r.table_id=${source}
	`.execute(tx);
	if (Number(rows.numAffectedRows) !== rowCount)
		throw new Error("The separate table lost source rows while copying.");

	await sql`
		INSERT INTO lookup_cell_value_refs(project_id,table_id,row_id,slot,value_id,total_bytes,digest)
		SELECT r.project_id,${destination},copy.destination_id,
			CASE r.slot[1]
				WHEN 'property' THEN ARRAY[r.slot[1],ids.map->>r.slot[2],r.slot[3],ids.map->>r.slot[4]]
				WHEN 'source-property' THEN ARRAY[r.slot[1],ids.map->>r.slot[2],r.slot[3],r.slot[4]]
				WHEN 'occurrence' THEN ARRAY[r.slot[1],ids.map->>r.slot[2],r.slot[3]]
				WHEN 'dormant-attribute' THEN r.slot
				WHEN 'dormant-value' THEN r.slot
				WHEN 'dormant-detail' THEN r.slot
				ELSE ARRAY[r.slot[1],ids.map->>r.slot[2]]
			END,r.value_id,r.total_bytes,r.digest
		FROM lookup_cell_value_refs r
		JOIN pg_temp.nova_separate_lookup_rows copy ON copy.source_id=r.row_id
		CROSS JOIN (SELECT ${definitionIds}::jsonb AS map) ids
		WHERE r.project_id=${projectId} AND r.table_id=${source}
	`.execute(tx);

	// Global delivery can retain saved assignments for a later audience change.
	await sql`
		INSERT INTO lookup_row_assignments(project_id,table_id,row_id,kind,app_id,principal_id)
		SELECT a.project_id,${destination},copy.destination_id,a.kind,a.app_id,a.principal_id
		FROM lookup_row_assignments a
		JOIN pg_temp.nova_separate_lookup_rows copy ON copy.source_id=a.row_id
		WHERE a.project_id=${projectId} AND a.table_id=${source}
	`.execute(tx);
	await sql`
		UPDATE lookup_tables SET worker_access=${assigned ? "assigned" : "all"},
			row_count=${rowCount},data_bytes=(
				SELECT coalesce(sum(value_bytes + external_bytes),0)
				FROM lookup_rows WHERE project_id=${projectId} AND table_id=${destination}
			)
		WHERE project_id=${projectId} AND id=${destination}
	`.execute(tx);
}
