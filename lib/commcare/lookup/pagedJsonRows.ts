import {
	HQ_LOOKUP_DEFINITION_MAX_BYTES,
	HQ_LOOKUP_DETAIL_MAX_BYTES,
} from "@/lib/commcare/hq/bounds";
import { lookupJsonFixtureWitness } from "@/lib/commcare/hq/lookupCoverage";
import {
	lookupRowJsonBody,
	lookupTableJsonBody,
} from "@/lib/commcare/hq/lookupJson";
import type { LookupRowId } from "@/lib/domain/lookupIds";
import type {
	ArchiveRow,
	StreamingLookupTable,
} from "@/lib/lookup/archiveRows";
import { LookupError } from "@/lib/lookup/errors";
import { slotFromStoragePath } from "@/lib/lookup/fixtureValues";
import { storedLookupRowContentSchema } from "@/lib/lookup/schema";
import { xmlTextIssue } from "../xmlText";
import {
	type LookupJsonRowContent,
	lookupJsonDefinition,
	lookupJsonRowContent,
	lookupJsonRowDigest,
} from "./jsonRows";
import type { LookupTableWireNaming } from "./naming";
import {
	LOOKUP_RUNTIME_STRING_LIMIT_LINE,
	lookupRuntimeSlotTooLong,
	lookupRuntimeStringTooLong,
} from "./runtimeStrings";

export interface PagedLookupJsonRow {
	readonly novaRowId: string;
	readonly contentDigest: string;
	readonly readContent: () => Promise<LookupJsonRowContent>;
}

export interface PagedLookupJsonRows {
	readonly rows: readonly PagedLookupJsonRow[];
	readonly bytes: number;
	readonly fixtureWitness: { readonly count: number; readonly digest: string };
	/** Reproduce the row order of an old downloaded manual manifest. */
	readonly readOrderedContent: () => AsyncIterable<{
		novaRowId: LookupRowId;
		content: LookupJsonRowContent;
	}>;
}

const ROW_TOO_LARGE =
	"One lookup row is too large for CommCare HQ’s individual row request.";

async function restoreRow(input: ArchiveRow, budget: number) {
	const row = {
		id: input.row.id,
		values: { ...input.row.values },
		...storedLookupRowContentSchema.parse({
			attributes: input.row.attributes,
			occurrences: input.row.occurrences,
		}),
	};
	for (const [path, meta] of input.external) {
		if (meta.bytes > budget) return null;
		const slot = slotFromStoragePath(JSON.parse(path));
		const stream = input.read({ slot });
		if (!stream)
			throw new Error(
				"A lookup value lost its source during publish preparation.",
			);
		const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
		const parts: string[] = [];
		let seen = 0;
		for await (const bytes of stream) {
			seen += bytes.byteLength;
			if (seen > meta.bytes)
				throw new Error("The lookup value changed while Nova read it.");
			parts.push(decoder.decode(bytes, { stream: true }));
		}
		if (seen !== meta.bytes)
			throw new Error("The lookup value changed while Nova read it.");
		parts.push(decoder.decode());
		const value = parts.join("");
		budget -= seen;
		if (slot.kind === "cell") row.values[slot.columnId] = value;
		else if (slot.kind === "attribute" && row.attributes)
			row.attributes[slot.attributeId] = value;
		else if (slot.kind === "occurrence" || slot.kind === "property") {
			const item = row.occurrences?.[slot.columnId]?.[slot.index];
			if (!item)
				throw new Error(
					"A lookup occurrence lost its source during publish preparation.",
				);
			if (slot.kind === "occurrence") item.text = value;
			else item.properties[slot.propertyId] = value;
		} else
			throw new Error(
				"A lookup row detail lost its source during publish preparation.",
			);
	}
	return row;
}

/** Consume the complete authorized revision in order. The one request body
 * calculation includes JSON escaping, repeated properties, and the largest
 * native rank. On individual request overflow the iteration stops before opening later pages. */
