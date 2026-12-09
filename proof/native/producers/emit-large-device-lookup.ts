import { createWriteStream } from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { buildDoc, f } from "@/lib/__tests__/docHelpers";
import {
	wireRow,
	wireTable,
} from "@/lib/commcare/lookup/__tests__/lookupWireCorpus";
import { buildLookupFixtures } from "@/lib/commcare/lookup/fixtures";
import { lookupWireNaming } from "@/lib/commcare/lookup/naming";
import { DERIVED_WIRE_IDENTITY } from "@/lib/commcare/wireIdentity";
import {
	extractLookupReferenceTargets,
	PRODUCTION_LOOKUP_REFERENCE_EXTRACTORS,
} from "@/lib/doc/lookupReferences";
import { eq, literal, tableColumn } from "@/lib/domain/expression/builders";
import { proseText } from "@/lib/domain/prose";
import { streamLocalArchive } from "@/lib/export/localArchive";
import type {
	ArchiveRow,
	StreamingLookupTable,
} from "@/lib/lookup/archiveRows";
import { parseLookupRevision } from "@/lib/lookup/schema";
import { NATIVE_RUNTIME_TARGET } from "./runtimeTarget";

async function writeArchive(path: string) {
	const table = wireTable(
		"regions",
		[
			"value",
			"label",
			"province",
			...Array.from({ length: 8 }, (_, index) => `extra${index}`),
		].map((name) => ({ name, type: "text" })),
	);
	const [value, label, province] = table.columns;
	const doc = buildDoc({
		appName: "Large device lookup",
		modules: [
			{
				name: "Regions",
				forms: [
					{
						name: "Find a region",
						type: "survey",
						fields: [
							f({
								kind: "single_select",
								id: "region",
								label: proseText("Region"),
								optionsSource: {
									kind: "lookup",
									tableId: table.id,
									valueColumnId: value.id,
									labelColumnId: label.id,
									filter: eq(tableColumn(table.id, province.id), literal("p1")),
								},
							}),
						],
					},
				],
			},
		],
	});
	const context = {
		kind: "available",
		projectId: "large-device-lookup",
		projectRevision: parseLookupRevision("1"),
		definitions: [table],
	} as const;
	const count = 10_001;
	const payload = "a".repeat(1792);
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
			async reopenRowById(id) {
				for (let position = 1; position <= count; position++) {
					const row = rowAt(position);
					if (row.row.id === id) return row;
				}
				throw new Error("The requested lookup row does not exist.");
			},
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

// The native family's directory (proof/native/families.py), which holds the one archive.
const directory = process.argv[2];
if (!directory) throw new Error("Pass the family's output directory.");
writeArchive(join(directory, "large-device-lookup.ccz")).catch(
	(error: unknown) => {
		console.error(error);
		process.exitCode = 1;
	},
);
