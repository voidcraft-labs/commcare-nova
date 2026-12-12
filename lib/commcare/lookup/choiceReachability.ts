import type { LookupOptionsSourceCarrier } from "@/lib/doc/lookupReferences";
import type { BlueprintDoc, Uuid } from "@/lib/domain";
import { formExpressionFacts } from "@/lib/domain/expression/context";
import { formStructure } from "@/lib/domain/expression/formStructure";
import { simplifyForEmission } from "@/lib/domain/expression/simplify";
import type { Expression, Term } from "@/lib/domain/expression/types";
import {
	walkExpression,
	walkExpressionTerms,
} from "@/lib/domain/expression/walk";
import type { LookupRead } from "@/lib/domain/lookupRead";
import { declaredPlatforms } from "@/lib/domain/platforms";
import type {
	LookupFixtureRow,
	LookupTableDefinition,
} from "@/lib/lookup/types";
import { previewPlatformRules } from "@/lib/preview/platform";
import { toNumber } from "@/lib/preview/xpath/coerce";
import { javaTrim } from "@/lib/preview/xpath/javaString";
import {
	XPathInvalidPathError,
	type XPathNode,
	XPathNodesetCardinalityError,
} from "@/lib/preview/xpath/runtimeValues";
import { chargeWork } from "../workMeter";
import {
	CHOICE_ANSWER_CHECK_LIMIT,
	type ChoiceAnswer,
	ChoiceAnswerLimitReached,
	type ChoiceDisplayGate,
	type ChoiceFormEntry,
	calculatedChoices,
	choiceAnswersWithDisplay,
	choiceAnswerWriter,
	choiceDisplayGates,
	choiceDisplayTest,
	choiceFormEntry,
	choiceNeedsWorker,
	externalResultQuestions,
	hiddenChoiceAnswers,
	listedChoiceValues,
	type ProjectionVisibility,
	unknownChoiceContext,
} from "./choiceDisplay";
import {
	authoredPattern,
	type ChoiceFilterSequence,
	choiceIndexColumn,
	emittedChoicePredicate,
	fixtureChoiceFilter,
	fixtureDeterminesChoices,
	fixtureFilterRefused,
	indexedChoiceOperand,
	usesAuthoredPattern,
} from "./choiceFixtureSelection";
import type { ChoiceProjectionFixtures } from "./choiceProjection";
import { coveringFixtureColumn, fixtureUsesIdSpans } from "./fixtureIteration";
import { lookupReadNodes, resolveLookupRead } from "./read";
import { type LookupFixtureShape, withFixtureIndex } from "./row";

export {
	CHOICE_ANSWER_CHECK_LIMIT,
	ChoiceAnswerLimitReached,
	type ChoiceFormEntry,
	unknownChoiceContext,
} from "./choiceDisplay";

/** In an equality between a row value and a single answer, the answer a
 * worker would have to give is also the partition of rows offered together.
 * Keep repeated predicates in order; ordinal predicates use the positions
 * left by their predecessors and cannot be treated as independent tests. */
export type ChoiceCondition = { indexedFirst: boolean } & (
	| {
			kind: "answer";
			read: LookupRead;
			answer: string;
			allowed?: readonly string[];
	  }
	| {
			kind: "prefix" | "suffix" | "substring";
			read: LookupRead;
			answer: string;
	  }
	| { kind: "literal"; read: LookupRead; text: string; equal: boolean }
);

/** Uncertain visibility widens a population without changing its filter.
 * A possible conflict then needs qualification, even when the filter alone
 * determines exactly which rows can share a saved code. */
interface ChoiceVisibility {
	possibleOnly?: true;
	answerCombinations?: true;
}

function uncertainVisibility(reason: "limit" | "unverified"): ChoiceVisibility {
	return {
		possibleOnly: true,
		...(reason === "limit" && { answerCombinations: true }),
	};
}

export type ChoicePopulation = ChoiceVisibility & ChoiceRowSelection;

type ChoiceRowSelection =
	| { kind: "all" | "none" }
	/** Rows a worker reaches depend on what they enter. Every row is checked
	 * as a superset, and a finding there is reported unverified.
	 * `answerCombinations`: the earlier answers have a closed list of values,
	 * but more combinations of them than `CHOICE_ANSWER_CHECK_LIMIT` allows. */
	| { kind: "during-entry"; mayFail?: true }
	| {
			kind: "fixture-filter";
			predicates: readonly Expression[];
			/** Substituting a blank prefix can widen the final result,
			 * but each real prefix still evaluates that column path. */
			widenedResult?: boolean;
			/** Only these leading predicates can be checked. A row that
			 * survives them can still reach an authored pattern. */
			uncheckedPattern?: true;
	  }
	| {
			kind: "closed-answers";
			/** Each earlier answer is either a finite list or the column that a leading equality requires it to match. */
			questions: ReadonlyMap<Uuid, readonly string[] | { column: string }>;
			gates?: readonly ChoiceDisplayGate[];
	  }
	| { kind: "ordinal"; positions?: ReadonlySet<number> }
	| {
			kind: "filtered";
			conditions: readonly ChoiceCondition[];
			gates?: readonly ChoiceDisplayGate[];
	  };

/** Core's substr uses zero-based UTF-16 offsets and an exclusive end.
 * Project the equivalent prefix test only for reachability, keeping the
 * parsed expression and its native spelling for Preview and publication. */
function stringTest(predicate: Expression) {
	if (predicate.kind === "match" && predicate.mode === "starts-with")
		return { ...predicate, kind: "prefix" as const };
	if (
		predicate.kind === "call" &&
		predicate.args.length === 2 &&
		(predicate.fn === "contains" || predicate.fn === "ends-with")
	) {
		return {
			kind:
				predicate.fn === "contains"
					? ("substring" as const)
					: ("suffix" as const),
			property: predicate.args[0],
			value: predicate.args[1],
		};
	}
	if (predicate.kind !== "eq") return;
	for (const [slice, prefix] of [
		[predicate.left, predicate.right],
		[predicate.right, predicate.left],
	] as const) {
		if (
			slice.kind !== "call" ||
			slice.fn !== "substr" ||
			slice.args.length !== 3 ||
			prefix.kind !== "term" ||
			prefix.term.kind !== "table-column" ||
			typeof prefix.term.columnId !== "string"
		)
			continue;
		const [property, start, end] = slice.args;
		if (
			start.kind !== "term" ||
			start.term.kind !== "literal" ||
			start.term.value !== 0 ||
			end.kind !== "call" ||
			end.fn !== "string-length" ||
			end.args.length !== 1
		)
			continue;
		const [argument] = end.args;
		if (
			argument.kind === "term" &&
			argument.term.kind === "table-column" &&
			argument.term.tableId === prefix.term.tableId &&
			argument.term.columnId === prefix.term.columnId
		)
			return { kind: "prefix" as const, property, value: prefix };
	}
}

/** Unknown answer inputs leave their parts unread. For finite answers
 * an uncertain transform may select nothing, even from a nonblank cell. */
export function choiceProjectionMode(
	expression: Expression,
	entry?: ChoiceFormEntry,
	exhausted = false,
) {
	if (!entry) {
		let reads = false;
		walkExpressionTerms(expression, (term) => {
			if (term.kind === "field") reads = true;
		});
		if (reads) return exhausted ? "limit" : "unread";
	}
	if (choiceNeedsWorker(expression)) return "uncertain";
	return "evaluate";
}

const TEXT_TRANSFORMS = new Set([
	"upper-case",
	"lower-case",
	"normalize-space",
	"string",
	"substring-before",
	"substring-after",
	"translate",
]);

/** If an unknown conversion stops evaluation, a clean superset settles
 * uniqueness, but cannot establish that a later operand will run safely.
 * Only scalar comparisons with total conversions are safe to skip. */
function totalAnswerFilter(
	expression: Expression,
	/** A form question has position zero. Neither outer context has a row. */
	context: LookupTableDefinition | "field" | "search-input",
) {
	const table = typeof context === "string" ? undefined : context;
	let total = true;
	walkExpression(expression, {
		visitExpression(node) {
			switch (node.kind) {
				case "term":
				case "eq":
				case "neq":
				case "lt":
				case "lte":
				case "gt":
				case "gte":
				case "and":
				case "or":
				case "not":
				case "if":
				case "concat":
				case "arith":
				case "negate":
				case "double":
					return;
				case "call":
					if (
						TEXT_TRANSFORMS.has(node.fn) ||
						node.fn === "number" ||
						node.fn === "int" ||
						(context !== "search-input" &&
							node.fn === "position" &&
							!node.args.length)
					)
						return;
			}
			total = false;
		},
		visitTerm(term) {
			if (term.kind === "literal" || term.kind === "choice") return;
			if (term.kind === "field" && !term.filters && !term.role) return;
			if (
				table &&
				term.kind === "table-column" &&
				term.tableId === table.id &&
				typeof term.columnId === "string"
			) {
				// A single ordinary cell always has a text value, even when
				// blank. Repeated declarations can fail scalar conversion and
				// a storage query can require a string on the other side.
				const read = resolveLookupRead(table, term.columnId);
				if (
					read?.column &&
					!read.column.repeated &&
					!read.column.index &&
					(read.declarationCount ?? 1) === 1
				)
					return;
			}
			total = false;
		},
	});
	return total;
}

