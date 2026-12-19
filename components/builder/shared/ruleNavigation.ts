import { serverOnlySearchSlot } from "@/lib/domain/expression/profiles";
import { expressionRowScope } from "@/lib/domain/expression/typeChecker";
import { conditionValueUse } from "./editorSchemas";
// Navigation for condition and value presentations of the Expression AST.
// The focus path deliberately matches the type checker's EditorPath so one
// location drives navigation, exact replacement, and inline diagnostics.

import type { CaseType } from "@/lib/domain";
import {
	ANY_CONSTRAINT,
	absenceSubjectConstraint,
	arithOperandConstraint,
	betweenBoundConstraint,
	betweenSubjectConstraint,
	branchConstraint,
	coerceOperandConstraint,
	comparisonObjectConstraint,
	comparisonSubjectConstraint,
	dateAddOperandConstraint,
	dateOperandConstraint,
	doubleOperandConstraint,
	type Expression,
	type ExpressionContext,
	expressionContextAtPath,
	inSubjectConstraint,
	isConditionArm,
	isRelationPath,
	mapExpressionAst,
	mapExpressionChildren,
	matchValueConstraint,
	numericConstraint,
	outputSlotConstraint,
	printedValueConstraint,
	type SearchInputDecl,
	type SlotConstraint,
	scalarDataType,
	typeOf,
	withinCenterConstraint,
} from "@/lib/domain/expression";
import { expressionChildren } from "@/lib/domain/expression/children";
import { editedCallArguments } from "./functionCallModel";
import type { EditorPath } from "./path";
import { resolveRelationDestination } from "./relationDestination";
import { restoredPropertyCount } from "./restoredPropertyCount";

export interface RuleNavigationContext {
	readonly expressionContext: ExpressionContext;
	readonly caseTypes: readonly CaseType[];
	readonly currentCaseType: string;
	readonly knownInputs: readonly SearchInputDecl[];
	/** What the whole rule is called where it lives, used as the root
	 *  breadcrumb and the "back to" destination. Defaults to the case
	 *  list's own name for it. */
	readonly rootLabel?: string;
	readonly rootFamily?: EditableRuleNode["family"];
}

/** The root rule's name when the surface does not supply one. */
export const DEFAULT_RULE_ROOT_LABEL = "Cases available";

export type EditableRuleNode =
	| { readonly family: "predicate"; readonly value: Expression }
	| { readonly family: "expression"; readonly value: Expression };

export interface LocatedRuleNode {
	readonly node: EditableRuleNode;
	/** A Search test can use the value editor and still take another condition. */
	readonly canAddPeer: boolean;
	readonly path: EditorPath;
	readonly currentCaseType: string;
	readonly constraint: SlotConstraint;
	readonly presentation: "value" | "subject";
	readonly breadcrumb: string;
}

export interface RuleLocation extends LocatedRuleNode {
	readonly trail: readonly LocatedRuleNode[];
}

interface RuleWalkContext extends RuleNavigationContext {
	readonly root: Expression;
}

function typeAt(value: Expression, path: EditorPath, ctx: RuleWalkContext) {
	const context = expressionContextAtPath(
		ctx.root,
		ctx.expressionContext,
		path,
	);
	return context === undefined
		? undefined
		: scalarDataType(typeOf(value, context)?.data);
}

function predicateLocation(
	value: Expression,
	path: EditorPath,
	currentCaseType: string,
	breadcrumb: string,
): LocatedRuleNode {
	return {
		node: { family: "predicate", value },
		canAddPeer: value.kind !== "and" && value.kind !== "or",
		path,
		currentCaseType,
		constraint: ANY_CONSTRAINT,
		presentation: "value",
		breadcrumb,
	};
}

function expressionLocation(
	value: Expression,
	path: EditorPath,
	currentCaseType: string,
	constraint: SlotConstraint,
	presentation: "value" | "subject",
	breadcrumb: string,
	canAddPeer: boolean,
): LocatedRuleNode {
	return {
		node: { family: "expression", value },
		canAddPeer,
		path,
		currentCaseType,
		constraint,
		presentation,
		breadcrumb,
	};
}

/** Only these parents already convert a Search answer count to boolean.
 * As the filter on restored cases a bare count selects a row by position. */
function countUsedAsTest(parent: Expression | undefined, path: EditorPath) {
	return (
		parent?.kind === "not" ||
		((parent?.kind === "and" || parent?.kind === "or") &&
			parent.clauses.length > 1) ||
		(parent?.kind === "if" && path.at(-1) === "cond")
	);
}