export async function stagePagedLookupJson(
	table: StreamingLookupTable,
	naming: LookupTableWireNaming,
): Promise<
	| PagedLookupJsonRows
	| {
			readonly issue: string;
			readonly excess?: "row" | "definition";
			problem?: "runtime-value-length";
	  }
> {
	const rows: PagedLookupJsonRow[] = [];
	const definition = lookupJsonDefinition(naming);
	const fixture = lookupJsonFixtureWitness(definition);
	let bytes = Buffer.byteLength(
		JSON.stringify(lookupTableJsonBody(definition)),
	);

	const requestIssue = {
		issue:
			"The lookup table definition is too large to verify from CommCare HQ.",
		excess: "definition" as const,
	};
	if (bytes > HQ_LOOKUP_DEFINITION_MAX_BYTES) return requestIssue;
	for await (const input of table.reader.rows()) {
		const row = await restoreRow(input, HQ_LOOKUP_DETAIL_MAX_BYTES);
		if (!row) return { issue: ROW_TOO_LARGE, excess: "row" };
		const content = lookupJsonRowContent(naming, row);
		const values = [
			...Object.values(content.itemAttributes),
			...Object.values(content.fields).flatMap((field) =>
				field.flatMap((item) => [
					item.value,
					...Object.values(item.properties),
				]),
			),
		];
		if (values.some((value) => xmlTextIssue(value)))
			return {
				issue:
					"A lookup value contains a character that cannot be installed on a worker’s phone.",
			};
		if (
			Object.values(content.itemAttributes).some(lookupRuntimeStringTooLong) ||
			Object.values(content.fields).some((field) =>
				field.some(
					(item) =>
						lookupRuntimeSlotTooLong(item.value, false, true) ||
						Object.values(item.properties).some(lookupRuntimeStringTooLong),
				),
			)
		)
			return {
				issue: LOOKUP_RUNTIME_STRING_LIMIT_LINE,
				problem: "runtime-value-length",
			};

		const rowBytes = Buffer.byteLength(
			JSON.stringify(
				lookupRowJsonBody("0".repeat(32), {
					...content,
					sortKey: 2_147_483_647,
				}),
			),
		);
		if (rowBytes > HQ_LOOKUP_DETAIL_MAX_BYTES)
			return { issue: ROW_TOO_LARGE, excess: "row" };
		bytes += rowBytes;
		fixture.observe(content);
		rows.push(pagedRow(table, naming, row.id, lookupJsonRowDigest(content)));
	}
	if (rows.length !== table.count)
		throw new Error("The lookup table changed while Nova prepared its rows.");
	return {
		rows,
		bytes,
		fixtureWitness: fixture.finish(),
		async *readOrderedContent() {
			for await (const input of table.reader.rows()) {
				const row = await restoreRow(input, HQ_LOOKUP_DETAIL_MAX_BYTES);
				if (!row)
					throw new LookupError(
						"conflict",
						"The lookup row changed during preparation.",
					);
				yield { novaRowId: row.id, content: lookupJsonRowContent(naming, row) };
			}
		},
	};
}

/** Keep only identities and digests in the plan. An outbound operation reads
 * its own row again under the original revision and transport authority. */
function pagedRow(
	table: StreamingLookupTable,
	naming: LookupTableWireNaming,
	novaRowId: LookupRowId,
	contentDigest: string,
): PagedLookupJsonRow {
	return {
		novaRowId,
		contentDigest,
		async readContent() {
			const input = await table.reader.reopenRowById(novaRowId);
			const row = await restoreRow(input, HQ_LOOKUP_DETAIL_MAX_BYTES);
			if (!row || row.id !== novaRowId)
				throw new LookupError(
					"conflict",
					"The lookup row changed during preparation.",
				);
			return lookupJsonRowContent(naming, row);
		},
	};
}
