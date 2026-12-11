import type { LookupOptionsSourceCarrier } from "@/lib/doc/lookupReferences";
import type { BlueprintDoc, Uuid } from "@/lib/domain";
import { fixedChoiceText } from "@/lib/domain/expression/choiceValue";
import { formExpressionFacts } from "@/lib/domain/expression/context";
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
import { DataInstance } from "@/lib/preview/engine/dataInstance";
import { formFieldTrees } from "@/lib/preview/engine/fieldTree";
import { previewFormNodeProjection } from "@/lib/preview/engine/formExpressionRuntime";
import { previewPlatformRules } from "@/lib/preview/platform";
import { toNumber } from "@/lib/preview/xpath/coerce";
import { evaluateRuntime } from "@/lib/preview/xpath/evaluator";
import { javaTrim } from "@/lib/preview/xpath/javaString";
import {
	isXPathNodeSet,
	XPathInvalidPathError,
	type XPathNode,
	XPathNodesetCardinalityError,
} from "@/lib/preview/xpath/runtimeValues";
import { chargeWork } from "../workMeter";
import {
	fixtureChoiceFilter,
	fixtureDeterminesChoices,
	fixtureFilterRefused,
} from "./choiceFixtureSelection";
import type { ChoiceProjectionFixtures } from "./choiceProjection";
import { coveringFixtureColumn, fixtureUsesIdSpans } from "./fixtureIteration";
import { lookupReadNodes, resolveLookupRead } from "./read";
import { type LookupFixtureShape, withFixtureIndex } from "./row";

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

