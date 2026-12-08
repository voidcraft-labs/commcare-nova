/**
 * The admission probes: every subject the expression vocabulary admits slot
 * by slot, in every registered slot of the fixture documents
 * (`admissionFixture.ts`), each with the argument shapes that isolate a
 * slot's admission from its other checks. A probe's verdict is what
 * `checkExpression` answers (each error's code and reason) and where the
 * reader files each refusal (`checkErrorEntry`, resolved through the slot's
 * default), the record `baseline.generated.json` holds.
 */
import {
	checkErrorEntry,
	formRefusalEntry,
	slotEntries,
} from "@/lib/commcare/reader/expressions/findings";
import { slotContext } from "@/lib/domain/expression/context";
import { checkExpression } from "@/lib/domain/expression/typeChecker";
import { CALL_FUNCTIONS, type Expression } from "@/lib/domain/expression/types";
import { FUNCTION_REGISTRY } from "@/lib/domain/expressionFunctions";
import {
	type AdmissionSite,
	admissionSites,
	FIXTURE_TABLE,
	FIXTURE_TABLE_COLUMN,
	siteKey,
} from "./admissionFixture";

const lit = (value: string | number | boolean): Expression => ({
	kind: "term",
	term: { kind: "literal", value },
});
const textProp: Expression = {
	kind: "term",
	term: { kind: "prop", caseType: "patient", property: "p" },
};
const numberProp: Expression = {
	kind: "term",
	term: { kind: "prop", caseType: "patient", property: "n" },
};
const patientRows: Expression = {
	kind: "cases",
	source: "casedb",
	where: [
		{
			kind: "eq",
			left: { kind: "term", term: { kind: "case-row-type" } },
			right: { kind: "term", term: { kind: "case-type", caseType: "patient" } },
		},
	],
};
const tableRows: Expression = {
	kind: "table-rows",
	tableId: FIXTURE_TABLE,
	where: [],
};
const places: Expression = { kind: "locations", where: [] };

/** A call of `fn` at its least arity, each argument of the parameter's type. */
function callOf(fn: string, shape: "literal" | "typed"): Expression {
	const spec = FUNCTION_REGISTRY.get(fn);
	const count = spec?.minArgs ?? 0;
	const args = Array.from({ length: count }, (_, index) => {
		const type = spec?.paramTypes?.[index];
		if (shape === "typed") return type === "number" ? numberProp : textProp;
		return type === "number"
			? lit(1)
			: type === "boolean"
				? lit(true)
				: lit("a");
	});
	return { kind: "call", fn, args } as Expression;
}

/** Every probe: a subject and an argument shape, by name. */
export function admissionProbes(): ReadonlyMap<string, Expression> {
	const probes = new Map<string, Expression>();
	for (const fn of CALL_FUNCTIONS) {
		probes.set(`call:${fn}/literal`, callOf(fn, "literal"));
		probes.set(`call:${fn}/typed`, callOf(fn, "typed"));
		// The call as a predicate of the device's case rows, where a case
		// list's filter tests each row (`case-node-test`).
		probes.set(`call:${fn}/node-test`, {
			kind: "gt",
			left: {
				kind: "count",
				via: {
					...patientRows,
					where: [
						...(patientRows as { where: Expression[] }).where,
						callOf(fn, "literal"),
					],
				} as Expression,
			},
			right: lit(0),
		});
	}
	probes.set("arm:here", { kind: "here" });
	probes.set("arm:matches-pattern", {
		kind: "matches-pattern",
		left: lit("a"),
		pattern: "a",
	});
	probes.set("arm:matches-pattern/empty", {
		kind: "matches-pattern",
		left: lit("a"),
		pattern: "",
	});
	probes.set("arm:if/condition", {
		kind: "if",
		cond: { kind: "eq", left: lit("a"), right: lit("b") },
		// biome-ignore lint/suspicious/noThenProperty: an expression branch, not a thenable.
		then: { kind: "match-all" },
		else: { kind: "match-none" },
	});
	probes.set("arm:if/value", {
		kind: "if",
		cond: { kind: "eq", left: lit("a"), right: lit("b") },
		// biome-ignore lint/suspicious/noThenProperty: an expression branch, not a thenable.
		then: lit("x"),
		else: lit("y"),
	});
	probes.set("arm:switch/value", {
		kind: "switch",
		on: lit("a"),
		// biome-ignore lint/suspicious/noThenProperty: a switch case's branch, not a thenable.
		cases: [{ when: { kind: "literal", value: "a" }, then: lit("x") }],
		fallback: lit("y"),
	});
	probes.set("collection:cases", patientRows);
	probes.set("collection:count-cases", { kind: "count", via: patientRows });
	probes.set("collection:project-cases", {
		kind: "project",
		of: patientRows,
		value: { kind: "prop", caseType: "patient", property: "p" },
	});
	probes.set("collection:table-rows", tableRows);
	probes.set("collection:count-table-rows", { kind: "count", via: tableRows });
	probes.set("collection:project-table-rows", {
		kind: "project",
		of: tableRows,
		value: {
			kind: "table-column",
			tableId: FIXTURE_TABLE,
			columnId: FIXTURE_TABLE_COLUMN,
		} as never,
	});
	probes.set("collection:locations", places);
	probes.set("collection:count-locations", { kind: "count", via: places });
	probes.set("collection:project-locations", {
		kind: "project",
		of: places,
		value: { kind: "location-field", field: "name" } as never,
	});
	probes.set("collection:worker-groups", { kind: "worker-groups", where: [] });
	return probes;
}

/** One probe's verdict: `ok`, or each error as `code:reason>entry`. */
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
	if (outcome.errors.length === 0) return "ok";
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
