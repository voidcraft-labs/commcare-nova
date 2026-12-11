import { z } from "zod";
import { isPortableName } from "./portableName";
import { XML_NCNAME_PATTERN } from "./xmlName";

export const caseTileConnectionFields = [
	"connected-case",
	"case-type",
	"relationship",
] as const;
export type CaseTileConnectionField = (typeof caseTileConnectionFields)[number];

const tileLeafName = z
	.string()
	.refine(
		(name) =>
			XML_NCNAME_PATTERN.test(name) && isPortableName(name, ["web-apps"]),
	);
export type CaseTileRowLeaf =
	| { name: string; attribute?: true }
	| {
			connection: string;
			indexAttribute?: string;
			fromCase?: true;
			filters?: CaseTileConnectionPredicate[];
	  };
export const caseTileRowLeafSchema: z.ZodType<CaseTileRowLeaf> = z.lazy(() =>
	z.union([
		z.strictObject({
			name: tileLeafName,
			attribute: z.literal(true).optional(),
		}),
		z.strictObject({
			connection: z.union([tileLeafName, z.literal("*")]),
			indexAttribute: tileLeafName.optional(),
			fromCase: z.literal(true).optional(),
			filters: z.array(caseTileConnectionPredicateSchema).min(1).optional(),
		}),
	]),
);
export type CaseTileValueField = CaseTileConnectionField | CaseTileRowLeaf;
export type TileConnectionReader = {
	value(field: CaseTileValueField): string | undefined;
	count(leaf: CaseTileRowLeaf): number;
};

const comparisonSchema = z.strictObject({
	kind: z.enum(["is", "is-not"]),
	field: z.enum(caseTileConnectionFields),
	value: z.string(),
});

export type CaseTileTextOperand =
	| { kind: "connection"; field: CaseTileConnectionField }
	| { kind: "case-leaf"; leaf: CaseTileRowLeaf; asText?: true }
	| { kind: "text"; value: string }
	| { kind: "concat"; parts: CaseTileTextOperand[] };