/** Re-run a filter over a superset without its uncertain condition. */
export function choiceFilterFallback(
	error: unknown,
	doc: BlueprintDoc,
	carrier: LookupOptionsSourceCarrier,
	table: LookupTableDefinition,
	population: ChoicePopulation,
): ChoicePopulation | undefined {
	if (error instanceof ChoiceAnswerLimitReached) {
		// Running out of display alternatives partway through a row
		// cannot erase the equalities and text matches already proved.
		if (population.kind === "filtered")
			return {
				kind: "filtered",
				conditions: population.conditions,
				...uncertainVisibility("limit"),
			};
		return ANSWER_COMBINATIONS_EXCEEDED;
	}
	if (unknownChoiceContext(error))
		return {
			...choicePopulation(doc, carrier, table, "uncertain"),
			...(population.answerCombinations && { answerCombinations: true }),
		};
}

/** When a filter cannot run at all, checking every row can settle
 * uniqueness but cannot prove that an authored pattern will succeed. */
function uncheckedFilter(
	carrier: LookupOptionsSourceCarrier,
	table: LookupTableDefinition,
	visibility?: "limit" | "unverified",
): ChoicePopulation {
	const pattern = carrier.predicates.some(usesAuthoredPattern);
	const qualification = visibility ? uncertainVisibility(visibility) : {};
	// Even when no closed answer domain exists, earlier predicate steps
	// run in the fixture's own context. A step after the first unresolved
	// one cannot be moved forward: its position and reachability can change.
	if (pattern) {
		const prefix: Expression[] = [];
		for (const predicate of carrier.predicates) {
			if (!fixtureDeterminesChoices({ ...carrier, predicates: [predicate] }))
				break;
			prefix.push(predicate);
		}
		// Core collects the entire initial index query before retrieving
		// rows. An empty match cannot guard a later operand in that batch.
		const next = carrier.predicates[prefix.length];
		if (
			prefix.length &&
			next &&
			!(
				indexedChoiceOperand(next, table) &&
				prefix.every((step) => indexedChoiceOperand(step, table))
			)
		)
			return {
				kind: "fixture-filter",
				predicates: prefix,
				uncheckedPattern: true,
				widenedResult: true,
				...qualification,
			};
	}
	return {
		kind: "during-entry",
		...qualification,
		...(pattern && { mayFail: true }),
	};
}

export function projectedPopulation(
	carrier: LookupOptionsSourceCarrier,
	table: LookupTableDefinition,
	entry: Pick<ChoiceFormEntry, "possibleOnly" | "skipFilter">,
): ChoicePopulation {
	if (entry.skipFilter)
		return uncheckedFilter(carrier, table, entry.possibleOnly);
	return {
		kind: "fixture-filter",
		predicates: carrier.predicates,
		...(entry.possibleOnly && uncertainVisibility(entry.possibleOnly)),
	};
}

function emittedPredicates(carrier: LookupOptionsSourceCarrier) {
	return carrier.source.filter
		? [emittedChoicePredicate(simplifyForEmission(carrier.source.filter))]
		: carrier.predicates.map(emittedChoicePredicate);
}