export type ChoicePopulation =
	| { kind: "all" | "none" }
	/** Rows a worker reaches depend on what they enter. Every row is checked
	 * as a superset, and a finding there is reported unverified.
	 * `answerCombinations`: the earlier answers have a closed list of values,
	 * but more combinations of them than `CHOICE_ANSWER_CHECK_LIMIT` allows. */
	| { kind: "during-entry"; answerCombinations?: true }
	| {
			kind: "fixture-filter";
			predicates: readonly Expression[];
			possibleOnly?: true;
	  }
	| {
			kind: "closed-answers";
			/** Each earlier answer is either a finite list or the column that a leading equality requires it to match. */
			questions: ReadonlyMap<Uuid, readonly string[] | { column: string }>;
	  }
	| { kind: "ordinal"; positions?: ReadonlySet<number> }
	| {
			kind: "filtered";
			conditions: readonly ChoiceCondition[];
			possibleOnly?: true;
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

/** The questions an external Android app's result writes. */
function externalResultQuestions(
	doc: BlueprintDoc,
	fields: Iterable<Uuid> = Object.keys(doc.fields) as Uuid[],
) {
	const results = new Set<Uuid>();
	for (const uuid of fields) {
		const field = doc.fields[uuid];
		if (
			!field ||
			!("androidApp" in field) ||
			field.androidApp?.kind !== "open-app"
		)
			continue;
		for (const result of field.androidApp.receive) results.add(result.question);
	}
	return results;
}

/** The text a fixed default gives: a choice, or text literals. */
function fixedSeedText(
	doc: BlueprintDoc,
	seed: Expression,
): string | undefined {
	if (seed.kind !== "term" || seed.term.kind !== "choice")
		return fixedChoiceText(seed);
	const owner = doc.fields[seed.term.field];
	if (
		!owner ||
		!("optionsSource" in owner) ||
		owner.optionsSource.kind !== "inline"
	)
		return;
	const options = owner.optionsSource.options;
	const values = seed.term.options.map(
		(uuid) => options.find((option) => option.uuid === uuid)?.value,
	);
	return values.every((value) => value !== undefined)
		? values.join(" ")
		: undefined;
}

/** Every value a single choice can hold, where Nova can list them: blank,
 * each inline choice, and a fixed default, which the form sets once when it
 * opens. Choices from a table, a received answer or a computed default can
 * hold values the list does not name. */
export function listedChoiceValues(
	doc: BlueprintDoc,
	field: BlueprintDoc["fields"][string] | undefined,
	externalResults: ReadonlySet<Uuid>,
): readonly string[] | undefined {
	if (
		field?.kind !== "single_select" ||
		field.optionsSource.kind !== "inline" ||
		field.receiveFrom ||
		externalResults.has(field.uuid)
	)
		return;
	let seeded: string[] = [];
	if (field.default_value) {
		const text = fixedSeedText(doc, field.default_value);
		if (text === undefined) return;
		seeded = [text];
	}
	return [
		...new Set([
			"",
			...field.optionsSource.options.map((option) => option.value),
			...seeded,
		]),
	];
}

/** Whether a choice label, value or sort reads an answer of the form. */
export function projectionReadsAnswer(expression: Expression) {
	let reads = false;
	walkExpressionTerms(expression, (term) => {
		if (term.kind === "field") reads = true;
	});
	return reads;
}

export function choicePopulation(
	doc: BlueprintDoc,
	carrier: LookupOptionsSourceCarrier,
	table: LookupTableDefinition,
): ChoicePopulation {
	const { source } = carrier;
	const predicates = carrier.source.filter
		? [simplifyForEmission(carrier.source.filter)]
		: carrier.predicates;
	if (!predicates.length) return { kind: "all" };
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
			if (listed)
				return {
					kind: "ordinal",
					positions: new Set(
						listed
							.map((value) => Math.trunc(toNumber(value, "device-zone")))
							.filter((n) => n > 0),
					),
				};
			if (field?.kind === "single_select" || field?.kind === "text")
				return { kind: "ordinal" };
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
	const widest = widestTextMatch(last);
	if (widest !== last) {
		const candidate = [...predicates.slice(0, -1), widest];
		if (fixtureDeterminesChoices({ ...carrier, predicates: candidate }))
			return blankReachable
				? { kind: "fixture-filter", predicates: candidate }
				: { kind: "fixture-filter", predicates: candidate, possibleOnly: true };
	}
	// A pure string transform of form answers has one value throughout an
	// itemset evaluation. Equalities to it partition the rows even when its
	// image is unknown (e.g. locale-sensitive case conversion). That gives a
	// sufficient uniqueness proof, but an overlap alone is not a witness.
	function commonString(expr: Expression): boolean {
		if (expr.kind === "concat") return expr.parts.every(commonString);
		if (expr.kind === "call")
			return (
				["lower-case", "upper-case", "string", "normalize-space"].includes(
					expr.fn,
				) &&
				expr.args.length === 1 &&
				commonString(expr.args[0])
			);
		if (expr.kind !== "term") return false;
		const term = expr.term;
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
				const listed = listedChoiceValues(
					doc,
					doc.fields[term.uuid],
					externalResults,
				);
				if (listed) questions.set(term.uuid, listed);
			});
		if (
			questions.size &&
			carrier.owner.kind === "field" &&
			fieldFacts?.get(carrier.owner.fieldUuid)?.repeats.length === 0 &&
			fixtureDeterminesChoices(carrier, new Set(questions.keys()))
		)
			return { kind: "closed-answers", questions };
		allowTransforms = true;
		conditions.length = 0;
		leadingIndex = indexed;
		if (predicates.every(visit) && conditions.length)
			return { kind: "filtered", conditions, possibleOnly: true };
		return { kind: "during-entry" };
	}
	return conditions.length
		? {
				kind: "filtered",
				conditions,
				...(limitedAnswer ? { possibleOnly: true as const } : {}),
			}
		: { kind: "all" };
}

/** The most work one pass of the reachable-choice check does over a table
 * while it enumerates earlier answers: each evaluation of a filter part for a
 * row under some of their values, and each combination a row is reached
 * under. Export and publish run it while serving a request and outside any
 * work meter, so it is sized for seconds of work, not minutes. Past it,
 * `ChoiceAnswerLimitReached` stops the pass, and the caller checks every row
 * as a superset (`answerCombinations`): a clean table is clean under every
 * answer, and a finding there is reported unverified. A row projection that
 * would take more than this many evaluations is not evaluated. */
export const CHOICE_ANSWER_CHECK_LIMIT = 100_000;

