import "server-only";
import {
	type CommCareCredentials,
	HQ_MALFORMED_ANSWER,
} from "@/lib/commcare/hq/http";
import type { HqMobileLookupPrincipal } from "@/lib/commcare/hq/lookupAudience";
import {
	lookupDeviceWitness,
	stageFullWorkerLookupTables,
	type WorkerLookupRow,
} from "@/lib/commcare/hq/lookupRestore";
import type { HqLookupTable } from "@/lib/commcare/hq/lookupTables";
import type { LookupTableId } from "@/lib/domain/lookupIds";
import type { LookupTableDefinition } from "@/lib/lookup/types";
import { javaTrim } from "@/lib/preview/xpath/javaString";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import {
	type StagedChoiceFixture,
	stageChoiceFixture,
} from "./stagedChoiceFixture";

/**
 * Observe the selected fixture tags together in one worker's authenticated
 * full restore. The caller binds the remote table definitions before and
 * after the audience pass. Persist only validation findings and digests.
 */
export async function observeMobileChoiceFixtures(
	creds: CommCareCredentials,
	domain: string,
	worker: HqMobileLookupPrincipal,
	tables: readonly {
		readonly table: HqLookupTable;
		readonly definition: LookupTableDefinition;
	}[],
	destinationScratch: DisposableStack,
	cancel?: AbortSignal,
) {
	using scratch = new DisposableStack();
	const binding = canonicalJsonDigest([
		"mobile-choice-fixtures",
		worker,
		tables.map(({ table, definition }) => [
			table.id,
			definition.id,
			definition.definitionRevision,
		]),
	]);
	const stages = tables.map(({ table, definition }) => ({
		table,
		staged: stageChoiceFixture(definition, scratch, cancel),
		witness: lookupDeviceWitness(),
	}));
	const seen = await stageFullWorkerLookupTables(
		creds,
		domain,
		worker,
		stages.map(({ table, staged, witness }) => ({
			table,
			stage(row) {
				const device = workerChoiceRowText(row);
				witness.observe(device);
				staged.stageRow(device);
			},
		})),
		{ binding, cancel },
	);
	if ("success" in seen) return seen;
	if (seen.principal !== "commcare" || seen.workerId !== worker.userId)
		return HQ_MALFORMED_ANSWER;
	const fixtures = new Map<LookupTableId, ObservedChoiceFixture>();
	for (const { table, staged, witness } of stages) {
		const indexFields = seen.indexFieldsByTag.get(table.tag);
		if (!indexFields) return HQ_MALFORMED_ANSWER;
		const value = witness.finish();
		const digest = canonicalJsonDigest([binding, table.id, indexFields, value]);
		const fixture = staged.finish(new Set(indexFields), digest);
		fixtures.set(fixture.definition.id, {
			...fixture,
			delivery: deliveryDigest(indexFields, value),
		});
	}
	destinationScratch.use(scratch.move());
	return fixtures;
}

/** Core stores the trimmed element text and the original attribute values. */
function workerChoiceRowText(row: WorkerLookupRow): WorkerLookupRow {
	return {
		attributes: row.attributes,
		fields: row.fields.map((field) => ({
			...field,
			text: javaTrim(field.text),
		})),
	};
}

export interface ObservedChoiceFixture extends StagedChoiceFixture {
	readonly delivery: string;
}

export function deliveryDigest(
	indexedFields: readonly string[],
	rows: { digest: string; count: number },
) {
	return canonicalJsonDigest([[...indexedFields].sort(), rows]);
}
