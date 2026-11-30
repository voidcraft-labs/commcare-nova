import type { LookupOptionsSourceCarrier } from "@/lib/doc/lookupReferences";
import type { BlueprintDoc } from "@/lib/domain";
import { slotContext } from "@/lib/domain/expression/context";
import {
	type CallFunction,
	COMPARISON_KINDS,
	type Expression,
	type SlotContextRef,
} from "@/lib/domain/expression/types";
import { walkExpression } from "@/lib/domain/expression/walk";
import { lookupReadTypes } from "@/lib/domain/lookupRead";
import type { LookupTableDefinition } from "@/lib/lookup/types";
import {
	batchFixtureComparison,
	directExpressionChildren,
	evaluateSyntaxNode,
	parseAdmittedXPath,
	xpathPredicateContext,
	xpathPredicateMatches,
} from "@/lib/preview/xpath/evaluator";
import {
	XPathFixtureIndexTypeError,
	XPathInvalidPathError,
	type XPathNode,
	XPathNodeSet,
	XPathNodesetCardinalityError,
} from "@/lib/preview/xpath/runtimeValues";

import { lookupOptionsNodeset } from "../lookupOptions";

import { toWireNodes } from "../xpath/wire/fromExpression";
import { serializeWire } from "../xpath/wire/serialize";
import { lookupWireNaming } from "./naming";

/** These expressions depend only on the delivered fixture and the position
 * of each candidate. Run the actual emitted path, including the order of
 * successive predicates. A worker/session/form read needs its entry context. */
const fixtureOperators = new Set<Expression["kind"]>([
	"term",
	"match-all",
	"match-none",
	"and",
	"or",
	"not",
	...COMPARISON_KINDS,
	"arith",
	"double",
	"negate",
	"if",
	"coalesce",
	"switch",
	"concat",
	"is-blank",
	"between",
	"in",
	"match",
	"matches-pattern",
	"multi-select-contains",
	"call",
]);
const fixtureFunctions = new Set<CallFunction>([
	"abs",
	"acos",
	"asin",
	"atan",
	"atan2",
	"boolean",
	"boolean-from-string",
	"ceiling",
	"checklist",
	"cond",
	"contains",
	"cos",
	"count-selected",
	"ends-with",
	"exp",
	"floor",
	"index-of",
	"int",
	"join",
	"log",
	"log10",
	"lower-case",
	"max",
	"min",
	"normalize-space",
	"number",
	"pi",
	"position",
	"pow",
	"replace",
	"round",
	"selected-at",
	"sin",
	"sqrt",
	"string",
	"string-length",
	"substr",
	"substring-after",
	"substring-before",
	"sum",
	"tan",
	"translate",
	"upper-case",
	"weighted-checklist",
]);

export function fixtureDeterminesChoices(
	carrier: LookupOptionsSourceCarrier,
): boolean {
	let local = true;
	for (const predicate of carrier.predicates)
		walkExpression(predicate, {
			visitExpression(node) {
				if (
					!fixtureOperators.has(node.kind) ||
					(node.kind === "call" && !fixtureFunctions.has(node.fn))
				)
					local = false;
			},
			visitTerm(term) {
				if (
					term.kind !== "literal" &&
					!(
						term.kind === "table-column" &&
						term.tableId === carrier.source.tableId
					)
				)
					local = false;
			},
		});
	return local;
}

export function fixtureFilterRefused(error: unknown) {
	return (
		error instanceof XPathFixtureIndexTypeError ||
		error instanceof XPathInvalidPathError ||
		error instanceof XPathNodesetCardinalityError
	);
}

export function fixtureChoiceFilter(
	doc: BlueprintDoc,
	carrier: LookupOptionsSourceCarrier,
	table: LookupTableDefinition,
	predicatesToCheck = carrier.predicates,
) {
	const { source, owner } = carrier;
	const select =
		owner.kind === "field" ? doc.fields[owner.fieldUuid] : undefined;
	const queried =
		select &&
		"optionsSource" in select &&
		select.optionsSource.kind === "query";
	const ref: SlotContextRef =
		owner.kind === "field"
			? {
					entity: "field",
					uuid: owner.fieldUuid,
					slot: queried ? "choice_rows" : "lookup_options_source",
				}
			: {
					entity: "module",
					uuid: owner.moduleUuid,
					slot: "search_input_options",
					member: { searchInputUuid: owner.inputUuid },
				};
	const types = slotContext(
		doc,
		ref,
		new Map([[table.id, lookupReadTypes(table)]]),
	);
	if (!types) throw new Error("The choice list has no evaluation context.");
	const naming = lookupWireNaming([table]);
	const scope = {
		target: "preview",
		types,
		naming,
		instanceScope: owner.kind === "field" ? "xform" : "suite",
	} as const;
	const nodes: Expression = {
		kind: "table-rows",
		tableId: source.tableId,
		where: [...predicatesToCheck],
	};
	const wire = queried
		? toWireNodes(nodes, {
				...scope,
				bindings: { lookup: { naming, instanceScope: scope.instanceScope } },
			})
		: lookupOptionsNodeset({ ...source, filter: predicatesToCheck[0] }, scope);
	if (wire.k !== "path") throw new Error("The choice list needs a row path.");
	const predicates =
		wire.steps
			.at(-1)
			?.predicates.map(
				(predicate) => serializeWire(predicate, { target: "preview" }).text,
			) ?? [];
	const steps = predicates.map((source) => {
		const [predicate] = directExpressionChildren(
			parseAdmittedXPath(source).topNode,
		);
		if (!predicate) throw new Error("The lookup row predicate is empty.");
		return { source, predicate, reached: 0 };
	});
	// One counter per predicate. position() counts candidates left by all
	// preceding predicates, independently of page and transport boundaries.
	return (row: XPathNode) => {
		let eligible = true;
		return steps.every((step) => {
			const { source, predicate } = step;
			const index = step.reached++;
			const context = xpathPredicateContext(
				{ contextPath: "", position: undefined, getValue: () => undefined },
				row,
				index,
			);
			// A question's own instance supplies the outer context. A row-relative
			// field has no child at that question when the storage index reads it.
			const outer = {
				contextPath: "",
				position: undefined,
				getValue: () => {
					throw new XPathInvalidPathError(null);
				},
			};
			const batch = batchFixtureComparison(
				new XPathNodeSet([row]),
				eligible,
				predicate,
				source,
				outer,
			);
			if (batch) return batch.size !== 0;
			eligible = false;
			return xpathPredicateMatches(
				evaluateSyntaxNode(predicate, source, context),
				index,
			);
		});
	};
}