export function choicePopulation(
	doc: BlueprintDoc,
	carrier: LookupOptionsSourceCarrier,
	table: LookupTableDefinition,
	mode: "normal" | "uncertain" = "normal",
): ChoicePopulation {
	const { source } = carrier;
	const predicates = emittedPredicates(carrier);
	// The question itself may be behind a cascade even when the filter
	// needs no answers. In that case only its ability to show matters.
	const whenShown = (
		population:
			| { kind: "all" }
			| Extract<ChoicePopulation, { kind: "fixture-filter" }>,
	): ChoicePopulation => {
		const gates = choiceDisplayGates(doc, carrier, new Map());
		if (typeof gates === "string")
			return { ...population, ...uncertainVisibility(gates) };
		return gates.some((gate) => !gate.hidden.size)
			? { kind: "none" }
			: population;
	};
	if (!predicates.length) return whenShown({ kind: "all" });
	const conditions: ChoiceCondition[] = [];
	const fieldFacts =
		carrier.location.formUuid &&
		formExpressionFacts(doc, carrier.location.formUuid)?.fields;
	const externalResults = externalResultQuestions(
		doc,
		fieldFacts?.keys() ?? [],
	);
	const sharedRow = (term: Extract<Term, { kind: "field" }>) => {
		const repeats = fieldFacts?.get(term.uuid)?.repeats;
		if (!repeats) return false;
		if (!repeats.length) return true;
		if (carrier.owner.kind !== "field" || term.spelling === "absolute")
			return false;
		const at = fieldFacts?.get(carrier.owner.fieldUuid)?.repeats;
		return repeats.every((id, depth) => id === at?.[depth]);
	};
	// A numeric response used as the predicate chooses one ordinal in the
	// candidate sequence. No two rows can be on the screen together.
	const [ordinal] = predicates;
	if (
		mode === "normal" &&
		predicates.length === 1 &&
		ordinal.kind === "call" &&
		ordinal.fn === "number" &&
		ordinal.args.length === 1
	) {
		const arg = ordinal.args[0];
		if (
			arg.kind === "term" &&
			arg.term.kind === "field" &&
			!arg.term.filters &&
			!arg.term.role &&
			sharedRow(arg.term)
		) {
			const field = doc.fields[arg.term.uuid];
			const listed = listedChoiceValues(doc, field, externalResults);
			const gates = choiceDisplayGates(
				doc,
				carrier,
				new Map([[arg.term.uuid, listed]]),
			);
			const visibility =
				typeof gates === "string" ? uncertainVisibility(gates) : {};
			const displayed = choiceDisplayTest(
				typeof gates === "string" ? [] : gates,
			);
			if (listed) {
				const positions = new Set<number>();
				for (const value of listed) {
					if (!displayed(() => value)) continue;
					try {
						const n = Math.trunc(toNumber(value, "unknown"));
						if (n > 0) positions.add(n);
					} catch (error) {
						if (!unknownChoiceContext(error)) throw error;
						return { kind: "ordinal", ...visibility, possibleOnly: true };
					}
				}
				return { kind: "ordinal", ...visibility, positions };
			}
			if (field?.kind === "single_select" || field?.kind === "text") {
				// A hidden blank supplies no positive position.
				if (!displayed(() => "1")) return { kind: "none" };
				return { kind: "ordinal", ...visibility };
			}
		}
	}
	const indexed = table.columns.some((column) => column.index === "indexed");
	// An optional free-text prefix can be empty. The final conjunction for
	// that entry evaluates the same column paths and contains every row a
	// nonempty prefix can offer. Earlier predicates retain their own order.
	// Substitution before a later positional predicate would change its ranks.
	let blankReachable = true;
	function widestTextMatch(predicate: Expression): Expression {
		if (predicate.kind === "and") {
			const [first, ...rest] = predicate.clauses;
			const clauses: [Expression, ...Expression[]] = [
				widestTextMatch(first),
				...rest.map(widestTextMatch),
			];
			return clauses.some((clause, i) => clause !== predicate.clauses[i])
				? { ...predicate, clauses }
				: predicate;
		}
		const match = stringTest(predicate);
		if (
			match?.value.kind !== "term" ||
			match.value.term.kind !== "field" ||
			match.value.term.filters ||
			match.value.term.role ||
			!sharedRow(match.value.term)
		)
			return predicate;
		const field = doc.fields[match.value.term.uuid];
		if (
			field?.kind !== "text" ||
			field.receiveFrom ||
			externalResults.has(field.uuid) ||
			field.androidApp ||
			field.relevant
		)
			return predicate;
		// A required or constrained answer may not reach the empty string.
		// The path to this column is still evaluated for every actual answer.
		if (field.default_value || field.required || field.validate) {
			if (predicate !== predicates.at(-1)) return predicate;
			blankReachable = false;
		}
		const blank: Expression = {
			kind: "term",
			term: { kind: "literal", value: "" },
		};
		if (predicate.kind === "match") return { ...predicate, value: blank };
		if (predicate.kind === "call")
			return { ...predicate, args: [predicate.args[0], blank] };
		return predicate;
	}
	const last = predicates[predicates.length - 1];
	const widest = mode === "normal" ? widestTextMatch(last) : last;
	if (widest !== last) {
		const candidate = [...predicates.slice(0, -1), widest];
		if (fixtureDeterminesChoices({ ...carrier, predicates: candidate }))
			return whenShown({
				kind: "fixture-filter",
				predicates: candidate,
				widenedResult: !blankReachable,
			});
	}
	// A pure string transform of form answers has one value throughout an
	// itemset evaluation. Equalities to it partition the rows even when its
	// image is unknown (e.g. locale-sensitive case conversion). That gives a
	// sufficient uniqueness proof, but an overlap alone is not a witness.
	function commonString(expr: Expression): boolean {
		if (expr.kind === "concat") return expr.parts.every(commonString);
		if (expr.kind === "call")
			return (
				TEXT_TRANSFORMS.has(expr.fn) &&
				expr.args.length > 0 &&
				expr.args.every(commonString)
			);
		if (expr.kind !== "term") return false;
		const term = expr.term;
		if (term.kind === "choice") return true;
		if (term.kind === "literal")
			return typeof term.value === "string" && !term.data_type;
		if (term.kind === "session-context")
			return ["userid", "username"].includes(term.field);
		return (
			term.kind === "field" &&
			!term.filters &&
			!term.role &&
			sharedRow(term) &&
			["text", "single_select"].includes(doc.fields[term.uuid]?.kind)
		);
	}
	let allowTransforms = false;
	// An equality with an answer that may not reach every row value only
	// shows rows that can be offered together, never rows that are.
	let limitedAnswer = false;
	let leadingIndex = indexed;
	const visit = (predicate: Expression): boolean => {
		const left =
			predicate.kind === "eq" || predicate.kind === "neq"
				? predicate.left
				: undefined;
		const column =
			left?.kind === "term" && left.term.kind === "table-column"
				? left.term.columnId
				: undefined;
		const indexedFirst =
			leadingIndex &&
			table.columns.some((c) => c.id === column && c.index === "indexed");
		leadingIndex = indexedFirst;
		if (predicate.kind === "match-all") return true;
		if (predicate.kind === "and") return predicate.clauses.every(visit);
		const match = stringTest(predicate);
		if (
			!indexedFirst &&
			match?.property.kind === "term" &&
			match.property.term.kind === "field" &&
			match.value.kind === "term" &&
			match.value.term.kind === "table-column"
		) {
			const answer = match.property.term;
			const column = match.value.term;
			const field = doc.fields[answer.uuid];
			if (
				!answer.filters &&
				!answer.role &&
				sharedRow(answer) &&
				field?.kind === "text" &&
				!field.receiveFrom &&
				!field.androidApp &&
				!externalResults.has(answer.uuid) &&
				!field.validate &&
				column.tableId === source.tableId &&
				typeof column.columnId === "string" &&
				resolveLookupRead(table, column.columnId)
			) {
				conditions.push({
					kind: match.kind,
					read: column.columnId,
					answer: answer.uuid,
					indexedFirst: false,
				});
				return true;
			}
		}
		if (predicate.kind !== "eq" && predicate.kind !== "neq") return false;
		for (const [column, other] of [
			[predicate.left, predicate.right],
			[predicate.right, predicate.left],
		] as const) {
			if (
				column.kind !== "term" ||
				column.term.kind !== "table-column" ||
				column.term.tableId !== source.tableId
			)
				continue;
			// Repeated reads use the device's scalar cardinality rule. A leading
			// row-attribute predicate can use Core's numeric type inference.
			if (
				!resolveLookupRead(table, column.term.columnId) ||
				(typeof column.term.columnId !== "string" &&
					"columnId" in column.term.columnId &&
					column.term.columnId.where !== undefined) ||
				(!indexed &&
					typeof column.term.columnId !== "string" &&
					"attributeId" in column.term.columnId)
			)
				return false;
			const read = column.term.columnId;
			if (other.kind !== "term") {
				// StorageBackedTreeRoot evaluates a leading indexed RHS once in
				// the caller's context. Even a length read there has one value
				// across the scan; the column then partitions rows by equality.
				if (
					allowTransforms &&
					predicate.kind === "eq" &&
					(commonString(other) ||
						(indexedFirst &&
							column === predicate.left &&
							match?.kind === "prefix"))
				) {
					conditions.push({
						indexedFirst,
						kind: "answer",
						read,
						answer: JSON.stringify(other),
					});
					return true;
				}
				continue;
			}
			const term = other.term;
			if (term.kind === "literal" && typeof term.value === "string") {
				conditions.push({
					indexedFirst,
					kind: "literal",
					read,
					text: term.value,
					equal: predicate.kind === "eq",
				});
				return true;
			}
			if (predicate.kind !== "eq") continue;
			if (
				term.kind === "input" &&
				!term.supplier &&
				carrier.owner.kind === "search-input"
			) {
				const sibling = doc.modules[
					carrier.owner.moduleUuid
				]?.caseListConfig?.searchInputs?.find(
					(input) => input.uuid === term.searchInputUuid,
				);
				if (sibling && sibling.kind !== "address") {
					if (
						sibling.kind === "hidden" ||
						sibling.hidden ||
						sibling.type !== "text"
					)
						limitedAnswer = true;
					conditions.push({
						kind: "answer",
						indexedFirst,
						read,
						answer: term.searchInputUuid,
					});
					return true;
				}
			}
			if (term.kind === "field" && !term.filters && !term.role) {
				const field = doc.fields[term.uuid];
				if (!sharedRow(term)) return false;
				if (field?.kind === "text" || field?.kind === "single_select") {
					// The worker can give every text, or every listed choice. A
					// constraint, a received answer, or choices Nova does not
					// list may leave a row value no answer reaches. A display
					// condition does not: while the question shows, any of
					// those answers can be given.
					const allowed =
						field.kind === "single_select"
							? listedChoiceValues(doc, field, externalResults)
							: undefined;
					if (
						field.validate ||
						field.receiveFrom ||
						externalResults.has(field.uuid) ||
						(field.kind === "text" && field.androidApp) ||
						(field.kind === "single_select" && !allowed)
					)
						limitedAnswer = true;
					conditions.push({
						indexedFirst,
						kind: "answer",
						read,
						answer: term.uuid,
						...(allowed && { allowed }),
					});
					return true;
				}
			}
			if (
				term.kind === "session-context" &&
				["username", "userid"].includes(term.field)
			) {
				conditions.push({
					indexedFirst,
					kind: "answer",
					read,
					answer: `session:${term.field}`,
				});
				return true;
			}
		}
		return false;
	};
	if (mode === "uncertain") {
		// Even if the phone's locale decides the answer, a string such
		// as upper-case(language) has one value across the entire list.
		// Keep each necessary equality. Dropping an unrecognized clause
		// is safe only if it cannot fail, including on later operands.
		allowTransforms = true;
		const retain = (predicate: Expression): boolean => {
			if (predicate.kind === "and") {
				leadingIndex = false;
				return predicate.clauses.every(retain);
			}
			return visit(predicate) || totalAnswerFilter(predicate, table);
		};
		if (!predicates.every(retain))
			return { kind: "during-entry", mayFail: true };
		return conditions.length
			? { kind: "filtered", conditions, possibleOnly: true }
			: { kind: "during-entry" };
	}
	if (predicates[0]?.kind === "match-none") return { kind: "none" };
	if (!predicates.every(visit)) {
		const questions = new Map<Uuid, readonly string[] | { column: string }>();
		// An equality on a preceding text answer binds that answer to the
		// current row. Subsequent predicates then have a concrete form
		// instance to read, including guards and positions within each group.
		for (const predicate of predicates) {
			if (predicate.kind !== "eq") break;
			const [field, column] =
				predicate.left.kind === "term" && predicate.left.term.kind === "field"
					? [predicate.left, predicate.right]
					: [predicate.right, predicate.left];
			if (
				field.kind !== "term" ||
				field.term.kind !== "field" ||
				field.term.filters ||
				field.term.role ||
				column.kind !== "term" ||
				column.term.kind !== "table-column"
			)
				break;
			const input = doc.fields[field.term.uuid];
			const read = column.term.columnId;
			const definition = table.columns.find((c) => c.id === read);
			if (
				input?.kind !== "text" ||
				!definition ||
				column.term.tableId !== table.id ||
				!sharedRow(field.term) ||
				fieldFacts?.get(input.uuid)?.repeats.length !== 0 ||
				input.receiveFrom ||
				input.androidApp ||
				externalResults.has(input.uuid) ||
				input.validate
			)
				break;
			questions.set(input.uuid, { column: definition.wireName });
		}
		for (const predicate of predicates)
			walkExpressionTerms(predicate, (term) => {
				if (
					term.kind !== "field" ||
					questions.has(term.uuid) ||
					term.filters ||
					term.role ||
					fieldFacts?.get(term.uuid)?.repeats.length !== 0
				)
					return;
				const field = doc.fields[term.uuid];
				// A directly read calculation gets its typed domain when
				// evaluating the dependencies of the display conditions.
				if (field?.kind === "hidden") {
					questions.set(term.uuid, []);
					return;
				}
				const listed = listedChoiceValues(doc, field, externalResults);
				if (listed) questions.set(term.uuid, listed);
			});
		if (
			questions.size &&
			carrier.owner.kind === "field" &&
			fieldFacts?.get(carrier.owner.fieldUuid)?.repeats.length === 0 &&
			fixtureDeterminesChoices(carrier, questions)
		) {
			const gates = choiceDisplayGates(
				doc,
				carrier,
				new Map(
					[...questions].map(([uuid, values]) => [
						uuid,
						Array.isArray(values) ? values : undefined,
					]),
				),
			);
			if (typeof gates === "string") {
				// A directly read Hidden Value still needs its calculation
				// domain. Otherwise only visibility is missing. Keep the
				// filter, including the branches a hidden answer can reach.
				for (const values of questions.values())
					if (!("column" in values) && !values.length)
						return gates === "limit"
							? ANSWER_COMBINATIONS_EXCEEDED
							: { kind: "during-entry" };
				return {
					kind: "closed-answers",
					questions,
					...uncertainVisibility(gates),
				};
			}
			for (const gate of gates)
				for (const [uuid, options] of gate.calculations)
					questions.set(uuid, [...options.keys()]);
			return {
				kind: "closed-answers",
				questions,
				...(gates.length ? { gates } : {}),
			};
		}
		allowTransforms = true;
		conditions.length = 0;
		leadingIndex = indexed;
		if (predicates.every(visit) && conditions.length)
			return gatedFiltered(doc, carrier, conditions, true);
		if (fixtureDeterminesChoices(carrier))
			return whenShown({
				kind: "fixture-filter",
				predicates: carrier.predicates,
			});
		return uncheckedFilter(carrier, table);
	}
	return conditions.length
		? gatedFiltered(doc, carrier, conditions, limitedAnswer)
		: whenShown({ kind: "all" });
}

