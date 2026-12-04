import {
	type CaseTileGrouping,
	caseTileGroupingIdentifierSchema,
} from "@/lib/domain";
import {
	type CaseTileConnectionField,
	type CaseTileConnectionPredicate,
	type CaseTileConnectionTest,
	type CaseTilePositionOperand,
	type CaseTileTextOperand,
	caseTileTextOperations,
	isTilePositionTest,
} from "@/lib/domain/caseTileConnectionTest";
import type { FormSyntax } from "../../xpath/formSyntax";
import { sharedFormSyntax } from "../syntaxRead";
import { literalText } from "./literalText";

function connectionField(
	node: FormSyntax,
): CaseTileConnectionField | undefined {
	if (node.kind === "group") return connectionField(node.value);
	if (node.kind === "self") return "connected-case";
	if (
		node.kind !== "axis" ||
		node.axis !== "attribute" ||
		node.value.kind !== "name"
	)
		return;
	if (node.value.name === "case_type") return "case-type";
	if (node.value.name === "relationship") return "relationship";
}

function positionOperand(
	node: FormSyntax,
): CaseTilePositionOperand | undefined {
	if (node.kind === "group") return positionOperand(node.value);
	if (node.kind === "number" && Number.isFinite(node.value)) return node.value;
	if (
		node.kind === "negative" &&
		node.value.kind === "number" &&
		Number.isFinite(node.value.value)
	)
		return -node.value.value || 0;
	if (
		node.kind === "call" &&
		node.args.length === 0 &&
		node.name === "position"
	)
		return node.name;
}

function textOperand(node: FormSyntax): CaseTileTextOperand | undefined {
	if (node.kind === "group") {
		const value = literalText(node.value, true);
		if (value?.includes("'") && value.includes('"'))
			return { kind: "text", value };
		return textOperand(node.value);
	}
	if (node.kind === "call" && node.name === "string" && node.args.length === 1)
		return textOperand(node.args[0]);
	const field = connectionField(node);
	if (field !== undefined) return { kind: "connection", field };
	if (node.kind === "string") return { kind: "text", value: node.value };
	if (node.kind === "call" && node.name === "concat") {
		const parts = node.args.map(textOperand);
		if (parts.every((part) => part !== undefined))
			return { kind: "concat", parts };
	}
}

function connectionTest(node: FormSyntax): CaseTileConnectionTest | undefined {
	if (node.kind === "group") return connectionTest(node.value);
	if (node.kind === "call") {
		if (
			node.args.length === 0 &&
			(node.name === "true" || node.name === "false")
		)
			return { kind: "constant", matches: node.name === "true" };
		const operation = caseTileTextOperations.find(
			(match) => match === node.name,
		);
		if (operation && node.args.length === 2) {
			const value = textOperand(node.args[0]);
			const pattern = textOperand(node.args[1]);
			return (
				value && pattern && { kind: "match-text", operation, value, pattern }
			);
		}
		if (node.name !== "not" || node.args.length !== 1) return;
		const test = connectionTest(node.args[0]);
		return test && { kind: "not", test };
	}
	if (node.kind !== "binary") return;
	if (node.op === "and" || node.op === "or") {
		const left = connectionTest(node.left);
		const right = connectionTest(node.right);
		const kind = node.op === "and" ? "all" : "any";
		return left && right && combineTests(kind, [left, right]);
	}
	if (
		node.op === "=" ||
		node.op === "!=" ||
		node.op === "<" ||
		node.op === "<=" ||
		node.op === ">" ||
		node.op === ">="
	) {
		const left = positionOperand(node.left);
		const right = positionOperand(node.right);
		if (left !== undefined && right !== undefined)
			return { kind: "compare-position", operation: node.op, left, right };
	}
	if (node.op !== "=" && node.op !== "!=") return;
	const field = connectionField(node.left) ?? connectionField(node.right);
	const value = literalText(node.right, true) ?? literalText(node.left, true);
	if (field !== undefined && value !== undefined)
		return { kind: node.op === "=" ? "is" : "is-not", field, value };
}

