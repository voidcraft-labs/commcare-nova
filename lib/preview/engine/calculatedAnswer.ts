import type { Field } from "@/lib/domain";
import { numericAnswerText } from "@/lib/domain/expression/numberLiteral";
import { instantDatetimeValue } from "@/lib/domain/temporalValues";
import { xpathToString } from "../xpath/coerce";
import { unpackXPathRuntimeValue } from "../xpath/runtimeValues";
import {
	CoreUnroundableDateError,
	isXPathDate,
	type XPathDate,
	type XPathValue,
} from "../xpath/types";
import {
	type CoreAnswerType,
	castAnswerText,
	setvalueText,
} from "./answerCast";
import { PreviewDataRefusal } from "./dataRefusal";

/** The submitted text and the value later expressions read, both for a
 * live form and for a possible entry in the reachable-choice check. */
export function calculatedAnswer(
	field: Field,
	type: CoreAnswerType,
	result: XPathValue,
	zone: string,
) {
	const text =
		typeof result === "number" && Number.isNaN(result)
			? ""
			: computedFieldValue(field, type, result, zone);
	return {
		text,
		scalar:
			field.kind === "hidden"
				? calculatedScalar(type, result, text)
				: undefined,
	};
}

function computedFieldValue(
	field: Field,
	type: CoreAnswerType,
	result: XPathValue,
	zone: string,
): string {
	const value = unpackXPathRuntimeValue(result);
	if (
		(field.kind === "single_select" || field.kind === "multi_select") &&
		typeof value === "number" &&
		Number.isFinite(value)
	) {
		return numericAnswerText(value);
	}
	if (isXPathDate(value) && type === "datetime") {
		return instantDatetimeValue(value.instant(), zone);
	}
	if (field.kind !== "hidden") return xpathToString(result);
	if (type === "boolean" && isXPathDate(value)) {
		throw new PreviewDataRefusal({
			kind: "hidden-calculation",
			question: field.id,
			problem: "date-as-boolean",
		});
	}
	const text = setvalueText(value, type) ?? "";
	if (type === "choice-list" && typeof value === "string" && value !== "") {
		const cast = castAnswerText(type, text, zone);
		if (cast.ok) return cast.text;
		throw new PreviewDataRefusal({
			kind: "hidden-calculation",
			question: field.id,
			problem: "empty-choice",
		});
	}
	return text;
}

/** XPath reads the class actually held by Core's Recalculate.wrapData:
 * a string result stays a string even in an integer node. Ready actions
 * cast to their destination after wrapping, whereas a calculation stores
 * the wrapped answer directly. */
export function calculatedScalar(
	type: CoreAnswerType,
	result: XPathValue,
	text: string,
): string | number | boolean | XPathDate | undefined {
	if (text === "") return undefined;
	const value = unpackXPathRuntimeValue(result);
	if (type === "boolean") return text === "1";
	if (typeof value === "boolean") return value;
	if (typeof value === "number") return Number(text);
	if (typeof value === "string") return text;
	if (type === "datetime") return value;
	if (type === "choice" || type === "choice-list" || type === "time")
		return text;
	const rounded = value.rounded();
	if (rounded === null)
		throw new CoreUnroundableDateError(`the date ${value.toISOString()}`);
	return rounded;
}