/** The rows depend on the effective answers and on the question showing.
 * An unresolved display condition only allows a superset check. */
function gatedFiltered(
	doc: BlueprintDoc,
	carrier: LookupOptionsSourceCarrier,
	conditions: readonly ChoiceCondition[],
	possibleOnly: boolean,
): ChoicePopulation {
	const answers = new Map<Uuid, readonly string[] | undefined>();
	for (const condition of conditions) {
		if (condition.kind === "literal" || !doc.fields[condition.answer]) continue;
		const uuid = condition.answer as Uuid;
		// An answer any condition reads unlisted stays unlisted.
		const unlisted = answers.has(uuid) && answers.get(uuid) === undefined;
		answers.set(
			uuid,
			!unlisted && condition.kind === "answer" ? condition.allowed : undefined,
		);
	}
	const gates = choiceDisplayGates(doc, carrier, answers);
	return {
		kind: "filtered",
		conditions,
		...(possibleOnly && { possibleOnly: true as const }),
		...(typeof gates === "string" && uncertainVisibility(gates)),
		...(typeof gates !== "string" && gates.length ? { gates } : {}),
	};
}

/** The superset a closed-answers population falls back to past the limit. */
export const ANSWER_COMBINATIONS_EXCEEDED: ChoicePopulation = {
	kind: "during-entry",
	answerCombinations: true,
};

/** A filter that is one conjunction (one step's `and`, or several steps that
 * read no position) is true exactly when each clause is. Clauses that read
 * no common answer are independent: a row is reached under a combination of
 * answers exactly when each group of clauses holds under that combination's
 * values for the group. Evaluating each group over its own answers costs
 * their sum, not their product. An indexed query is a single dependency
 * group: Core inspects every leading operand before testing any row. */
function independentAnswerGroups(
	predicates: readonly Expression[],
	table: LookupTableDefinition,
	questions: readonly Uuid[],
	/** Answers that must share a group: each display condition's reads with the answer it hides. */
	links: readonly (readonly Uuid[])[] = [],
) {
	if (!predicates.length || predicatesReadFixtureOrder(predicates)) return;
	const clauses: {
		expressions: readonly Expression[];
		mode: "filter" | "predicate" | "conjunct";
	}[] = [];
	let leading = 0;
	while (
		leading < predicates.length &&
		indexedChoiceOperand(predicates[leading], table)
	)
		leading++;
	if (leading)
		clauses.push({ expressions: predicates.slice(0, leading), mode: "filter" });
	else if (predicates[0].kind === "eq" || predicates[0].kind === "neq")
		// A plain fixture can also batch a leading attribute comparison.
		return;
	for (const predicate of predicates.slice(leading)) {
		// A term extracted from an AND is converted to a boolean even
		// when it is alone in its group.
		if (predicate.kind === "and") {
			for (const expression of predicate.clauses)
				clauses.push({ expressions: [expression], mode: "conjunct" });
		} else clauses.push({ expressions: [predicate], mode: "predicate" });
	}
	const index = new Map(questions.map((uuid, i) => [uuid, i]));
	const reads = clauses.map(({ expressions }) => {
		const read = new Set<number>();
		for (const expression of expressions)
			walkExpressionTerms(expression, (term) => {
				const i = term.kind === "field" ? index.get(term.uuid) : undefined;
				if (i !== undefined) read.add(i);
			});
		return [...read];
	});
	const parent = questions.map((_, i) => i);
	const root = (i: number): number => {
		while (parent[i] !== i) i = parent[i];
		return i;
	};
	for (const [first, ...rest] of [
		...reads,
		...links.map((link) =>
			link.flatMap((uuid) => {
				const i = index.get(uuid);
				return i === undefined ? [] : [i];
			}),
		),
	])
		for (const other of rest) parent[root(other)] = root(first);
	const groups = new Map<
		number,
		{ clauses: typeof clauses; answers: number[] }
	>();
	for (const [i, clause] of clauses.entries()) {
		const key = reads[i].length ? root(reads[i][0]) : -1;
		const group = groups.get(key) ?? { clauses: [], answers: [] };
		group.clauses.push(clause);
		for (const answer of reads[i])
			if (!group.answers.includes(answer)) group.answers.push(answer);
		groups.set(key, group);
	}
	const covered = new Set([...groups.values()].flatMap((g) => g.answers));
	if (
		[...groups.keys()].filter((key) => key !== -1).length < 2 ||
		covered.size !== questions.length
	)
		return;
	return [...groups.values()];
}

/** The column that orders the row sequence for each declared reader. A
 * leading storage comparison replaces the ordinary iterator with a query.
 * With an equality the matching records are tied on its index key. An
 * Android ID-only query over one negative field still scans that index. */
export function choiceTraversalColumns(
	doc: BlueprintDoc,
	carrier: LookupOptionsSourceCarrier,
	table: LookupTableDefinition,
	count: number,
	possibleCoveringField?: string,
	platforms = declaredPlatforms(doc),
) {
	const indexed = table.columns.filter((c) => c.index === "indexed");
	if (!indexed.length) return [undefined];
	const covering =
		possibleCoveringField ??
		coveringFixtureColumn(indexed.map((c) => c.wireName));
	const predicates = emittedPredicates(carrier);
	let batched = false;
	let negative: string | null | undefined;
	for (const p of predicates) {
		// One value prints as equality. selected() can be profiled too
		// but the fixture does not consume it as a storage comparison.
		if (p.kind !== "eq" && p.kind !== "neq" && p.kind !== "in") break;
		const left = choiceIndexColumn(p);
		if (!left || left.tableId !== table.id) break;
		const column = indexed.find((c) => c.id === left.columnId);
		if (!column) break;
		batched = true;
		negative =
			p.kind === "neq" &&
			(negative === undefined || negative === column.wireName)
				? column.wireName
				: null;
	}
	const orders = platforms.map((platform) => {
		const strategy = previewPlatformRules(platform).fixtureIteration;
		if (batched)
			return strategy === "dense-id-spans" && negative ? negative : undefined;
		return fixtureUsesIdSpans(strategy, count) ? undefined : covering;
	});
	return [...new Set(orders)];
}

/** A filter can need a different fallback for each answer even when
 * all three columns are read directly. Keep the single numeric ordinal
 * on its existing path: at most one row can occupy that position. */
export function choiceFilterNeedsEntry(
	doc: BlueprintDoc,
	carrier: LookupOptionsSourceCarrier,
): "filter" | "display" | "fixture" | false {
	const [first] = carrier.predicates;
	if (
		carrier.predicates.length === 1 &&
		first.kind === "call" &&
		first.fn === "number" &&
		first.args[0]?.kind === "term" &&
		first.args[0].term.kind === "field"
	)
		return false;
	// Text equalities have a shared partition. Other operations can
	// coerce a value to a day number even without an explicit number().
	const reads = new Set<Uuid>();
	let plain = true;
	let guarded = false;
	for (const predicate of carrier.predicates) {
		walkExpression(predicate, {
			visitTerm(term) {
				if (term.kind === "field") reads.add(term.uuid);
				if (
					term.kind === "literal" &&
					(typeof term.value !== "string" || term.data_type)
				)
					plain = false;
			},
			visitExpression(node) {
				if (
					authoredPattern(node) ||
					(node.kind === "call" &&
						["upper-case", "lower-case", "number", "int"].includes(node.fn))
				)
					guarded = true;
				if (
					node.kind === "call" &&
					TEXT_TRANSFORMS.has(node.fn) &&
					node.fn !== "upper-case" &&
					node.fn !== "lower-case"
				)
					return;
				if (!["term", "eq", "neq", "and", "or", "not"].includes(node.kind))
					plain = false;
			},
		});
	}
	// A fixture-only filter can need a device conversion or a worker
	// pattern. It has one assignment, with the same positional semantics.
	if (!reads.size)
		return guarded && fixtureDeterminesChoices(carrier, undefined, true)
			? "fixture"
			: false;
	if (carrier.owner.kind !== "field" || !carrier.location.formUuid)
		return false;
	if (!plain || [...reads].some((id) => doc.fields[id]?.kind === "hidden"))
		return "filter";
	// A display condition can need the device only for some assignments.
	// Resolve it before deciding whether those need separate passes.
	const structure = formStructure(doc, carrier.location.formUuid);
	reads.add(carrier.owner.fieldUuid);
	for (const id of reads) {
		const parent = structure?.fields.get(id)?.parent;
		if (parent) reads.add(parent);
		const field = doc.fields[id];
		if (field && "relevant" in field && field.relevant) return "display";
	}
	return false;
}

