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
import type { DeclarationChoice } from "@/lib/doc/platformDeclaration";
import type { BlueprintDoc } from "@/lib/domain";
import { PLATFORMS, type Platform } from "@/lib/domain/platforms";
import type { Finding } from "@/lib/publish/hqFindings";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import { readingDeclarations } from "./declarations";
import {
	type ReaderProjectDataReads,
	type ReadingProjectData,
	readingChoiceFindings,
} from "./index";
import { readingLookupSnapshot } from "./lookupTables";

/** The table list omits indexes, and a zero-occurrence cell can make HQ's
 * entire selected-row API fail. A full restore of a global table verifies
 * the actual worker choices in either case. Its row identities exist only
 * for this reading. No device row supplies an HQ inventory ID.
 *
 * `platforms` are the platforms the reading judges: a first bring-in offers
 * every platform the app's content runs on, and a review of later HQ edits
 * the platforms the app runs on now. The indexes read are those the
 * declaration candidates of those platforms need, and the data it answers
 * records the platforms, so `readingLookupDeclarations` judges exactly those
 * candidates and no candidate whose index no read asked for. */
export async function readChoiceFixtures(
	creds: CommCareCredentials,
	data: ReadingProjectData,
	reads: ReaderProjectDataReads,
	draft: ReadDraft,
	scratch: DisposableStack,
	cancel: AbortSignal | undefined,
	platforms: readonly Platform[],
) {
	const judged = { ...data, choicePlatforms: platforms };
	const snapshot = readingLookupSnapshot(data, reads);
	if (!snapshot.definitions.length) return { data: judged };
	const needed = new Set(
		[...candidateDocuments(draft, platforms).values()]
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
	if (!needed.size) return { data: judged };
	const deniedIndexTags = new Set<string>();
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
			if ("success" in result) {
				if (
					result.status === 403 &&
					result.workerRestore &&
					!result.edgeRefusal &&
					!needsFixtureIndexWitness(definition)
				) {
					deniedIndexTags.add(definition.tag);
					continue;
				}
				return result;
			}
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
		data: {
			...judged,
			deniedIndexTags,
			sourceIndices: indices,
			sourceWorkerFixtures: fixtures,
		},
	};
}

function candidateKey(choice: DeclarationChoice) {
	return JSON.stringify([choice.runsOnlyOn, choice.split]);
}

/** The platforms `readChoiceFixtures` read lookup indexes for. */
function judgedPlatforms(data: ReadingProjectData): readonly Platform[] {
	if (data.choicePlatforms === undefined)
		throw new Error(
			"A question's choices were judged before the reading read the lookup indexes they need. Look at projectData/choiceFixtures.ts::readChoiceFixtures, which every reading runs before it judges a declaration.",
		);
	return data.choicePlatforms;
}

/** `playsOn` narrowed to the platforms the reading judged. */
function within(
	playsOn: readonly Platform[],
	judged: readonly Platform[],
): Platform[] {
	return playsOn.filter((platform) => judged.includes(platform));
}

/** The declaration candidates of `platforms`, each with its own document: the
 * one set whose lookup indexes are read and whose choices are judged. */