const textOperandSchema: z.ZodType<CaseTileTextOperand> = z.lazy(() =>
	z.union([
		z.strictObject({
			kind: z.literal("connection"),
			field: z.enum(caseTileConnectionFields),
		}),
		z.strictObject({
			kind: z.literal("case-leaf"),
			leaf: caseTileRowLeafSchema,
			asText: z.literal(true).optional(),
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
export const tilePositionNumberFunctions = [
	"int",
	"abs",
	"floor",
	"ceiling",
	"round",
] as const;
export type CaseTilePositionOperand =
	| number
	| "position"
	| { operation: "count-case-leaf"; leaf: CaseTileRowLeaf }
	| { operation: "string-length"; text: CaseTileTextOperand }
	| {
			operation: "negate" | (typeof tilePositionNumberFunctions)[number];
			value: CaseTilePositionOperand;
	  }
	| {
			operation: "choose";
			when: CaseTileConnectionTest;
			yes: CaseTilePositionOperand;
			no: CaseTilePositionOperand;
	  }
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
			operation: z.literal("count-case-leaf"),
			leaf: caseTileRowLeafSchema,
		}),
		z.strictObject({
			operation: z.enum(tilePositionOperators),
			left: positionOperandSchema,
			right: positionOperandSchema,
		}),
		z.strictObject({
			operation: z.enum(["negate", ...tilePositionNumberFunctions]),
			value: positionOperandSchema,
		}),
		z.strictObject({
			operation: z.literal("string-length"),
			text: textOperandSchema,
		}),
		z.strictObject({
			operation: z.literal("choose"),
			when: caseTileConnectionTestSchema,
			yes: positionOperandSchema,
			no: positionOperandSchema,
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
	| { kind: "text-present" | "ignore-text"; value: CaseTileTextOperand }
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
				kind: z.enum(["text-present", "ignore-text"]),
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
function javaIntValue(value: number): number {
	if (Number.isNaN(value)) return 0;
	return (
		Math.max(-2_147_483_648, Math.min(2_147_483_647, Math.trunc(value))) || 0
	);
}

export function tileConnectionPosition(value: number): number {
	return Math.max(0, javaIntValue(value));
}

export function tileConnectionPredicates(
	predicates: readonly CaseTileConnectionPredicate[] | undefined,
	test: CaseTileConnectionTest | undefined,
): readonly CaseTileConnectionPredicate[] {
	return test === undefined
		? (predicates ?? [])
		: [...(predicates ?? []), test];
}

export function tileGroupingCaseLeaves(grouping: {
	readonly test?: CaseTileConnectionTest;
	readonly predicates?: readonly CaseTileConnectionPredicate[];
}): CaseTileRowLeaf[] {
	const leaves: CaseTileRowLeaf[] = [];
	const visit = (value: unknown) => {
		if (value === null || typeof value !== "object") return;
		if ("leaf" in value) {
			// Only the already typed case-leaf operands have this slot.
			leaves.push(value.leaf as CaseTileRowLeaf);
			visit(value.leaf);
			return;
		}
		Object.values(value).forEach(visit);
	};
	visit(tileConnectionPredicates(grouping.predicates, grouping.test));
	return leaves;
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
	read: (row: Row) => TileConnectionReader,
): readonly Row[] {
	let candidates = rows;
	for (const predicate of predicates) {
		if (predicate.kind === "each-position") continue;
		if (predicate.kind === "position") {
			const position = tileConnectionPosition(predicate.position);
			candidates = candidates.slice(position - 1, position);
		} else if (predicate.kind === "calculate-position") {
			candidates = candidates.filter(
				(row, index) =>
					tileConnectionPosition(
						readTilePosition(predicate.value, index + 1, read(row)),
					) ===
					index + 1,
			);
		} else {
			candidates = candidates.filter((row, index) =>
				caseTileConnectionMatches(predicate, read(row), index + 1),
			);
		}
	}
	return candidates;
}

function readTilePosition(
	value: CaseTilePositionOperand,
	position: number,
	readField: TileConnectionReader,
): number {
	if (typeof value === "number") return value;
	if (value === "position") return position;
	if (value.operation === "count-case-leaf") return readField.count(value.leaf);
	if (value.operation === "string-length")
		return readTileText(value.text, readField).length;
	if ("value" in value) {
		const operand = readTilePosition(value.value, position, readField);
		switch (value.operation) {
			case "negate":
				return -operand;
			case "int":
				return Math.trunc(operand);
			case "abs":
				return Math.abs(operand);
			case "floor":
				return Math.floor(operand);
			case "ceiling":
				return Math.ceil(operand);
			case "round":
				return Math.floor(operand + 0.5);
		}
	}
	if (value.operation === "choose") {
		const chosen = caseTileConnectionMatches(value.when, readField, position)
			? value.yes
			: value.no;
		return readTilePosition(chosen, position, readField);
	}
	const left = readTilePosition(value.left, position, readField);
	const right = readTilePosition(value.right, position, readField);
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
	readField: TileConnectionReader,
): boolean {
	const left = readTilePosition(test.left, position, readField);
	const right = readTilePosition(test.right, position, readField);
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
	readField: TileConnectionReader,
): string {
	switch (operand.kind) {
		case "text":
			return operand.value;
		case "connection":
			return readField.value(operand.field) ?? "";
		case "case-leaf":
			// Core unpacks a missing leaf as the empty string.
			return readField.value(operand.leaf) ?? "";
		case "concat":
			return operand.parts
				.map((part) => readTileText(part, readField))
				.join("");
	}
}

export function caseTileConnectionMatches(
	test: CaseTileConnectionTest,
	readField: TileConnectionReader,
	position: number,
): boolean {
	switch (test.kind) {
		case "compare-position":
			return comparePosition(test, position, readField);
		case "is":
			return readField.value(test.field) === test.value;
		case "is-not":
			return readField.value(test.field) !== test.value;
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
		case "ignore-text":
			readTileText(test.value, readField);
			return false;
		case "position-truth":
			return (
				Math.abs(readTilePosition(test.value, position, readField)) > 1e-12
			);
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
