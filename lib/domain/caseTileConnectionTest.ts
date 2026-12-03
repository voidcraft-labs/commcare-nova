import { z } from "zod";

export const caseTileConnectionFields = [
	"connected-case",
	"case-type",
	"relationship",
] as const;
export type CaseTileConnectionField = (typeof caseTileConnectionFields)[number];

const comparisonSchema = z.strictObject({
	kind: z.enum(["is", "is-not"]),
	field: z.enum(caseTileConnectionFields),
	value: z.string(),
});

const positionOperandSchema = z.union([
	z.number(),
	z.enum(["position", "last"]),
]);
const positionComparisonSchema = z.strictObject({
	kind: z.literal("compare-position"),
	operation: z.enum(["=", "!=", "<", "<=", ">", ">="]),
	left: positionOperandSchema,
	right: positionOperandSchema,
});
export type CaseTilePositionOperand = z.infer<typeof positionOperandSchema>;

export type CaseTileConnectionTest =
	| z.infer<typeof comparisonSchema>
	| z.infer<typeof positionComparisonSchema>
	| { kind: "all" | "any"; tests: CaseTileConnectionTest[] }
	| { kind: "not"; test: CaseTileConnectionTest }
	| { kind: "constant"; matches: boolean };

export const caseTileConnectionTestSchema: z.ZodType<CaseTileConnectionTest> =
	z.lazy(() =>
		z.union([
			comparisonSchema,
			positionComparisonSchema,
			z.strictObject({
				kind: z.enum(["all", "any"]),
				tests: z.array(caseTileConnectionTestSchema).min(2),
			}),
			z.strictObject({
				kind: z.literal("not"),
				test: caseTileConnectionTestSchema,
			}),
			z.strictObject({ kind: z.literal("constant"), matches: z.boolean() }),
		]),
	);

export const caseTileConnectionPredicateSchema = z.union([
	caseTileConnectionTestSchema,
	z.strictObject({ kind: z.literal("position"), position: z.number() }),
	z.strictObject({ kind: z.literal("last-position") }),
	z.strictObject({ kind: z.literal("each-position") }),
]);
export type CaseTileConnectionPredicate = z.infer<
	typeof caseTileConnectionPredicateSchema
>;

/** CommCare truncates the number and uses Java's saturating double-to-int
 * conversion. Position is one-based, so zero and negative values match none. */
export function tileConnectionPosition(value: number): number {
	return Math.max(0, Math.min(2_147_483_647, Math.trunc(value)));
}

export function tileConnectionPredicates(
	predicates: readonly CaseTileConnectionPredicate[] | undefined,
	test: CaseTileConnectionTest | undefined,
): readonly CaseTileConnectionPredicate[] {
	return test === undefined
		? (predicates ?? [])
		: [...(predicates ?? []), test];
}

export function isTilePositionTest(test: CaseTileConnectionTest): boolean {
	switch (test.kind) {
		case "compare-position":
			return true;
		case "all":
		case "any":
			return test.tests.some(isTilePositionTest);
		case "not":
			return isTilePositionTest(test.test);
		default:
			return false;
	}
}

export function selectTileConnections<Row>(
	rows: readonly Row[],
	predicates: readonly CaseTileConnectionPredicate[],
	read: (row: Row, field: CaseTileConnectionField) => string,
): readonly Row[] {
	let candidates = rows;
	for (const predicate of predicates) {
		if (predicate.kind === "each-position") continue;
		if (predicate.kind === "last-position") candidates = candidates.slice(-1);
		else if (predicate.kind === "position") {
			const position = tileConnectionPosition(predicate.position);
			candidates = candidates.slice(position - 1, position);
		} else {
			candidates = candidates.filter((row, index, all) =>
				caseTileConnectionMatches(
					predicate,
					(field) => read(row, field),
					index + 1,
					all.length,
				),
			);
		}
	}
	return candidates;
}

function comparePosition(
	test: Extract<CaseTileConnectionTest, { kind: "compare-position" }>,
	position: number,
	last: number,
): boolean {
	const operand = (value: CaseTilePositionOperand) =>
		value === "position" ? position : value === "last" ? last : value;
	const left = operand(test.left);
	const right = operand(test.right);
	switch (test.operation) {
		case "=":
			return left === right;
		case "!=":
			return left !== right;
		case "<":
			return left < right;
		case "<=":
			return left <= right;
		case ">":
			return left > right;
		case ">=":
			return left >= right;
	}
}

export function caseTileConnectionMatches(
	test: CaseTileConnectionTest,
	readField: (field: CaseTileConnectionField) => string,
	position: number,
	last: number,
): boolean {
	switch (test.kind) {
		case "compare-position":
			return comparePosition(test, position, last);
		case "is":
			return readField(test.field) === test.value;
		case "is-not":
			return readField(test.field) !== test.value;
		case "all":
			return test.tests.every((child) =>
				caseTileConnectionMatches(child, readField, position, last),
			);
		case "any":
			return test.tests.some((child) =>
				caseTileConnectionMatches(child, readField, position, last),
			);
		case "not":
			return !caseTileConnectionMatches(test.test, readField, position, last);
		case "constant":
			return test.matches;
	}
}
