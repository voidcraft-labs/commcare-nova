import type { Field, Uuid } from "@/lib/domain";
import { selectAnswerTokens } from "@/lib/domain/expression/choiceValue";
import type { MultiSelectField, SingleSelectField } from "@/lib/domain/fields";
import type { PreviewPlatformRules } from "../platform";
import type { FieldTreeNode } from "./fieldTree";
import type { FieldState } from "./types";

/** An author diagnostic, not a new question constraint or a replacement answer.
 * Core holds these answers but Selection.attachChoice refuses them when an
 * inline prompt is rendered or restored. Dynamic itemsets have different
 * retention semantics and deliberately do not participate. */
export interface ChoiceAnswerDiagnostic {
	readonly fieldUuid: Uuid;
	readonly path: string;
	readonly value: string;
}

/** Inline membership is distinct from the button order an Android widget
 * writes as the worker leaves its page. */
export function inlineChoiceUnavailable(field: Field, value: string): boolean {
	if (
		(field.kind !== "single_select" && field.kind !== "multi_select") ||
		field.optionsSource.kind !== "inline" ||
		value === ""
	)
		return false;
	const options = field.optionsSource.options;
	const answers =
		field.kind === "multi_select" ? selectAnswerTokens(value) : [value];
	return answers.some(
		(answer) => !options.some((option) => option.value === answer),
	);
}

/** Android's choice widgets save each checked row in its displayed order. */
export function androidInlineWidgetAnswer(
	field: SingleSelectField | MultiSelectField,
	value: string,
): string {
	if (field.optionsSource.kind !== "inline") return value;
	const answers = new Set(
		field.kind === "multi_select" ? selectAnswerTokens(value) : [value],
	);
	return field.optionsSource.options
		.map((option) => option.value)
		.filter((code) => answers.has(code))
		.join(" ");
}

export function choiceAnswerDiagnostic(
	tree: readonly FieldTreeNode[],
	stateAt: (path: string) => FieldState,
	relevant: ReadonlySet<string>,
	prefix = "/data",
): ChoiceAnswerDiagnostic | undefined {
	for (const { field, children } of tree) {
		const path = `${prefix}/${field.id}`;
		const state = stateAt(path);
		const value = state.value;
		if (relevant.has(path) && inlineChoiceUnavailable(field, value))
			return { fieldUuid: field.uuid, path, value };
		if (children === undefined) continue;
		if (field.kind === "repeat") {
			for (let index = 0; index < (state.repeatCount ?? 0); index++) {
				const issue = choiceAnswerDiagnostic(
					children,
					stateAt,
					relevant,
					`${path}[${index}]`,
				);
				if (issue !== undefined) return issue;
			}
		} else {
			const issue = choiceAnswerDiagnostic(children, stateAt, relevant, path);
			if (issue !== undefined) return issue;
		}
	}
	return undefined;
}

export function sameChoiceAnswerDiagnostic(
	left: ChoiceAnswerDiagnostic | undefined,
	right: ChoiceAnswerDiagnostic | undefined,
): boolean {
	return (
		left?.fieldUuid === right?.fieldUuid &&
		left?.path === right?.path &&
		left?.value === right?.value
	);
}

export function choiceAnswerDiagnosticMessage(
	issue: ChoiceAnswerDiagnostic,
	rules: PreviewPlatformRules,
): string {
	const consequence =
		rules.unavailableInlineChoice === "display"
			? "Web Apps cannot display this answer."
			: "Android can leave the question visibly unanswered, but its answer summary and form restoration cannot read this answer.";
	return `${issue.path.split("/").slice(2).join("/")} holds ${JSON.stringify(issue.value)}, which is not among its choices. ${consequence} You can correct the record or edit the question's starting value or choices before trying again.`;
}