export class ChoiceAnswerLimitReached extends Error {
	constructor() {
		super(
			"The reachable-choice check reached its limit of earlier-answer combinations.",
		);
		this.name = "ChoiceAnswerLimitReached";
	}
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
 * their sum, not their product. A leading step that compares an indexed
 * column runs as a storage query on the device, so a filter that starts with
 * an equality is never split. Returns nothing when there is one group. */
function independentAnswerGroups(
	predicates: readonly Expression[],
	questions: readonly Uuid[],
) {
	if (
		!predicates.length ||
		predicates[0].kind === "eq" ||
		predicates[0].kind === "neq" ||
		predicatesReadFixtureOrder(predicates)
	)
		return;
	const clauses = predicates.flatMap((p) =>
		p.kind === "and" ? p.clauses : [p],
	);
	const index = new Map(questions.map((uuid, i) => [uuid, i]));
	const reads = clauses.map((clause) => {
		const read = new Set<number>();
		walkExpressionTerms(clause, (term) => {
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
	for (const [first, ...rest] of reads)
		for (const other of rest) parent[root(other)] = root(first);
	const groups = new Map<
		number,
		{ clauses: Expression[]; answers: number[] }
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
	return [...groups.values()].map(({ clauses: [first, ...rest], answers }) => {
		const predicate: Expression = rest.length
			? { kind: "and", clauses: [first, ...rest] }
			: first;
		return { predicate, answers };
	});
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
	const predicates = carrier.source.filter
		? [simplifyForEmission(carrier.source.filter)]
		: carrier.predicates;
	let batched = false;
	let negative: string | null | undefined;
	for (const p of predicates) {
		if (
			(p.kind !== "eq" && p.kind !== "neq") ||
			p.left.kind !== "term" ||
			p.left.term.kind !== "table-column"
		)
			break;
		const left = p.left.term;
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

function choiceFormEntry(
	doc: BlueprintDoc,
	carrier: LookupOptionsSourceCarrier,
) {
	const form = carrier.location.formUuid;
	if (!form || carrier.owner.kind !== "field")
		throw new Error("A form supplies the answers to this choice filter.");
	const root = doc.forms[form].dataRootName ?? "data";
	const instance = new DataInstance(undefined, root);
	instance.initFromFields(
		formFieldTrees(form, doc.fields, doc.fieldOrder, `/${root}`).submitted,
	);
	const projection = previewFormNodeProjection(doc, form);
	const pathOf = (uuid: Uuid) => {
		const path = projection.path({ kind: "field", uuid });
		if (!path) throw new Error("The choice question has no form path.");
		return path.toXPath();
	};
	const mainInstance = instance.asXPathInstance();
	const contextPath = pathOf(carrier.owner.fieldUuid);
	const outer = {
		mainInstance,
		contextPath,
		getValue: (path: string) => instance.get(path),
		position: undefined,
	};
	const question = evaluateRuntime(contextPath, outer);
	if (!isXPathNodeSet(question) || question.nodes.length !== 1)
		throw new Error("The choice question needs one form occurrence.");
	const context = {
		...outer,
		contextNode: question.nodes[0],
		originalContextNode: question.nodes[0],
	};
	return { instance, projection, pathOf, context };
}

export type ChoiceFormEntry = ReturnType<typeof choiceFormEntry>;

/** What a choice's row projections read of the form's earlier answers:
 * - `none`: no projection reads an answer, so one pass checks every row;
 * - `unlisted`: a projection reads an answer whose values Nova cannot list
 *   (a repeat, a seeded or received answer, a free text compared with more
 *   than string literals, a filter reading what the fixture does not hold);
 * - `listed`: each answer has a closed list of values, `combinations` passes. */
export type ProjectedChoiceAnswers =
	| { kind: "none" }
	| { kind: "unlisted" }
	| {
			kind: "listed";
			questions: readonly (readonly [Uuid, readonly string[]])[];
			combinations: number;
	  };

/** A row projection can read earlier answers. For a single-choice answer the
 * choices give its domain. A text answer compared only to string literals
 * has one equivalence class per literal and one for every other spelling. */
export function projectedChoiceAnswers(
	doc: BlueprintDoc,
	carrier: LookupOptionsSourceCarrier,
): ProjectedChoiceAnswers {
	const projections = Object.values(carrier.projections ?? {});
	const projected = new Set<Uuid>();
	for (const expr of projections)
		walkExpressionTerms(expr, (t) => {
			if (t.kind === "field") projected.add(t.uuid);
		});
	if (!projected.size) return { kind: "none" };
	if (carrier.owner.kind !== "field" || !carrier.location.formUuid)
		return { kind: "unlisted" };
	const facts = formExpressionFacts(doc, carrier.location.formUuid)?.fields;
	if (facts?.get(carrier.owner.fieldUuid)?.repeats.length !== 0)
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
	let combinations = 1;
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
		if (field.kind === "text" && refs.every((t) => comparisons.has(t))) {
			const listed = new Set(refs.flatMap((t) => comparisons.get(t) ?? []));
			listed.add("");
			let other = "a";
			while (listed.has(other)) other += "a";
			listed.add(other);
			values = [...listed];
		} else {
			externalResults ??= externalResultQuestions(doc);
			const listed = listedChoiceValues(doc, field, externalResults);
			if (!listed) return { kind: "unlisted" };
			values = listed;
		}
		questions.push([id, values]);
		combinations *= values.length;
	}
	if (!fixtureDeterminesChoices(carrier, new Set(questions.map(([id]) => id))))
		return { kind: "unlisted" };
	return { kind: "listed", questions, combinations };
}

/** Whether one check can evaluate each row under every listed combination
 * of answers, within `CHOICE_ANSWER_CHECK_LIMIT`. */
export function projectedAnswersWithinLimit(
	answers: Extract<ProjectedChoiceAnswers, { kind: "listed" }>,
	rowCount: number,
) {
	return (
		answers.combinations * Math.max(1, rowCount) <= CHOICE_ANSWER_CHECK_LIMIT
	);
}

/** Select rows and project all three refs with the same real form instance,
 * once for each combination of the listed answers. */
export function* projectedChoiceEntries(
	doc: BlueprintDoc,
	carrier: LookupOptionsSourceCarrier,
	answers: Extract<ProjectedChoiceAnswers, { kind: "listed" }>,
): Generator<ChoiceFormEntry> {
	const { questions } = answers;
	const entry = choiceFormEntry(doc, carrier);
	function* add(i: number): Generator<ChoiceFormEntry> {
		if (i === questions.length) {
			yield entry;
			return;
		}
		for (const value of questions[i][1]) {
			entry.instance.set(entry.pathOf(questions[i][0]), value);
			yield* add(i + 1);
		}
	}
	yield* add(0);
}

/** A positional predicate has a separate sequence after each earlier
 * answer. Use the same structural form instance as Preview so path operands
 * keep their nodeset type under count, position, and compound expressions. */
export function fixtureMembershipTest(
	doc: BlueprintDoc,
	carrier: LookupOptionsSourceCarrier,
	table: LookupTableDefinition,
	population: ChoicePopulation,
	entry?: ChoiceFormEntry,
	fixtures?: ChoiceProjectionFixtures,
) {
	if (entry) {
		const matches = fixtureChoiceFilter(
			doc,
			carrier,
			table,
			carrier.predicates,
			entry.projection,
			fixtures,
		);
		return (row: XPathNode) => {
			chargeWork("visit", 1);
			return matches(row, entry.context) ? ["all"] : undefined;
		};
	}
	if (population.kind !== "closed-answers") {
		if (
			population.kind !== "fixture-filter" &&
			!(population.kind === "during-entry" && fixtureDeterminesChoices(carrier))
		)
			return;
		const matches = fixtureChoiceFilter(
			doc,
			carrier,
			table,
			population.kind === "fixture-filter"
				? population.predicates
				: carrier.predicates,
			undefined,
			fixtures,
		);
		return (row: XPathNode) => {
			chargeWork("visit", 1);
			return matches(row) ? ["all"] : undefined;
		};
	}
	const { instance, projection, pathOf, context } = choiceFormEntry(
		doc,
		carrier,
	);
	const matches = fixtureChoiceFilter(
		doc,
		carrier,
		table,
		carrier.predicates,
		projection,
		fixtures,
	);
	const answers = [...population.questions].map(([uuid, values]) => ({
		uuid,
		path: pathOf(uuid),
		values,
	}));
	const sequences = predicatesReadFixtureOrder(carrier.predicates)
		? new Map<string, number[]>()
		: undefined;
	let work = 0;
	const charge = (amount: number) => {
		work += amount;
		if (work > CHOICE_ANSWER_CHECK_LIMIT) throw new ChoiceAnswerLimitReached();
	};
	// An absent element in a valid fixture path is an empty nodeset.
	// Evaluating the real predicate also checks the delivery template.
	const candidates = (row: XPathNode, i: number): readonly string[] => {
		const { values } = answers[i];
		if (!("column" in values)) return values;
		const cells = new Set(
			row
				.children(values.column)
				.map((node) => javaTrim(String(node.value() ?? ""))),
		);
		return cells.size ? [...cells] : [""];
	};
	/** Every combination of the answers, through the whole filter. */
	const together = (row: XPathNode) => {
		const assignment: string[] = [];
		const reached: string[] = [];
		function choose(i: number) {
			if (i === answers.length) {
				const key = JSON.stringify(assignment);
				const counts = sequences?.get(key) ?? [];
				sequences?.set(key, counts);
				charge(1);
				chargeWork("visit", 1);
				if (matches(row, context, counts)) reached.push(key);
				return;
			}
			for (const value of candidates(row, i)) {
				assignment[i] = value;
				instance.set(answers[i].path, value);
				choose(i + 1);
			}
		}
		choose(0);
		return reached.length ? reached : undefined;
	};
	const groups = sequences
		? undefined
		: independentAnswerGroups(
				carrier.source.filter
					? [simplifyForEmission(carrier.source.filter)]
					: carrier.predicates,
				answers.map(({ uuid }) => uuid),
			);
	if (!groups) return together;
	// Each group's clauses run as their own conjunction, never as a storage
	// query: in the whole filter they follow another clause.
	const parts = groups.map(({ predicate, answers }) => ({
		answers,
		matches: fixtureChoiceFilter(
			doc,
			carrier,
			table,
			[predicate],
			projection,
			fixtures,
			false,
		),
	}));
	return (row: XPathNode) => {
		const holds: string[][][] = [];
		try {
			for (const part of parts) {
				const values: string[] = [];
				const found: string[][] = [];
				const choose = (k: number) => {
					if (k === part.answers.length) {
						charge(1);
						chargeWork("visit", 1);
						if (part.matches(row, context)) found.push([...values]);
						return;
					}
					const i = part.answers[k];
					for (const value of candidates(row, i)) {
						values[k] = value;
						instance.set(answers[i].path, value);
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
			if (!fixtureFilterRefused(error)) throw error;
			return together(row);
		}
		if (holds.some((found) => !found.length)) return undefined;
		const assignment: string[] = [];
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
) {
	const blank = literal("");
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
		const partition = JSON.stringify([...answers.values()]);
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
		return prefixes.length ? [{ partition, prefixes }] : [partition];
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
): Map<number, ChoiceMembership> {
	const members = new Map<number, ChoiceMembership>();
	if (population.kind !== "filtered") return members;
	const membershipFor = prepareChoiceMembership(population.conditions);
	const bindings = population.conditions.map((condition) => ({
		condition,
		resolved: resolveLookupRead(table, condition.read),
	}));
	for (const [position, row] of rows.entries()) {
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
export function predicatesReadFixtureOrder(predicates: readonly Expression[]) {
	return predicates.some((p) => {
		let explicit = false;
		walkExpression(p, {
			visitExpression(e) {
				if (e.kind === "call" && e.fn === "position") explicit = true;
			},
		});
		if (explicit) return true;
		switch (p.kind) {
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
			case "term":
				return p.term.kind === "literal" && typeof p.term.value === "number";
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
			if (
				(step.kind !== "eq" && step.kind !== "neq") ||
				step.left.kind !== "term" ||
				step.left.term.kind !== "table-column" ||
				typeof step.left.term.columnId !== "string"
			)
				break;
			const columnId = step.left.term.columnId;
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
