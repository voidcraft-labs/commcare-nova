/**
 * Rule: every order rule orders the list as authored, which CommCare HQ's
 * build guarantees only where no two rules share a join text and no rule
 * lands on a column that orders differently.
 *
 * HQ joins a sort element to a column by the column's `field` text and
 * nothing else. It keeps the joined elements in one dict keyed by that text,
 * a later element replacing an earlier one
 * (`corehq/apps/app_manager/util.py::get_sort_and_sort_only_columns`), and
 * gives each to the FIRST column with that text
 * (`suite_xml/sections/details.py::get_detail_column_infos`). So two shapes
 * have no spelling HQ's build can hold:
 *
 *   - `same-value`: two order rules whose elements have one join text (one
 *     property name, one `@<name>`, or one expression text). Only the later
 *     survives on HQ's build, while a downloaded app and Preview follow
 *     both. The finding is on the later rule in priority order.
 *   - `first-column-differs`: an element that lands on an earlier column
 *     whose sort key differs from the key the authored column would have
 *     under the rule (a plain column after an ID mapping over its property,
 *     a hidden column after an image map over it, a property that a
 *     calculated column prints bare).
 *
 * Where the join lands on another column with the SAME key (a hidden order
 * carrier after a shown plain column over one property), every runtime
 * orders as authored and nothing is refused.
 *
 * The rule reads the order plan's join texts and keys
 * (`lib/domain/caseListOrder.ts::caseListOrderPlan`), never wire text, and
 * builds the plan with the options every reader shares, with media on: whether
 * a document is admitted cannot depend on an export option. Columns are
 * counted in stored order.
 */

import {
	type BlueprintDoc,
	type CaseListOrderPlan,
	type CaseListShortField,
	type Column,
	caseListColumnValueType,
	caseListOrderPlan,
	caseListSortKeysMatch,
	caseTypeIn,
	distanceComparisonAdmits,
	type Module,
	type Uuid,
} from "@/lib/domain";
import { deepEqual } from "@/lib/domain/deepEqual";
import {
	type ColumnConditions,
	type Expression,
	type ExpressionContext,
	type ScalarType,
	scalarDataType,
	slotContext,
	typeOf,
	visitColumnOutputs,
	walkExpressionNodes,
} from "@/lib/domain/expression";
import {
	coordinatePrefix,
	distanceTextAdmits,
	IMPOSSIBLE_COORDINATES,
} from "@/lib/domain/expression/coordinateText";
import {
	fixedColumnBlank,
	fixedColumnText,
} from "@/lib/domain/expression/fixedColumnValue";
import { functionRow } from "@/lib/domain/expression/vocabulary/functions";
import { caseListOrderOptions } from "../../../suite/case-list/orderPlanOptions";
import { type ValidationError, validationError } from "../../errors";
import type { LookupTypeIndex } from "../../lookupTypeContext";
import {
	caseListColumnLabel,
	describeColumn,
	validationContextFor,
} from "./shared";

const unknownText = Symbol("case text");
type Prefix = string | typeof unknownText;

function appendText(prefix: Prefix, text: Prefix): Prefix {
	if (prefix === IMPOSSIBLE_COORDINATES || text === IMPOSSIBLE_COORDINATES)
		return IMPOSSIBLE_COORDINATES;
	if (prefix === unknownText || text === unknownText) return unknownText;
	return coordinatePrefix(prefix + text);
}

/** A clock prints an ISO day. Date conversions can instead return an
 * empty value, and a shift with a missing operand can produce NaN. */
function definiteDate(value: Expression): boolean {
	switch (value.kind) {
		case "today":
		case "now":
			return true;
		case "date-coerce":
		case "datetime-coerce":
			return definiteDate(value.value);
		case "date-add":
			return (
				fixedColumnBlank(value.quantity) === false && definiteDate(value.date)
			);
		default:
			return fixedColumnBlank(value) === false;
	}
}

type State = { used: boolean; valid: boolean };
type Prefixes = Map<Prefix, State>;
const state = (): State => ({ used: false, valid: false });

/** A join merges equal prefixes after each part. Keep the edges, never
 * the combinations. Walking them backwards tells us whether each output
 * can reach any complete coordinate. An unused edge, such as a blank
 * discarded by coalesce, does not need a valid continuation. */
class CoordinatePaths {
	private readonly outputs: State[] = [];
	private readonly edges: [State, State, State?][] = [];

