/**
 * The admission probes: every subject the expression vocabulary admits slot
 * by slot, in every slot of the fixture documents (`admissionFixture.ts`).
 * Each probe's expression is data in `probes.generated.json`, written once
 * from the hand-kept function registry before the admission table replaced
 * it, so no probe is rebuilt from the table it holds: a row whose arity or
 * types move changes the probe's verdict, never the probe.
 *
 * A probe's verdict is what `checkExpression` answers (each error's code and
 * reason, or the type of an admitted expression) and where the reader files
 * each refusal (`checkErrorEntry`, resolved through the slot's default), the
 * record `baseline.generated.json` holds.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	checkErrorEntry,
	formRefusalEntry,
	slotEntries,
} from "@/lib/commcare/reader/expressions/findings";
import { slotContext } from "@/lib/domain/expression/context";
import { checkExpression } from "@/lib/domain/expression/typeChecker";
import type { Expression } from "@/lib/domain/expression/types";
import {
	type AdmissionSite,
	admissionSites,
	siteKey,
} from "./admissionFixture";

const PROBES = join(import.meta.dirname, "..", "probes.generated.json");

/** Every probe, by name, in recorded order. */
export function admissionProbes(): ReadonlyMap<string, Expression> {
	return new Map(
		Object.entries(
			JSON.parse(readFileSync(PROBES, "utf8")) as Record<string, Expression>,
		),
	);
}

/** One probe's verdict: `ok` with the admitted expression's type, or each
 *  error as `code:reason>entry`. */
export function probeVerdict(
	site: AdmissionSite,
	expression: Expression,
): string {
	const context = slotContext(site.doc, site.ref, site.lookupTypes);
	if (context === undefined) return "no-slot";
	let outcome: ReturnType<typeof checkExpression>;
	try {
		outcome = checkExpression(expression, context);
	} catch (error) {
		return `threw:${error instanceof Error ? error.message : String(error)}`;
	}
	if (outcome.errors.length === 0)
		return `ok:${JSON.stringify(
			outcome.type === undefined
				? null
				: { data: outcome.type.data, held: outcome.type.held },
		)}`;
	return outcome.errors
		.map((error) => {
			const answer = checkErrorEntry(
				error,
				site.doc,
				{ ref: site.ref },
				expression,
			);
			const entry =
				answer.entryId === "slot-default"
					? slotDefault(site, error.code)
					: answer.entryId;
			return `${error.code}${error.reason === undefined ? "" : `:${error.reason}`}>${entry}${answer.reason === (error.reason === undefined ? error.code : `${error.code}:${error.reason}`) ? "" : `(${answer.reason})`}`;
		})
		.join(" ; ");
}

function slotDefault(
	site: AdmissionSite,
	code: Parameters<typeof formRefusalEntry>[0],
): string {
	if (
		site.ref.slot === "search_input_predicate" ||
		site.ref.slot === "case_search_filter"
	)
		return "search-row";
	const refused = slotEntries(site.ref.slot).refused(site.doc, site.ref);
	return refused === "form-default" ? formRefusalEntry(code) : refused;
}

/** Every probe in every site that resolves: by site, then by verdict, the
 *  probes that reached it in probe order. */
export type AdmissionRecord = Record<string, Record<string, string[]>>;

export function characterize(): AdmissionRecord {
	const record: AdmissionRecord = {};
	const probes = admissionProbes();
	for (const site of admissionSites()) {
		if (slotContext(site.doc, site.ref, site.lookupTypes) === undefined)
			continue;
		const verdicts: Record<string, string[]> = {};
		for (const [name, expression] of probes) {
			const verdict = probeVerdict(site, expression);
			const named = verdicts[verdict] ?? [];
			named.push(name);
			verdicts[verdict] = named;
		}
		record[siteKey(site)] = verdicts;
	}
	return record;
}

/** The probes of `site` by name, from a record. */
export function siteVerdicts(
	record: AdmissionRecord,
	key: string,
): ReadonlyMap<string, string> {
	const verdicts = new Map<string, string>();
	for (const [verdict, names] of Object.entries(record[key] ?? {}))
		for (const name of names) verdicts.set(name, verdict);
	return verdicts;
}
