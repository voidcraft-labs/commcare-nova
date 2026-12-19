/**
 * The case chosen in an earlier menu, as a record slot reads it.
 *
 * The menu supplies a selected-case datum. A form can also read a record by
 * its unique ID across all restored types. The checker, printer and server
 * compiler use the same project shapes for both reads.
 */

import { FUNCTION_REGISTRY } from "../expressionFunctions";
import {
	CASE_NODE_ATTRIBUTE_PROPERTIES,
	isCalendarCaseProperty,
} from "../standardCaseProperties";
import type { Uuid } from "../uuid";
import type { Expression, Term } from "./types";
import { restoredCaseAttribute } from "./types";
import { walkExpression } from "./walk";

export type ChosenCaseDatum = Extract<Term, { kind: "session-datum" }> & {
	readonly datum: { readonly kind: "selected-case"; readonly module: Uuid };
};

/** The read of one property of the case chosen in a menu. */
export interface ChosenCasePropertyRead {
	readonly datum: ChosenCaseDatum;
	/** The menu's module. */
	readonly module: Uuid;
	/** The menu's case type, which the property belongs to. */
	readonly caseType: string;
	readonly property: string;
}

/** The id of the case chosen in the menu `module`. */
export function chosenCaseId(
	module: Uuid,
): Extract<Expression, { kind: "term" }> {
	return {
		kind: "term",
		term: { kind: "session-datum", datum: { kind: "selected-case", module } },
	};
}

/** One property of the case chosen in the menu `module`, whose case type is
 *  `caseType`. */
export function chosenCaseProperty(
	module: Uuid,
	caseType: string,
	property: string,
): Extract<Expression, { kind: "project" }> {
	return {
		kind: "project",
		of: {
			kind: "cases",
			source: "casedb",
			where: [
				{
					kind: "eq",
					left: {
						kind: "term",
						term: { kind: "prop", caseType, property: "case_id" },
					},
					right: chosenCaseId(module),
				},
			],
		},
		value: { kind: "prop", caseType, property },
	};
}

/** The chosen case's id datum this term reads, if it reads one. */
export function readChosenCaseId(term: Term): ChosenCaseDatum | undefined {
	return term.kind === "session-datum" && term.datum.kind === "selected-case"
		? (term as ChosenCaseDatum)
		: undefined;
}

/**
 * The chosen-case property read this expression is, if it is exactly the
 * shape `chosenCaseProperty` builds: a casedb query with one condition,
 * `@case_id` of a case type equal to a `selected-case` datum, projected by a
 * property of that same case type, neither read through a relation.
 */
export function readChosenCaseProperty(
	expression: Expression,
): ChosenCasePropertyRead | undefined {
	if (expression.kind !== "project") return undefined;
	const { of, value } = expression;
	if (of.kind !== "cases" || of.source !== "casedb" || of.where.length !== 1)
		return undefined;
	const [condition] = of.where;
	if (condition.kind !== "eq") return undefined;
	const { left, right } = condition;
	if (left.kind !== "term" || right.kind !== "term") return undefined;
	const key = left.term;
	const datum = readChosenCaseId(right.term);
	if (
		datum === undefined ||
		key.kind !== "prop" ||
		key.property !== "case_id" ||
		key.via !== undefined ||
		key.caseType === undefined
	)
		return undefined;
	if (
		value.kind !== "prop" ||
		value.via !== undefined ||
		value.caseType !== key.caseType
	)
		return undefined;
	return {
		datum,
		module: datum.datum.module,
		caseType: key.caseType,
		property: value.property,
	};
}

/** CommCare evaluates the comparison inside each candidate case. A scalar
 * calculated from the same form answers and constants is one key for the
 * whole restore. A relative read or a volatile call can vary per candidate. */
function formSuppliesCaseKey(expression: Expression): boolean {
	let supplied = true;
	walkExpression(expression, {
		visitTerm(term) {
			if (
				term.kind === "field" &&
				!term.filters &&
				!term.role &&
				term.spelling !== "relative"
			)
				return;
			if (term.kind === "literal" || term.kind === "choice") return;
			if (term.kind === "session-datum" && term.datum.kind === "selected-case")
				return;
			supplied = false;
		},
		visitRelation() {
			supplied = false;
		},
		visitExpression(node) {
			if (
				node.kind === "here" ||
				node.kind === "now" ||
				node.kind === "today" ||
				(node.kind === "call" &&
					(node.fn === "position" || FUNCTION_REGISTRY.get(node.fn)?.volatile))
			)
				supplied = false;
		},
	});
	return supplied;
}

