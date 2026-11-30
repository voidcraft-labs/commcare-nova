import type { LookupOptionsSourceCarrier } from "@/lib/doc/lookupReferences";
import type { BlueprintDoc } from "@/lib/domain";
import { formExpressionFacts } from "@/lib/domain/expression/context";
import type { Expression, Term } from "@/lib/domain/expression/types";
import type { LookupRead } from "@/lib/domain/lookupRead";
import type {
	LookupFixtureRow,
	LookupTableDefinition,
} from "@/lib/lookup/types";
import { javaTrim } from "@/lib/preview/xpath/javaString";
import { lookupReadNodes, resolveLookupRead } from "./read";

/** In an equality between a row value and a single answer, the answer a
 * worker would have to give is also the partition of rows offered together.
 * Keep repeated predicates in order; ordinal predicates use the positions
 * left by their predecessors and cannot be treated as independent tests. */
export type ChoiceCondition =
	| {
			kind: "answer";
			read: LookupRead;
			answer: string;
			allowed?: readonly string[];
	  }
	| { kind: "literal"; read: LookupRead; text: string; equal: boolean };

export type ChoicePopulation =
	| { kind: "all" | "none" | "during-entry" }
	| { kind: "filtered"; conditions: readonly ChoiceCondition[] };

export function choicePopulation(
	doc: BlueprintDoc,
	carrier: LookupOptionsSourceCarrier,
	table: LookupTableDefinition,
): ChoicePopulation {
	const { source } = carrier;
	const predicates = carrier.predicates;
	if (!predicates.length) return { kind: "all" };
	const conditions: ChoiceCondition[] = [];
	const fieldFacts =
		carrier.location.formUuid &&
		formExpressionFacts(doc, carrier.location.formUuid)?.fields;
	const sharedRow = (term: Extract<Term, { kind: "field" }>) => {
		const repeats = fieldFacts?.get(term.uuid)?.repeats;
		if (!repeats) return false;
		if (!repeats.length) return true;
		if (carrier.owner.kind !== "field" || term.spelling === "absolute")
			return false;
		const at = fieldFacts?.get(carrier.owner.fieldUuid)?.repeats;
		return repeats.every((id, depth) => id === at?.[depth]);
	};
	const singleRead = (read: LookupRead) => {
		const resolved = resolveLookupRead(table, read);
		return (
			resolved !== undefined &&
			(!resolved.column?.repeated ||
				(typeof read !== "string" &&
					"columnId" in read &&
					read.occurrence !== undefined))
		);
	};
	const indexed = table.columns.some((column) => column.index === "indexed");
	const blankPrefixAnswers = new Set<string>();
	const visit = (predicate: Expression): boolean => {
		if (predicate.kind === "match-all") return true;
		if (predicate.kind === "and") return predicate.clauses.every(visit);
		// starts-with(value, '') offers every scalar value. Where a free
		// answer can be blank, this one entry witnesses the entire population.
		if (
			predicate.kind === "match" &&
			predicate.mode === "starts-with" &&
			predicate.property.kind === "term" &&
			predicate.property.term.kind === "table-column" &&
			predicate.property.term.tableId === source.tableId &&
			singleRead(predicate.property.term.columnId) &&
			predicate.value.kind === "term" &&
			predicate.value.term.kind === "field" &&
			!predicate.value.term.filters &&
			!predicate.value.term.role
		) {
			const field = doc.fields[predicate.value.term.uuid];
			if (
				field?.kind !== "text" ||
				field.receiveFrom ||
				field.androidApp ||
				field.relevant ||
				!sharedRow(predicate.value.term) ||
				field.default_value ||
				field.required ||
				field.validate
			)
				return false;
			blankPrefixAnswers.add(field.uuid);
			return true;
		}
		if (predicate.kind !== "eq" && predicate.kind !== "neq") return false;
		for (const [column, other] of [
			[predicate.left, predicate.right],
			[predicate.right, predicate.left],
		] as const) {
			if (
				column.kind !== "term" ||
				column.term.kind !== "table-column" ||
				column.term.tableId !== source.tableId ||
				other.kind !== "term"
			)
				continue;
			// Repeated reads use the device's scalar cardinality rule. A leading
			// row-attribute predicate can use Core's numeric type inference.
			if (
				!singleRead(column.term.columnId) ||
				(!indexed &&
					typeof column.term.columnId !== "string" &&
					"attributeId" in column.term.columnId)
			)
				return false;
			const read = column.term.columnId,
				term = other.term;
			if (term.kind === "literal" && typeof term.value === "string") {
				conditions.push({
					kind: "literal",
					read,
					text: term.value,
					equal: predicate.kind === "eq",
				});
				return true;
			}
			if (predicate.kind !== "eq") continue;
			if (term.kind === "field" && !term.filters && !term.role) {
				const field = doc.fields[term.uuid];
				if (!sharedRow(term)) return false;
				if (field?.kind === "text" || field?.kind === "single_select") {
					conditions.push({
						kind: "answer",
						read,
						answer: term.uuid,
						...(field.kind === "single_select" &&
							field.optionsSource.kind === "inline" &&
							!field.default_value &&
							!field.receiveFrom && {
								allowed: [
									"",
									...field.optionsSource.options.map((option) => option.value),
								],
							}),
					});
					return true;
				}
			}
			if (
				term.kind === "session-context" &&
				["username", "userid"].includes(term.field)
			) {
				conditions.push({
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
	if (
		!predicates.every(visit) ||
		conditions.some(
			(condition) =>
				condition.kind === "answer" && blankPrefixAnswers.has(condition.answer),
		)
	)
		return { kind: "during-entry" };
	return conditions.length ? { kind: "filtered", conditions } : { kind: "all" };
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
export type ChoiceMembership = readonly ReadonlySet<string>[];
export function prepareChoiceMembership(
	conditions: readonly ChoiceCondition[],
	literal: (text: string) => string = (text) => text,
) {
	const allowed = conditions.map((condition) =>
		condition.kind === "answer" && condition.allowed
			? new Set(condition.allowed.map(literal))
			: undefined,
	);
	const expected = conditions.map((condition) =>
		condition.kind === "literal" ? literal(condition.text) : undefined,
	);
	return (
		values: readonly (readonly string[])[],
	): ChoiceMembership | undefined => {
		const answers = new Map<string, Set<string>>();
		for (const [i, condition] of conditions.entries()) {
			let candidates = values[i];
			const domain = allowed[i];
			if (domain) {
				candidates = candidates.filter((candidate) => domain.has(candidate));
			}
			if (condition.kind === "literal") {
				const text = expected[i];
				if (!candidates.some((value) => (value === text) === condition.equal))
					return undefined;
			} else {
				const prior = answers.get(condition.answer);
				const allowed = new Set(
					prior ? candidates.filter((value) => prior.has(value)) : candidates,
				);
				if (!allowed.size) return undefined;
				answers.set(condition.answer, allowed);
			}
		}
		return [...answers.values()];
	};
}

/** Rows can share a choice list only if all single-valued answer bindings
 * match at once. Use a composite key so common province codes do not cause
 * re-reads of every district in that province. A repeated binding which
 * shares no value also separates rows, without taking a Cartesian product. */
export function choiceGroupKeys(
	population: ChoicePopulation,
	table: LookupTableDefinition,
) {
	const scalar = new Map<string, boolean>();
	if (population.kind === "filtered") {
		for (const condition of population.conditions) {
			if (condition.kind !== "answer") continue;
			const { read, answer } = condition;
			const single =
				!resolveLookupRead(table, read)?.column?.repeated ||
				(typeof read !== "string" &&
					"columnId" in read &&
					read.occurrence !== undefined);
			scalar.set(answer, single || scalar.get(answer) === true);
		}
	}
	const bindings = [...scalar.values()];
	const multiple = bindings.indexOf(false);
	return (membership: ChoiceMembership): string[] => {
		const tuple: string[] = [];
		for (const [index, single] of bindings.entries()) {
			if (single) {
				const [value] = membership[index];
				tuple.push(value);
			}
		}
		return multiple === -1
			? [JSON.stringify(tuple)]
			: [...membership[multiple]].map((member) =>
					JSON.stringify([...tuple, member]),
				);
	};
}

/** Two rows can be offered together if every answer has at least one
 * value admitting both. Check each answer independently, even when several
 * repeated columns each offer many values. */
export function offeredTogether(
	left: ChoiceMembership,
	right: ChoiceMembership,
) {
	return left.every((values, i) =>
		[...values].some((value) => right[i].has(value)),
	);
}

export function sameMembership(
	left: ChoiceMembership,
	right: ChoiceMembership,
) {
	return left.every(
		(values, i) =>
			values.size === right[i].size &&
			[...values].every((value) => right[i].has(value)),
	);
}

export function choiceMemberships(
	population: ChoicePopulation,
	table: LookupTableDefinition,
	rows: readonly LookupFixtureRow[],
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
			!resolved
				? []
				: [...lookupReadNodes(row, condition.read, resolved)].map((atom) =>
						choiceComparisonText(condition.read, atom.text),
					),
		);
		const membership = membershipFor(values);
		if (membership) members.set(position, membership);
	}
	return members;
}
