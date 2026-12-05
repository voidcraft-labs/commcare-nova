import "server-only";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import type { CommCareCredentials } from "@/lib/commcare/hq/http";
import {
	readGlobalLookupRestoreWitness,
	type WorkerLookupRow,
} from "@/lib/commcare/hq/lookupRestore";
import { verifyHqLookupDefinition } from "@/lib/commcare/hq/lookupSource";
import type { HqLookupTable } from "@/lib/commcare/hq/lookupTables";
import type { ChoiceProjectionFixtures } from "@/lib/commcare/lookup/choiceProjection";
import { lookupLexicalSlots } from "@/lib/commcare/lookup/lexicalSlots";
import { withFixtureIndex } from "@/lib/commcare/lookup/row";
import {
	firstOversizedLookupSlot,
	lookupRuntimeValueFinding,
} from "@/lib/commcare/lookup/runtimeStrings";
import type { ValidationError } from "@/lib/commcare/validator/errors";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import type { BlueprintDoc } from "@/lib/domain";
import type { LookupTableId } from "@/lib/domain/lookupIds";
import type { LookupTableDefinition } from "@/lib/lookup/types";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import { verifyWorkerChoices, workerChoiceFindings } from "./workerChoiceProof";
import { workerFixtureRowBinder } from "./workerLookupRows";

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
	scratch: DisposableStack,
	cancel?: AbortSignal,
) {
	const local = new DisposableStack();
	try {
		const db = local.use(new DatabaseSync(""));
		db.exec(
			"PRAGMA journal_mode=OFF; PRAGMA cache_size=-1024; CREATE TABLE rows(position INTEGER PRIMARY KEY, payload BLOB NOT NULL); BEGIN",
		);
		const write = db.prepare("INSERT INTO rows VALUES(?,?)");
		const read = db.prepare("SELECT payload FROM rows WHERE position=?");
		const key = randomBytes(32);
		local.defer(() => {
			key.fill(0);
		});
		const nonce = (position: number) => {
			const iv = Buffer.alloc(12);
			iv.writeDoubleBE(position, 4);
			return iv;
		};
		const slots = [...lookupLexicalSlots(definition)];
		const bind = workerFixtureRowBinder(definition);
		let count = 0;
		let oversized: Record<string, string> | undefined;
		const seen = await readGlobalLookupRestoreWitness(creds, domain, table, {
			binding,
			cancel,
			stageRow(row) {
				count++;
				if (!oversized) {
					const bound = bind(row);
					oversized = firstOversizedLookupSlot(slots, bound)?.target;
				}
				const cipher = createCipheriv("aes-256-gcm", key, nonce(count));
				const encrypted = cipher.update(JSON.stringify(row), "utf8");
				write.run(
					count,
					Buffer.concat([encrypted, cipher.final(), cipher.getAuthTag()]),
				);
			},
		});
		if ("success" in seen) return seen;
		db.exec("COMMIT");
		const change = await verifyHqLookupDefinition(creds, domain, table, cancel);
		if (change) return change;
		const indexedFields = new Set(seen.indexedFields);
		const indexed = withFixtureIndex(definition, indexedFields);
		const digest = canonicalJsonDigest([
			binding,
			seen.workerId,
			seen.digest,
			seen.indexedFields,
		]);
		const proofs = new Map<string, readonly ValidationError[]>();
		let reads = 0;
		async function reopenRow(position: number) {
			if (++reads % 256 === 0) await setImmediate();
			cancel?.throwIfAborted();
			const payload = read.get(position)?.payload;
			if (!(payload instanceof Uint8Array))
				throw new Error("Missing staged worker lookup row.");
			const decipher = createDecipheriv("aes-256-gcm", key, nonce(position));
			decipher.setAuthTag(payload.subarray(-16));
			const body = Buffer.concat([
				decipher.update(payload.subarray(0, -16)),
				decipher.final(),
			]);
			return {
				row: bind(JSON.parse(body.toString("utf8")) as WorkerLookupRow),
			};
		}
		function docKey(doc: BlueprintDoc) {
			return canonicalJsonDigest(toPersistableDoc(doc));
		}
		scratch.use(local.move());
		return {
			digest,
			indexedFields,
			definition: indexed,
			findings(doc: BlueprintDoc) {
				return proofs.get(docKey(doc));
			},
			async verify(
				doc: BlueprintDoc,
				projectionFixtures?: ChoiceProjectionFixtures,
			) {
				const id = docKey(doc);
				if (proofs.has(id)) return;
				if (oversized) {
					proofs.set(id, [lookupRuntimeValueFinding(indexed, oversized)]);
					return;
				}
				const checked = await verifyWorkerChoices(
					doc,
					indexed,
					async function* () {
						for (let position = 1; position <= count; position++)
							yield await reopenRow(position);
					},
					{
						workerBinding: digest,
						rowCount: count,
						reopenRow,
						projectionFixtures,
					},
				);
				proofs.set(id, workerChoiceFindings(doc, indexed, checked));
			},
		};
	} finally {
		local.dispose();
	}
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
