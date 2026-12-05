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

export type CaseTileTextOperand =
	| { kind: "connection"; field: CaseTileConnectionField }
	| { kind: "text"; value: string }
	| { kind: "concat"; parts: CaseTileTextOperand[] };
const textOperandSchema: z.ZodType<CaseTileTextOperand> = z.lazy(() =>
	z.union([
		z.strictObject({
			kind: z.literal("connection"),
			field: z.enum(caseTileConnectionFields),
		}),
		z.strictObject({ kind: z.literal("text"), value: z.string() }),
		z.strictObject({
			kind: z.literal("concat"),
			parts: z.array(textOperandSchema),
		}),
	]),
);

export const caseTileTextOperations = [
	"starts-with",
	"ends-with",
	"contains",
] as const;
export const caseTileTextComparisons = [
	...caseTileTextOperations,
	"=",
	"!=",
] as const;
const textTestSchema = z.strictObject({
	kind: z.literal("match-text"),
	operation: z.enum(caseTileTextComparisons),
	value: textOperandSchema,
	pattern: textOperandSchema,
});

export const tilePositionOperators = ["+", "-", "*", "div", "mod"] as const;
export type CaseTilePositionOperand =
	| number
	| "position"
	| { operation: "negate"; value: CaseTilePositionOperand }
	| {
			operation: (typeof tilePositionOperators)[number];
			left: CaseTilePositionOperand;
			right: CaseTilePositionOperand;
	  };
const positionOperandSchema: z.ZodType<CaseTilePositionOperand> = z.lazy(() =>
	z.union([
		z.number(),
		z.literal("position"),
		z.strictObject({
			operation: z.enum(tilePositionOperators),
			left: positionOperandSchema,
			right: positionOperandSchema,
		}),
		z.strictObject({
			operation: z.literal("negate"),
			value: positionOperandSchema,
		}),
	]),
);
const positionComparisonSchema = z.strictObject({
	kind: z.literal("compare-position"),
	operation: z.enum(["=", "!=", "<", "<=", ">", ">="]),
	left: positionOperandSchema,
	right: positionOperandSchema,
});

export type CaseTileConnectionTest =
	| z.infer<typeof comparisonSchema>
	| z.infer<typeof textTestSchema>
	| z.infer<typeof positionComparisonSchema>
	| { kind: "all" | "any"; tests: CaseTileConnectionTest[] }
	| { kind: "not"; test: CaseTileConnectionTest }
	| { kind: "text-present"; value: CaseTileTextOperand }
	| { kind: "position-truth"; value: CaseTilePositionOperand }
	| {
			kind: "choose";
			when: CaseTileConnectionTest;
			yes: CaseTileConnectionTest;
			no: CaseTileConnectionTest;
	  }
	| { kind: "constant"; matches: boolean };

export const caseTileConnectionTestSchema: z.ZodType<CaseTileConnectionTest> =
	z.lazy(() =>
		z.union([
			comparisonSchema,
			textTestSchema,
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
			z.strictObject({
				kind: z.literal("text-present"),
				value: textOperandSchema,
			}),
			z.strictObject({
				kind: z.literal("position-truth"),
				value: positionOperandSchema,
			}),
			z.strictObject({
				kind: z.literal("choose"),
				when: caseTileConnectionTestSchema,
				yes: caseTileConnectionTestSchema,
				no: caseTileConnectionTestSchema,
			}),
		]),
	);

export const caseTileConnectionPredicateSchema = z.union([
	caseTileConnectionTestSchema,
	z.strictObject({ kind: z.literal("position"), position: z.number() }),
	z.strictObject({ kind: z.literal("each-position") }),
	z.strictObject({
		kind: z.literal("calculate-position"),
		value: positionOperandSchema,
	}),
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
		case "position-truth":
			return true;
		case "all":
		case "any":
			return test.tests.some(isTilePositionTest);
		case "not":
			return isTilePositionTest(test.test);
		case "choose":
			return [test.when, test.yes, test.no].some(isTilePositionTest);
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
		if (predicate.kind === "position") {
			const position = tileConnectionPosition(predicate.position);
			candidates = candidates.slice(position - 1, position);
		} else if (predicate.kind === "calculate-position") {
			candidates = candidates.filter(
				(_, index) =>
					tileConnectionPosition(
						readTilePosition(predicate.value, index + 1),
					) ===
					index + 1,
			);
		} else {
			candidates = candidates.filter((row, index) =>
				caseTileConnectionMatches(
					predicate,
					(field) => read(row, field),
					index + 1,
				),
			);
		}
	}
	return candidates;
}

export function readTilePosition(
	value: CaseTilePositionOperand,
	position: number,
): number {
	if (typeof value === "number") return value;
	if (value === "position") return position;
	if (value.operation === "negate")
		return -readTilePosition(value.value, position);
	const left = readTilePosition(value.left, position);
	const right = readTilePosition(value.right, position);
	switch (value.operation) {
		case "+":
			return left + right;
		case "-":
			return left - right;
		case "*":
			return left * right;
		case "div":
			return left / right;
		case "mod":
			return left % right;
	}
}

function comparePosition(
	test: Extract<CaseTileConnectionTest, { kind: "compare-position" }>,
	position: number,
): boolean {
	const left = readTilePosition(test.left, position);
	const right = readTilePosition(test.right, position);
	switch (test.operation) {
		case "=":
			return Math.abs(left - right) < 1e-12;
		case "!=":
			return !(Math.abs(left - right) < 1e-12);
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

function readTileText(
	operand: CaseTileTextOperand,
	readField: (field: CaseTileConnectionField) => string,
): string {
	switch (operand.kind) {
		case "text":
			return operand.value;
		case "connection":
			return readField(operand.field);
		case "concat":
			return operand.parts
				.map((part) => readTileText(part, readField))
				.join("");
	}
}

export function caseTileConnectionMatches(
	test: CaseTileConnectionTest,
	readField: (field: CaseTileConnectionField) => string,
	position: number,
): boolean {
	switch (test.kind) {
		case "compare-position":
			return comparePosition(test, position);
		case "is":
			return readField(test.field) === test.value;
		case "is-not":
			return readField(test.field) !== test.value;
		case "match-text": {
			const value = readTileText(test.value, readField);
			const pattern = readTileText(test.pattern, readField);
			if (test.operation === "=") return value === pattern;
			if (test.operation === "!=") return value !== pattern;
			if (test.operation === "starts-with") return value.startsWith(pattern);
			if (test.operation === "ends-with") return value.endsWith(pattern);
			return value.includes(pattern);
		}
		case "all":
			return test.tests.every((child) =>
				caseTileConnectionMatches(child, readField, position),
			);
		case "any":
			return test.tests.some((child) =>
				caseTileConnectionMatches(child, readField, position),
			);
		case "not":
			return !caseTileConnectionMatches(test.test, readField, position);
		case "text-present":
			return readTileText(test.value, readField) !== "";
		case "position-truth":
			return Math.abs(readTilePosition(test.value, position)) > 1e-12;
		case "choose":
			return caseTileConnectionMatches(
				caseTileConnectionMatches(test.when, readField, position)
					? test.yes
					: test.no,
				readField,
				position,
			);
		case "constant":
			return test.matches;
	}
}
