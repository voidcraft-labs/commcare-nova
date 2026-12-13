import type { LanguageTag } from "@/lib/domain/localization";
import { runtimeMessage } from "./runtimeMessages";

export const JAVA_INT_MIN = BigInt("-2147483648");
export const JAVA_INT_MAX = BigInt("2147483647");

/** Numeric answers use decimal text, never JavaScript's prefix parsing.
 * The question and a case calculation consuming its answer check the same
 * spelling. A Text answer converted by the calculation uses toNumber instead. */
export function readNumericAnswer(
	kind: "int" | "decimal",
	raw: string,
	language?: LanguageTag,
): { ok: true; value: number } | { ok: false; error: string } {
	if (kind === "int" && !/^[+-]?\d+$/.test(raw)) {
		return { ok: false, error: runtimeMessage(language, "wholeNumber") };
	}
	if (
		kind === "decimal" &&
		!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(raw)
	) {
		return { ok: false, error: runtimeMessage(language, "number") };
	}
	const value = Number(raw);
	// IntegerData.cast reads a signed 32-bit integer on CommCare devices.
	if (
		kind === "int" &&
		(value < Number(JAVA_INT_MIN) || value > Number(JAVA_INT_MAX))
	) {
		return {
			ok: false,
			error: runtimeMessage(language, "integerRange"),
		};
	}
	if (!Number.isFinite(value)) {
		return { ok: false, error: runtimeMessage(language, "numberTooLarge") };
	}
	// IntegerData drops the sign of zero. DecimalData holds a Double,
	// including the sign that decides which infinity division returns.
	return { ok: true, value: kind === "int" && value === 0 ? 0 : value };
}