function locatePredicate(
	value: Expression,
	path: EditorPath,
	remaining: EditorPath,
	currentCaseType: string,
	ctx: RuleWalkContext,
	trail: readonly LocatedRuleNode[],
	breadcrumb: string,
): readonly LocatedRuleNode[] | undefined {
	const use = conditionValueUse(value, ctx.expressionContext, path);
	if (use !== undefined)
		return locateExpression(
			value,
			path,
			remaining,
			currentCaseType,
			ctx,
			trail,
			use.constraint ?? ANY_CONSTRAINT,
			"value",
			breadcrumb,
			use.searchCheck &&
				(value.kind !== "count" ||
					countUsedAsTest(trail.at(-1)?.node.value, path)),
		);
	const current = predicateLocation(value, path, currentCaseType, breadcrumb);
	const nextTrail = [...trail, current];
	if (remaining.length === 0) return nextTrail;

	const [first, second, ...rest] = remaining;
	const descendPredicate = (
		child: Expression | undefined,
		consumed: EditorPath,
		childRemaining: EditorPath,
		childCaseType = currentCaseType,
		childBreadcrumb = "Condition",
	) =>
		child === undefined
			? undefined
			: locatePredicate(
					child,
					[...path, ...consumed],
					childRemaining,
					childCaseType,
					ctx,
					nextTrail,
					childBreadcrumb,
				);
	const descendExpression = (
		child: Expression | undefined,
		consumed: EditorPath,
		childRemaining: EditorPath,
		constraint: SlotConstraint,
		presentation: "value" | "subject",
		childBreadcrumb: string,
	) =>
		child === undefined
			? undefined
			: locateExpression(
					child,
					[...path, ...consumed],
					childRemaining,
					currentCaseType,
					ctx,
					nextTrail,
					constraint,
					presentation,
					childBreadcrumb,
				);

	switch (value.kind) {
		case "and":
		case "or":
			return first === value.kind && typeof second === "number"
				? descendPredicate(
						value.clauses[second],
						[first, second],
						rest,
						currentCaseType,
						"Condition",
					)
				: undefined;
		case "not":
		case "when-input-present":
			return first === value.kind && second === "clause"
				? descendPredicate(
						value.clause,
						[first, second],
						rest,
						currentCaseType,
						value.kind === "not" ? "Excluded condition" : "Search condition",
					)
				: undefined;
		case "exists":
		case "missing": {
			if (first !== value.kind || second !== "where") return undefined;
			const destination = resolveRelationDestination(
				value.via,
				currentCaseType,
				ctx.caseTypes,
			);
			return destination === undefined
				? undefined
				: descendPredicate(
						value.where,
						[first, second],
						rest,
						destination,
						"Related cases",
					);
		}
		case "eq":
		case "neq":
		case "gt":
		case "gte":
		case "lt":
		case "lte":
			if (first === "left") {
				return descendExpression(
					value.left,
					[first],
					remaining.slice(1),
					comparisonSubjectConstraint(value.kind),
					"subject",
					"Case information",
				);
			}
			if (first === "right") {
				return descendExpression(
					value.right,
					[first],
					remaining.slice(1),
					comparisonObjectConstraint(value.kind, typeAt(value.left, path, ctx)),
					"value",
					"Compared value",
				);
			}
			return undefined;
		case "in":
			return first === "left"
				? descendExpression(
						value.left,
						[first],
						remaining.slice(1),
						inSubjectConstraint(),
						"subject",
						"Case information",
					)
				: undefined;
		case "between": {
			if (first === "left") {
				return descendExpression(
					value.left,
					[first],
					remaining.slice(1),
					betweenSubjectConstraint(),
					"subject",
					"Case information",
				);
			}
			const boundConstraint = betweenBoundConstraint(
				typeAt(value.left, path, ctx),
			);
			if (first === "lower") {
				return descendExpression(
					value.lower,
					[first],
					remaining.slice(1),
					boundConstraint,
					"value",
					"Starting value",
				);
			}
			if (first === "upper") {
				return descendExpression(
					value.upper,
					[first],
					remaining.slice(1),
					boundConstraint,
					"value",
					"Ending value",
				);
			}
			return undefined;
		}
		case "is-blank":
		case "matches-pattern":
			if (
				value.kind === "matches-pattern" &&
				first === "pattern" &&
				typeof value.pattern !== "string"
			)
				return descendExpression(
					value.pattern,
					[first],
					remaining.slice(1),
					ANY_CONSTRAINT,
					"value",
					"Pattern",
				);
			return first === "left"
				? descendExpression(
						value.left,
						[first],
						remaining.slice(1),
						absenceSubjectConstraint(),
						"subject",
						"Case information",
					)
				: undefined;
		case "match":
			return first === "value"
				? descendExpression(
						value.value,
						[first],
						remaining.slice(1),
						matchValueConstraint(
							value.mode,
							serverOnlySearchSlot(ctx.expressionContext.profile),
						),
						"value",
						"Value to match",
					)
				: undefined;
		case "within-distance":
			return first === "center"
				? descendExpression(
						value.center,
						[first],
						remaining.slice(1),
						withinCenterConstraint(),
						"value",
						"Center point",
					)
				: undefined;
		case "multi-select-contains":
		case "match-all":
		case "match-none":
			return undefined;
		// "Depends on a condition": each of its three slots is a condition.
		case "if":
			return first === "if" &&
				(second === "cond" || second === "then" || second === "else")
				? descendPredicate(
						value[second],
						[first, second],
						rest,
						currentCaseType,
						second === "cond"
							? "Deciding condition"
							: second === "then"
								? "Condition used"
								: "Condition used otherwise",
					)
				: undefined;
	}
}