	output() {
		const branch = state();
		this.outputs.push(branch);
		return branch;
	}

	link(from: State, to: State, via?: State) {
		this.edges.push([from, to, via]);
	}

	append(from: Prefixes, to: Prefixes, via?: State, text?: Prefix) {
		for (const [prefix, start] of from) {
			const key = text === undefined ? prefix : appendText(prefix, text);
			const end = to.get(key) ?? state();
			to.set(key, end);
			this.link(start, end, via);
		}
	}

	hasDeadEnd() {
		for (let index = this.edges.length - 1; index >= 0; index--) {
			const [from, to, via] = this.edges[index];
			if (!to.used) continue;
			from.used = true;
			from.valid ||= to.valid;
			if (via) {
				via.used = true;
				via.valid ||= to.valid;
			}
		}
		return this.outputs.some((output) => output.used && !output.valid);
	}
}

/** A case value can be blank for coalesce, but assuming it is blank
 * inside a join would invent a fixed result.
 * Carry the two kinds of blank separately from nonempty text, so a skipped
 * fallback cannot leave an extra prefix in the join. */
function printedCoordinates(
	parts: readonly Expression[],
	before: Prefixes,
	ctx: ExpressionContext,
	conditions: ColumnConditions,
	paths: CoordinatePaths,
) {
	let prefixes: Prefixes = new Map();
	let blank: State | undefined = state();
	let possiblyBlank = true;
	for (const part of parts) {
		const starts: Prefixes = new Map();
		if (blank) paths.append(before, starts, blank);
		paths.append(prefixes, starts);
		const next: Prefixes = new Map();
		let empty: State | undefined;
		let possiblyEmpty = false;
		visitColumnOutputs(
			part,
			(output, skipsBlank) => {
				const fixed = fixedColumnText(output);
				if (fixed === "") {
					empty ??= paths.output();
					possiblyEmpty = true;
					return;
				}
				const type = fixed === undefined ? typeOf(output, ctx) : undefined;
				const data = scalarDataType(type?.data);
				// A number contributes no spaces. A single zero keeps every
				// possible continuation open, including a hex prefix or a
				// fraction, while counting components across separators.
				// Neither a Boolean nor Core's ISO spelling of a native
				// Date can occur in a coordinate. Case text can still vary.
				const text: Prefix =
					fixed ??
					(data === "boolean" ||
					type?.held === "boolean" ||
					(type?.held === "date" && definiteDate(output))
						? IMPOSSIBLE_COORDINATES
						: data === "int" || data === "decimal" || type?.held === "number"
							? "0"
							: unknownText);
				if (
					!skipsBlank &&
					(text === unknownText || typeof type?.held === "object")
				)
					possiblyEmpty = true;
				paths.append(starts, next, paths.output(), text);
			},
			(nested, skip) => {
				const result = printedCoordinates(
					nested,
					starts,
					ctx,
					conditions,
					paths,
				);
				paths.append(result.prefixes, next);
				if (skip) {
					if (result.possiblyBlank) skip();
				} else {
					if (result.blank) {
						empty ??= paths.output();
						paths.link(result.blank, empty);
					}
					possiblyEmpty ||= result.possiblyBlank;
				}
			},
			conditions,
		);
		if (empty) paths.append(prefixes, next, empty);
		if (blank && empty) {
			const both = state();
			paths.link(blank, both, empty);
			blank = both;
		} else blank = undefined;
		prefixes = next;
		possiblyBlank &&= possiblyEmpty;
	}
	return { prefixes, blank, possiblyBlank };
}

function stableGuard(guard: Expression) {
	let stable = true;
	walkExpressionNodes(guard, (node) => {
		if (
			node.kind === "now" ||
			node.kind === "today" ||
			node.kind === "here" ||
			(node.kind === "call" && functionRow(node.fn)?.effect !== "pure")
		)
			stable = false;
	});
	return stable;
}

const MAX_ROW_TESTS = 8;
type Answer = { guard: Expression; value: boolean };
type SameGuard = (a: Expression, b: Expression) => boolean;

/** A nested test sees its enclosing answer, even across a text conversion.
 * Fresh draws are independent even when the expressions look identical. */
