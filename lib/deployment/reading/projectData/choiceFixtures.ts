import "server-only";

import {
	type CommCareCredentials,
	HQ_MALFORMED_ANSWER,
} from "@/lib/commcare/hq/http";
import { readGlobalLookupIndex } from "@/lib/commcare/hq/lookupCoverage";
import { readLookupWorkerRestore } from "@/lib/commcare/hq/lookupRestore";
import { verifyHqLookupDefinition } from "@/lib/commcare/hq/lookupSource";
import { lookupSelectSourceRowFindings } from "@/lib/commcare/lookup/selectSourceRows";
import { bindWorkerFixtureRows } from "@/lib/deployment/workerLookupRows";
import type { BlueprintDoc } from "@/lib/domain";
import type { LookupTableId } from "@/lib/domain/lookupIds";
import type { LookupFixtureRow } from "@/lib/lookup/types";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import type { ReaderProjectDataReads, ReadingProjectData } from "./index";
import { readingLookupSnapshot } from "./lookupTables";

/** The table list omits indexes, and a zero-occurrence cell can make HQ's
 * entire selected-row API fail. A full restore of a global table verifies
 * the actual worker choices in either case. Its row identities exist only
 * for this reading. No device row supplies an HQ inventory ID. */
export async function readChoiceFixtures(
	creds: CommCareCredentials,
	data: ReadingProjectData,
	reads: ReaderProjectDataReads,
	doc: BlueprintDoc,
	cancel?: AbortSignal,
) {
	const snapshot = readingLookupSnapshot(data, reads);
	const needed = new Set(
		lookupSelectSourceRowFindings(doc, snapshot)
			.filter(
				(e) =>
					e.code === "LOOKUP_CHOICE_INDEX_UNOBSERVED" ||
					e.code === "LOOKUP_WORKER_SOURCE_UNAVAILABLE",
			)
			.map((e) => e.details?.tableId),
	);
	if (!needed.size) return { data };
	const indices = new Map<string, ReadonlySet<string>>();
	const fixtures = new Map<
		string,
		{
			tableId: LookupTableId;
			rows: readonly LookupFixtureRow[];
			digest: string;
		}
	>();
	const { origin } = data.gathered;
	for (const { read, binding } of data.gathered.tables) {
		if (
			read.kind !== "read" ||
			!binding ||
			!read.table.isGlobal ||
			!needed.has(binding.tableId)
		)
			continue;
		const definition = snapshot.definitions.find(
			(t) => t.id === binding.tableId,
		);
		if (
			definition?.hq?.managedBy !== "commcare-hq" ||
			definition.hq.server !== origin.server ||
			definition.hq.domain !== origin.domain ||
			definition.hq.remoteId !== read.table.id
		)
			continue;
		if (snapshot.rowsByTable.has(binding.tableId)) {
			const result = await readGlobalLookupIndex(
				creds,
				origin.domain,
				read.table,
				read.rows,
				read.canonical.digest,
				cancel,
			);
			if ("success" in result) return result;
			indices.set(read.table.id, new Set(result.indexedFields));
			continue;
		}
		const observed = await readLookupWorkerRestore(
			creds,
			origin.domain,
			read.table,
			{ username: creds.username },
			{ binding: read.canonical.digest, cancel },
		);
		if ("success" in observed) return observed;
		if (observed.read !== "full") return HQ_MALFORMED_ANSWER;
		const change = await verifyHqLookupDefinition(
			creds,
			origin.domain,
			read.table,
			cancel,
		);
		if (change) return change;
		indices.set(read.table.id, new Set(observed.indexedFields));
		fixtures.set(read.table.id, {
			tableId: binding.tableId,
			rows: bindWorkerFixtureRows(definition, observed),
			digest: canonicalJsonDigest([
				observed.sourceDigest,
				observed.workerId,
				observed.rows,
			]),
		});
	}
	return {
		data: { ...data, sourceIndices: indices, sourceWorkerFixtures: fixtures },
	};
}
