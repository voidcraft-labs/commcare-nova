/**
 * The admission cells against the evidence and the checker's recorded
 * verdicts:
 * - every CommCare refusal names evidence the surface shows: a handler none
 *   of whose registrations evaluates the site, or a function HQ's case
 *   search does not register;
 * - each cell a fixture slot's probe reaches agrees with that probe's
 *   verdict in `baseline.generated.json`, which the checker recorded before
 *   the table replaced its lists, so the record cannot say a slot refuses
 *   what the commit gate accepts, or holds what it refuses;
 * - `admission.generated.json` equals the derivation (rewrite it with
 *   `NOVA_WRITE_ADMISSION=1` once a reviewed change moves a cell);
 * - the Nova refusals equal `novaRefusals.frozen.json`, which no write mode
 *   touches: an entry leaves it by hand when its cell moves to held, and
 *   one joins it only with the user's decision to narrow;
 * - every argument the table refuses because Core reads it as text has
 *   Core's own failure in the function vector golden, in every zone.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import surface from "@/lib/commcare/surface/surface.json";
import { slotContext } from "@/lib/domain/expression/context";
import { serverOnlySearchSlot } from "@/lib/domain/expression/profiles";
import { wholeExpressionPosition } from "@/lib/domain/expression/typeChecker";
import {
	type AdmissionDocument,
	admissionCells,
	admissionDocument,
	callPlaces,
	novaRefusals,
} from "../admission";
import {
	argumentCell,
	callCell,
	conditionalConditionCell,
	hereCell,
	patternCell,
} from "../cells";
import { FUNCTION_ROW_ENTRIES } from "../functions";
import { CALL_FUNCTIONS } from "../names.generated";
import { type ExpressionSite, SITE_FACTS } from "../sites";
import { FUNCTION_VECTORS } from "../vectors";
import { admissionSites, siteKey } from "./admissionFixture";
import { type AdmissionRecord, siteVerdicts } from "./admissionProbes";

const VOCABULARY = join(import.meta.dirname, "..");
const read = <T>(name: string): T =>
	JSON.parse(readFileSync(join(VOCABULARY, name), "utf8")) as T;

type Registration = { readonly at: string };
const items = surface.items as Record<
	string,
	{ readonly registrations?: readonly Registration[] }
>;

describe("the admission cells", () => {
	it("decide every stored call at every place of every site", () => {
		const cells = admissionCells();
		for (const site of Object.keys(SITE_FACTS) as ExpressionSite[])
			for (const place of callPlaces(site))
				expect(
					cells
						.filter(
							(cell) =>
								cell.site === site &&
								cell.place === place.name &&
								cell.subject.startsWith("call:"),
						)
						.map((cell) => cell.subject.slice("call:".length))
						.sort(),
					`${site} ${place.name}`,
				).toEqual([...CALL_FUNCTIONS].sort());
	});

	it("name surface evidence for every CommCare refusal", () => {
		const keys = new Set(Object.keys(items));
		const csql = [...keys].filter((key) => key.startsWith("csql-fn:"));
		expect(csql.length).toBeGreaterThan(0);
		for (const { site, subject, cell } of admissionCells()) {
			if (cell.verdict !== "refused" || cell.owner !== "commcare") continue;
			const evidence = cell.evidence;
			if (evidence.kind === "not-registered") {
				expect(keys.has(`${evidence.registry}:${evidence.name}`), subject).toBe(
					false,
				);
				continue;
			}
			// Every registration of the handler evaluates a site that holds it
			// or has not been shown to; none evaluates this one.
			const registrations = items[evidence.key]?.registrations ?? [];
			expect(registrations.length, evidence.key).toBeGreaterThan(0);
			const claimed = new Set(
				Object.values(SITE_FACTS).flatMap((facts) =>
					facts.here.kind === "installed" || facts.here.kind === "unverified"
						? facts.here.by
						: [],
				),
			);
			expect(
				registrations
					.map((registration) => registration.at)
					.filter((at) => !claimed.has(at)),
				`${site} ${subject}`,
			).toEqual([]);
		}
		// A site that holds the handler names registrations the surface has.
		for (const [site, facts] of Object.entries(SITE_FACTS))
			if (facts.here.kind === "installed") {
				const at = new Set(
					(items["jr-handler:here"]?.registrations ?? []).map(
						(registration) => registration.at,
					),
				);
				expect(facts.here.by.length, site).toBeGreaterThan(0);
				expect(
					facts.here.by.filter((by) => !at.has(by)),
					site,
				).toEqual([]);
			}
	});

	it("agree with each fixture slot's recorded verdicts", () => {
		const baseline = read<AdmissionRecord>("baseline.generated.json");
		const disagreements: string[] = [];
		for (const site of admissionSites()) {
			const context = slotContext(site.doc, site.ref, site.lookupTypes);
			if (context === undefined) continue;
			const key = siteKey(site);
			const verdicts = siteVerdicts(baseline, key);
			const slot = site.ref.slot;
			const disagree = (probe: string, cell: string) =>
				disagreements.push(
					`${key} ${probe}: the cell is ${cell}, the checker recorded ${verdicts.get(probe)}`,
				);
			const position = wholeExpressionPosition(context);
			for (const fn of CALL_FUNCTIONS) {
				const cell = callCell(fn, slot, {
					ruleSet: context.ruleSet,
					nodeTest: position === "case-node-test",
					serverSearch: context.profile.targets.has("CS"),
					serverOnly: serverOnlySearchSlot(context.profile),
				});
				if (cell.verdict === "held" && cell.within !== undefined) continue;
				for (const probe of [`call:${fn}/literal`, `call:${fn}/typed`]) {
					const verdict = verdicts.get(probe) ?? "";
					const refused =
						verdict.includes("arm-unavailable:call>") ||
						verdict.includes("arm-unavailable:device-datetime-default>");
					if (refused !== (cell.verdict === "refused"))
						disagree(probe, cell.verdict);
				}
			}
			const here = (verdicts.get("arm:here") ?? "").includes(
				"arm-unavailable:here>",
			);
			if (here !== (hereCell(slot).verdict === "refused"))
				disagree("arm:here", hereCell(slot).verdict);
			const pattern = (verdicts.get("arm:matches-pattern") ?? "").includes(
				"pattern-match-unavailable",
			);
			const patternHeld = patternCell(slot, context.ruleSet);
			if (pattern !== (patternHeld.verdict === "refused"))
				disagree("arm:matches-pattern", patternHeld.verdict);
			if (context.ruleSet === "record" && position === "condition") {
				const cell = conditionalConditionCell(
					slot,
					context.profile.targets.has("CS"),
				);
				const conditional = (verdicts.get("arm:if/condition") ?? "").includes(
					"arm-unavailable:if>",
				);
				if (conditional !== (cell.verdict === "refused"))
					disagree("arm:if/condition", cell.verdict);
			}
		}
		expect(disagreements).toEqual([]);
	});

	it("match the committed admission record", () => {
		const derived = admissionDocument();
		if (process.env.NOVA_WRITE_ADMISSION === "1") {
			writeFileSync(
				join(VOCABULARY, "admission.generated.json"),
				`${JSON.stringify(derived, null, "\t")}\n`,
			);
			return;
		}
		expect(derived).toEqual(
			read<AdmissionDocument>("admission.generated.json"),
		);
	});

	it("refuse for Nova exactly what the frozen refusals hold", () => {
		const frozen = read<Record<string, string[]>>("novaRefusals.frozen.json");
		const derived = novaRefusals();
		const added = Object.entries(derived).flatMap(([key, subjects]) =>
			subjects
				.filter((subject) => !frozen[key]?.includes(subject))
				.map((subject) => `${key} ${subject}`),
		);
		// A Nova refusal the frozen list lacks narrows what Nova admits.
		expect(added).toEqual([]);
		const released = Object.entries(frozen).flatMap(([key, subjects]) =>
			subjects
				.filter((subject) => !derived[key]?.includes(subject))
				.map((subject) => `${key} ${subject}`),
		);
		// A cell that moved to held leaves the frozen list in the same change.
		expect(released).toEqual([]);
	});
});

describe("an argument Core reads as text", () => {
	const goldenDirectory = join(
		process.cwd(),
		"proof/native/core/resources/function-vectors",
	);
	const goldens = ["utc.json", "new-york.json"].map(
		(name) =>
			JSON.parse(readFileSync(join(goldenDirectory, name), "utf8")) as {
				readonly zone: string;
				readonly vectors: readonly { id: string; kind: string }[];
			},
	);

	it("is refused only where Core's golden shows it fails on a number", () => {
		const refused = FUNCTION_ROW_ENTRIES.flatMap(([fn, row]) =>
			(row.textArguments ?? []).map((position) => ({ fn, position })),
		);
		expect(refused.length).toBeGreaterThan(0);
		for (const { fn, position } of refused) {
			expect(argumentCell(fn, position, "number").verdict, fn).toBe("refused");
			expect(argumentCell(fn, position, "text").verdict, fn).toBe("held");
			expect(argumentCell(fn, position, "nodes").verdict, fn).toBe("held");
			expect(argumentCell(fn, position, "unknown").verdict, fn).toBe("held");
			// The vectors that put a number at this position, each one Core's
			// failure in every zone the golden records.
			const numbers = FUNCTION_VECTORS.filter((vector) => {
				const arg = vector.args[position];
				return (
					vector.function === fn &&
					(arg?.kind === "number" || arg?.kind === "nan")
				);
			});
			expect(numbers.length, `${fn} argument ${position + 1}`).toBeGreaterThan(
				0,
			);
			for (const golden of goldens) {
				const answers = new Map(
					golden.vectors.map((answer) => [answer.id, answer.kind]),
				);
				for (const vector of numbers)
					expect(answers.get(vector.id), `${golden.zone} ${vector.id}`).toBe(
						"error",
					);
			}
		}
	});
});
