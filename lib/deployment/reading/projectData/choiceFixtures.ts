import "server-only";

import type { CommCareCredentials } from "@/lib/commcare/hq/http";
import { readGlobalLookupIndex } from "@/lib/commcare/hq/lookupCoverage";
import { needsFixtureIndexWitness } from "@/lib/commcare/lookup/fixtureIndexName";

import { lookupSelectSourceRowFindings } from "@/lib/commcare/lookup/selectSourceRows";
import {
	type GlobalChoiceFixture,
	observeGlobalChoiceFixture,
} from "@/lib/deployment/globalChoiceFixture";
import type { BlueprintDoc } from "@/lib/domain";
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
	scratch: DisposableStack,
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
	for (const table of snapshot.definitions)
		if (
			needsFixtureIndexWitness(table) ||
			(table.hq?.source?.distribution === "global" &&
				table.hq.source.inventory === "unavailable")
		)
			needed.add(table.id);
	if (!needed.size) return { data };
	const indices = new Map<string, ReadonlySet<string>>();
	const fixtures = new Map<string, GlobalChoiceFixture>();
	const { origin } = data.gathered;
	for (const { read, binding, rowsUnreadable } of data.gathered.tables) {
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
		const observed = await observeGlobalChoiceFixture(
			creds,
			origin.domain,
			read.table,
			definition,
			read.canonical.digest,
			scratch,
			cancel,
		);
		if ("success" in observed) {
			// Preserve the scoped finding when both native resources fail to
			// serialize the rows. Access and transport failures keep their own remedy.
			if (
				rowsUnreadable &&
				observed.status === 500 &&
				!observed.cause &&
				!observed.edgeRefusal
			)
				continue;
			return observed;
		}
		indices.set(read.table.id, observed.indexedFields);
		await observed.verify(doc);
		fixtures.set(read.table.id, observed);
	}
	return {
		data: { ...data, sourceIndices: indices, sourceWorkerFixtures: fixtures },
	};
}
