/** Shared property catalog and display labels for case-list validation. Expression
 * admission is always built from the actual stored slot with slotContext. */

import {
	type BlueprintDoc,
	type CaseType,
	type Column,
	casePropertyIn,
	type Uuid,
} from "@/lib/domain";
import { documentAnswerBy } from "@/lib/domain/answers";
import {
	type CaseListShortField,
	caseColumnRestingKey,
} from "@/lib/domain/caseListOrder";
import {
	type CasePropertyDataType,
	effectiveDataType,
} from "@/lib/domain/casePropertyTypes";
import { effectiveCaseTypes } from "@/lib/domain/effectiveCaseTypes";
import {
	activeRowScope,
	type CheckPath,
	type ExpressionContext,
} from "@/lib/domain/expression";
import { menuWithInheritedCaseSettings } from "@/lib/domain/listedForms";
import { settledEditOf } from "@/lib/domain/settled";
import {
	caseListOrderOptions,
	moduleCaseListOrderPlan,
} from "../../../suite/case-list/orderPlanOptions";

/** A positional sort belongs to the authoring column, but runs on the
 * first short field with the same printed text. Resolve the order once
 * per menu for the editor, its own gate and all borrowers of the tile. */
const publishedNamedTile = documentAnswerBy(
	"Fields used by a published named Results tile",
	(owner: Uuid) => owner,
	(doc, owner) => {
		const menu = menuWithInheritedCaseSettings(doc, owner);
		const slots = menu?.caseListConfig?.tile?.namedSlots;
		if (!menu || !slots) return;
		const kept = new Set(Object.values(slots));
		const plan = moduleCaseListOrderPlan(menu, doc, true);
		for (const field of plan.fields) if (field.key) kept.add(field.column.uuid);
		return { kept, fields: plan.fields };
	},
	{ heldWhileDeriving: true },
);

export function publishedNamedTileFields(
	doc: BlueprintDoc,
	owner: Uuid,
): ReadonlySet<Uuid> | undefined {
	return publishedNamedTile(doc, owner)?.kept;
}

/** An expression edit leaves field positions and rule owners in place,
 * but may split or join equal printed fields. Index the published plan
 * once. Each answer the picker considers only prints the changed field. */
export const namedTileAnswerEdit = documentAnswerBy(
	"Search answers reached after editing a named tile field",
	(owner: Uuid) => owner,
	(doc, owner) => {
		const menu = menuWithInheritedCaseSettings(doc, owner);
		const slots = menu?.caseListConfig?.tile?.namedSlots;
		const layout = publishedNamedTile(doc, owner);
		if (!menu || !slots || !layout) return;
		const placed = new Set(Object.values(slots));
		const positions = new Map<Uuid, number>();
		const first = new Map<string, CaseListShortField>();
		const sorted = new Set<string>();
		let implicit: Uuid | undefined;
		for (const field of layout.fields) {
			positions.set(field.column.uuid, field.position);
			if (!first.has(field.joinText)) first.set(field.joinText, field);
			if (field.rule) {
				sorted.add(field.joinText);
				if (field.rule.implicit && field.rule.element.kind === "positional")
					implicit = layout.fields[field.rule.element.position].column.uuid;
			}
		}
		const { expressionText } = caseListOrderOptions(menu, doc, true);
		return (
			column: Extract<Column, { kind: "calculated" }>,
			issue: string,
			unavailable: (field: Column) => string | undefined,
		): string | undefined => {
			const position = positions.get(column.uuid);
			if (position === undefined) return;
			const field = layout.fields[position];
			const display = field.column;
			if (
				placed.has(column.uuid) ||
				caseColumnRestingKey(column, field.hidden, () => undefined, true)
					.restingKey
			)
				return issue;
			// Restoring a retained display replaces its format, including
			// any intrinsic key (for example, Date). Ask the full planner
			// for that swap. Formula choices within the display only need
			// the indexed join below.
			if (display.kind !== "calculated" || !!display.texts !== !!column.texts) {
				const changed = settledEditOf(doc, (draft) => {
					const config = draft.modules[owner].caseListConfig;
					if (!config) return;
					const index = config.columns.findIndex(
						(old) => old.uuid === column.uuid,
					);
					if (index >= 0) config.columns[index] = structuredClone(column);
				});
				const next = publishedNamedTile(changed, owner);
				if (!next) return;
				for (const { column: candidate } of next.fields) {
					if (!next.kept.has(candidate.uuid)) continue;
					if (candidate.uuid === column.uuid) return issue;
					if (layout.kept.has(candidate.uuid)) continue;
					const problem = unavailable(candidate);
					if (problem) return problem;
				}
				return;
			}
			const text = expressionText(column);
			if (!column.sort && implicit !== column.uuid && !sorted.has(text)) return;
			const landing = first.get(text);
			if (!landing || landing.position >= position) return issue;
			// A sort moved onto an earlier matching answer also makes
			// that answer run without its query.
			return unavailable(landing.column);
		};
	},
	{ heldWhileDeriving: true },
);