/** Earlier answers considered when checking a choice list:
 * - `none`: no projection or device-sensitive filter needs an assignment;
 * - `grouped`: the completed display check can run with the grouped filter;
 * - `unlisted`: a projection reads an answer whose values Nova cannot list
 *   (a repeat, a received answer, a single choice whose default is computed
 *   or whose choices come from a table, a free text compared with more than
 *   string literals, or a calculation over unknown inputs);
 * - `limit`: a finite projection exceeded the work bound. Qualify the
 *   affected column on rows the filter can still reach.
 * - `listed`: each answer has a closed list of values (a single choice's
 *   fixed default among them), `combinations` assignments, and `gates` drops each
 *   combination a display condition hides (`ChoiceDisplayGate`). */
export type ProjectedChoiceAnswers =
	| { kind: "none" | "unlisted" | "limit" }
	| { kind: "grouped"; population: ChoicePopulation }
	| {
			kind: "listed";
			questions: readonly (readonly [Uuid, readonly ChoiceAnswer[]])[];
			combinations: number;
			positionRetries?: number;
			possibleOnly?: "unverified" | "limit";
			discardedWork?: number;
			skipFilter?: boolean;
			unresolved?: ReadonlySet<Uuid>;
			gates?: readonly ChoiceDisplayGate[];
	  };

/** A row projection can read earlier answers. For a single-choice answer the
 * choices give its domain. A text answer compared only to string literals
 * has one equivalence class per literal and one for every other spelling. */
export function projectedChoiceAnswers(
	doc: BlueprintDoc,
	carrier: LookupOptionsSourceCarrier,
	rowCount: number,
): ProjectedChoiceAnswers {
	const projections = Object.values(carrier.projections ?? {});
	const projected = new Set<Uuid>();
	for (const expr of projections)
		walkExpressionTerms(expr, (t) => {
			if (t.kind === "field") projected.add(t.uuid);
		});
	const reason = projected.size
		? "projection"
		: choiceFilterNeedsEntry(doc, carrier);
	if (!reason) return { kind: "none" };
	// A fixture-only filter needs no form occurrence, including in a
	// Search prompt or repeat. Its one assignment still reserves the
	// work of scanning the rows before spending work on display gates.
	const facts = carrier.location.formUuid
		? formExpressionFacts(doc, carrier.location.formUuid)?.fields
		: undefined;
	if (
		reason !== "fixture" &&
		(carrier.owner.kind !== "field" ||
			facts?.get(carrier.owner.fieldUuid)?.repeats.length !== 0)
	)
		return { kind: "unlisted" };
	const comparisons = new Map<Term, string>();
	const uses = new Map<Uuid, Term[]>();
	for (const expr of [...projections, ...carrier.predicates]) {
		walkExpression(expr, {
			visitExpression(node) {
				if (node.kind !== "eq" && node.kind !== "neq") return;
				for (const [a, b] of [
					[node.left, node.right],
					[node.right, node.left],
				]) {
					if (
						a.kind === "term" &&
						a.term.kind === "field" &&
						b.kind === "term" &&
						b.term.kind === "literal" &&
						typeof b.term.value === "string" &&
						!b.term.data_type
					)
						comparisons.set(a.term, b.term.value);
				}
			},
			visitTerm(term) {
				if (term.kind !== "field") return;
				const refs = uses.get(term.uuid) ?? [];
				refs.push(term);
				uses.set(term.uuid, refs);
			},
		});
	}
	const questions: (readonly [Uuid, readonly string[]])[] = [];
	// A free text's values here are classes of spellings: a display
	// condition reading it compares it with spellings the classes lump.
	const classes = new Set<Uuid>();
	const unresolved = new Set<Uuid>();
	const patternFilter = carrier.predicates.some(usesAuthoredPattern);
	let externalResults: ReadonlySet<Uuid> | undefined;
	for (const [id, refs] of uses) {
		const field = doc.fields[id];
		if (
			!field ||
			facts?.get(id)?.repeats.length !== 0 ||
			refs.some((t) => t.kind === "field" && (t.filters || t.role))
		)
			return { kind: "unlisted" };
		let values: readonly string[];
		if (!projected.size && "validate" in field && field.validate) {
			if (
				!patternFilter ||
				(field.kind !== "text" && field.kind !== "single_select")
			)
				return { kind: "unlisted" };
			// The constraint supplies no list of answers. An unknown value
			// still lets us evaluate the worker's guards in order.
			values = [""];
			unresolved.add(id);
		} else if (field.kind === "hidden") {
			values = [];
		} else if (field.kind === "text" && refs.every((t) => comparisons.has(t))) {
			const listed = new Set(refs.flatMap((t) => comparisons.get(t) ?? []));
			listed.add("");
			let other = "a";
			while (listed.has(other)) other += "a";
			listed.add(other);
			values = [...listed];
			classes.add(id);
		} else {
			externalResults ??= externalResultQuestions(doc);
			const listed = listedChoiceValues(doc, field, externalResults);
			if (listed) values = listed;
			else if (
				patternFilter &&
				!projected.has(id) &&
				(field.kind === "text" || field.kind === "single_select")
			) {
				// Keep one present node with an unknown value. Its pattern
				// cannot fail on a row excluded by an earlier predicate, or
				// in a branch that the worker never enters.
				values = [""];
				unresolved.add(id);
			} else return { kind: "unlisted" };
		}
		questions.push([id, values]);
	}
	// An uncertain filter must not discard finite saved values. Its
	// unfiltered rows are an upper bound for each assignment.
	const skipFilter = !fixtureDeterminesChoices(
		carrier,
		new Map(questions),
		true,
	);
	// Preserve the grouped filter path when separate passes cannot run.
	if (
		!projected.size &&
		(skipFilter ||
			questions.reduce(
				(count, [, values]) => count * values.length,
				Math.max(rowCount, 1),
			) > CHOICE_ANSWER_CHECK_LIMIT)
	)
		return { kind: "none" };
	const visibility: ProjectionVisibility = {
		unknown: new Set(),
		reserve(known, pending) {
			const hidden = hiddenChoiceAnswers(known);
			let combinations = 1;
			for (const [id, values] of questions) {
				const count = calculatedChoices(known, id)?.size ?? values.length;
				combinations *= count + Number(pending.has(id) || hidden.has(id));
			}
			return projectedWork(known, combinations, rowCount);
		},
	};
	const gates = choiceDisplayGates(
		doc,
		carrier,
		new Map(
			questions.map(([id, values]) => [
				id,
				classes.has(id) || unresolved.has(id) ? undefined : values,
			]),
		),
		visibility,
	);
	// A visibility check can be inconclusive while a projection's own
	// inputs are finite. Keep checking the superset and qualify its findings.
	if (
		typeof gates === "string" &&
		questions.some(([, values]) => !values.length)
	)
		return { kind: gates === "limit" ? "limit" : "unlisted" };
	const known = typeof gates === "string" ? [] : gates;
	if (known.some((gate) => !gate.hidden.size))
		return { kind: "listed", questions: [], combinations: 0 };
	// With direct columns and ordinary comparisons the only reason to
	// separate assignments is a display verdict that differs in certainty.
	// Reuse the evaluated gates in a single pass over all the rows.
	if (reason === "display" && !known.some((gate) => gate.uncertain?.size)) {
		const uncertain =
			typeof gates === "string" ? gates : visibility.possibleOnly;
		if (uncertain) return { kind: "none" };
		return {
			kind: "grouped",
			population: {
				kind: "closed-answers",
				questions: new Map(questions),
				gates: known,
			},
		};
	}
	const hidden = hiddenChoiceAnswers(known);
	const resolved = questions.map(([id, values]) => {
		const options = calculatedChoices(known, id);
		const domain = options ? [...options.keys()] : values;
		return [
			id,
			typeof gates === "string" || visibility.unknown.has(id) || hidden.has(id)
				? [...domain, null]
				: domain,
		] as const;
	});
	const listed = {
		kind: "listed" as const,
		questions: resolved,
		combinations: resolved.reduce(
			(product, [, values]) => product * values.length,
			1,
		),
		...(known.length ? { gates: known } : {}),
		possibleOnly: typeof gates === "string" ? gates : visibility.possibleOnly,
		discardedWork: visibility.discardedWork,
		...(unresolved.size && { unresolved }),
		skipFilter,
	};
	const remaining =
		CHOICE_ANSWER_CHECK_LIMIT -
		(listed.discardedWork ?? 0) -
		projectedWork(known, listed.combinations, rowCount) -
		known.reduce((work, gate) => work + gate.work, 0);
	if (remaining < 0) return { kind: projected.size ? "limit" : "none" };
	// Both traversal orders give each (answer, row) the same share of
	// the unused work. Try at most eight ranks including the first one.
	const visits = listed.combinations * rowCount;
	const positionRetries =
		visits > 0 ? Math.min(7, Math.floor(remaining / visits)) : 0;
	return { ...listed, positionRetries };
}

