import type { LookupOptionsSourceCarrier } from "@/lib/doc/lookupReferences";
import type { BlueprintDoc, Uuid } from "@/lib/domain";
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
import { toBoolean } from "@/lib/preview/xpath/coerce";
import {
	batchFixtureComparison,
	directExpressionChildren,
	evaluateSyntaxNode,
	parseAdmittedXPath,
	planFixtureComparison,
	xpathPredicateContext,
	xpathPredicateTest,
} from "@/lib/preview/xpath/evaluator";
import { isXPathBinaryOperation } from "@/lib/preview/xpath/operatorSemantics";
import {
	isXPathFunctionInputError,
	unpackXPathRuntimeValue,
	XPathFixtureIndexTypeError,
	XPathInvalidPathError,
	type XPathNode,
	XPathNodeSet,
	XPathNodesetCardinalityError,
} from "@/lib/preview/xpath/runtimeValues";
import type { EvalContext } from "@/lib/preview/xpath/types";
import {
	WorkerPatternRequired,
	wirePatternHandler,
} from "@/lib/preview/xpath/wirePatterns";
import { lookupOptionsNodeset } from "../lookupOptions";
import { chargeWork } from "../workMeter";
import type { FormNodeProjection } from "../xpath/formNodeProjection";

import { toWireNodes } from "../xpath/wire/fromExpression";
import { serializeWire } from "../xpath/wire/serialize";
import {
	choiceEvaluation,
	choiceNeedsWorker,
	unknownChoiceContext,
} from "./choiceDisplay";
import {
	type ChoiceProjectionFixtures,
	choiceFixtureResolver,
} from "./choiceProjection";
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
	"multi-select-contains",
	"call",
	"table-lookup",
	"table-rows",
	"filtered-nodes",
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
	"is-selected",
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

export function authoredPattern(node: Expression) {
	return (
		node.kind === "matches-pattern" ||
		(node.kind === "call" && node.fn === "replace")
	);
}

export function usesAuthoredPattern(predicate: Expression) {
	let found = false;
	walkExpression(predicate, {
		visitExpression(node) {
			if (authoredPattern(node)) found = true;
		},
	});
	return found;
}

/** A single operand has no logical operator on the wire. */
export function emittedChoicePredicate(expression: Expression): Expression {
	let node = expression;
	while (
		(node.kind === "and" || node.kind === "or") &&
		node.clauses.length === 1
	)
		node = node.clauses[0];
	return node;
}

/** Core can profile a leading equality or a selected() call on a
 * directly indexed child. A list of selected values emits an AND or OR. */
export function choiceIndexColumn(expression: Expression) {
	const predicate = emittedChoicePredicate(expression);
	const operand =
		predicate.kind === "eq" ||
		predicate.kind === "neq" ||
		(predicate.kind === "in" && predicate.values.length === 1)
			? predicate.left
			: predicate.kind === "multi-select-contains" &&
					predicate.values.length === 1
				? predicate.values[0]
				: predicate.kind === "call" && predicate.fn === "is-selected"
					? predicate.args[1]
					: undefined;
	if (operand?.kind !== "term" || operand.term.kind !== "table-column") return;
	const { columnId } = operand.term;
	if (typeof columnId === "string") return { ...operand.term, columnId };
}

export function indexedChoiceOperand(
	predicate: Expression,
	table: LookupTableDefinition,
): boolean {
	const column = choiceIndexColumn(predicate);
	if (!column || column.tableId !== table.id) return false;
	return table.columns.some(
		(c) => c.id === column.columnId && c.index === "indexed",
	);
}

function selectionProbe(
	predicate: Parameters<typeof evaluateSyntaxNode>[0],
	source: string,
) {
	if (predicate.name !== "Invoke") return;
	const name = predicate.getChild("FunctionName");
	const list = predicate.getChild("ArgumentList");
	if (!name || !list) return;
	const fn = source.slice(name.from, name.to);
	if (fn !== "selected" && fn !== "is-selected") return;
	const [operand, column] = directExpressionChildren(list);
	if (column?.name !== "NameTest") return;
	return { operand, column: source.slice(column.from, column.to) };
}

