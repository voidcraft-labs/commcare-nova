import "server-only";
import type { CommCareCredentials } from "@/lib/commcare/hq/http";
import { readGlobalLookupRestoreWitness } from "@/lib/commcare/hq/lookupRestore";
import { verifyHqLookupDefinition } from "@/lib/commcare/hq/lookupSource";
import type { HqLookupTable } from "@/lib/commcare/hq/lookupTables";
import type { ValidationError } from "@/lib/commcare/validator/errors";
import type { BlueprintDoc } from "@/lib/domain";
import type { LookupTableId } from "@/lib/domain/lookupIds";
import type { LookupTableDefinition } from "@/lib/lookup/types";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import { stageChoiceFixture } from "./stagedChoiceFixture";

export type GlobalChoiceFixture = Exclude<
	Awaited<ReturnType<typeof observeGlobalChoiceFixture>>,
	{ success: false }
>;

/** A scoped, sequential scratch copy permits the same authenticated rows to be
 * checked under every declaration, including index order and cross-page ties.
 * A row index here is a restore position, never a remote inventory identity. */
export async function observeGlobalChoiceFixture(
	creds: CommCareCredentials,
	domain: string,
	table: HqLookupTable,
	definition: LookupTableDefinition,
	binding: string,
	destinationScratch: DisposableStack,
	cancel?: AbortSignal,
) {
	using scratch = new DisposableStack();
	const staged = stageChoiceFixture(definition, scratch, cancel);
	const seen = await readGlobalLookupRestoreWitness(creds, domain, table, {
		binding,
		cancel,
		stageRow: staged.stageRow,
	});
	if ("success" in seen) return seen;
	const change = await verifyHqLookupDefinition(creds, domain, table, cancel);
	if (change) return change;
	const indexedFields = new Set(seen.indexedFields);
	const digest = canonicalJsonDigest([
		binding,
		seen.workerId,
		seen.digest,
		seen.indexedFields,
	]);
	const fixture = staged.finish(indexedFields, digest);
	destinationScratch.use(scratch.move());
	return fixture;
}

export function verifiedGlobalChoiceFindings(
	fixtures: ReadonlyMap<string, GlobalChoiceFixture> | undefined,
	doc: BlueprintDoc,
	tables: readonly LookupTableDefinition[],
) {
	const results = new Map<LookupTableId, readonly ValidationError[]>();
	if (!fixtures?.size) return results;
	for (const table of tables) {
		const source = table.hq;
		if (
			source?.managedBy !== "commcare-hq" ||
			source.source?.inventory !== "unavailable" ||
			source.source.distribution !== "global"
		)
			continue;
		const observed = fixtures.get(source.remoteId);
		if (
			!observed ||
			observed.definition.id !== table.id ||
			observed.definition.hq?.server !== source.server ||
			observed.definition.hq.domain !== source.domain ||
			canonicalJsonDigest([
				observed.definition.columns,
				observed.definition.attributes ?? [],
			]) !== canonicalJsonDigest([table.columns, table.attributes ?? []])
		)
			continue;
		const findings = observed.findings(doc);
		if (findings) results.set(table.id, findings);
	}
	return results;
}
