// lib/commcare/suite/case-list/tileGroup.ts
//
// The `<group>` child of a grouped tile's SHORT `<detail>` — the one
// place in the package that emits CommCare's tile-grouping vocabulary.
//
// The element is flat: a required `function` and an optional
// `header-rows` (`commcare-hq/.../suite_xml/xml_models.py::TileGroup`).
// It does not wrap the `<field>` block — grouping is a runtime
// behavior, not a structural nesting — and
// `commcare-core/.../org/commcare/xml/DetailParser.java::DetailParser.parse`
// dispatches `<detail>` children by name in a `while (nextTagInBlock)`
// loop, so its position among the siblings is not a wire constraint.
// Nova appends it after actions. Native HQ may append a Search action
// after the group; both orders parse to the same Core detail model.
//
// **`header-rows` is always written.** The attribute is optional in the
// grammar and the two sides default it DIFFERENTLY: the client falls
// back to `1`
// (`commcare-core/.../org/commcare/xml/DetailGroupParser.java::DetailGroupParser.parse`,
// where the constant is `ATTRIBUTE_NAME_HEADER_ROWS = "header-rows"`),
// while HQ's model defaults to `2`
// (`commcare-hq/.../models/case_list.py::CaseTileGroupConfig.header_rows`).
// Relying on either default silently halves or doubles the header
// depending on which side reads the app.
//
// The native HQ proof regenerates these details from actual Nova exports,
// and Core's SuiteParser reads both paths (proof/native).
//
// The `function` value is the only thing the device validates, and it
// validates it loosely: `DetailGroupParser::parse` runs
// `XPathParseTool.parseXPath` and nothing else. Nova narrows it to a
// single case index or one of its two case index attributes. The index name can include
// a hyphen or period after its first character.

import type { Element } from "domhandler";
import { type WireElementContext, xel } from "@/lib/commcare/elementBuilders";
import { w } from "@/lib/commcare/xpath/wire/builders";
import { serializeWire } from "@/lib/commcare/xpath/wire/serialize";
import type { WireExpr } from "@/lib/commcare/xpath/wire/tree";
import type { CaseTileGrouping } from "@/lib/domain";
import type {
	CaseTileConnectionPredicate,
	CaseTileConnectionTest,
	CaseTilePositionOperand,
	CaseTileRowLeaf,
	CaseTileTextOperand,
} from "@/lib/domain/caseTileConnectionTest";

type GroupingKey = Pick<
	CaseTileGrouping,
	"identifier" | "key" | "test" | "predicates"
>;

const INDEX_ATTRIBUTES = {
	"case-type": "case_type",
	relationship: "relationship",
} as const;

function caseLeafWire(leaf: CaseTileRowLeaf): WireExpr {
	if ("connection" in leaf) {
		const filters = leaf.filters?.map(connectionPredicateWire);
		const selected =
			leaf.connection === "*"
				? w.wildcard(filters)
				: w.step(leaf.connection, filters);
		const steps = leaf.indexAttribute
			? [selected, w.attr(leaf.indexAttribute)]
			: [selected];
		return leaf.fromCase
			? w.current([w.step("index"), ...steps])
			: w.context([w.parent(), ...steps]);
	}
	return w.context([
		w.parent(),
		w.parent(),
		leaf.attribute ? w.attr(leaf.name) : w.step(leaf.name),
	]);
}

function textWire(operand: CaseTileTextOperand): WireExpr {
	if (operand.kind === "text") {
		const literal = w.str(operand.value);
		// Keep a quoted literal's generated concat separate from a builder's join.
		return operand.value.includes("'") && operand.value.includes('"')
			? w.paren(literal)
			: literal;
	}
	if (operand.kind === "concat")
		return w.call("concat", operand.parts.map(textWire));
	if (operand.kind === "case-leaf") {
		const leaf = caseLeafWire(operand.leaf);
		return operand.asText ? w.call("string", [leaf]) : leaf;
	}
	return w.context([
		operand.field === "connected-case"
			? w.self()
			: w.attr(INDEX_ATTRIBUTES[operand.field]),
	]);
}

