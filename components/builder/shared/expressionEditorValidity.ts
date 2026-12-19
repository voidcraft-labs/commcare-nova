import type { CandidateEditVerdict } from "@/lib/doc/hooks/predicateVerdicts";
import {
	acceptsType,
	type CheckError,
	checkExpression,
	describe,
	type Expression,
	type ExpressionContext,
	type SlotConstraint,
	scalarDataType,
	typeOf,
} from "@/lib/domain/expression";

/** Actual editor projection: checker findings plus the mounting root slot. */
export function expressionEditorErrors(
	value: Expression,
	typeCtx: ExpressionContext,
	constraint: SlotConstraint,
	candidateEditVerdict?: CandidateEditVerdict,
): readonly CheckError[] {
	const checked = checkExpression(value, typeCtx);
	const collected: CheckError[] = [...checked.errors];
	if (constraint.accepts !== "any") {
		const resolved = scalarDataType(typeOf(value, typeCtx)?.data);
		if (resolved !== undefined && !acceptsType(constraint, resolved)) {
			collected.push({
				path: [],
				code: "constraint-value",
				message: `This value works out to ${describe(resolved)}, which doesn't fit this spot`,
			});
		}
	}
	if (collected.length === 0) {
		const verdict = candidateEditVerdict?.(value, typeCtx, checked.type);
		if (verdict && !verdict.ok)
			collected.push({
				path: [],
				message: verdict.reason,
				code: verdict.platform ? "arm-unavailable" : "constraint-value",
				...(verdict.platform && {
					reason: "platform-unavailable",
					platform: verdict.platform,
				}),
			});
	}
	return collected;
}
