"use client";

import { useState } from "react";
import type { Expression } from "@/lib/domain/expression";
import { platformPickerLine } from "@/lib/domain/platforms";
import type { ExpressionChangeAdmission } from "./editorContext";

/** Check a proposed edit at the time of the action, before staging row
 * identities or announcing a move. Checking every possible deletion at
 * render time would walk the entire rule once per row. */
export function useExpressionEdit(
	value: Expression,
	admit: (next: Expression) => ExpressionChangeAdmission | undefined,
) {
	const [refusal, setRefusal] = useState<{
		readonly source: Expression;
		readonly message: string;
	}>();
	const allows = (next: Expression) => {
		const verdict = admit(next);
		if (verdict?.admitted === false) {
			const message = verdict.platform
				? platformPickerLine(verdict.platform)
				: verdict.reason;
			setRefusal({ source: value, message });
			return false;
		}
		setRefusal(undefined);
		return true;
	};
	return { allows, errors: refusal?.source === value ? [refusal.message] : [] };
}