/**
 * Per-doc validation context. Carries the augmented case-type list —
 * the rule-set-wide property admission set, which IS the domain's
 * effective case-type view (declared + standard + writer-derived,
 * with writer-derived `data_type`s resolved and honest-unknown kept
 * absent — see `lib/domain/effectiveCaseTypes.ts`). Consumers route
 * every property lookup through this list so the priority order has
 * exactly one structural home.
 */
export interface ValidationContext {
	readonly augmentedCaseTypes: readonly CaseType[];
}

/**
 * The `ValidationContext` for the doc: a view of `effectiveCaseTypes`, the
 * document's answer (`lib/domain/answers.ts`), so asking it again costs one
 * lookup.
 */
export function validationContextFor(doc: BlueprintDoc): ValidationContext {
	return { augmentedCaseTypes: effectiveCaseTypes(doc) };
}

/** A purpose-specific row projection for relation normalization; it never changes
 * or synthesizes the slot's checker context. */
export function relationEvaluationContext(ctx: ExpressionContext) {
	const row = activeRowScope(ctx);
	const caseRow =
		row?.kind === "case"
			? row
			: row?.kind === "table"
				? row.capturedCase
				: undefined;
	return { caseTypes: ctx.facts.caseTypes, currentCaseType: caseRow?.caseType };
}

/**
 * Format a `CheckPath` for inclusion in an error message — joins the
 * segments with `.` so the editor / SA can locate the offending node
 * inside the AST. An empty path renders as the empty string so the
 * surrounding sentence reads cleanly when the error attaches to the
 * predicate's own root.
 */
export function formatPath(path: CheckPath): string {
	if (path.length === 0) return "";
	return path
		.map((seg) => (typeof seg === "number" ? `[${seg}]` : seg))
		.join(".");
}

// ── Column handles ───────────────────────────────────────────────

/**
 * The handle a finding's message gives a column: `"<header>" (column #<n>)`,
 * where `index` is 0-based in whichever order the rule counts. A column with
 * no header is named by its property, and a calculated one with neither by
 * its position alone.
 */
export function describeColumn(column: Column, index: number): string {
	const header = column.header.trim();
	if (header.length > 0) return `"${header}" (column #${index + 1})`;
	if (column.kind !== "calculated" && column.field.trim().length > 0) {
		return `"${column.field}" (column #${index + 1})`;
	}
	return `column #${index + 1}`;
}

/** `describeColumn` where it begins a sentence. */
export function describeColumnAtSentenceStart(
	column: Column,
	index: number,
): string {
	const description = describeColumn(column, index);
	return description.charAt(0).toUpperCase() + description.slice(1);
}

/**
 * The label a finding's details carry for a column the builder names in its
 * own line: the header, or where it has none "a calculation" for a
 * calculated column and the property name for any other.
 */
export function caseListColumnLabel(column: Column): string {
	const header = column.header.trim();
	if (header.length > 0) return header;
	return column.kind === "calculated" ? "a calculation" : column.field;
}

// ── Property resolution helpers ──────────────────────────────────

/**
 * Resolve a property's effective `data_type` against the rule-set-
 * wide three-arm admission set. Returns `undefined` when the
 * property exists nowhere; callers report the missing-property as a
 * structural error.
 *
 * Priority order matches the contract in the file header:
 * declared → standard → writer-derived. The order is encoded once,
 * in `augmentCaseType` below; this resolver is a thin lookup
 * against the augmented list.
 */
export function resolvePropertyDataType(
	doc: BlueprintDoc,
	caseType: string,
	propertyName: string,
): CasePropertyDataType | undefined {
	const { augmentedCaseTypes } = validationContextFor(doc);
	return lookupInAugmented(augmentedCaseTypes, caseType, propertyName);
}

/**
 * `true` when the property exists in the rule-set-wide admission
 * set (declared, standard, or writer-derived). Thin existence
 * predicate for rules that don't need the resolved data type
 * (`columnReferences`).
 */
export function propertyExists(
	doc: BlueprintDoc,
	caseType: string,
	propertyName: string,
): boolean {
	return resolvePropertyDataType(doc, caseType, propertyName) !== undefined;
}

// ── Internal helpers ─────────────────────────────────────────────

/**
 * Look up a property's effective data type in an already-augmented
 * case-type list. The augmented list IS the admission set (every
 * arm of the priority order is flattened into each `ct.properties[]`
 * by `augmentCaseType`), so this is a two-level lookup: case-type
 * by name, then property by name on the matched case type. Returns
 * `undefined` when either lookup misses.
 */
function lookupInAugmented(
	augmented: readonly CaseType[],
	caseType: string,
	propertyName: string,
): CasePropertyDataType | undefined {
	const property = casePropertyIn(augmented, caseType, propertyName);
	return property ? effectiveDataType(property) : undefined;
}
