// components/builder/shared/cards/expression/DoubleCard.tsx
//
// Renders the `double` Expression: forced numeric coercion via
// CSQL's `double(...)` value function. Single-slot: a
// `Expression` operand resolving to a text-shaped or numeric
// type. The result type is always `decimal`.
//
// Type-checker rule (per `checkExpression`'s `case "double":`):
// a column converts the selected scalar. Other slots need text or
// numbers. Errors land at `[..., "value"]`.

"use client";
import type { ExpressionOfKind } from "@/lib/domain/expression";

import {
	double,
	doubleOperandConstraint,
	type Expression,
	literal,
	outputSlotConstraint,
	type SlotConstraint,
	term,
} from "@/lib/domain/expression";
import { usePredicateEditContext } from "../../editorContext";
import type { ExpressionEditContext } from "../../expressionEditorSchemas";
import { appendSlot, type EditorPath } from "../../path";
import { ExpressionPicker } from "../../primitives/ExpressionPicker";

/** Default: `double(literal(""))`. The text-shaped seed lands clean
 *  through the type checker; authors who want to force a different
 *  shape edit through the operand picker. */
export function doubleDefault(
	_ctx: ExpressionEditContext,
): ExpressionOfKind<"double"> {
	return double(term(literal("")));
}

interface DoubleCardProps {
	readonly constraint?: SlotConstraint;
	readonly value: ExpressionOfKind<"double">;
	readonly onChange: (next: Expression) => void;
	readonly path: EditorPath;
}

export function DoubleCard({
	value,
	onChange,
	path,
	constraint,
}: DoubleCardProps) {
	const { expressionContext } = usePredicateEditContext();
	// Operand errors render via the `ExpressionPicker` shell's
	// `CardShell` footer at `[..., "value"]`; no parallel
	// `<InlineError>` is needed here.

	const setOperand = (next: Expression) => {
		onChange(double(next));
	};

	return (
		<div className="space-y-2">
			<div className="text-[13px] leading-relaxed text-nova-text-muted">
				Treat this value as a number
			</div>
			<div>
				<div className="mb-1.5 text-[13px] font-medium text-nova-text-secondary">
					Source value
				</div>
				<ExpressionPicker
					value={value.value}
					onChange={setOperand}
					path={appendSlot(path, "value")}
					constraint={doubleOperandConstraint(
						outputSlotConstraint(expressionContext, constraint),
					)}
					variant="nested"
				/>
			</div>
		</div>
	);
}
