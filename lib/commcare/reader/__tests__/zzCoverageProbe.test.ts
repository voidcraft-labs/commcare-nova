// SCRATCH PROBE (never committed): reads hq-search with each proposed variant change.
import { readFileSync, writeFileSync } from "node:fs";
import { it } from "vitest";
import { laneInputOf, retainedBase } from "@/__tests__/helpers/retainedHqApps";
import { readForLane } from "@/proof/reader/laneReading";

const OUT = process.env.PROBE_OUT ?? "/tmp/probe.json";
const NAMES = (process.env.PROBE_NAMES ?? "").split(",").filter(Boolean);

type Change = { pointer: string; value: unknown };
type Probe = {
	changes: Change[];
	declaration?: {
		runsOnlyOn: "web-apps" | "android" | null;
		splitDatetime: boolean;
	};
	menu: number;
	base?: string;
	inputs?: number[];
};

const PROBES: Record<string, Probe> = JSON.parse(
	process.env.PROBE_JSON ??
		readFileSync(new URL("./zzCoverageProbe.json", import.meta.url), "utf8"),
);

function setAt(root: unknown, pointer: string, value: unknown) {
	const parts = pointer.split("/").slice(1);
	let node = root as Record<string, unknown> | unknown[];
	for (const part of parts.slice(0, -1))
		node = (node as Record<string, unknown>)[part] as typeof node;
	const last = parts[parts.length - 1] as string;
	if (Array.isArray(node) && last === "-") node.push(value);
	else (node as Record<string, unknown>)[last] = value;
}

it("probes", async () => {
	const results: Record<string, unknown> = {};
	for (const name of NAMES.length ? NAMES : Object.keys(PROBES)) {
		const probe = PROBES[name] as Probe;
		const base = retainedBase(probe.base ?? "hq-search");
		const source = JSON.parse(base.source.body as string);
		for (const change of probe.changes)
			setAt(source, change.pointer, structuredClone(change.value));
		const input = {
			...laneInputOf(base),
			source: { ...base.source, body: JSON.stringify(source) },
			...(probe.declaration && { declaration: probe.declaration }),
		};
		try {
			const reading = await readForLane(input as never);
			const entries = new Set<string>();
			const records: unknown[] = [];
			for (const line of reading.claims.split("\n")) {
				if (!line.trim()) continue;
				const record = JSON.parse(line);
				if (record.entry) entries.add(record.entry);
				if (
					typeof record.where === "string" &&
					record.where.startsWith(`/modules/${probe.menu}/search_config`)
				)
					records.push(record);
			}
			if (reading.kind === "read") {
				const doc = reading.doc;
				const uuid = doc.moduleOrder[probe.menu] as string;
				const list = doc.modules[uuid]?.caseListConfig;
				results[name] = {
					kind: reading.kind,
					declaration: reading.declaration,
					offered: reading.offered,
					searchInputs: (probe.inputs ?? []).map(
						(index) => list?.searchInputs[index],
					),
					groups: list?.searchInputGroups,
					filters: list?.searchFilters,
					records,
					entries: [...entries].filter((one) => one.startsWith("case-search/")),
				};
			} else
				results[name] = {
					kind: reading.kind,
					...("findings" in reading && { findings: reading.findings }),
					...("offered" in reading && { offered: reading.offered }),
					records,
				};
		} catch (error) {
			results[name] = { error: String(error) };
		}
		writeFileSync(OUT, JSON.stringify(results, null, 1));
		console.log(`PROBE ${name} ${JSON.stringify(results[name])}`);
	}
}, 1_800_000);
