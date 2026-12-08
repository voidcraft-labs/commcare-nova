/**
 * The admission record: every cell the table decides, site by site with the
 * slots each site holds, in one document (`admission.generated.json`), so a
 * review sees each moved cell as a diff. `__tests__/cells.test.ts` holds the
 * record to the derivation, each cell to the baseline's verdict for its
 * slot's probe, and the Nova refusals to `novaRefusals.frozen.json`.
 */
import {
	type CallFacts,
	type CallShape,
	type Cell,
	siteCallCell,
	siteConditionalConditionCell,
	siteHereCell,
	sitePatternCell,
} from "./cells";
import { CALL_FUNCTIONS } from "./names.generated";
import {
	type ExpressionSite,
	type ExpressionSlotName,
	SITE_FACTS,
	type SiteFacts,
	SLOT_SITES,
} from "./sites";

/** One place a call can stand at a site, named for the record. */
export interface CallPlace {
	readonly name: string;
	readonly facts: CallFacts;
}

/** The places a call can stand at `site`: as the slot's value or as a test
 *  of a device case row, read by the device, by CommCare HQ's case search as
 *  well, or by that search alone (and the device check of its comparisons,
 *  which reads the slot without it). */
export function callPlaces(site: ExpressionSite): readonly CallPlace[] {
	const facts = SITE_FACTS[site];
	if (facts.ruleSet === "form")
		return [
			{
				name: "form logic",
				facts: {
					ruleSet: "form",
					nodeTest: false,
					serverSearch: false,
					serverOnly: false,
				},
			},
		];
	const readers: readonly {
		readonly name: string;
		readonly serverSearch: boolean;
		readonly serverOnly: boolean;
	}[] =
		site === "server-search"
			? [
					{ name: "HQ search only", serverSearch: true, serverOnly: true },
					{ name: "device check", serverSearch: false, serverOnly: false },
				]
			: facts.serverSearch === "always"
				? [{ name: "with HQ search", serverSearch: true, serverOnly: false }]
				: facts.serverSearch === "when-searchable"
					? [
							{ name: "device", serverSearch: false, serverOnly: false },
							{ name: "with HQ search", serverSearch: true, serverOnly: false },
						]
					: [{ name: "device", serverSearch: false, serverOnly: false }];
	return readers.flatMap((reader) =>
		[false, true].map((nodeTest) => ({
			name: `${nodeTest ? "case row test" : "value"}, ${reader.name}`,
			facts: {
				ruleSet: "record" as const,
				nodeTest,
				serverSearch: reader.serverSearch,
				serverOnly: reader.serverOnly,
			},
		})),
	);
}

/** Each shape the checker recognizes, with the function it calls. */
export const CALL_SHAPES: Readonly<Record<CallShape, string>> = {
	"answer-condition": "boolean",
	"case-leaf-text": "string",
	"search-result-sequence": "sum",
};

/** A cell as one line of the record. */
export function cellLabel(cell: Cell): string {
	if (cell.verdict === "held")
		return cell.within === undefined ? "held" : `held within ${cell.within}`;
	if (cell.owner === "nova") return `refused by Nova: ${cell.rule}`;
	switch (cell.evidence.kind) {
		case "handler-not-installed":
			return `refused by CommCare: ${cell.evidence.key} is not installed`;
		case "not-registered":
			return `refused by CommCare: ${cell.evidence.registry}:${cell.evidence.name} is not registered`;
		case "argument-not-text":
			return `refused by CommCare: ${cell.evidence.key} fails on argument ${cell.evidence.position + 1} that is not text`;
	}
}

/** Every cell of the table: a site, a subject, the place it stands, and its
 *  cell. */
export interface CellEntry {
	readonly site: ExpressionSite;
	readonly subject: string;
	readonly place: string;
	readonly cell: Cell;
}

export function admissionCells(): CellEntry[] {
	const cells: CellEntry[] = [];
	for (const site of Object.keys(SITE_FACTS) as ExpressionSite[]) {
		for (const place of callPlaces(site)) {
			for (const fn of CALL_FUNCTIONS)
				cells.push({
					site,
					subject: `call:${fn}`,
					place: place.name,
					cell: siteCallCell(fn, site, place.facts),
				});
			if (place.facts.ruleSet === "record" && !place.facts.nodeTest)
				for (const [shape, fn] of Object.entries(CALL_SHAPES))
					cells.push({
						site,
						subject: `shape:${shape}`,
						place: place.name,
						cell: siteCallCell(fn, site, {
							...place.facts,
							shape: shape as CallShape,
						}),
					});
		}
		cells.push({
			site,
			subject: "arm:here",
			place: "any",
			cell: siteHereCell(site),
		});
		cells.push({
			site,
			subject: "arm:matches-pattern",
			place: SITE_FACTS[site].ruleSet === "form" ? "form logic" : "record rule",
			cell: sitePatternCell(site, SITE_FACTS[site].ruleSet),
		});
		if (SITE_FACTS[site].ruleSet === "record")
			for (const serverSearch of conditionReaders(site))
				cells.push({
					site,
					subject: "arm:conditional-condition",
					place: serverSearch ? "with HQ search" : "device",
					cell: siteConditionalConditionCell(site, serverSearch),
				});
	}
	return cells;
}

function conditionReaders(site: ExpressionSite): readonly boolean[] {
	const reads = SITE_FACTS[site].serverSearch;
	return reads === "always"
		? [true]
		: reads === "when-searchable"
			? [false, true]
			: [false];
}

export interface SiteRecord {
	readonly slots: readonly ExpressionSlotName[];
	readonly facts: SiteFacts;
	/** By place, then by cell, the subjects that take it. */
	readonly cells: Readonly<Record<string, Readonly<Record<string, string[]>>>>;
}

export type AdmissionDocument = Readonly<Record<ExpressionSite, SiteRecord>>;

export function admissionDocument(): AdmissionDocument {
	const cells = new Map<
		ExpressionSite,
		Record<string, Record<string, string[]>>
	>();
	for (const entry of admissionCells()) {
		const places = cells.get(entry.site) ?? {};
		const byCell = places[entry.place] ?? {};
		const label = cellLabel(entry.cell);
		byCell[label] = [...(byCell[label] ?? []), entry.subject];
		places[entry.place] = byCell;
		cells.set(entry.site, places);
	}
	const sites = Object.keys(SITE_FACTS) as ExpressionSite[];
	const record = (site: ExpressionSite): SiteRecord => ({
		slots: (Object.keys(SLOT_SITES) as ExpressionSlotName[])
			.filter((slot) => SLOT_SITES[slot] === site)
			.sort(),
		facts: SITE_FACTS[site],
		cells: cells.get(site) ?? {},
	});
	return Object.fromEntries(
		sites.map((site) => [site, record(site)]),
	) as Record<ExpressionSite, SiteRecord>;
}

/** Every Nova refusal of the table, grouped as `site|place|rule` with the
 *  subjects it refuses, in table order. */
export function novaRefusals(): Record<string, string[]> {
	const refusals: Record<string, string[]> = {};
	for (const entry of admissionCells()) {
		if (entry.cell.verdict !== "refused" || entry.cell.owner !== "nova")
			continue;
		const key = `${entry.site}|${entry.place}|${entry.cell.rule}`;
		refusals[key] = [...(refusals[key] ?? []), entry.subject];
	}
	return refusals;
}