function locateExpression(
	value: Expression,
	path: EditorPath,
	remaining: EditorPath,
	currentCaseType: string,
	ctx: RuleWalkContext,
	trail: readonly LocatedRuleNode[],
	constraint: SlotConstraint,
	presentation: "value" | "subject",
	breadcrumb: string,
	canAddPeer = false,
): readonly LocatedRuleNode[] | undefined {
	if (constraint.columnOutput && isConditionArm(value))
		return locatePredicate(
			value,
			path,
			remaining,
			currentCaseType,
			ctx,
			trail,
			breadcrumb,
		);
	const current = expressionLocation(
		value,
		path,
		currentCaseType,
		constraint,
		presentation,
		breadcrumb,
		canAddPeer,
	);
	const nextTrail = [...trail, current];
	if (remaining.length === 0) return nextTrail;

	// A displayed branch accepts its own type. Avoid rechecking sibling
	// trees as the workbench descends through nested choices.
	const converted = () =>
		outputSlotConstraint(ctx.expressionContext, constraint);
	const resultConstraint = (siblings: () => readonly Expression[]) =>
		constraint.columnOutput
			? constraint
			: branchConstraint(
					constraint,
					...siblings().map((item) => typeAt(item, path, ctx)),
				);
	const [first, second, third, fourth] = remaining;
	const descendExpression = (
		child: Expression | undefined,
		consumed: EditorPath,
		childRemaining: EditorPath,
		childSlotConstraint: SlotConstraint,
		childBreadcrumb: string,
	) =>
		child === undefined
			? undefined
			: locateExpression(
					child,
					[...path, ...consumed],
					childRemaining,
					currentCaseType,
					ctx,
					nextTrail,
					childSlotConstraint,
					"value",
					childBreadcrumb,
				);
	const descendPredicate = (
		child: Expression | undefined,
		consumed: EditorPath,
		childRemaining: EditorPath,
		childCaseType = currentCaseType,
		childBreadcrumb = "Condition",
	) =>
		child === undefined
			? undefined
			: locatePredicate(
					child,
					[...path, ...consumed],
					childRemaining,
					childCaseType,
					ctx,
					nextTrail,
					childBreadcrumb,
				);

	switch (value.kind) {
		case "term":
		case "id-of":
		case "acting-user":
		case "unowned":
		case "today":
		case "now":
			return undefined;
		case "date-add":
			if (first === "date") {
				return descendExpression(
					value.date,
					[first],
					remaining.slice(1),
					dateAddOperandConstraint(constraint),
					"Date",
				);
			}
			if (first === "interval" && typeof value.interval !== "string")
				return descendExpression(
					value.interval,
					[first],
					remaining.slice(1),
					{ accepts: new Set(["text", "single_select"]) },
					"Interval",
				);
			return first === "quantity"
				? descendExpression(
						value.quantity,
						[first],
						remaining.slice(1),
						numericConstraint(),
						"Amount",
					)
				: undefined;
		case "date-coerce":
		case "datetime-coerce":
			return first === "value"
				? descendExpression(
						value.value,
						[first],
						remaining.slice(1),
						coerceOperandConstraint(),
						"Source value",
					)
				: undefined;
		case "double":
			return first === "value"
				? descendExpression(
						value.value,
						[first],
						remaining.slice(1),
						doubleOperandConstraint(converted()),
						"Source value",
					)
				: undefined;
		case "negate":
			return first === "negate" && second === "value"
				? descendExpression(
						value.value,
						[first, second],
						remaining.slice(2),
						arithOperandConstraint(converted()),
						"Source value",
					)
				: undefined;
		case "arith":
			if (first === "left") {
				return descendExpression(
					value.left,
					[first],
					remaining.slice(1),
					arithOperandConstraint(
						value.op === "quotient" ? undefined : converted(),
					),
					"First number",
				);
			}
			return first === "right"
				? descendExpression(
						value.right,
						[first],
						remaining.slice(1),
						arithOperandConstraint(
							value.op === "quotient" ? undefined : converted(),
						),
						"Second number",
					)
				: undefined;
		case "concat":
			return first === "parts" && typeof second === "number"
				? descendExpression(
						value.parts[second],
						[first, second],
						remaining.slice(2),
						printedValueConstraint(converted()),
						"Text part",
					)
				: undefined;
		case "coalesce":
			return first === "values" && typeof second === "number"
				? descendExpression(
						value.values[second],
						[first, second],
						remaining.slice(2),
						resultConstraint(() =>
							value.values.filter((_, index) => index !== second),
						),
						"Fallback value",
					)
				: undefined;
		case "if":
			if (first !== "if") return undefined;
			if (second === "cond") {
				return descendPredicate(
					value.cond,
					[first, second],
					remaining.slice(2),
					currentCaseType,
					"When",
				);
			}
			if (second === "then") {
				return descendExpression(
					value.then,
					[first, second],
					remaining.slice(2),
					resultConstraint(() => [value.else]),
					"Use this value",
				);
			}
			return second === "else"
				? descendExpression(
						value.else,
						[first, second],
						remaining.slice(2),
						resultConstraint(() => [value.then]),
						"Otherwise",
					)
				: undefined;
		case "switch":
			if (first !== "switch") return undefined;
			if (second === "on") {
				return descendExpression(
					value.on,
					[first, second],
					remaining.slice(2),
					ANY_CONSTRAINT,
					"Value to match",
				);
			}
			if (second === "fallback") {
				return descendExpression(
					value.fallback,
					[first, second],
					remaining.slice(2),
					resultConstraint(() => value.cases.map((item) => item.then)),
					"Fallback value",
				);
			}
			return second === "cases" &&
				typeof third === "number" &&
				fourth === "then"
				? descendExpression(
						value.cases[third]?.then,
						[first, second, third, fourth],
						remaining.slice(4),
						resultConstraint(() => [
							value.fallback,
							...value.cases
								.filter((_, index) => index !== third)
								.map((item) => item.then),
						]),
						"Matching value",
					)
				: undefined;
		case "count": {
			if (first !== "count") return undefined;
			if (isRelationPath(value.via)) {
				if (second !== "where") return undefined;
				const destination = resolveRelationDestination(
					value.via,
					currentCaseType,
					ctx.caseTypes,
				);
				return destination === undefined
					? undefined
					: descendPredicate(
							value.where,
							[first, second],
							remaining.slice(2),
							destination,
							"Related cases",
						);
			}
			const rows = value.via;
			const groups =
				rows.kind === "cases" ||
				rows.kind === "table-rows" ||
				rows.kind === "locations" ||
				rows.kind === "worker-groups"
					? [
							{
								label: "Counted records",
								source: rows,
								path: ["count", "via", rows.kind, "where"],
							},
						]
					: restoredPropertyCount(value)?.groups;
			const group = groups?.find(({ path }) =>
				path.every((part, i) => part === remaining[i]),
			);
			if (!group) return undefined;
			const index = remaining[group.path.length];
			if (typeof index !== "number") return undefined;
			const countContext = expressionContextAtPath(
				ctx.root,
				ctx.expressionContext,
				path,
			);
			const scope = expressionRowScope(group.source, countContext);
			// A projected value has no current case. An untyped owner also
			// cannot borrow a case type from the enclosing condition.
			const fallback =
				rows.kind === "filtered-nodes" || rows.kind === "project"
					? ""
					: currentCaseType;
			return descendPredicate(
				group.source.where[index],
				[...group.path, index],
				remaining.slice(group.path.length + 1),
				scope?.kind === "case" ? (scope.caseType ?? fallback) : fallback,
				group.label,
			);
		}
		case "format-date":
			if (first === "pattern" && typeof value.pattern !== "string")
				return descendExpression(
					value.pattern,
					[first],
					remaining.slice(1),
					ANY_CONSTRAINT,
					"Date style",
				);
			return first === "date"
				? descendExpression(
						value.date,
						[first],
						remaining.slice(1),
						dateOperandConstraint(),
						"Date",
					)
				: undefined;
		case "call": {
			// `FunctionCallCard` mounts each argument at
			// `[..., "call", "args", i]`: `cond()`'s tests as conditions, every
			// other argument as a value typed by the function's row.
			if (first !== "call" || second !== "args" || typeof third !== "number")
				return undefined;
			const uses = editedCallArguments(
				value,
				ctx.expressionContext,
				constraint,
			);
			const use = uses[third];
			if (use === undefined) return undefined;
			return use.kind === "condition"
				? descendPredicate(
						value.args[third],
						[first, second, third],
						remaining.slice(3),
						currentCaseType,
						use.name,
					)
				: descendExpression(
						value.args[third],
						[first, second, third],
						remaining.slice(3),
						use.constraint,
						use.name,
					);
		}
		case "value-list":
			// `ValueListCard` mounts each value at `[..., "items", i]`, typed by
			// the slot the list stands in unless HQ's JSON shape holds it.
			return first === "items" && typeof second === "number"
				? descendExpression(
						value.items[second],
						[first, second],
						remaining.slice(2),
						value.nativeJson || value.jsonParts !== undefined
							? ANY_CONSTRAINT
							: constraint,
						"Value",
					)
				: undefined;
		case "table-lookup":
			return first === "table-lookup" && second === "where"
				? descendPredicate(
						value.where,
						[first, second],
						remaining.slice(2),
						currentCaseType,
						"Matching table row",
					)
				: undefined;
	}
}

