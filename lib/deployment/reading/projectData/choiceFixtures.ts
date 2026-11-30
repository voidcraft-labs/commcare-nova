import "server-only";

import type { CommCareCredentials } from "@/lib/commcare/hq/http";
import { readGlobalLookupIndex } from "@/lib/commcare/hq/lookupCoverage";
import { needsFixtureIndexWitness } from "@/lib/commcare/lookup/fixtureIndexName";
import { lookupSelectSourceRowFindings } from "@/lib/commcare/lookup/selectSourceRows";
import { withCandidate } from "@/lib/commcare/reader/candidate";
import type { ReadDraft } from "@/lib/commcare/reader/types";
import {
	type GlobalChoiceFixture,
	observeGlobalChoiceFixture,
} from "@/lib/deployment/globalChoiceFixture";
import { applyMutations } from "@/lib/doc/mutations";
import {
	type DeclarationChoice,
	planDeclarationChoices,
} from "@/lib/doc/platformDeclaration";
import type { BlueprintDoc } from "@/lib/domain";
import { PLATFORMS, type Platform } from "@/lib/domain/platforms";
import type { Finding } from "@/lib/publish/hqFindings";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import {
	type ReaderProjectDataReads,
	type ReadingProjectData,
	readingChoiceFindings,
} from "./index";
import { readingLookupSnapshot } from "./lookupTables";
import { narrowDeclarationsByMedia } from "./media";

/** The table list omits indexes, and a zero-occurrence cell can make HQ's
 * entire selected-row API fail. A full restore of a global table verifies
 * the actual worker choices in either case. Its row identities exist only
 * for this reading. No device row supplies an HQ inventory ID. */
export async function readChoiceFixtures(
	creds: CommCareCredentials,
	data: ReadingProjectData,
	reads: ReaderProjectDataReads,
	draft: ReadDraft,
	scratch: DisposableStack,
	cancel?: AbortSignal,
) {
	const snapshot = readingLookupSnapshot(data, reads);
	if (!snapshot.definitions.length) return { data };
	const needed = new Set(
		[...candidateDocuments(draft).values()]
			.flatMap((doc) => lookupSelectSourceRowFindings(doc, snapshot))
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
		fixtures.set(read.table.id, observed);
	}
	return {
		data: { ...data, sourceIndices: indices, sourceWorkerFixtures: fixtures },
	};
}

function choicePlatforms(choice: DeclarationChoice): readonly Platform[] {
	return choice.runsOnlyOn ? [choice.runsOnlyOn] : PLATFORMS;
}

function dataDeclarations(
	draft: ReadDraft,
	accepts: (choice: DeclarationChoice) => boolean,
) {
	const original = draft.declaration;
	if (original.kind === "none") return original;
	const allowed = new Set(
		original.choices.flatMap((choice) => [...choicePlatforms(choice)]),
	);
	return planDeclarationChoices(draft.doc, {
		webAppsOnInHq: draft.facts.webAppsOnInHq,
		unavailableDataPlatforms: new Set(
			PLATFORMS.filter((platform) => !allowed.has(platform)),
		),
		accepts,
	});
}

function candidateKey(choice: DeclarationChoice) {
	return JSON.stringify([choice.runsOnlyOn, choice.split]);
}

function candidateDocuments(draft: ReadDraft) {
	const documents = new Map<DeclarationChoice, BlueprintDoc>();
	dataDeclarations(draft, (choice) => {
		documents.set(
			choice,
			choice.mutations.length
				? withCandidate(draft.doc, (working) => {
						applyMutations(working, choice.mutations);
					})
				: draft.doc,
		);
		return true;
	});
	return documents;
}

/** Lookups run with the selected platform's storage and iteration order. Judge
 * the candidate before pruning equivalent date-and-time or media declarations. */
export async function readingLookupDeclarations(
	data: ReadingProjectData,
	reads: ReaderProjectDataReads,
	draft: ReadDraft,
) {
	const snapshot = readingLookupSnapshot(data, reads);
	const byChoice = new Map<string, readonly Finding[]>();
	const excludedTables = new Map<Platform, Set<string>>();
	if (snapshot.definitions.length) {
		for (const [choice, doc] of candidateDocuments(draft)) {
			for (const fixture of data.sourceWorkerFixtures?.values() ?? [])
				await fixture.verify(doc);
			const issues = readingChoiceFindings(data, doc, snapshot);
			byChoice.set(candidateKey(choice), issues);
			if (choice.runsOnlyOn && issues.length) {
				const tables =
					excludedTables.get(choice.runsOnlyOn) ?? new Set<string>();
				for (const issue of issues)
					if (issue.place.kind === "lookup-table") tables.add(issue.place.tag);
				excludedTables.set(choice.runsOnlyOn, tables);
			}
		}
	}
	const failures = [
		...new Map(
			[...byChoice.values()].flat().map((f) => [JSON.stringify(f), f]),
		).values(),
	];
	const declarations = (playsOn: readonly Platform[] = PLATFORMS) => {
		if (
			!failures.length &&
			(playsOn.length === PLATFORMS.length || !snapshot.definitions.length)
		)
			return narrowDeclarationsByMedia(draft.declaration, playsOn);
		return dataDeclarations(draft, (choice) => {
			const platforms = choicePlatforms(choice);
			return (
				!byChoice.get(candidateKey(choice))?.length &&
				platforms.every((p) => playsOn.includes(p))
			);
		});
	};
	const allowed = declarations();
	if (allowed.kind === "choices")
		for (const choice of allowed.choices)
			for (const platform of choicePlatforms(choice))
				excludedTables.delete(platform);
	return {
		declarations,
		excludedTables,
		findings: allowed.kind === "none" ? failures : [],
	};
}

export function readingFixtureDigest(
	data: ReadingProjectData,
): string | undefined {
	if (!data.sourceIndices?.size) return undefined;
	return canonicalJsonDigest(
		[...data.sourceIndices]
			.map(([id, fields]) => [
				id,
				[...fields].sort(),
				data.sourceWorkerFixtures?.get(id)?.digest ?? null,
			])
			.sort(([a], [b]) => String(a).localeCompare(String(b))),
	);
}
