import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { lookupAppFixture } from "@/lib/commcare/__tests__/lookupAppFixtures";
import {
	wireRow,
	wireUuid,
} from "@/lib/commcare/lookup/__tests__/lookupWireCorpus";
import { buildLookupFixtures } from "@/lib/commcare/lookup/fixtures";
import { lookupWireNaming } from "@/lib/commcare/lookup/naming";
import { DERIVED_WIRE_IDENTITY } from "@/lib/commcare/wireIdentity";
import {
	extractLookupReferenceTargets,
	PRODUCTION_LOOKUP_REFERENCE_EXTRACTORS,
} from "@/lib/doc/lookupReferences";
import { lookupColumnIdSchema } from "@/lib/domain/lookupIds";
import { streamLocalArchive } from "@/lib/export/localArchive";
import type {
	ArchiveRow,
	StreamingLookupTable,
} from "@/lib/lookup/archiveRows";
import { NATIVE_RUNTIME_TARGET } from "./runtimeTarget";

async function writeArchive(path: string) {
	const { doc, table, context } = lookupAppFixture();
	const count = 10_001;
	const payload = "a".repeat(1792);
	for (let index = 0; index < 8; index++) {
		table.columns.push({
			...table.columns[0],
			id: lookupColumnIdSchema.parse(wireUuid(`large-table-extra-${index}`)),
			wireName: `extra${index}`,
			label: `Extra ${index}`,
		});
	}
	const padding = Object.fromEntries(
		table.columns.slice(3).map((column) => [column.wireName, "available"]),
	);
	const rowAt = (index: number): ArchiveRow => ({
		row: wireRow(table, String(index), {
			...padding,
			value: `r${index}`,
			label: index === count ? "Last region" : `${payload}${index}`,
			province: index === count ? "p1" : "p2",
		}),
		external: new Map(),
		read: () => undefined,
	});
	const streamed: StreamingLookupTable = {
		definition: table,
		count,
		reader: {
			check: async () => {},
			async *rows() {
				for (let index = 1; index <= count; index++) yield rowAt(index);
			},
			reopenRow: async (position) => rowAt(position),
		},
	};
	const rowsByTable = new Map([[table.id, []]]);
	const naming = lookupWireNaming([table]);
	// The compiler's fixture is a structural marker. The archive replaces its
	// empty list with the production row stream.
	const fixtures = buildLookupFixtures(naming, rowsByTable);
	const archive = streamLocalArchive(
		{
			mode: "ccz",
			doc,
			compiledAtSeq: 7,
			assets: new Map(),
			attachmentTarget: null,
			lookupTargets: extractLookupReferenceTargets(
				doc,
				PRODUCTION_LOOKUP_REFERENCE_EXTRACTORS,
			),
			lookupSnapshot: { ...context, rowsByTable },
			lookupContext: context,
			lookupNaming: naming,
			lookupWire: { naming, fixtures },
			managedLookupTables: [],
			managedLookupWorkbooks: [],
			streamedTables: [streamed],
		},
		NATIVE_RUNTIME_TARGET,
		DERIVED_WIRE_IDENTITY,
		{
			adopted: false,
			earlierHqApps: 0,
			emptyCaseListText: false,
			targetFacts: null,
			keyedCaseIdPrefixes: new Map(),
		},
	);
	await pipeline(archive, createWriteStream(path));
}

const path = process.argv[2];
if (!path) throw new Error("Pass the output archive path.");
writeArchive(path).catch((error: unknown) => {
	console.error(error);
	process.exitCode = 1;
});
