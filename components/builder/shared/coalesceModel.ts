import {
	branchConstraint,
	coalesce,
	type Expression,
	type ExpressionOfKind,
	literal,
	type ScalarType,
	type SlotConstraint,
	term,
} from "@/lib/domain/expression";
import type { ExpressionChangeAdmission } from "./editorContext";
import type { StableListOperation } from "./stableListIdentity";
import type { ReorderMove } from "./useReorderableList";

type Fallbacks = ExpressionOfKind<"coalesce">;

export type CoalesceEdit =
	| {
			readonly kind: "append";
			readonly constraint: SlotConstraint;
			readonly valueTypes: readonly (ScalarType | undefined)[];
	  }
	| { readonly kind: "remove"; readonly index: number }
	| {
			readonly kind: "replace";
			readonly index: number;
			readonly value: Expression;
	  }
	| {
			readonly kind: "move";
			readonly items: readonly Expression[];
			readonly move: ReorderMove<Expression>;
	  };

function appendSeed(value: Fallbacks, { accepts, nonEmpty }: SlotConstraint) {
	if (nonEmpty && accepts !== "any") {
		if (accepts.has("int") || accepts.has("decimal")) return term(literal(0));
		// A yes/no literal is text. Start from the last working test so
		// the new fallback is itself an editable yes/no expression.
		if (accepts.has("boolean"))
			return structuredClone(value.values[value.values.length - 1]);
	}
	return term(literal(null));
}

/** Core skips blanks until the last fallback, which it returns even
 * when blank. Check the proposed order in the whole rule before the
 * card stages a row identity or writes the new expression. */
export function planCoalesceEdit(
	value: Fallbacks,
	edit: CoalesceEdit,
	admit: (next: Fallbacks) => ExpressionChangeAdmission | undefined,
) {
	let values: readonly Expression[];
	let operation: StableListOperation;
	switch (edit.kind) {
		case "append": {
			const slot = branchConstraint(edit.constraint, ...edit.valueTypes);
			values = [...value.values, appendSeed(value, slot)];
			operation = {
				kind: "splice",
				index: value.values.length,
				deleteCount: 0,
				insertCount: 1,
			};
			break;
		}
		case "remove":
			if (value.values.length === 1) return;
			values = value.values.filter((_, index) => index !== edit.index);
			operation = {
				kind: "splice",
				index: edit.index,
				deleteCount: 1,
				insertCount: 0,
			};
			break;
		case "replace":
			values = value.values.map((item, index) =>
				index === edit.index ? edit.value : item,
			);
			operation = { kind: "replace" };
			break;
		case "move":
			values = edit.items;
			operation = {
				kind: "move",
				fromIndex: edit.move.fromIndex,
				toIndex: edit.move.toIndex,
			};
			break;
	}
	const [first, ...rest] = values;
	const next = coalesce(first, ...rest);
	const verdict = admit(next);
	if (verdict?.admitted === false) return verdict;
	return { admitted: true as const, next, operation };
}