export function fixtureDeterminesChoices(
	carrier: LookupOptionsSourceCarrier,
	closedQuestions?: ReadonlyMap<Uuid, readonly string[] | { column: string }>,
	guardPatterns = false,
): boolean {
	let local = true;
	for (const predicate of carrier.predicates) {
		// Only the ordered scan can stop at a pattern and continue with
		// conditional results. Its arguments still need a closed context.
		const guarded = guardPatterns && usesAuthoredPattern(predicate);
		if (!guarded && choiceNeedsWorker(predicate)) return false;
		walkExpression(predicate, {
			visitExpression(node) {
				if (guarded && authoredPattern(node)) return;
				if (
					!fixtureOperators.has(node.kind) ||
					(node.kind === "call" && !fixtureFunctions.has(node.fn))
				)
					local = false;
			},
			visitTerm(term) {
				// A static option prints as its current string literal. Its
				// identity is resolved from the document, never from an answer.
				if (
					term.kind !== "literal" &&
					term.kind !== "choice" &&
					!(
						term.kind === "field" &&
						!term.filters &&
						!term.role &&
						closedQuestions?.has(term.uuid)
					) &&
					!(term.kind === "table-column")
				)
					local = false;
			},
		});
	}
	return local;
}

export function fixtureFilterRefused(error: unknown) {
	return (
		isXPathFunctionInputError(error) ||
		error instanceof XPathFixtureIndexTypeError ||
		error instanceof XPathInvalidPathError ||
		error instanceof XPathNodesetCardinalityError
	);
}

function isQueriedFormChoice(
	field: BlueprintDoc["fields"][string] | undefined,
) {
	return (
		field !== undefined &&
		"optionsSource" in field &&
		field.optionsSource.kind === "query"
	);
}

/** Per-answer state for a sequence of fixture rows. Only a row that
 * might have passed an earlier step can change a later step's rank. */
export interface ChoiceFilterSequence {
	possible: boolean;
	variable: boolean;
	mayFail: boolean;
	certainCounts: number[];
	/** The first predicate that admits at most one candidate, or -1. */
	singletonStep: number;
	unsafeProfile: (step: number) => boolean;
	unsafe: (step: number, clause?: number, length?: number) => boolean;
	shared: (step: number, clause?: number, length?: number) => boolean;
}

class UnknownChoicePosition extends Error {}

function unknownPosition(): never {
	throw new UnknownChoicePosition();
}

function unknownFilterOperand(error: unknown) {
	return (
		error instanceof WorkerPatternRequired ||
		error instanceof UnknownChoicePosition ||
		unknownChoiceContext(error)
	);
}

/** Core scalarizes both operands of every eager binary operator. A
 * device conversion can interrupt Preview before the other operand is
 * unpacked. Check it at this step, even if a later predicate, including
 * an ordinal, excludes this row. Never enter a skipped lazy branch. */
function checkScalarOperands(
	node: Parameters<typeof evaluateSyntaxNode>[0],
	source: string,
	context: EvalContext,
) {
	if (!isXPathBinaryOperation(node.name)) return;
	for (const operand of directExpressionChildren(node)) {
		try {
			unpackXPathRuntimeValue(evaluateSyntaxNode(operand, source, context));
		} catch (error) {
			if (!unknownFilterOperand(error)) throw error;
			checkScalarOperands(operand, source, context);
		}
	}
}