/** Count the rows each assignment has to check and the alternatives
 * it may have to inspect to decide whether a question shows. */
function projectedWork(
	gates: readonly ChoiceDisplayGate[],
	combinations: number,
	rowCount: number,
) {
	let work = Math.max(1, rowCount);
	for (const gate of gates) {
		let alternatives = 0;
		for (const masks of gate.hidden.values())
			if (masks.length > 1) alternatives = Math.max(alternatives, masks.length);
		work += alternatives;
	}
	return work * combinations;
}

/** One byte per row and finite assignment. A later path can fail on
 * some devices while a choice remains possible on others. */
export const FILTER_SELECTED = 1;
export const FILTER_POSSIBLE = 2;
export const FILTER_FAILED = 4;

/** A single reusable form and predicate for all finite assignments. Store
 * only the ordinal of each visible assignment and whether it is uncertain.
 * The ordinal lets a streamed row restore an assignment without replaying
 * any display conditions or allocating another form. */
export function prepareProjectedChoices(
	doc: BlueprintDoc,
	carrier: LookupOptionsSourceCarrier,
	table: LookupTableDefinition,
	answers: Extract<ProjectedChoiceAnswers, { kind: "listed" }>,
	fixtures?: ChoiceProjectionFixtures,
) {
	const { questions } = answers;
	const entry = questions.length ? choiceFormEntry(doc, carrier) : undefined;
	const status = {
		possibleOnly: answers.possibleOnly,
		skipFilter: answers.skipFilter,
	};
	const displayed = choiceDisplayTest(
		answers.gates ?? [],
		undefined,
		undefined,
		true,
		() => {
			status.possibleOnly ??= "unverified";
		},
	);
	const write = entry
		? questions.map(([uuid]) => {
				if (!answers.unresolved?.has(uuid))
					return choiceAnswerWriter(entry, answers.gates ?? [], uuid);
				const path = entry.pathOf(uuid);
				return (answer: ChoiceAnswer) => {
					entry.instance.setGeneratedRelevance(path, answer !== null);
					entry.instance.write(path, answer === null ? "" : null);
				};
			})
		: [];
	const assignment = new Map<Uuid, ChoiceAnswer>();
	const ordinals = new Uint32Array(answers.combinations);
	const uncertain = new Uint8Array(answers.combinations);
	let count = 0;
	function add(i: number, ordinal: number) {
		if (i === questions.length) {
			status.possibleOnly = answers.possibleOnly;
			if (displayed((uuid) => assignment.get(uuid))) {
				ordinals[count] = ordinal;
				uncertain[count++] = Number(!!status.possibleOnly);
			}
			return;
		}
		const [id, values] = questions[i];
		for (const [index, value] of values.entries()) {
			assignment.set(id, value);
			add(i + 1, ordinal * values.length + index);
		}
	}
	if (answers.combinations) add(0, 0);
	const matches =
		count && !status.skipFilter && carrier.predicates.length
			? fixtureChoiceFilter(
					doc,
					carrier,
					table,
					carrier.predicates,
					entry?.projection,
					fixtures,
					"filter",
					answers.positionRetries,
				)
			: undefined;
	const predicates = emittedPredicates(carrier);
	const ordered = predicatesReadFixtureOrder(predicates);
	// A literal ordinal can admit only one row, even when the rank
	// depends on which candidates survived an earlier device conversion.
	// In an AND only an explicit equality to position() constrains the
	// rank. A bare number there is just a boolean.
	function requiresPosition(test: Expression): boolean {
		if (test.kind === "and") return test.clauses.some(requiresPosition);
		if (test.kind !== "eq") return false;
		const at = (position: Expression, value: Expression) =>
			position.kind === "call" &&
			position.fn === "position" &&
			!position.args.length &&
			value.kind === "term" &&
			value.term.kind === "literal" &&
			typeof value.term.value === "number";
		return at(test.left, test.right) || at(test.right, test.left);
	}
	const singletonStep = predicates.findIndex(
		(predicate) =>
			requiresPosition(predicate) ||
			(predicate.kind === "term" &&
				predicate.term.kind === "literal" &&
				typeof predicate.term.value === "number"),
	);
	const risks = new Map<Expression, boolean>();
	const sharedConditions = new Map<Expression, boolean>();
	const conjunctions = predicates.map((predicate) => {
		const clauses: Expression[] = [];
		function collect(node: Expression) {
			if (node.kind === "and") {
				for (const clause of node.clauses) collect(clause);
			} else clauses.push(node);
		}
		collect(predicate);
		return clauses;
	});
	function condition(step: number, clause?: number, length?: number) {
		const clauses = conjunctions[step];
		return clause !== undefined && clauses && clauses.length === length
			? clauses[clause]
			: predicates[step];
	}
	function shared(step: number, clause?: number, length?: number) {
		const predicate = condition(step, clause, length);
		if (!predicate) return false;
		const known = sharedConditions.get(predicate);
		if (known !== undefined) return known;
		let uniform = !predicatesReadFixtureOrder([predicate]);
		walkExpression(predicate, {
			visitExpression(node) {
				if (
					node.kind === "table-rows" ||
					node.kind === "table-lookup" ||
					node.kind === "filtered-nodes" ||
					(node.kind === "call" && !node.args.length)
				)
					uniform = false;
			},
			visitTerm(term) {
				if (
					term.kind !== "literal" &&
					term.kind !== "choice" &&
					!(term.kind === "field" && !term.filters && !term.role)
				)
					uniform = false;
			},
		});
		sharedConditions.set(predicate, uniform);
		return uniform;
	}
	function unsafeProfile(step: number) {
		// selected() profiles only its first argument. If a locale changes
		// a spelling, the conversion still produces text. The second
		// argument is scalarized only when a row reaches the actual test.
		const probe = emittedChoicePredicate(predicates[step]);
		const selection =
			probe.kind === "multi-select-contains"
				? probe.property
				: probe.kind === "call" && probe.fn === "is-selected"
					? probe.args[0]
					: undefined;
		if (selection?.kind === "call" && TEXT_TRANSFORMS.has(selection.fn))
			return !totalAnswerFilter(selection, carrier.owner.kind);
		return unsafe(step);
	}
	function unsafe(step: number, clause?: number, length?: number) {
		const predicate = condition(step, clause, length);
		if (!predicate) return true;
		const known = risks.get(predicate);
		if (known !== undefined) return known;
		if (totalAnswerFilter(predicate, table)) {
			risks.set(predicate, false);
			return false;
		}
		const fallback = choicePopulation(
			doc,
			{
				...carrier,
				source: { ...carrier.source, filter: undefined },
				predicates: [predicate],
			},
			table,
			"uncertain",
		);
		const risk = fallback.kind === "during-entry" && !!fallback.mayFail;
		risks.set(predicate, risk);
		return risk;
	}
	// Both snapshot and streamed checks follow the same sequence for
	// each answer and device order. A row-specific uncertainty cannot
	// change an earlier result or turn a later refusal into a guess.
	function scan(size: number, width = count) {
		const results = new Uint8Array(width * size);
		const possible = new Uint8Array(width);
		const sequences: { proof: ChoiceFilterSequence; counts: number[] }[] = [];
		const perAnswer = size > 1 && ordered;
		return {
			test(row: XPathNode, position: number, index = 0) {
				const slot = perAnswer ? index : 0;
				const state = sequences[slot] ?? {
					proof: {
						possible: false,
						variable: false,
						mayFail: false,
						certainCounts: [],
						singletonStep,
						unsafeProfile,
						unsafe,
						shared,
					},
					counts: [],
				};
				sequences[slot] = state;
				const { proof, counts } = state;
				if (size === 1) {
					counts.length = 0;
					proof.certainCounts.length = 0;
				}
				proof.possible = false;
				proof.variable = false;
				proof.mayFail = false;
				chargeWork("visit", 1);
				let result = 0;
				try {
					if (!matches || matches(row, entry?.context, counts, proof))
						result |= FILTER_SELECTED;
					if (proof.mayFail) result |= FILTER_FAILED;
					if (proof.possible && result) {
						result |= FILTER_POSSIBLE;
						possible[index] = 1;
					}
				} catch (error) {
					if (!fixtureFilterRefused(error)) throw error;
					result = FILTER_FAILED;
				}
				results[position * width + index] = result;
			},
			finish() {
				sequences.length = 0;
			},
			result(position: number, index = 0) {
				return results[position * width + index];
			},
			hasPossibleRows(index = 0) {
				return !!possible[index];
			},
		};
	}
	let fallback: ChoicePopulation | undefined;
	return {
		count,
		entry,
		status,
		singleton: singletonStep >= 0,
		scan: matches ? scan : undefined,
		fallback() {
			fallback ??= choicePopulation(doc, carrier, table, "uncertain");
			return fallback;
		},
		set(index: number) {
			let ordinal = ordinals[index];
			for (let i = questions.length - 1; i >= 0; i--) {
				const values = questions[i][1];
				write[i](values[ordinal % values.length]);
				ordinal = Math.floor(ordinal / values.length);
			}
			status.possibleOnly = uncertain[index]
				? (answers.possibleOnly ?? "unverified")
				: undefined;
			return status;
		},
	};
}
export type ProjectedChoices = ReturnType<typeof prepareProjectedChoices>;