function candidateDocuments(draft: ReadDraft, platforms: readonly Platform[]) {
	const documents = new Map<DeclarationChoice, BlueprintDoc>();
	readingDeclarations(draft, platforms, (choice) => {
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

/** Each declaration candidate `draft` offers on the platforms the reading
 * judged (`planDeclarationChoices`: both platforms, Android only, Web Apps
 * only, and the date-and-time split of both and of Web Apps where the
 * document holds one), with the table findings its own document carries,
 * judged with that candidate's platforms' storage and iteration order. */
export async function candidateChoiceFindings(
	data: ReadingProjectData,
	snapshot: ReturnType<typeof readingLookupSnapshot>,
	draft: ReadDraft,
): Promise<ReadonlyMap<DeclarationChoice, readonly Finding[]>> {
	const findings = new Map<DeclarationChoice, readonly Finding[]>();
	for (const [choice, doc] of candidateDocuments(
		draft,
		judgedPlatforms(data),
	)) {
		for (const fixture of data.sourceWorkerFixtures?.values() ?? [])
			await fixture.verify(doc, snapshot);
		findings.set(choice, readingChoiceFindings(data, doc, snapshot));
	}
	return findings;
}

/** Lookups run with the selected platform's storage and iteration order. Judge
 * the candidate before pruning equivalent date-and-time or media declarations.
 * Only the platforms `readChoiceFixtures` read for are judged, and only their
 * candidates are offered: a platform outside them is never offered, whatever
 * `playsOn` names. */
export async function readingLookupDeclarations(
	data: ReadingProjectData,
	reads: ReaderProjectDataReads,
	draft: ReadDraft,
) {
	const judged = judgedPlatforms(data);
	const snapshot = readingLookupSnapshot(data, reads);
	const byChoice = new Map<string, readonly Finding[]>();
	const excludedTables = new Map<Platform, Finding[]>();
	const searchFindings = new Map<Platform, Finding[]>();
	const permissionTables = new Map<Platform, Set<string>>();
	if (snapshot.definitions.length) {
		for (const [choice, issues] of await candidateChoiceFindings(
			data,
			snapshot,
			draft,
		)) {
			byChoice.set(candidateKey(choice), issues);
			if (choice.runsOnlyOn && issues.length) {
				const tables = excludedTables.get(choice.runsOnlyOn) ?? [];
				for (const issue of issues)
					if (issue.place.kind === "lookup-table") {
						if (issue.code === "cannot-read-worker-data") {
							const denied =
								permissionTables.get(choice.runsOnlyOn) ?? new Set<string>();
							denied.add(issue.place.tag);
							permissionTables.set(choice.runsOnlyOn, denied);
						} else if (
							!tables.some(
								(existing) =>
									JSON.stringify(existing) === JSON.stringify(issue),
							)
						)
							/* Each table's own finding, so the review says what
							 * keeps the platform out as the finding does, never
							 * one sentence for every finding on a table. */
							tables.push(issue);
					} else if (issue.place.kind === "search") {
						const reasons = searchFindings.get(choice.runsOnlyOn) ?? [];
						if (
							!reasons.some(
								(existing) =>
									JSON.stringify(existing) === JSON.stringify(issue),
							)
						)
							reasons.push(issue);
						searchFindings.set(choice.runsOnlyOn, reasons);
					}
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
		return readingDeclarations(
			draft,
			within(playsOn, judged),
			failures.length
				? (choice) => !byChoice.get(candidateKey(choice))?.length
				: undefined,
		);
	};
	const allowed = declarations();
	if (allowed.kind === "choices")
		for (const choice of allowed.choices)
			for (const platform of choice.runsOnlyOn
				? [choice.runsOnlyOn]
				: PLATFORMS) {
				searchFindings.delete(platform);
				excludedTables.delete(platform);
				permissionTables.delete(platform);
			}
	function needsMobileAccess(
		playsOn: readonly Platform[],
		required?: { runsOnlyOn?: Platform },
	) {
		if (!data.deniedIndexTags?.size) return false;
		const candidates = [
			...candidateDocuments(draft, within(playsOn, judged)).keys(),
		].filter(
			(choice) => !required || choice.runsOnlyOn === required.runsOnlyOn,
		);
		const issues = candidates.map(
			(choice) => byChoice.get(candidateKey(choice)) ?? [],
		);
		return (
			issues.every((group) => group.length > 0) &&
			issues.some((group) =>
				group.every((f) => f.code === "cannot-read-worker-data"),
			)
		);
	}
	return {
		declarations,
		permissionTables,
		searchFindings,
		needsMobileAccess,
		excludedTables,
		findings:
			allowed.kind === "none"
				? failures.filter((f) => f.standing !== "stop")
				: [],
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
