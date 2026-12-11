import { hqFixtureElementText } from "@/lib/commcare/lookup/hqFixtureText";
import "server-only";

import type { LookupJsonRowContent } from "@/lib/commcare/lookup/jsonRows";
import { ownRecordValue, recordFromEntries } from "@/lib/domain/records";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import {
	type CommCareApiError,
	type CommCareCredentials,
	HQ_MALFORMED_ANSWER,
} from "./http";
import type { HqLookupJsonDefinition } from "./lookupJson";
import {
	cleanLookupFixtureField,
	type LookupWorker,
	lookupDeviceWitness,
	readGlobalLookupRestoreWitness,
	readLookupWorkerRestore,
	type WorkerLookupRow,
} from "./lookupRestore";
import {
	readSelectedLookupDetails,
	verifyHqLookupDefinition,
} from "./lookupSource";
import type { HqFixtureRow, HqLookupRows, HqLookupTable } from "./lookupTables";
import { giveBackHeld } from "./memoryMeter";
import { HQ_LIST_MOVED } from "./readCollection";

/** ItemListsProvider.to_xml uses the definition's field order. No element is
 * emitted for [], one empty element for a missing field. XML 1.0 normalizes
 * raw text CR/CRLF to LF; ElementTree escapes attribute line breaks. */
export function lookupDeviceRow(
	table: Pick<HqLookupTable, "fields" | "itemAttributes">,
	row: Pick<HqFixtureRow, "fields" | "itemAttributes">,
): WorkerLookupRow | null {
	const attributes: [string, string][] = [];
	for (const name of table.itemAttributes) {
		const value = ownRecordValue(row.itemAttributes, name);
		if (value === undefined) return null;
		attributes.push([name, value]);
	}
	const fields = table.fields.flatMap((field) => {
		const name = cleanLookupFixtureField(field);
		const value = ownRecordValue(row.fields, field);
		const occurrences =
			value === undefined || typeof value === "string"
				? [{ value: value ?? "", properties: {} }]
				: value;
		return occurrences.map((item) => ({
			name,
			text: hqFixtureElementText(item.value),
			properties: item.properties,
		}));
	});
	return { attributes: recordFromEntries(attributes), fields };
}

/** Hash the ordered worker-visible projection while a publish stages its rows. */
export function lookupJsonFixtureWitness(definition: HqLookupJsonDefinition) {
	const observer = lookupDeviceWitness();
	const table = {
		fields: definition.fields.map(({ name }) => name),
		itemAttributes: definition.itemAttributes,
	};
	return {
		observe(row: LookupJsonRowContent) {
			const projected = lookupDeviceRow(table, row);
			if (!projected)
				throw new Error("A lookup row lost a declared attribute.");
			observer.observe(projected);
		},
		finish: observer.finish,
	};
}

/** Observe the index schema missing from the JSON list, bound to the same
 * selected table and its complete ordered row contents. */
export async function readGlobalLookupIndex(
	creds: CommCareCredentials,
	domain: string,
	table: HqLookupTable,
	rows: readonly HqFixtureRow[],
	binding: string,
	cancel?: AbortSignal,
) {
	const observed = await readGlobalLookupRestoreWitness(creds, domain, table, {
		binding,
		cancel,
	});
	if ("success" in observed) return observed;
	const inventory = lookupDeviceWitness();
	for (const row of rows) {
		const device = lookupDeviceRow(table, row);
		if (!device) return HQ_LIST_MOVED;
		inventory.observe(device);
	}
	const expected = inventory.finish();
	if (expected.count !== observed.count || expected.digest !== observed.digest)
		return HQ_LIST_MOVED;
	return (
		(await verifyHqLookupDefinition(creds, domain, table, cancel)) ?? {
			indexedFields: observed.indexedFields,
		}
	);
}

/** Complete a global table that HQ's ordered fixture list cannot serialize.
 * distinct scoped candidate IDs + independent authoritative cardinality establish
 * coverage. Equal visible rows never assign identities. Two observations check
 * the full ordered projection, definition and exact details including hidden blanks. */
export async function readVerifiedGlobalLookupRows(
	creds: CommCareCredentials,
	domain: string,
	table: HqLookupTable,
	options: {
		readonly binding: string;
		readonly candidates: readonly string[];
		readonly worker?: LookupWorker;
		readonly maxBytes: number;
		readonly cancel?: AbortSignal;
	},
): Promise<
	| (HqLookupRows & {
			readonly indexedFields: readonly string[];
			readonly indexedFieldSequence: readonly string[];
	  })
	| CommCareApiError
> {
	if (
		!table.isGlobal ||
		new Set(options.candidates).size !== options.candidates.length
	)
		return HQ_MALFORMED_ANSWER;
	const worker = options.worker ?? { username: creds.username };
	let first: { digest: string; workerId: string } | undefined;
	for (let pass = 0; pass < 2; pass++) {
		const before = await verifyHqLookupDefinition(
			creds,
			domain,
			table,
			options.cancel,
		);
		if (before) return before;
		const sample = await readLookupWorkerRestore(creds, domain, table, worker, {
			binding: options.binding,
			cancel: options.cancel,
		});
		if ("success" in sample) return sample;
		if (
			sample.read !== "full" ||
			sample.rows.length !== options.candidates.length
		)
			return HQ_LIST_MOVED;
		const details = await readSelectedLookupDetails(
			creds,
			domain,
			table,
			options.candidates,
			options.maxBytes,
			options.cancel,
		);
		if ("success" in details) return details;
		let kept = false;
		try {
			for (const [index, row] of details.rows.entries()) {
				const projected = lookupDeviceRow(table, row);
				if (
					projected === null ||
					canonicalJsonDigest(projected) !==
						canonicalJsonDigest(sample.rows[index])
				)
					return HQ_LIST_MOVED;
			}
			const indexedFieldSequence =
				sample.indexedFieldSequence ?? sample.indexedFields;
			const digest = canonicalJsonDigest([details.rows, indexedFieldSequence]);
			if (
				first &&
				(first.digest !== digest || sample.workerId !== first.workerId)
			)
				return HQ_LIST_MOVED;
			const after = await verifyHqLookupDefinition(
				creds,
				domain,
				table,
				options.cancel,
			);
			if (after) return after;
			if (pass === 1) {
				kept = true;
				return {
					rows: details.rows,
					bytes: details.bytes,
					totalCount: details.rows.length,
					indexedFields: sample.indexedFields,
					indexedFieldSequence,
				};
			}
			first = { digest, workerId: sample.workerId };
		} finally {
			if (!kept) giveBackHeld("text", details.bytes);
		}
	}
	throw new Error("Missing verified lookup observation.");
}