/** A positional predicate has a separate sequence after each earlier
 * answer. Use the same structural form instance as Preview so path operands
 * keep their nodeset type under count, position, and compound expressions. */
export function fixtureMembershipTest(
	doc: BlueprintDoc,
	carrier: LookupOptionsSourceCarrier,
	table: LookupTableDefinition,
	population: ChoicePopulation,
	entries?: ProjectedChoices,
	fixtures?: ChoiceProjectionFixtures,
) {
	if (
		entries &&
		population.kind === "fixture-filter" &&
		!population.uncheckedPattern
	) {
		if (entries.scan) return;
		return () => {
			chargeWork("visit", 1);
			return ["all"];
		};
	}
	if (population.kind !== "closed-answers") {
		if (population.kind !== "fixture-filter") return;
		const matches = fixtureChoiceFilter(
			doc,
			carrier,
			table,
			population.predicates,
			undefined,
			fixtures,
		);
		return (row: XPathNode) => {
			chargeWork("visit", 1);
			return matches(row) ? ["all"] : undefined;
		};
	}
	const form = choiceFormEntry(doc, carrier);
	const { projection, context } = form;
	const matches = fixtureChoiceFilter(
		doc,
		carrier,
		table,
		carrier.predicates,
		projection,
		fixtures,
	);
	const gates = population.gates ?? [];
	const hidden = population.possibleOnly
		? choiceAnswersWithDisplay(doc, carrier, population.questions.keys())
		: hiddenChoiceAnswers(gates);
	const answers = [...population.questions].map(([uuid, values]) => ({
		uuid,
		write: choiceAnswerWriter(form, gates, uuid),
		values:
			!("column" in values) && hidden.has(uuid) ? [...values, null] : values,
	}));
	// A display condition that always hides the choice question: it offers nothing.
	if (gates.some((gate) => !gate.hidden.size)) return () => undefined;
	let work = gates.reduce((count, gate) => count + gate.work, 0);
	const charge = (amount: number) => {
		work += amount;
		if (work > CHOICE_ANSWER_CHECK_LIMIT) throw new ChoiceAnswerLimitReached();
	};
	/** Whether the gates over `held` answers let a worker give their values. */
	const displayedFor = (held: readonly number[]) => {
		const uuids = new Set(held.map((i) => answers[i].uuid));
		const test = choiceDisplayTest(
			gates.filter((gate) =>
				[...gate.reads, ...gate.targets].every((uuid) => uuids.has(uuid)),
			),
			undefined,
			charge,
			true,
		);
		const at = new Map(held.map((i) => [answers[i].uuid, i]));
		return (valueAt: (i: number) => ChoiceAnswer) => {
			return (
				test((uuid) => {
					const i = at.get(uuid);
					return i === undefined ? undefined : valueAt(i);
				}) !== undefined
			);
		};
	};
	const sequences = predicatesReadFixtureOrder(carrier.predicates)
		? new Map<string, number[]>()
		: undefined;
	// An absent element in a valid fixture path is an empty nodeset.
	// Evaluating the real predicate also checks the delivery template.
	const candidates = (row: XPathNode, i: number): readonly ChoiceAnswer[] => {
		const { values } = answers[i];
		if (!("column" in values)) return values;
		const cells = new Set(
			row
				.children(values.column)
				.map((node) => javaTrim(String(node.value() ?? ""))),
		);
		if (!cells.size) cells.add("");
		return cells.has("") && hidden.has(answers[i].uuid)
			? [...cells, null]
			: [...cells];
	};
	const displayedTogether = displayedFor(answers.map((_, i) => i));
	/** Every combination of the answers, through the whole filter. */
	const together = (row: XPathNode) => {
		const assignment: ChoiceAnswer[] = [];
		const reached: string[] = [];
		function choose(i: number) {
			if (i === answers.length) {
				charge(1);
				chargeWork("visit", 1);
				if (!displayedTogether((k) => assignment[k])) return;
				const key = JSON.stringify(assignment);
				const counts = sequences?.get(key) ?? [];
				sequences?.set(key, counts);
				if (matches(row, context, counts)) reached.push(key);
				return;
			}
			for (const value of candidates(row, i)) {
				assignment[i] = value;
				answers[i].write(value);
				choose(i + 1);
			}
		}
		choose(0);
		return reached.length ? reached : undefined;
	};
	const groups = sequences
		? undefined
		: independentAnswerGroups(
				emittedPredicates(carrier),
				table,
				answers.map(({ uuid }) => uuid),
				gates.map((gate) => [...gate.reads, ...gate.targets]),
			);
	if (!groups) return together;
	// Only the initial group can start the storage query. Keep its original
	// steps together, even when selected() cannot match the current row.
	const parts = groups.map(({ clauses, answers }) => ({
		answers,
		displayed: displayedFor(answers),
		tests: clauses.map(({ expressions, mode }) =>
			fixtureChoiceFilter(
				doc,
				carrier,
				table,
				expressions,
				projection,
				fixtures,
				mode,
			),
		),
	}));
	return (row: XPathNode) => {
		const holds: ChoiceAnswer[][][] = [];
		try {
			for (const part of parts) {
				const values: ChoiceAnswer[] = [];
				const found: ChoiceAnswer[][] = [];
				const choose = (k: number) => {
					if (k === part.answers.length) {
						charge(1);
						chargeWork("visit", 1);
						if (!part.displayed((i) => values[part.answers.indexOf(i)])) return;
						if (part.tests.every((test) => test(row, context)))
							found.push([...values]);
						return;
					}
					const i = part.answers[k];
					for (const value of candidates(row, i)) {
						values[k] = value;
						answers[i].write(value);
						choose(k + 1);
					}
				};
				choose(0);
				holds.push(found);
			}
		} catch (error) {
			// The whole filter stops at its first false clause, and a clause
			// it never reaches cannot fail. Run it whole to see whether the
			// device reaches the failing one.
			if (!fixtureFilterRefused(error) && !unknownChoiceContext(error))
				throw error;
			return together(row);
		}
		if (holds.some((found) => !found.length)) return undefined;
		const assignment: ChoiceAnswer[] = [];
		const reached: string[] = [];
		const combine = (p: number) => {
			if (p === parts.length) {
				charge(1);
				reached.push(JSON.stringify(assignment));
				return;
			}
			for (const values of holds[p]) {
				for (const [k, i] of parts[p].answers.entries())
					assignment[i] = values[k];
				combine(p + 1);
			}
		};
		combine(0);
		return reached;
	};
}

/** A column element is trimmed on restore. An XML attribute retains its
 * leading and trailing whitespace. Both operands of a nodeset comparison
 * use the text on the device. */
export function choiceComparisonText(read: LookupRead, text: string): string {
	return typeof read !== "string" &&
		("attributeId" in read || read.propertyId !== undefined)
		? text
		: javaTrim(text);
}

/** Different answers are independent. Multiple reads of the same answer
 * intersect. A repeated cell can make a row reachable for more than one
 * value of that answer. */
/** Within an equality partition, free-text answers must satisfy the longest
 * prefix required by each row. Two rows can occur together exactly when
 * each pair of prefixes is nested. The empty prefix accepts every answer. */
export type ChoiceGroup =
	| string
	| { partition: string; prefixes: readonly string[] };
export type ChoiceMembership = readonly ChoiceGroup[];

export function choicePartition(group: ChoiceGroup) {
	return typeof group === "string" ? group : group.partition;
}

export function compatibleChoicePrefixes(
	a: readonly string[],
	b: readonly string[],
) {
	return a.every(
		(prefix, i) => prefix.startsWith(b[i]) || b[i].startsWith(prefix),
	);
}