export function locateRuleNode(
	root: Expression,
	path: EditorPath,
	ctx: RuleNavigationContext,
): RuleLocation | undefined {
	const rootLabel = ctx.rootLabel ?? DEFAULT_RULE_ROOT_LABEL;
	const trail =
		ctx.rootFamily === "expression"
			? locateExpression(
					root,
					[],
					path,
					ctx.currentCaseType,
					{ ...ctx, root },
					[],
					outputSlotConstraint(ctx.expressionContext),
					"value",
					rootLabel,
				)
			: locatePredicate(
					root,
					[],
					path,
					ctx.currentCaseType,
					{ ...ctx, root },
					[],
					rootLabel,
				);
	if (trail === undefined) return undefined;
	const last = trail.at(-1);
	return last === undefined ? undefined : { ...last, trail };
}

export function nearestRuleLocation(
	root: Expression,
	requestedPath: EditorPath,
	ctx: RuleNavigationContext,
): RuleLocation {
	let candidate = requestedPath;
	while (candidate.length > 0) {
		const found = locateRuleNode(root, candidate, ctx);
		if (found !== undefined) return found;
		candidate = candidate.slice(0, -1);
	}
	const rootLocation = locateRuleNode(root, [], ctx);
	if (rootLocation === undefined) {
		throw new Error("Could not locate the root condition");
	}
	return rootLocation;
}