/** A saved ID can have a type check in the same predicate or in a separate
 * one, on either side of the key. Retain the tree, including the order of
 * the tests. Only a literal type test can narrow this read in SQL. */
function caseKeyTest(where: readonly Expression[], typedId: boolean) {
	const conjunction =
		where.length === 1 && where[0].kind === "and" ? where[0] : undefined;
	const tests = conjunction?.clauses ?? where;
	if (!conjunction && tests.length === 1) return { test: tests[0], path: [0] };
	if (!typedId || tests.length !== 2) return;
	for (const i of [0, 1]) {
		const guard = tests[i];
		if (guard.kind !== "eq") continue;
		for (const [left, right] of [
			[guard.left, guard.right],
			[guard.right, guard.left],
		]) {
			if (
				left.kind === "term" &&
				left.term.kind === "case-row-type" &&
				right.kind === "term" &&
				right.term.kind === "case-type"
			)
				return {
					test: tests[1 - i],
					path: conjunction ? [0, "and", 1 - i] : [1 - i],
					caseType: right.term.caseType,
				};
		}
	}
}

/** The worker reads a single restored case by its exact id. With no case-type
 * predicate the leaf is the actual stored key on whichever case the id names.
 * For a default value this projection is specifically of a form record,
 * with its normal selection and ancestor checks. */
export function restoredCaseKey(
	of: Expression,
	formDefault = false,
	typedId = false,
) {
	if (
		of.kind !== "cases" ||
		of.source !== "casedb" ||
		(of.restoredPosition !== undefined && of.restoredPosition !== 1)
	)
		return;
	const selected = caseKeyTest(of.where, typedId && !formDefault);
	if (selected?.test.kind !== "eq") return;
	const { test } = selected;
	for (const [key, value, side] of [
		[test.left, test.right, "right"],
		[test.right, test.left, "left"],
	] as const) {
		if (
			key.kind !== "term" ||
			key.term.kind !== "prop" ||
			key.term.property !== "case_id" ||
			(selected.caseType !== undefined &&
				key.term.caseType !== undefined &&
				key.term.caseType !== selected.caseType) ||
			key.term.via
		)
			continue;
		if (
			formDefault
				? value.kind === "term" &&
					value.term.kind === "form-case" &&
					key.term.caseType === value.term.caseType &&
					value.term.property === "case_id"
				: formSuppliesCaseKey(value)
		)
			return {
				value,
				path: [...selected.path, side],
				caseType: selected.caseType,
			};
	}
}

/** Core's CaseChildElement exposes three built-in children alongside dynamic
 * properties. Its two containers are trees and each metadata attribute is
 * distinct from a child with the same name. */
export function restoredLeafType(
	name: string,
	attribute: boolean,
): "date" | "text" | undefined {
	if (attribute)
		return CASE_NODE_ATTRIBUTE_PROPERTIES.has(name) ||
			restoredCaseAttribute(name)
			? "text"
			: undefined;
	if (name === "index" || name === "attachment") return;
	return isCalendarCaseProperty(name) ? "date" : "text";
}

export function restoredPropertyById(
	expression: Expression,
	formDefault = false,
) {
	if (
		expression.kind !== "project" ||
		expression.value.kind !== "restored-property"
	)
		return;
	const leaf = expression.value;
	if (formDefault && (leaf.attribute || leaf.parentRow)) return;
	const data = restoredLeafType(leaf.name, !!leaf.attribute);
	const key = restoredCaseKey(
		expression.of,
		formDefault,
		!!leaf.attribute && leaf.name === "case_id" && !leaf.parentRow,
	);
	return key && data ? { ...key, leaf, data } : undefined;
}

/** A Save to Case leaf that directly reads either built-in date gets Core's
 * calendar DateData, including when a typed case reference denotes the leaf. */
export function copiesRestoredCalendarDay(expression: Expression): boolean {
	return (
		restoredPropertyById(expression)?.data === "date" ||
		(expression.kind === "term" &&
			expression.term.kind === "prop" &&
			isCalendarCaseProperty(expression.term.property))
	);
}

/** A final case read copies the selected leaf; a function of that read
 * produces a new value. System timestamps have their own typed semantics. */
export function copiesCaseProperty(expression: Expression) {
	if (expression.kind === "term" && expression.term.kind === "prop")
		return !["date_opened", "last_modified", "closed_on"].includes(
			expression.term.property,
		);
	return (
		restoredPropertyById(expression)?.data === "text" ||
		readChosenCaseProperty(expression) !== undefined
	);
}