export function prepareChoiceMembership(
	conditions: readonly ChoiceCondition[],
	literal: (text: string) => string = (text) => text,
	gates: readonly ChoiceDisplayGate[] = [],
) {
	const blank = literal("");
	let work = gates.reduce((count, gate) => count + gate.work, 0);
	const displayed = choiceDisplayTest(gates, literal, (amount) => {
		work += amount;
		if (work > CHOICE_ANSWER_CHECK_LIMIT) throw new ChoiceAnswerLimitReached();
	});
	const allowed = conditions.map((condition) =>
		condition.kind === "answer" && condition.allowed
			? new Set(condition.allowed.map(literal))
			: undefined,
	);
	const expected = conditions.map((condition) =>
		condition.kind === "literal" ? literal(condition.text) : undefined,
	);
	return (
		values: readonly (readonly string[] | undefined)[],
		reopen?: string,
	): ChoiceMembership | undefined => {
		const answers = new Map<string, string>();
		const edges = new Map<
			string,
			{ answer: string; suffix: boolean; text: string }
		>();
		const substrings: { answer: string; text: string }[] = [];
		for (const [i, condition] of conditions.entries()) {
			const found = values[i];
			if (!found) throw new XPathInvalidPathError(null);
			if (!condition.indexedFirst && found.length > 1)
				throw new XPathNodesetCardinalityError([String(i + 1)]);
			const value = found[0] ?? blank;
			if (condition.kind === "literal") {
				if ((value === expected[i]) !== condition.equal) return undefined;
			} else if (condition.kind === "substring") {
				substrings.push({ answer: condition.answer, text: value });
			} else if (condition.kind === "prefix" || condition.kind === "suffix") {
				const suffix = condition.kind === "suffix";
				const text = suffix ? [...value].reverse().join("") : value;
				const key = condition.kind + condition.answer;
				const prior = edges.get(key)?.text ?? "";
				if (text.startsWith(prior))
					edges.set(key, { answer: condition.answer, suffix, text });
				else if (!prior.startsWith(text)) return undefined;
			} else {
				if (allowed[i] && !allowed[i].has(value)) return undefined;
				const prior = answers.get(condition.answer);
				if (prior !== undefined && prior !== value) return undefined;
				answers.set(condition.answer, value);
			}
		}
		// A question that does not show reads blank: no combination a
		// display condition hides reaches the row.
		const partition = JSON.stringify([...answers.values()]);
		if (reopen !== undefined && !reopen.startsWith(partition)) return;
		const branches = displayed(
			(uuid) => answers.get(uuid),
			(uuid) =>
				Boolean(
					edges.get(`prefix${uuid}`)?.text ||
						edges.get(`suffix${uuid}`)?.text ||
						substrings.some(
							({ answer, text }) => answer === uuid && text !== "",
						),
				),
			reopen?.slice(partition.length),
		);
		if (!branches) return undefined;
		// Without an equality, a worker can concatenate every required
		// substring between the longest compatible prefix and suffix.
		for (const { answer, text } of substrings) {
			const equal = answers.get(answer);
			if (equal !== undefined && !equal.includes(text)) return undefined;
		}
		const prefixes: string[] = [];
		for (const { answer, suffix, text } of edges.values()) {
			const equal = answers.get(answer);
			if (equal === undefined) prefixes.push(text);
			else if (
				!(suffix ? [...equal].reverse().join("") : equal).startsWith(text)
			)
				return undefined;
		}
		return branches.map((branch) =>
			prefixes.length
				? { partition: partition + branch, prefixes }
				: partition + branch,
		);
	};
}

export function ordinalMembership(
	population: Extract<ChoicePopulation, { kind: "ordinal" }>,
	position: number,
): ChoiceMembership | undefined {
	return !population.positions || population.positions.has(position)
		? [String(position)]
		: undefined;
}

export type FixtureTemplate = ReturnType<LookupFixtureShape["template"]>;
export function comparisonPathPresent(
	condition: ChoiceCondition,
	resolved: ReturnType<typeof resolveLookupRead>,
	template?: FixtureTemplate,
) {
	if (!resolved) return false;
	if (!template || condition.indexedFirst) return true;
	if (!resolved.column)
		return template.attributeTemplates.includes(
			resolved.member?.wireName ?? "",
		);
	const members = template.propertiesByColumn.get(resolved.column.wireName);
	return (
		!!members &&
		(!resolved.member || members.includes(resolved.member.wireName))
	);
}

export function choiceMemberships(
	population: ChoicePopulation,
	table: LookupTableDefinition,
	rows: readonly LookupFixtureRow[],
	template: FixtureTemplate | undefined,
	onRefusal: (position: number) => void,
	include?: (position: number) => boolean,
): Map<number, ChoiceMembership> {
	const members = new Map<number, ChoiceMembership>();
	if (population.kind !== "filtered") return members;
	const membershipFor = prepareChoiceMembership(
		population.conditions,
		undefined,
		population.gates,
	);
	const bindings = population.conditions.map((condition) => ({
		condition,
		resolved: resolveLookupRead(table, condition.read),
	}));
	for (const [position, row] of rows.entries()) {
		if (include && !include(position)) continue;
		const values = bindings.map(({ condition, resolved }) =>
			!resolved || !comparisonPathPresent(condition, resolved, template)
				? undefined
				: [...lookupReadNodes(row, condition.read, resolved)].map((atom) =>
						choiceComparisonText(condition.read, atom.text),
					),
		);
		try {
			const membership = membershipFor(values);
			if (membership) members.set(position, membership);
		} catch (error) {
			if (
				!(error instanceof XPathInvalidPathError) &&
				!(error instanceof XPathNodesetCardinalityError)
			)
				throw error;
			onRefusal(position);
		}
	}
	return members;
}

/** A boolean or nodeset predicate has no implicit numeric position. A
 * nested position() can still distinguish two possible full-scan orders. */
export function predicatesReadFixtureOrder(
	predicates: readonly Expression[],
): boolean {
	return predicates.some((predicate) => {
		const p = emittedChoicePredicate(predicate);
		let explicit = false;
		walkExpression(p, {
			visitExpression(e) {
				if (e.kind === "call" && e.fn === "position") explicit = true;
			},
		});
		if (explicit) return true;
		switch (p.kind) {
			case "call":
				return p.fn !== "is-selected";
			case "eq":
			case "neq":
			case "lt":
			case "lte":
			case "gt":
			case "gte":
			case "match-all":
			case "match-none":
			case "and":
			case "or":
			case "not":
			case "match":
			case "matches-pattern":
			case "is-blank":
			case "in":
			case "between":
			case "multi-select-contains":
				return false;
			case "if":
				return predicatesReadFixtureOrder([p.then, p.else]);
			case "term":
				// A calculated field may carry a typed numeric answer.
				return (
					p.term.kind === "field" ||
					(p.term.kind === "literal" && typeof p.term.value === "number")
				);
			default:
				return true;
		}
	});
}

/** Storage consumes consecutive leading indexed comparisons. One missing
 * field represents every schema that stops the batch there. Where a
 * predicate can see row positions, a full scan could also use any covering
 * index in that schema. A difference requests the actual authenticated
 * restore before assigning a finding to the app. */
export interface ChoiceFixtureCandidate {
	table: LookupTableDefinition;
	coveringField?: string;
}
export function possibleChoiceFixtures(
	table: LookupTableDefinition,
	carriers: readonly LookupOptionsSourceCarrier[],
): readonly ChoiceFixtureCandidate[] {
	const unknown = table.columns.filter((c) => c.index === "unobserved");
	if (!unknown.length) return [{ table }];
	const known = table.columns
		.filter((c) => c.index === "indexed")
		.map((c) => c.wireName);
	const all = new Set([...known, ...unknown.map((c) => c.wireName)]);
	const variants = [
		withFixtureIndex(table, new Set(known)),
		withFixtureIndex(table, all),
	];
	const unknownIds = new Map(unknown.map((c) => [c.id, c.wireName]));
	const needed = new Set<string>();
	for (const carrier of carriers) {
		for (const predicate of carrier.predicates) {
			const step = carrier.source.filter
				? simplifyForEmission(predicate)
				: predicate;
			const columnId = choiceIndexColumn(step)?.columnId;
			if (typeof columnId !== "string") break;
			const name = unknownIds.get(columnId);
			if (name) needed.add(name);
			else if (
				!table.columns.some((c) => c.id === columnId && c.index === "indexed")
			)
				break;
		}
	}
	// An all-but-one schema is distinct only when some other unknown field
	// can keep the table indexed. Known fields are present in every variant.
	if (unknown.length > 1) {
		for (const name of needed) {
			const indexed = new Set(all);
			indexed.delete(name);
			variants.push(withFixtureIndex(table, indexed));
		}
	}
	const readsPosition = carriers.some((c) =>
		predicatesReadFixtureOrder(c.predicates),
	);
	return variants.flatMap((table): ChoiceFixtureCandidate[] => {
		const candidates: ChoiceFixtureCandidate[] = [{ table }];
		if (readsPosition) {
			const names = table.columns
				.filter((c) => c.index === "indexed")
				.map((c) => c.wireName);
			const normal = coveringFixtureColumn(names);
			for (const name of names)
				if (name !== normal) candidates.push({ table, coveringField: name });
		}
		return candidates;
	});
}
