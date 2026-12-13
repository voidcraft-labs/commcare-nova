/**
 * Rows-free lookup types shared by every Predicate / ValueExpression
 * validation surface.
 *
 * Structural availability findings remain owned by `lookupReferences.ts`.
 * The type checker needs the same definition snapshot to resolve a valid
 * table/column to its scalar type, but must not repeat "missing table" or
 * "missing column" as a second slot-level type error. The helpers here keep
 * those two responsibilities explicit.
 */

import type { ExpressionContext } from "@/lib/domain/expression/context";
import type { CheckError } from "@/lib/domain/expression/typeChecker";

export { lookupTypeIndex } from "@/lib/doc/lookupReferences";
export type { LookupTypeIndex } from "@/lib/domain/expression/context";
export { semanticCheckErrors } from "@/lib/domain/expression/typeChecker";

/** Typed semantic identity survives the user-facing projection. A refused
 * comparison between moments also carries whether it is an ordering or an
 * equality, the casedb system date it reads, and the id of the value whose
 * clock is lost, resolved in `ctx`'s form, so the record copy names each. */
export function checkErrorDetails(
	error: CheckError,
	ctx?: ExpressionContext,
): Record<string, string> {
	const instant = error.instant;
	const clockSource =
		instant?.field === undefined
			? undefined
			: ctx?.form?.fields.get(instant.field)?.id;
	const chosen = error.chosen;
	return {
		checkCode: error.code,
		path: error.path.join("."),
		...(error.reason === undefined ? {} : { checkReason: error.reason }),
		...(error.platform === undefined
			? {}
			: {
					feature: error.platform.feature,
					platform: error.platform.platform,
				}),
		...(chosen === undefined
			? {}
			: {
					carrier: chosen.carrier,
					datumKind: "selected-case",
					datumModule: chosen.module,
					ref: JSON.stringify({ kind: "selected-case", module: chosen.module }),
					...(chosen.otherModule === undefined
						? {}
						: { otherModule: chosen.otherModule }),
				}),
		...(instant === undefined
			? {}
			: {
					comparison: instant.comparison,
					...(instant.property === undefined
						? {}
						: { systemDate: instant.property }),
					...(clockSource === undefined ? {} : { clockSource }),
				}),
	};
}