/** Presentation families select an editor, not a separate stored grammar. The
 * canonical edge table owns replacement paths for every Expression shape. */
function replaceNodeAtPath(
	root: Expression,
	path: EditorPath,
	next: Expression,
): Expression {
	let found = false;
	const addresses = (candidate: readonly (string | number)[]) =>
		candidate.length === path.length &&
		candidate.every((segment, index) => segment === path[index]);
	const result = mapExpressionAst(root, {
		mapExpression: (value, currentPath) => {
			if (addresses(currentPath)) {
				found = true;
				return next;
			}
			// The editor shows a slot the document stores as a bare term (a
			// match's case property subject) as a term expression at the slot's
			// own path, so that slot is rewritten on its parent.
			const addressesTermSlot = expressionChildren(value, currentPath).some(
				(child) => child.kind === "term" && addresses(child.path),
			);
			if (!addressesTermSlot) return value;
			found = true;
			return mapExpressionChildren(
				value,
				(child) =>
					child.kind === "term" && addresses(child.path) ? next : child.value,
				currentPath,
			);
		},
	});
	if (!found)
		throw new Error("Expression path does not point to an editable node");
	return result;
}

/** Replace one node inside a standalone Expression root. */
export function replaceExpressionNodeAtPath(
	root: Expression,
	path: EditorPath,
	next: EditableRuleNode,
): Expression {
	return replaceNodeAtPath(root, path, next.value);
}

/** Replace only the addressed Expression node. Every untouched sibling keeps
 * both its value and object identity. The slot checker owns type admission. */
export function replaceRuleNodeAtPath(
	root: Expression,
	path: EditorPath,
	next: EditableRuleNode,
): Expression {
	return replaceNodeAtPath(root, path, next.value);
}
