import {
	LookupRuntimeValueLimit,
	lookupRuntimeValueFinding,
} from "@/lib/commcare/lookup/runtimeStrings";
import "server-only";
import { ApiError } from "@/lib/apiError";
import { embeddedFixtureDefinition } from "@/lib/commcare/lookup/row";
import {
	type ValidationError,
	validationError,
} from "@/lib/commcare/validator/errors";
import { verifyWorkerChoices } from "@/lib/deployment/workerChoiceProof";
import type { BlueprintDoc } from "@/lib/domain";
import type { LookupTableId } from "@/lib/domain/lookupIds";
import type { ExportMode } from "@/lib/export/boundaryFindings";
import {
	type ArchiveLookupAccess,
	archiveTableReader,
	type StreamingLookupTable,
} from "@/lib/lookup/archiveRows";
import type { LookupFixtureDataSnapshot } from "@/lib/lookup/types";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";

export async function prepareArchiveTables(
	doc: BlueprintDoc,
	snapshot: LookupFixtureDataSnapshot,
	authority: ArchiveLookupAccess | undefined,
	mode: ExportMode,
) {
	const forDirectPublish = mode === "hq-upload";
	const tables = new Map<LookupTableId, StreamingLookupTable>();
	const issues: ValidationError[] = [];
	if (!snapshot.streamedTables?.size) return { tables, issues };
	if (!authority)
		throw new ApiError(
			"Sign in again to prepare this app’s project data.",
			403,
		);
	for (const definition of snapshot.definitions) {
		const size = snapshot.streamedTables.get(definition.id);
		if (!size) continue;
		if (forDirectPublish && definition.rowsRevision === undefined)
			throw new ApiError(
				"The table changed. You can prepare its workbook again.",
				409,
			);
		const actor =
			forDirectPublish && definition.rowsRevision !== undefined
				? {
						...authority,
						tableRevision: {
							id: definition.id,
							definition: definition.definitionRevision,
							rows: definition.rowsRevision,
						},
					}
				: authority;
		const reader = archiveTableReader(actor, definition.id, size.rowCount);
		let checked: Awaited<ReturnType<typeof verifyWorkerChoices>>;
		try {
			checked = await verifyWorkerChoices(
				doc,
				mode === "ccz" ? embeddedFixtureDefinition(definition) : definition,
				reader.rows,
				{
					workerBinding: canonicalJsonDigest([
						"all-workers",
						authority.projectId,
						definition.id,
						snapshot.projectRevision,
					]),
					rowCount: size.rowCount,
					reopenRow: reader.reopenRow,
				},
			);
		} catch (error) {
			if (!(error instanceof LookupRuntimeValueLimit)) throw error;
			issues.push(lookupRuntimeValueFinding(definition));
			continue;
		}
		for (const issue of checked.issues) {
			const message =
				issue.kind === "index-unobserved"
					? `The choices from “${definition.name}” depend on its lookup indexes. You can reconnect to the project space to read its current fixture.`
					: issue.kind === "filter-unverified"
						? `“${definition.name}” contains rows that need the question’s filter to supply usable choices. Nova could not verify which rows the worker can reach together.`
						: `“${definition.name}” cannot supply the ${issue.role} for ${issue.owner}. ${issue.count} ${issue.kind} result(s)${issue.firstPositions.length ? ` at row ${issue.firstPositions.join(", ")}` : ""}. You can review those choices in Project data.`;
			issues.push(
				validationError(
					issue.kind === "index-unobserved"
						? "LOOKUP_CHOICE_INDEX_UNOBSERVED"
						: issue.kind === "invalid-filter-path"
							? "LOOKUP_CHOICE_FILTER_INVALID_PATH"
							: issue.kind === "filter-unverified"
								? "LOOKUP_SELECT_SOURCE_FILTER_UNVERIFIED"
								: "LOOKUP_WORKER_SOURCE_UNAVAILABLE",
					"app",
					message,
					{},
					{ tableId: definition.id, tableName: definition.name },
				),
			);
		}
		tables.set(definition.id, { definition, reader, count: size.rowCount });
	}
	return { tables, issues };
}