function positionWire(operand: CaseTilePositionOperand): WireExpr {
	if (typeof operand === "number") return w.num(operand);
	if (operand === "position") return w.call(operand);
	if (operand.operation === "count-case-leaf")
		return w.call("count", [caseLeafWire(operand.leaf)]);
	if (operand.operation === "string-length")
		return w.call(operand.operation, [textWire(operand.text)]);
	if ("value" in operand) {
		const value = positionWire(operand.value);
		return operand.operation === "negate"
			? w.neg(value)
			: w.call(operand.operation, [value]);
	}
	if (operand.operation === "choose")
		return w.call("if", [
			conditionWire(operand.when),
			positionWire(operand.yes),
			positionWire(operand.no),
		]);
	return w.arith(
		operand.operation,
		positionWire(operand.left),
		positionWire(operand.right),
	);
}

function conditionWire(test: CaseTileConnectionTest): WireExpr {
	switch (test.kind) {
		case "compare-position":
			return w.cmp(
				test.operation,
				positionWire(test.left),
				positionWire(test.right),
			);
		case "is":
		case "is-not":
			return w.cmp(
				test.kind === "is" ? "=" : "!=",
				textWire({ kind: "connection", field: test.field }),
				w.str(test.value),
			);
		case "match-text": {
			const value = textWire(test.value);
			const pattern = textWire(test.pattern);
			const comparisonOperand = (
				operand: CaseTileTextOperand,
				wire: WireExpr,
			) =>
				operand.kind === "case-leaf" ||
				(operand.kind === "text" &&
					(test.value.kind === "case-leaf" ||
						test.pattern.kind === "case-leaf"))
					? wire
					: w.call("string", [wire]);
			return test.operation === "=" || test.operation === "!="
				? w.cmp(
						test.operation,
						comparisonOperand(test.value, value),
						comparisonOperand(test.pattern, pattern),
					)
				: w.call(test.operation, [value, pattern]);
		}
		case "all":
			return w.and(...test.tests.map(conditionWire));
		case "any":
			return w.or(...test.tests.map(conditionWire));
		case "not":
			return w.not(conditionWire(test.test));
		case "text-present":
			return w.call("boolean", [textWire(test.value)]);
		case "ignore-text":
			return textWire(test.value);
		case "position-truth":
			return w.call("boolean", [positionWire(test.value)]);
		case "choose":
			return w.call("if", [
				conditionWire(test.when),
				conditionWire(test.yes),
				conditionWire(test.no),
			]);
		case "constant":
			return w.call(test.matches ? "true" : "false");
	}
}

function connectionPredicateWire(step: CaseTileConnectionPredicate): WireExpr {
	switch (step.kind) {
		case "position":
			return w.num(step.position);
		case "each-position":
			return w.call("position");
		case "calculate-position":
			return positionWire(step.value);
		default:
			return conditionWire(step);
	}
}

/** Read the same selected index in the group and in its form's session. */
export function tileGroupIndexSteps(grouping: GroupingKey) {
	const tests = (grouping.predicates ?? []).map(connectionPredicateWire);
	if (grouping.test !== undefined) tests.push(conditionWire(grouping.test));
	return [
		w.step("index"),
		grouping.identifier === "*"
			? w.wildcard(tests)
			: w.step(grouping.identifier, tests),
		...(grouping.key === undefined
			? []
			: [w.attr(INDEX_ATTRIBUTES[grouping.key])]),
	];
}

export function tileGroupSourceIdentifier(grouping: GroupingKey): string {
	return serializeWire(w.context(tileGroupIndexSteps(grouping).slice(1)), {
		target: "suite",
	}).text;
}

/** The group key expression, evaluated per row against the case node and
 *  kept as an opaque string by the
 *  runtime (`commcare-core/.../cases/entity/NodeEntityFactory::getEntity`). */
function tileGroupFunction(grouping: GroupingKey): WireExpr {
	return w.call("string", [
		w.context([w.self(), ...tileGroupIndexSteps(grouping)]),
	]);
}

/** The `<group>` element for a grouped short detail. */
export function buildTileGroupElement(
	grouping: CaseTileGrouping,
	context: WireElementContext,
): Element {
	return xel(
		"group",
		{
			attributes: { "header-rows": String(grouping.headerRows) },
			xpath: { function: tileGroupFunction(grouping) },
		},
		context,
	);
}