export function fixtureChoiceFilter(
	doc: BlueprintDoc,
	carrier: LookupOptionsSourceCarrier,
	table: LookupTableDefinition,
	predicatesToCheck = carrier.predicates,
	form?: FormNodeProjection,
	fixtures?: ChoiceProjectionFixtures,
	/** Only a full filter can start with a storage query. An isolated
	 * clause retains the conversion used in its original expression. */
	mode: "filter" | "predicate" | "conjunct" = "filter",
	positionRetries = 0,
) {
	const { source, owner } = carrier;
	const queried =
		owner.kind === "field"
			? isQueriedFormChoice(doc.fields[owner.fieldUuid])
			: doc.modules[owner.moduleUuid]?.caseListConfig?.searchInputs.some(
					(input) =>
						input.uuid === owner.inputUuid &&
						"options" in input &&
						input.options.kind === "query",
				);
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
					slot: queried ? "search_choice_rows" : "search_input_options",
					member: { searchInputUuid: owner.inputUuid },
				};
	const tables = [
		table,
		...(fixtures?.definitions.filter(({ id }) => id !== table.id) ?? []),
	];
	const types = slotContext(
		doc,
		ref,
		new Map(
			tables.map((definition) => [definition.id, lookupReadTypes(definition)]),
		),
	);
	if (!types) throw new Error("The choice list has no evaluation context.");
	const naming = lookupWireNaming(tables);
	const scope = {
		form,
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
	const nodesToCheck = wire.steps.at(-1)?.predicates ?? [];
	const predicates = nodesToCheck.map((predicate) =>
		serializeWire(predicate, { target: "preview" }),
	);
	const needed = new Set(
		predicates.flatMap(({ instances }) => [...instances].map(({ id }) => id)),
	);
	const resolveFixture = choiceFixtureResolver(
		doc,
		owner,
		tables,
		needed,
		fixtures,
	);
	const steps = predicates.map((printed, index) => {
		const source = printed.text;
		const guardPattern = printed.usesAuthoredPattern
			? wirePatternHandler(nodesToCheck[index], printed)
			: undefined;
		const [predicate] = directExpressionChildren(
			parseAdmittedXPath(source).topNode,
		);
		if (!predicate) throw new Error("The lookup row predicate is empty.");
		// Conjunctions convert their operands to booleans. Evaluating a
		// child as a standalone predicate would turn a number into a rank
		// and reject a nonempty string or a question's nodeset.
		const clauses: (typeof predicate)[] = [];
		function collect(node: typeof predicate) {
			if (node.name === "AndExpr") {
				for (const clause of directExpressionChildren(node)) collect(clause);
			} else clauses.push(node);
		}
		if (predicate.name === "AndExpr") collect(predicate);
		return {
			source,
			predicate,
			clauses,
			guardPattern,
			selection: selectionProbe(predicate, source),
		};
	});
	const counter = steps.map(() => 0);
	const empty: EvalContext = {
		contextPath: "",
		...choiceEvaluation,
		// ItemSetUtils evaluates storage operands at the question, whose
		// last step has multiplicity zero even in a repeated group. The
		// subsequent per-row context replaces this with a one-based rank.
		...(owner.kind === "field"
			? { position: 0 }
			: {
					position: undefined,
					checkPosition: () => {
						throw new XPathInvalidPathError(null);
					},
				}),
		getValue: () => {
			throw new XPathInvalidPathError(null);
		},
	};
	return (
		row: XPathNode,
		entry: EvalContext = empty,
		counts = counter,
		sequence?: ChoiceFilterSequence,
	) => {
		const outer = {
			...entry,
			resolveXPathInstance: (id: string) =>
				resolveFixture(id) ?? entry.resolveXPathInstance?.(id),
		};
		const indexed =
			mode === "filter" ? row.parent()?.indexedFixtureFields : undefined;
		let consumed = 0;
		if (indexed?.length) {
			// StorageBackedTreeRoot collects the operands of the whole
			// leading index query in the outer context before fetching
			// any rows. A failed match cannot suppress a later error.
			const base = new XPathNodeSet([row]);
			let matches = true;
			for (const [
				i,
				{ source, predicate, guardPattern, selection },
			] of steps.entries()) {
				const caller = guardPattern
					? { ...outer, invokeGeneratedFunction: guardPattern }
					: outer;
				const plan = planFixtureComparison(
					base,
					true,
					predicate,
					source,
					caller,
				);
				const operand =
					plan?.right ??
					(selection && indexed.includes(selection.column)
						? selection.operand
						: undefined);
				if (!operand || plan?.fallbackOnInvalidPath) break;
				// Fixtures only consume the initial equality/inequality
				// run. After selected(), all steps are also row predicates.
				const consume = !!plan && consumed === i;
				if (consume) consumed++;
				try {
					const value = unpackXPathRuntimeValue(
						evaluateSyntaxNode(operand, source, caller),
					);
					if ((consume || !plan) && typeof value !== "string")
						throw new XPathFixtureIndexTypeError();
					if (matches && consume && plan && !plan.select(value).size)
						matches = false;
				} catch (error) {
					if (!sequence || !unknownFilterOperand(error)) throw error;
					sequence.mayFail ||=
						error instanceof WorkerPatternRequired || sequence.unsafeProfile(i);
					sequence.possible ||= consume || sequence.mayFail;
					sequence.variable ||= consume;
				}
			}
			if (!matches) return false;
		}
		let eligible = mode === "filter" && !indexed?.length;
		let retries = positionRetries;
		return steps.every(({ source, predicate, clauses, guardPattern }, i) => {
			if (i < consumed) return true;
			// Different rows may occupy the chosen rank, but they never
			// survive that step together. Every subsequent predicate sees
			// its candidate at position one, even across intervening filters.
			const single =
				sequence && sequence.singletonStep >= 0 && i > sequence.singletonStep;
			const index = single ? 0 : (counts[i] ?? 0);
			const minimum = single ? 0 : (sequence?.certainCounts[i] ?? 0);
			if (!single) {
				counts[i] = index + 1;
				// A shared form condition keeps the whole sequence or none
				// of it. Only row-varying uncertainty can alter later ranks.
				if (sequence && !sequence.variable)
					sequence.certainCounts[i] = minimum + 1;
			}
			const caller = guardPattern
				? { ...outer, invokeGeneratedFunction: guardPattern }
				: outer;
			const context = xpathPredicateContext(caller, row, index);
			const span = index - minimum;
			let readRank = false;
			let proof = sequence;
			const unresolved = (error: unknown, clause?: number) => {
				if (!proof) throw error;
				if (unknownFilterOperand(error)) {
					// Only an ordinary row comparison scalarizes both operands.
					// A plain fixture can batch a leading attribute test.
					if (!eligible) {
						try {
							checkScalarOperands(
								clause === undefined ? predicate : clauses[clause],
								source,
								context,
							);
						} catch (failure) {
							if (!proof.possible || !fixtureFilterRefused(failure))
								throw failure;
							proof.mayFail = true;
						}
					}
					proof.possible = true;
					proof.variable ||= !proof.shared(i, clause, clauses.length);
					proof.mayFail ||= proof.unsafe(i, clause, clauses.length);
					return true;
				}
				if (!proof.possible || !fixtureFilterRefused(error)) throw error;
				proof.mayFail = true;
				proof.variable = true;
				return true;
			};
			if (eligible) {
				try {
					const batch = batchFixtureComparison(
						new XPathNodeSet([row]),
						true,
						predicate,
						source,
						caller,
					);
					if (batch) return batch.size !== 0;
					eligible = false;
				} catch (error) {
					return unresolved(error);
				}
			}
			const evaluate = () => {
				if (proof && clauses.length)
					return clauses.every((clause, at) => {
						try {
							return toBoolean(evaluateSyntaxNode(clause, source, context));
						} catch (error) {
							return unresolved(error, at);
						}
					});
				try {
					const value = evaluateSyntaxNode(predicate, source, context);
					if (mode === "conjunct") return toBoolean(value);
					const test = xpathPredicateTest(value);
					if (typeof test === "boolean") return test;
					if (!proof || !span || readRank) return test === context.position;
					if (test <= minimum || test > index + 1) return false;
					proof.possible = true;
					proof.variable = true;
					return true;
				} catch (error) {
					return unresolved(error);
				}
			};
			if (!sequence || !span) return evaluate();
			if (span > retries) {
				// Refuse to guess only when the predicate actually reads
				// this rank. A nested predicate has its own position.
				context.checkPosition = unknownPosition;
				return evaluate();
			}
			// Keep one rank throughout the predicate, including every
			// comparison, lazy branch and numeric result. Only a reached
			// position() requires a replay at the other possible ranks.
			context.checkPosition = () => {
				if (readRank) return;
				readRank = true;
				retries -= span;
				chargeWork("visit", span);
			};
			const combined = { ...sequence };
			let selected = false;
			let excluded = false;
			let refusal: unknown;
			for (let rank = index; rank >= minimum; rank--) {
				proof = { ...sequence };
				context.position = rank + 1;
				try {
					if (evaluate()) selected = true;
					else excluded = true;
				} catch (error) {
					if (!fixtureFilterRefused(error)) throw error;
					refusal = error;
				}
				combined.possible ||= proof.possible;
				combined.variable ||= proof.variable;
				combined.mayFail ||= proof.mayFail;
				if (!readRank) break;
			}
			if (!selected && !excluded) throw refusal;
			const mixed = (selected && excluded) || !!refusal;
			sequence.possible = combined.possible || mixed;
			sequence.variable = combined.variable || mixed;
			sequence.mayFail = combined.mayFail || !!refusal;
			return selected;
		});
	};
}