function rowConditions(
	active: Answer[],
	observe?: (guard: Expression, same: SameGuard) => void,
): ColumnConditions {
	// The equality tests of one switch all share their left operand.
	// Check its stability once, and compare each pair of subjects once.
	const stable = new WeakMap<Expression, boolean>();
	const subjects = new WeakMap<Expression, WeakMap<Expression, boolean>>();
	function fixedInRow(guard: Expression): boolean {
		const known = stable.get(guard);
		if (known !== undefined) return known;
		const value: boolean =
			guard.kind === "eq"
				? fixedInRow(guard.left) && fixedInRow(guard.right)
				: stableGuard(guard);
		stable.set(guard, value);
		return value;
	}
	function same(a: Expression, b: Expression) {
		if (a.kind !== b.kind) return false;
		if (a.kind !== "eq" || b.kind !== "eq") return deepEqual(a, b);
		// Only the subject is shared across a switch. Even with identical
		// operands, HQ can compare two clock spellings where a new
		// equality compares the instants they represent.
		const { left: first, ...firstTest } = a;
		const { left: second, ...secondTest } = b;
		if (!deepEqual(firstTest, secondTest)) return false;
		if (first === second) return true;
		let matches = subjects.get(first);
		if (!matches) {
			matches = new WeakMap();
			subjects.set(first, matches);
		}
		const known = matches.get(second);
		if (known !== undefined) return known;
		const equal = deepEqual(first, second);
		matches.set(second, equal);
		return equal;
	}
	function test(guard: Expression) {
		if (!fixedInRow(guard)) return undefined;
		const known = active.find((answer) => same(answer.guard, guard));
		if (known) return known.value;
		observe?.(guard, same);
		return undefined;
	}
	function under(guard: Expression, value: boolean, visit: () => void) {
		if (active.length >= MAX_ROW_TESTS || !fixedInRow(guard)) return visit();
		active.push({ guard, value });
		visit();
		active.pop();
	}
	return {
		test,
		under,
		chain() {
			const start = active.length;
			return {
				select(guard, visit) {
					const known = test(guard);
					if (known === true) visit();
					if (known !== undefined) return known;
					under(guard, true, visit);
					if (active.length < MAX_ROW_TESTS && fixedInRow(guard))
						active.push({ guard, value: false });
					return false;
				},
				end() {
					active.length = start;
				},
			};
		},
	};
}

function checkPrintedCoordinates(
	parts: readonly Expression[],
	ctx: ExpressionContext,
	active: Answer[],
) {
	function check(conditions: ColumnConditions) {
		const paths = new CoordinatePaths();
		const result = printedCoordinates(
			parts,
			new Map([["", state()]]),
			ctx,
			conditions,
			paths,
		);
		let valid = result.blank !== undefined;
		let invalid = false;
		if (result.blank) {
			result.blank.used = true;
			result.blank.valid = true;
		}
		for (const [prefix, end] of result.prefixes) {
			end.used = true;
			end.valid = prefix === unknownText || distanceTextAdmits(prefix);
			valid ||= end.valid;
			invalid ||= !end.valid;
		}
		return { valid, invalid, possiblyBlank: result.possiblyBlank, paths };
	}

	const guards: { guard: Expression; count: number }[] = [];
	let tests = 0;
	const combined = check(
		rowConditions(active, (guard, same) => {
			tests++;
			const known = guards.find((item) => same(guard, item.guard));
			if (known) known.count++;
			else if (guards.length < MAX_ROW_TESTS) guards.push({ guard, count: 1 });
		}),
	);
	if (
		tests < 2 ||
		!combined.valid ||
		(!combined.invalid && !combined.possiblyBlank)
	)
		return combined;

	// Recheck repeated stable tests one at a time, never their combinations.
	// A failure that depends on unproven combinations stays with the case.
	let possiblyBlank = combined.possiblyBlank;
	let invalid = combined.invalid && combined.paths.hasDeadEnd();
	for (const { guard, count } of guards) {
		if (count < 2) continue;
		const assuming = (value: boolean) =>
			check(rowConditions([...active, { guard, value }]));
		const yes = assuming(true);
		const no = assuming(false);
		if (
			!yes.valid ||
			!no.valid ||
			(tests === count && (yes.invalid || no.invalid))
		)
			return { invalid: true, possiblyBlank };
		// A fallback can disappear entirely when a repeated test rules
		// out the only way to assemble a blank.
		invalid &&= yes.invalid || no.invalid;
		possiblyBlank &&= yes.possiblyBlank || no.possiblyBlank;
	}
	return { invalid, possiblyBlank };
}

