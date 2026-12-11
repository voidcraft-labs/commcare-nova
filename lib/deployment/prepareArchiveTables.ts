import {
	LookupRuntimeValueLimit,
	lookupRuntimeValueFinding,
} from "@/lib/commcare/lookup/runtimeStrings";
import "server-only";
import type { Transaction } from "kysely";
import { ApiError } from "@/lib/apiError";
import { embeddedFixtureDefinition } from "@/lib/commcare/lookup/row";
import type { ValidationError } from "@/lib/commcare/validator/errors";
import type { AppDatabase } from "@/lib/db/pg";
import {
	verifyWorkerChoices,
	workerChoiceFindings,
} from "@/lib/deployment/workerChoiceProof";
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
	assignedWorkbook?: (tx: Transaction<AppDatabase>) => Promise<unknown>,
	audienceChoiceTables?: ReadonlySet<LookupTableId>,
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
		if (definition.workerAccess === "assigned") {
			if (mode === "ccz" || !assignedWorkbook)
				throw new ApiError(
					"This workbook needs verified destination row assignments.",
					403,
				);
			const reader = archiveTableReader(
				actor,
				definition.id,
				size.rowCount,
				assignedWorkbook,
			);
			// The workbook transports the authorized editor inventory. Its union
			// cannot stand in for any individual worker's restored choices.
			tables.set(definition.id, { definition, reader, count: size.rowCount });
			continue;
		}
		const reader = archiveTableReader(actor, definition.id, size.rowCount);
		if (audienceChoiceTables?.has(definition.id)) {
			tables.set(definition.id, { definition, reader, count: size.rowCount });
			continue;
		}
		let checked: Awaited<ReturnType<typeof verifyWorkerChoices>>;
		try {
			checked = await verifyWorkerChoices(
				doc,
				mode === "ccz" ? embeddedFixtureDefinition(definition) : definition,
				reader.rows,
				{
					hqDelivery: mode !== "ccz",
					projectionFixtures: snapshot,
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
		issues.push(...workerChoiceFindings(doc, definition, checked));
		tables.set(definition.id, { definition, reader, count: size.rowCount });
	}
	return { tables, issues };
}
