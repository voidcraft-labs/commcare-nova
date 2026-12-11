import "server-only";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import type { WorkerLookupRow } from "@/lib/commcare/hq/lookupRestore";
import type { ChoiceProjectionFixtures } from "@/lib/commcare/lookup/choiceProjection";
import { coveringFixtureColumn } from "@/lib/commcare/lookup/fixtureIteration";
import { lookupLexicalSlots } from "@/lib/commcare/lookup/lexicalSlots";
import { lookupWireNaming } from "@/lib/commcare/lookup/naming";
import { withFixtureIndex } from "@/lib/commcare/lookup/row";
import {
	firstOversizedLookupSlot,
	lookupRuntimeValueFinding,
} from "@/lib/commcare/lookup/runtimeStrings";
import type { ValidationError } from "@/lib/commcare/validator/errors";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import type { BlueprintDoc } from "@/lib/domain";
import type { LookupTableDefinition } from "@/lib/lookup/types";
import { stagedLookupXPathInstance } from "@/lib/preview/engine/xpathInstances";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import { orderedWorkerRows } from "./workerChoiceOrder";
import { verifyWorkerChoices, workerChoiceFindings } from "./workerChoiceProof";
import { workerFixtureRowBinder } from "./workerLookupRows";

/**
 * Retain one worker's ordered device rows in ephemeral encrypted scratch.
 * The caller completes the fixture only after native identity and scope checks.
 * A restore position is never an inventory row identity.
 */
export function stageChoiceFixture(
	definition: LookupTableDefinition,
	scratch: DisposableStack,
	cancel?: AbortSignal,
) {
	const db = scratch.use(new DatabaseSync(""));
	db.exec(
		"PRAGMA journal_mode=OFF; PRAGMA cache_size=-1024; CREATE TABLE rows(position INTEGER PRIMARY KEY, payload BLOB NOT NULL); BEGIN",
	);
	const write = db.prepare("INSERT INTO rows VALUES(?,?)");
	const read = db.prepare("SELECT payload FROM rows WHERE position=?");
	const key = randomBytes(32);
	scratch.defer(() => {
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
	let reads = 0;
	let oversized: Record<string, string> | undefined;
	function readRow(position: number) {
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
		return { row: bind(JSON.parse(body.toString("utf8")) as WorkerLookupRow) };
	}
	async function reopenRow(position: number) {
		if (++reads % 256 === 0) await setImmediate();
		return readRow(position);
	}
	async function* rows() {
		for (let position = 1; position <= count; position++)
			yield await reopenRow(position);
	}
	return {
		stageRow(row: WorkerLookupRow) {
			count++;
			if (!oversized)
				oversized = firstOversizedLookupSlot(slots, bind(row))?.target;
			const cipher = createCipheriv("aes-256-gcm", key, nonce(count));
			const encrypted = cipher.update(JSON.stringify(row), "utf8");
			write.run(
				count,
				Buffer.concat([encrypted, cipher.final(), cipher.getAuthTag()]),
			);
		},
		finish(indexedFields: ReadonlySet<string>, digest: string) {
			db.exec("COMMIT");
			const indexed = withFixtureIndex(definition, indexedFields);
			const proofs = new Map<string, readonly ValidationError[]>();
			const docKey = (doc: BlueprintDoc) =>
				canonicalJsonDigest(toPersistableDoc(doc));
			return {
				digest,
				indexedFields,
				definition: indexed,
				rowCount: count,
				rows,
				reopenRow,
				async projectionInstance() {
					const naming = lookupWireNaming([indexed]).tableFor(indexed.id);
					const positions: number[] = [];
					const column = coveringFixtureColumn([...indexedFields]);
					if (column) {
						for await (const { position } of orderedWorkerRows(
							db,
							indexed,
							column,
							rows,
							reopenRow,
						))
							positions.push(position);
					} else {
						for (let position = 1; position <= count; position++)
							positions.push(position);
					}
					return (id: string) =>
						stagedLookupXPathInstance(
							id,
							naming,
							positions,
							(position) => readRow(position).row,
						);
				},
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
					const checked = await verifyWorkerChoices(doc, indexed, rows, {
						workerBinding: digest,
						rowCount: count,
						reopenRow,
						projectionFixtures,
					});
					proofs.set(id, workerChoiceFindings(doc, indexed, checked));
				},
			};
		},
	};
}

export type StagedChoiceFixture = ReturnType<
	ReturnType<typeof stageChoiceFixture>["finish"]
>;
