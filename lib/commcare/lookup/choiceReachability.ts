import type { LookupOptionsSourceCarrier } from "@/lib/doc/lookupReferences";
import type { BlueprintDoc, Uuid } from "@/lib/domain";
import { formExpressionFacts } from "@/lib/domain/expression/context";
import { simplifyForEmission } from "@/lib/domain/expression/simplify";
import type { Expression, Term } from "@/lib/domain/expression/types";
import type { LookupRead } from "@/lib/domain/lookupRead";
import type {
	LookupFixtureRow,
	LookupTableDefinition,
} from "@/lib/lookup/types";
import { toNumber } from "@/lib/preview/xpath/coerce";
import { javaTrim } from "@/lib/preview/xpath/javaString";
import { fixtureDeterminesChoices } from "./choiceFixtureSelection";
import { lookupReadNodes, resolveLookupRead } from "./read";
import { withFixtureIndex } from "./row";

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
	| { kind: "fixture-filter"; predicates: Expression[] }
	| { kind: "ordinal"; positions?: ReadonlySet<number> }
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
	const externalResults = new Set<Uuid>();
	for (const uuid of fieldFacts?.keys() ?? []) {
		const field = doc.fields[uuid];
		if (
			!field ||
			!("androidApp" in field) ||
			field.androidApp?.kind !== "open-app"
		)
			continue;
		for (const result of field.androidApp.receive)
			externalResults.add(result.question);
	}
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
			if (
				field?.kind === "single_select" &&
				field.optionsSource.kind === "inline" &&
				!field.default_value &&
				!field.receiveFrom &&
				!externalResults.has(field.uuid)
			)
				return {
					kind: "ordinal",
					positions: new Set(
						field.optionsSource.options
							.map((option) =>
								Math.trunc(toNumber(option.value, "device-zone")),
							)
							.filter((n) => n > 0),
					),
				};
			if (field?.kind === "single_select" || field?.kind === "text")
				return { kind: "ordinal" };
		}
	}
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
	// An optional free-text prefix can be empty. The final conjunction for
	// that entry evaluates the same column paths and contains every row a
	// nonempty prefix can offer. Earlier predicates retain their own order.
	// Substitution before a later positional predicate would change its ranks.
	function widestPrefix(predicate: Expression): Expression {
		if (predicate.kind === "and") {
			const [first, ...rest] = predicate.clauses;
			const clauses: [Expression, ...Expression[]] = [
				widestPrefix(first),
				...rest.map(widestPrefix),
			];
			return clauses.some((clause, i) => clause !== predicate.clauses[i])
				? { ...predicate, clauses }
				: predicate;
		}
		if (
			predicate.kind !== "match" ||
			predicate.mode !== "starts-with" ||
			predicate.value.kind !== "term" ||
			predicate.value.term.kind !== "field" ||
			predicate.value.term.filters ||
			predicate.value.term.role ||
			!sharedRow(predicate.value.term)
		)
			return predicate;
		const field = doc.fields[predicate.value.term.uuid];
		if (
			field?.kind !== "text" ||
			field.receiveFrom ||
			externalResults.has(field.uuid) ||
			field.androidApp ||
			field.relevant ||
			field.default_value ||
			field.required ||
			field.validate
		)
			return predicate;
		return {
			...predicate,
			value: { kind: "term", term: { kind: "literal", value: "" } },
		};
	}
	const last = predicates[predicates.length - 1];
	const widest = widestPrefix(last);
	if (widest !== last) {
		const candidate = [...predicates.slice(0, -1), widest];
		if (fixtureDeterminesChoices({ ...carrier, predicates: candidate }))
			return { kind: "fixture-filter", predicates: candidate };
	}
	const visit = (predicate: Expression): boolean => {
		if (predicate.kind === "match-all") return true;
		if (predicate.kind === "and") return predicate.clauses.every(visit);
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
							!field.receiveFrom &&
							!externalResults.has(field.uuid) && {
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
	if (!predicates.every(visit)) return { kind: "during-entry" };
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
	if (population.kind === "ordinal")
		return (membership: ChoiceMembership) => [...membership[0]];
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

export function ordinalMembership(
	population: Extract<ChoicePopulation, { kind: "ordinal" }>,
	position: number,
): ChoiceMembership | undefined {
	return !population.positions || population.positions.has(position)
		? [new Set([String(position)])]
		: undefined;
}

export function choiceMemberships(
	population: ChoicePopulation,
	table: LookupTableDefinition,
	rows: readonly LookupFixtureRow[],
): Map<number, ChoiceMembership> {
	const members = new Map<number, ChoiceMembership>();
	if (population.kind === "ordinal") {
		for (let index = 0; index < rows.length; index++) {
			const membership = ordinalMembership(population, index + 1);
			if (membership) members.set(index, membership);
		}
		return members;
	}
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

/** Core's storage query consumes consecutive leading comparisons on indexed
 * fields. The first unindexed field ends the batch. For each choice owner
 * every possible schema therefore has a representative: plain, the complete
 * index, or an index missing the first field at which that batch stops.
 * The other owners do not need a Cartesian product of these assignments. */
export function possibleChoiceFixtures(
	table: LookupTableDefinition,
	carriers: readonly LookupOptionsSourceCarrier[],
): readonly LookupTableDefinition[] {
	const unknown = table.columns.filter((c) => c.index === "unobserved");
	if (!unknown.length) return [table];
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
	return variants;
}
