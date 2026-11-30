import "server-only";
import type { DatabaseSync } from "node:sqlite";
import { lookupReadNodes, resolveLookupRead } from "@/lib/commcare/lookup/read";
import { LookupRuntimeSlot } from "@/lib/commcare/lookup/runtimeStrings";
import type { LookupTableDefinition } from "@/lib/lookup/types";
import type { WorkerChoiceRow } from "./workerChoiceProof";

export interface PositionedChoiceRow {
	readonly position: number;
	readonly row: WorkerChoiceRow;
}

async function* physicalRows(rows: () => AsyncIterable<WorkerChoiceRow>) {
	let position = 0;
	for await (const row of rows()) yield { position: ++position, row };
}

/** Sort actual worker bytes in bounded runs. Only source ordinals go into
 * SQLite. Each merge opens at most eight keys from the pinned source at once.
 * Stable ties always use the physical position from its restore. */
export async function* orderedWorkerRows(
	db: DatabaseSync,
	table: LookupTableDefinition,
	field: string | undefined,
	rows: () => AsyncIterable<WorkerChoiceRow>,
	reopen: (position: number) => Promise<WorkerChoiceRow>,
): AsyncGenerator<PositionedChoiceRow> {
	if (!field) {
		yield* physicalRows(rows);
		return;
	}
	const column = table.columns.find((c) => c.wireName === field);
	const read = column && resolveLookupRead(table, column.id);
	if (!column || !read)
		throw new Error("The worker's lookup sort field is missing.");
	const id = column.id;
	const sortRead = read;
	async function key({ row, read: load }: WorkerChoiceRow): Promise<Buffer> {
		const atom = lookupReadNodes(row, id, sortRead).next().value;
		if (!atom) return Buffer.alloc(0);
		const external = load?.(atom);
		const parts: string[] = [];
		const slot = new LookupRuntimeSlot(false, (text) => parts.push(text));
		if (!external) slot.append(atom.text);
		else {
			const decoder = new TextDecoder("utf-8", {
				fatal: true,
				ignoreBOM: true,
			});
			for await (const chunk of external)
				for (let i = 0; i < chunk.length; i += 16384)
					slot.append(
						decoder.decode(chunk.subarray(i, i + 16384), { stream: true }),
					);
			slot.append(decoder.decode());
		}
		return Buffer.from(parts.join(""));
	}
	type Item = { position: number; key: Buffer };
	const compare = (a: Item, b: Item) =>
		Buffer.compare(a.key, b.key) || a.position - b.position;
	db.exec(
		"CREATE TEMP TABLE choice_order(run INTEGER, slot INTEGER, pos INTEGER, PRIMARY KEY(run,slot)) WITHOUT ROWID",
	);
	const append = db.prepare("INSERT INTO choice_order VALUES(?,?,?)");
	const entries = () =>
		db.prepare("SELECT pos FROM choice_order WHERE run=? ORDER BY slot");
	let run = 0;
	let batch: (Item & { row: WorkerChoiceRow })[] = [];
	let size = 0;
	function flush() {
		const sorted = batch.sort(compare);
		for (const [i, item] of sorted.entries()) append.run(run, i, item.position);
		run++;
		size = 0;
		batch = [];
	}
	try {
		for await (const item of physicalRows(rows)) {
			const sort = await key(item.row);
			const cost =
				sort.length + Buffer.byteLength(JSON.stringify(item.row.row)) + 128;
			if (size && size + cost > 2 * 1024 * 1024) flush();
			size += cost;
			batch.push({ ...item, key: sort });
		}
		if (!run) {
			for (const item of batch.sort(compare))
				yield { position: item.position, row: item.row };
			return;
		}
		if (batch.length) flush();
		let start = 0;
		const drop = db.prepare("DELETE FROM choice_order WHERE run>=? AND run<?");
		while (run - start > 1) {
			const end = run;
			for (let first = start; first < end; first += 8) {
				const stop = Math.min(first + 8, end);
				const streams = Array.from({ length: stop - first }, (_, i) =>
					entries().iterate(first + i),
				);
				const heads = new Map<number, Item>();
				async function advance(i: number) {
					const next = streams[i].next();
					if (next.done) heads.delete(i);
					else {
						const position = Number(next.value.pos);
						heads.set(i, { position, key: await key(await reopen(position)) });
					}
				}
				try {
					for (let i = 0; i < streams.length; i++) await advance(i);
					let slot = 0;
					while (heads.size) {
						let best: [number, Item] | undefined;
						for (const head of heads)
							if (!best || compare(head[1], best[1]) < 0) best = head;
						if (!best) throw new Error("Missing lookup sort run.");
						append.run(run, slot++, best[1].position);
						await advance(best[0]);
					}
				} finally {
					for (const stream of streams) stream.return?.();
				}
				drop.run(first, stop);
				run++;
			}
			start = end;
		}
		for (const { pos } of entries().iterate(start)) {
			const position = Number(pos);
			yield { position, row: await reopen(position) };
		}
	} finally {
		db.exec("DROP TABLE choice_order");
	}
}