/** Core compares the selected value, before any conversion to display text.
 * A text property may hold coordinates, but a fixed label cannot, even
 * when every branch returns text. Check only reachable outputs. The picker
 * also needs to know whether a location is among the possible results. */
export function distanceColumnResult(
	expression: Expression,
	ctx: ExpressionContext,
): {
	readonly hasLocation: boolean;
	readonly failure: ScalarType | "invalid-coordinates" | undefined;
} {
	let hasLocation = false;
	let failure: ScalarType | "invalid-coordinates" | undefined;
	const active: Answer[] = [];
	visitColumnOutputs(
		expression,
		(output) => {
			if (failure !== undefined) return;
			const text = fixedColumnText(output);
			if (text === "") return;
			const type = scalarDataType(typeOf(output, ctx)?.data);
			if (type === "geopoint") hasLocation = true;
			if (!distanceComparisonAdmits(type)) {
				failure = type;
				return;
			}
			if (text !== undefined && !distanceTextAdmits(text))
				failure = "invalid-coordinates";
		},
		(parts, skip) => {
			if (failure !== undefined) return;
			const result = checkPrintedCoordinates(parts, ctx, active);
			if (result.possiblyBlank) skip?.();
			if (result.invalid) failure = "invalid-coordinates";
		},
		rowConditions(active),
	);
	return { hasLocation, failure };
}

function invalidDistanceResult(
	doc: BlueprintDoc,
	uuid: Uuid,
	column: Extract<Column, { kind: "calculated" }>,
	lookupTables?: LookupTypeIndex,
): ScalarType | "invalid-coordinates" | undefined {
	function invalid(expression: Expression, branch?: "search-result") {
		const ctx = slotContext(
			doc,
			{
				entity: "module",
				uuid,
				slot: "case_list_column_expression",
				member: { columnUuid: column.uuid, ...(branch && { branch }) },
			},
			lookupTables,
		);
		return ctx && distanceColumnResult(expression, ctx).failure;
	}
	const result = column.searchResultCalculation;
	return (
		(result?.searchOnly ? undefined : invalid(column.expression)) ??
		(result && invalid(result.expression, "search-result"))
	);
}