function combineTests(
	kind: "all" | "any",
	tests: CaseTileConnectionTest[],
): CaseTileConnectionTest {
	return {
		kind,
		tests: tests.flatMap((test) => (test.kind === kind ? test.tests : [test])),
	};
}

function predicate(node: FormSyntax): CaseTileConnectionPredicate | undefined {
	const selected = positionOperand(node);
	if (selected === "position") return { kind: "each-position" };
	if (selected !== undefined) return { kind: "position", position: selected };
	return connectionTest(node);
}

type TileGroupSelector = Pick<
	CaseTileGrouping,
	"identifier" | "key" | "test" | "predicates"
>;

/** Read a direct connection selector and the attribute the last step names. */
function readTileGroupIdentifier(
	value: unknown,
): (TileGroupSelector & { missingAttribute?: string }) | undefined {
	if (typeof value !== "string") return;
	const read = sharedFormSyntax(value);
	if (!read.ok || !read.node) return;
	let selection = read.node;
	let key: CaseTileGrouping["key"];
	let missingAttribute: string | undefined;
	if (selection.kind === "child") {
		if (!selection.left || selection.descendant) return;
		const attribute = connectionField(selection.step);
		if (attribute === "case-type" || attribute === "relationship")
			key = attribute;
		else {
			const step = selection.step;
			if (
				step.kind !== "axis" ||
				step.axis !== "attribute" ||
				step.value.kind !== "name" ||
				!caseTileGroupingIdentifierSchema.safeParse(step.value.name).success
			)
				return;
			missingAttribute = step.value.name;
		}
		selection = selection.left;
	}
	const predicates: CaseTileConnectionPredicate[] = [];
	while (selection.kind === "filter") {
		const step = predicate(selection.where);
		if (step === undefined) return;
		predicates.unshift(step);
		selection = selection.base;
	}
	if (
		selection.kind !== "name" ||
		(selection.name !== "*" &&
			!caseTileGroupingIdentifierSchema.safeParse(selection.name).success)
	)
		return;
	const tests = predicates.filter(
		(step): step is CaseTileConnectionTest =>
			step.kind !== "position" &&
			step.kind !== "each-position" &&
			!isTilePositionTest(step),
	);
	return {
		identifier: selection.name,
		...(key && { key }),
		...(missingAttribute && { missingAttribute }),
		...(tests.length !== predicates.length
			? { predicates }
			: tests.length > 0 && {
					test: tests.length === 1 ? tests[0] : combineTests("all", tests),
				}),
	};
}

/** Parse a connection step the worker can read. */
export function parseTileGroupSourceIdentifier(
	value: unknown,
): TileGroupSelector | undefined {
	const selection = readTileGroupIdentifier(value);
	return selection?.missingAttribute === undefined ? selection : undefined;
}

/** Core's case indexes expose just case_type and relationship. */
export function tileGroupMissingAttribute(
	identifier: string,
): string | undefined {
	return readTileGroupIdentifier(identifier)?.missingAttribute;
}

/** Match the native unsupported selector, using the same XPath grammar as
 * the held selectors. A string mentioning "last()" is still just text. */
export function tileGroupUsesLastPosition(value: string): boolean {
	const read = sharedFormSyntax(value);
	if (!read.ok || !read.node) return false;
	const callsLast = (node: FormSyntax): boolean => {
		if (node.kind === "call")
			return node.name === "last" && node.args.length === 0;
		if (node.kind === "group" || node.kind === "negative")
			return callsLast(node.value);
		if (node.kind === "binary")
			return callsLast(node.left) || callsLast(node.right);
		return false;
	};
	let step = read.node.kind === "child" ? read.node.left : read.node;
	while (step?.kind === "filter") {
		if (callsLast(step.where)) return true;
		step = step.base;
	}
	return false;
}