export function sortPropertyOwnership(
	mod: Module,
	moduleUuid: Uuid,
	doc: BlueprintDoc,
	lookupTables?: LookupTypeIndex,
): ValidationError[] {
	const config = mod.caseListConfig;
	if (config === undefined) return [];
	const columns = config.columns;
	if (!columns.some((column) => column.sort !== undefined)) return [];

	const caseProperties =
		mod.caseType === undefined
			? []
			: (caseTypeIn(validationContextFor(doc).augmentedCaseTypes, mod.caseType)
					?.properties ?? []);
	const options = caseListOrderOptions(mod, doc, true);
	const plan = caseListOrderPlan(config, caseProperties, options);

	const indexByUuid = new Map(
		columns.map((column, index) => [column.uuid, index] as const),
	);
	const location = { moduleUuid, moduleName: mod.name };
	const errors: ValidationError[] = [];

	/* An authored comparison is the author's choice and stays theirs while
	 * the field's own comparison comes to agree with it (a property later
	 * typed int under an integer rule) or a display format takes the order
	 * over (a property that gains options): neither is a wrong thing, and
	 * refusing it would refuse an edit to the property instead. What no
	 * runtime can order is distance over a value that holds no location:
	 * Core's `distance()` throws on any value but two numbers. */
	for (const rule of plan.authored) {
		const column = columns[indexByUuid.get(rule.column) ?? -1];
		if (column?.sort?.comparator !== "distance") continue;
		const landing = landingField(plan, rule.landsOn);
		const translated =
			landing?.key?.kind === "distance-calculated" && landing.key.unbound;
		const invalid =
			!translated && column.kind === "calculated"
				? invalidDistanceResult(doc, moduleUuid, column, lookupTables)
				: undefined;
		const valueType = translated
			? undefined
			: (invalid ?? caseListColumnValueType(column, caseProperties, options));
		if (
			!translated &&
			valueType !== "invalid-coordinates" &&
			distanceComparisonAdmits(valueType)
		)
			continue;
		const columnIndex = indexByUuid.get(column.uuid) ?? -1;
		errors.push(
			validationError(
				"CASE_LIST_DISTANCE_NEEDS_LOCATION",
				"module",
				translated
					? `The order rule on ${describeColumn(column, columnIndex)} in module "${mod.name}" orders by distance, but that column shows translated labels. Choose a column that holds a location to put nearby cases first.`
					: valueType === "invalid-coordinates"
						? `The calculation for ${describeColumn(column, columnIndex)} in module "${mod.name}" can return text that distance ordering cannot read as coordinates. You can return a location or a blank instead.`
						: `The order rule on ${describeColumn(column, columnIndex)} in module "${mod.name}" orders by distance, but that column can hold ${valueType} values. Choose a column that holds a location to put nearby cases first.`,
				location,
				{
					...columnDetails(column, columnIndex),
					columnLabel: caseListColumnLabel(column),
					shape: translated ? "translated-labels" : "not-a-location",
					...(valueType !== undefined && { valueType }),
				},
			),
		);
	}

	// (a) one join text, two rules: the first in rule order keeps it.
	const firstByJoinText = new Map<string, Uuid>();
	const sameValue = new Set<Uuid>();
	for (const rule of plan.authored) {
		// HQ keeps distinct positional keys even when they address the same
		// raw XPath. Named tiles expose the result of that join in Preview.
		if (config.tile?.namedSlots && rule.element.kind === "positional") continue;
		const first = firstByJoinText.get(rule.joinText);
		if (first === undefined) {
			firstByJoinText.set(rule.joinText, rule.column);
			continue;
		}
		sameValue.add(rule.column);
		const columnIndex = indexByUuid.get(rule.column);
		const otherIndex = indexByUuid.get(first);
		if (columnIndex === undefined || otherIndex === undefined) continue;
		const column = columns[columnIndex];
		const other = columns[otherIndex];
		errors.push(
			validationError(
				"CASE_LIST_SORT_PROPERTY_AMBIGUOUS",
				"module",
				`Module "${mod.name}" has two order rules over one value, on ${describeColumn(other, otherIndex)} and on ${describeColumn(column, columnIndex)}. CommCare keeps one order rule for each value, so only one of them would order the list. Remove the sort from one of the two columns.`,
				location,
				{
					...columnDetails(column, columnIndex),
					shape: "same-value",
					otherUuid: other.uuid,
					otherLabel: caseListColumnLabel(other),
				},
			),
		);
	}

	// (b) a rule that lands on an earlier field that orders differently.
	for (const rule of plan.authored) {
		if (sameValue.has(rule.column)) continue;
		const landing = landingField(plan, rule.landsOn);
		if (landing === undefined || landing.column.uuid === rule.column) continue;
		const first = landing.column;
		// A named tile keeps positional sort elements on the stored column.
		// HQ and Preview both apply the comparison to the field it lands on.
		if (config.tile?.namedSlots && rule.element.kind === "positional") continue;
		if (
			landing.key !== undefined &&
			caseListSortKeysMatch(
				plan,
				columns,
				rule.ownKey,
				landing.key,
				options.expressionText,
			)
		) {
			continue;
		}
		const columnIndex = indexByUuid.get(rule.column);
		const firstIndex = indexByUuid.get(first.uuid);
		if (columnIndex === undefined || firstIndex === undefined) continue;
		const column = columns[columnIndex];
		errors.push(
			validationError(
				"CASE_LIST_SORT_PROPERTY_AMBIGUOUS",
				"module",
				`The order rule on ${describeColumn(column, columnIndex)} in module "${mod.name}" would go to ${describeColumn(first, firstIndex)}: CommCare gives an order rule to the first column with the same value, and that column orders differently. Put the sort on ${describeColumn(first, firstIndex)}, or move ${describeColumn(column, columnIndex)} ahead of it in the Results order.`,
				location,
				{
					...columnDetails(column, columnIndex),
					shape: "first-column-differs",
					firstUuid: first.uuid,
					firstLabel: caseListColumnLabel(first),
				},
			),
		);
	}

	return errors;
}

/** The field a rule lands on; none for a carrier or for a rule another rule
 *  with its join text replaced. */
function landingField(
	plan: CaseListOrderPlan,
	landsOn: number | "carrier" | undefined,
): CaseListShortField | undefined {
	return typeof landsOn === "number" ? plan.fields[landsOn] : undefined;
}

function columnDetails(
	column: Column,
	columnIndex: number,
): Record<string, string> {
	return {
		slot: `caseListConfig.columns[${columnIndex}].sort`,
		columnIndex: String(columnIndex),
		columnUuid: column.uuid,
	};
}
